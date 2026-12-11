#!/usr/bin/env node
/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Arrow. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { totalmem } from 'node:os';
import { dirname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { discoverModels, loadConfig, usesExpertOffload, withExpertOffload } from './config.mjs';
import { Monitor } from './monitor.mjs';
import { EnginePool } from './pool.mjs';
import { findRuntime } from './runtime.mjs';
import { Watchdog } from './watchdog.mjs';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const maxBodyBytes = 64 * 1024 * 1024;

export function createNexoraServer(config, { monitor = new Monitor(), statePath, overridesPath, onShutdown, createEngine } = {}) {
	const runtime = findRuntime(config.engine, packageRoot);
	const pool = new EnginePool(config.engine, runtime, {
		reservedPorts: [config.port, 8679, 8681],
		memoryBytes: () => memoryBudget(config.engine, monitor),
		createEngine,
	});
	const apiKey = process.env.NEXORA_API_KEY;
	const watchdog = new Watchdog({
		pool, monitor,
		defaultModel: () => resolveModel(config.defaultModel),
		settings: config.watchdog,
		statePath,
	});

	/**
	 * Expert offload chosen by an admin at run time, by model id, over what the config file says. Kept in
	 * `overridesPath` so a restart keeps the choice.
	 * @type {Record<string, boolean>}
	 */
	const expertOffload = readOverrides(overridesPath).expertOffload ?? {};

	const models = () => {
		const all = discoverModels(config);
		for (const [id, enabled] of Object.entries(expertOffload)) {
			const model = all.get(id);
			if (model) {
				all.set(id, { ...model, settings: withExpertOffload(model.settings, enabled) });
			}
		}
		return all;
	};

	function offloadState(model) {
		return {
			model: model.id,
			enabled: usesExpertOffload(model.settings),
			overridden: Object.hasOwn(expertOffload, model.id),
			loaded: pool.isLoaded(model.id),
			engine: pool.status,
		};
	}

	function resolveModel(requested) {
		const all = models();
		const id = requested && requested !== 'default' ? requested : config.defaultModel ?? all.keys().next().value;
		const model = id ? all.get(id) : undefined;
		if (!model) {
			throw httpError(404, `Unknown model "${requested}". Available: ${[...all.keys()].join(', ') || 'none'}`);
		}
		return model;
	}

	function describe(model) {
		const s = model.settings;
		return {
			id: model.id,
			object: 'model',
			owned_by: 'nexora',
			created: 0,
			// Arrow extensions to the OpenAI model object, read by the Arrow IDE.
			nexora: {
				file: model.path,
				size_bytes: model.sizeBytes,
				context_size: s.contextSize ?? null,
				max_output_tokens: s.maxOutputTokens ?? 4096,
				tool_calling: s.toolCalling ?? true,
				expert_offload: usesExpertOffload(s),
				configured: model.configured,
				default: model.id === config.defaultModel,
				loaded: pool.isReady(model.id),
			},
		};
	}

	async function proxy(req, res, path) {
		const body = applyReasoningEffort(JSON.parse((await readBody(req)) || '{}'));
		const model = resolveModel(body.model);
		const { engine, release } = await pool.acquire(model);
		body.model = model.id;

		const tracked = monitor.track(path, model.id, !!body.stream);
		let status = 499;
		const upstream = new AbortController();
		res.on('close', () => upstream.abort());
		try {
			const response = await fetch(`${engine.baseUrl}${path}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body),
				signal: upstream.signal,
			});
			const headers = { 'content-type': response.headers.get('content-type') ?? 'application/json' };
			if (body.stream) {
				headers['cache-control'] = 'no-cache';
			}
			status = response.status;
			res.writeHead(response.status, headers);
			if (response.body) {
				await new Promise((resolvePipe, rejectPipe) => {
					Readable.fromWeb(response.body).on('data', chunk => tracked.data(chunk)).on('error', rejectPipe).pipe(res).on('finish', resolvePipe).on('close', resolvePipe);
				});
			} else {
				res.end();
			}
		} catch (err) {
			if (err.name === 'AbortError' || res.destroyed) {
				return; // The client went away.
			}
			status = 502;
			throw httpError(502, `Model engine error: ${err.message}`);
		} finally {
			tracked.end(status);
			release();
		}
	}

	const server = createServer(async (req, res) => {
		const url = new URL(req.url, 'http://localhost');
		const path = url.pathname.replace(/\/+$/, '') || '/';
		try {
			if (req.method === 'OPTIONS') {
				return send(res, 204, null);
			}
			if (apiKey && path !== '/health' && req.headers.authorization !== `Bearer ${apiKey}`) {
				throw httpError(401, 'Missing or wrong API key.');
			}

			if (req.method === 'GET' && path === '/health') {
				return send(res, 200, { status: 'ok', engine: pool.status, model: pool.modelId ?? null, models: pool.readyModels });
			}
			if (req.method === 'GET' && (path === '/v1/models' || path === '/models')) {
				return send(res, 200, { object: 'list', data: [...models().values()].map(describe) });
			}
			if (req.method === 'GET' && path === '/nexora/status') {
				return send(res, 200, {
					engine: pool.status,
					model: pool.modelId ?? null,
					models: pool.readyModels,
					error: pool.error ?? null,
					stoppedBy: pool.held?.by ?? null,
					stopReason: pool.held?.reason ?? null,
					defaultModel: config.defaultModel,
					runtime: runtime.source,
					modelsDir: config.modelsDir,
				});
			}
			if (req.method === 'GET' && path === '/nexora/logs') {
				const n = Math.min(Number(url.searchParams.get('n')) || 100, 400);
				return send(res, 200, { lines: pool.log.slice(-n) });
			}
			if (req.method === 'GET' && path === '/nexora/metrics') {
				await monitor.live(); // The machine as it is now, not as of the last 10 s sample.
				return send(res, 200, metrics());
			}
			// Loading a model is an explicit request to run it, so it also clears a stop.
			if (req.method === 'POST' && (path === '/nexora/load' || path === '/nexora/start')) {
				const body = JSON.parse((await readBody(req)) || '{}');
				const model = body.model ? resolveModel(body.model) : pool.lastModel ?? resolveModel(config.defaultModel);
				watchdog.adminActed();
				if (path === '/nexora/load') {
					await pool.start(model);
					return send(res, 200, describe(model));
				}
				// Loading can take minutes: answer now; the admin console follows progress in /nexora/metrics.
				pool.start(model).catch(() => { }); // The error shows in the engine state and logs.
				return send(res, 202, metrics());
			}
			if (req.method === 'POST' && path === '/nexora/stop') {
				const body = JSON.parse((await readBody(req)) || '{}');
				await pool.halt('admin', typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 200) : 'stopped from the admin console');
				return send(res, 200, metrics());
			}
			if (req.method === 'POST' && path === '/nexora/restart') {
				const body = JSON.parse((await readBody(req)) || '{}');
				watchdog.adminActed();
				// Without a model: every loaded model, or the last one asked for when none is loaded.
				const restarting = body.model
					? pool.restart(resolveModel(body.model), 'requested by an admin')
					: pool.restartAll(pool.lastModel ?? resolveModel(config.defaultModel), 'requested by an admin');
				restarting.catch(() => { }); // Errors show in the engine state and logs.
				return send(res, 202, metrics());
			}
			// MoE expert offload: experts in RAM and everything else on the GPU, or llama.cpp's own layer split.
			if (req.method === 'GET' && path === '/nexora/offload') {
				return send(res, 200, offloadState(resolveModel(url.searchParams.get('model') ?? undefined)));
			}
			if (req.method === 'POST' && path === '/nexora/offload') {
				const body = JSON.parse((await readBody(req)) || '{}');
				if (typeof body.enabled !== 'boolean') {
					throw httpError(400, 'enabled must be true or false.');
				}
				const current = resolveModel(body.model ?? pool.modelId);
				if (usesExpertOffload(current.settings) === body.enabled) {
					return send(res, 200, offloadState(current));
				}
				expertOffload[current.id] = body.enabled;
				writeOverrides(overridesPath, { expertOffload });
				const model = resolveModel(current.id);
				const wasLoaded = offloadState(model).loaded;
				// A later start or watchdog restart must not bring back the old settings.
				if (pool.lastModel?.id === model.id) {
					pool.lastModel = model;
				}
				const loadedEngine = pool.engines.get(model.id);
				if (loadedEngine) {
					loadedEngine.lastModel = model;
				}
				if (wasLoaded) {
					// The new split only takes effect when llama.cpp loads the model again.
					watchdog.adminActed();
					pool.restart(model, `expert offload turned ${body.enabled ? 'on' : 'off'}`).catch(() => { });
				}
				return send(res, wasLoaded ? 202 : 200, { ...offloadState(model), reloading: wasLoaded });
			}
			if (req.method === 'GET' && path === '/nexora/watchdog') {
				return send(res, 200, watchdog.state());
			}
			if (req.method === 'POST' && path === '/nexora/watchdog') {
				const body = JSON.parse((await readBody(req)) || '{}');
				try {
					watchdog.update(body);
				} catch (err) {
					throw httpError(400, err.message);
				}
				return send(res, 200, watchdog.state());
			}
			// The supervisor turns the AI server off this way: a kill from outside would leave llama.cpp running on Windows.
			if (req.method === 'POST' && path === '/nexora/shutdown' && onShutdown) {
				send(res, 202, { status: 'shutting down' });
				setImmediate(onShutdown);
				return;
			}
			// With a model, unloads that one; without, every model.
			if (req.method === 'POST' && path === '/nexora/unload') {
				const body = JSON.parse((await readBody(req)) || '{}');
				await (body.model ? pool.unload(resolveModel(body.model).id) : pool.stop());
				return send(res, 200, { engine: pool.state, models: pool.readyModels });
			}
			if (req.method === 'POST' && ['/v1/chat/completions', '/v1/completions', '/v1/embeddings', '/infill'].includes(path)) {
				return await proxy(req, res, path);
			}
			throw httpError(404, `No route for ${req.method} ${path}`);
		} catch (err) {
			const status = err.status ?? (err instanceof SyntaxError ? 400 : 500);
			if (!res.headersSent) {
				send(res, status, { error: { message: err.message, type: status >= 500 ? 'server_error' : 'invalid_request_error' } });
			} else {
				res.destroy(err);
			}
		}
	});

	function metrics() {
		return {
			time: Date.now(),
			// Over every loaded model; `engines` has each one.
			engine: {
				state: pool.status,
				model: pool.readyModels.join(', ') || null,
				error: pool.error ?? null,
				stopped: pool.held ?? null,
				readyAt: pool.readyAt ?? null,
				loadSeconds: pool.loadMs === undefined ? null : Math.round(pool.loadMs / 100) / 10,
				restarts: pool.restarts,
				activeRequests: pool.active,
				runtime: runtime.source,
				defaultModel: config.defaultModel,
				maxLoadedModels: config.engine.maxLoadedModels ?? null,
				memoryBudgetBytes: memoryBudget(config.engine, monitor),
			},
			engines: pool.describe(),
			system: monitor.system,
			performance: monitor.performance(15),
			history: monitor.history,
			watchdog: watchdog.state(),
		};
	}

	return { server, pool, runtime, resolveModel, monitor, watchdog };
}

/**
 * Memory the loaded models may use in all: `engine.memoryGb` when set, otherwise VRAM and RAM together, less
 * `engine.reserveGb` (4) for the system and other programs.
 */
export function memoryBudget(engineConfig, monitor) {
	const gb = 1024 ** 3;
	if (engineConfig.memoryGb) {
		return engineConfig.memoryGb * gb;
	}
	const vram = monitor.system.gpus.reduce((sum, g) => sum + (g.memoryTotalMb ?? 0) * 1024 * 1024, 0);
	return vram + (monitor.system.memTotalBytes ?? totalmem()) - (engineConfig.reserveGb ?? 4) * gb;
}

function send(res, status, body) {
	const headers = {
		'access-control-allow-origin': '*',
		'access-control-allow-headers': 'authorization, content-type',
		'access-control-allow-methods': 'GET, POST, OPTIONS',
	};
	if (body === null) {
		res.writeHead(status, headers).end();
		return;
	}
	res.writeHead(status, { ...headers, 'content-type': 'application/json' }).end(JSON.stringify(body));
}

/** The thinking levels a request can ask for, as the model's chat template names them. */
export const reasoningEfforts = ['off', 'low', 'high', 'xhigh'];

/**
 * Moves a request's `reasoning_effort` (one of reasoningEfforts) into `chat_template_kwargs`, where llama-server
 * hands it to the model's chat template, which sets how long the model thinks. A request without one keeps the
 * template's default. Returns the body; throws a 400 for an unknown level.
 * @param {Record<string, unknown>} body
 */
export function applyReasoningEffort(body) {
	if (body === null || typeof body !== 'object' || !('reasoning_effort' in body)) {
		return body;
	}
	const effort = body.reasoning_effort;
	delete body.reasoning_effort;
	if (effort === undefined || effort === null) {
		return body;
	}
	if (typeof effort !== 'string' || !reasoningEfforts.includes(effort)) {
		throw httpError(400, `reasoning_effort must be one of ${reasoningEfforts.join(', ')}.`);
	}
	const kwargs = body.chat_template_kwargs && typeof body.chat_template_kwargs === 'object' ? body.chat_template_kwargs : {};
	body.chat_template_kwargs = { ...kwargs, reasoning_effort: effort };
	return body;
}

function httpError(status, message) {
	return Object.assign(new Error(message), { status });
}

/** Settings changed at run time, from `path`; empty when there is no file or it can't be read. */
function readOverrides(path) {
	if (!path || !existsSync(path)) {
		return {};
	}
	try {
		return JSON.parse(readFileSync(path, 'utf8'));
	} catch (err) {
		console.error(`Ignoring ${path}: ${err.message}`);
		return {};
	}
}

function writeOverrides(path, overrides) {
	if (path) {
		writeFileSync(path, JSON.stringify(overrides, null, '\t'));
	}
}

function readBody(req) {
	return new Promise((resolveBody, rejectBody) => {
		const chunks = [];
		let size = 0;
		req.on('data', chunk => {
			size += chunk.length;
			if (size > maxBodyBytes) {
				rejectBody(httpError(413, 'Request body is too large.'));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
		req.on('error', rejectBody);
	});
}

async function main() {
	const config = loadConfig();
	const statePath = process.env.NEXORA_STATE_FILE || resolve(packageRoot, 'nexora.state.json');
	let exiting = false;
	const shutdown = async () => {
		if (exiting) {
			return;
		}
		exiting = true;
		console.log('Arrow AI server shutting down');
		server.close();
		await pool.stop();
		process.exit(0);
	};
	const overridesPath = process.env.NEXORA_OVERRIDES_FILE || resolve(packageRoot, 'nexora.overrides.json');
	const { server, pool, runtime, resolveModel, monitor, watchdog } = createNexoraServer(config, { statePath, overridesPath, onShutdown: shutdown });
	monitor.start();
	watchdog.start();

	process.on('SIGINT', shutdown);
	process.on('SIGTERM', shutdown);

	server.listen(config.port, config.host, () => {
		console.log(`Arrow AI server listening on http://${config.host}:${config.port}`);
		console.log(`  runtime: ${runtime.source}`);
		console.log(`  models:  ${config.modelsDir}`);
		console.log(`  default: ${config.defaultModel}`);
	});

	if (!process.argv.includes('--no-preload') && config.defaultModel) {
		const started = Date.now();
		try {
			await pool.ensureModel(resolveModel(config.defaultModel));
			console.log(`  ${config.defaultModel} loaded in ${((Date.now() - started) / 1000).toFixed(1)}s`);
		} catch (err) {
			console.error(`  could not load ${config.defaultModel}: ${err.message}`);
		}
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main();
}
