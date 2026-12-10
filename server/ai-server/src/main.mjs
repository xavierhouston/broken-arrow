#!/usr/bin/env node
/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Nexora. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { discoverModels, loadConfig, usesExpertOffload, withExpertOffload } from './config.mjs';
import { Engine } from './engine.mjs';
import { Monitor } from './monitor.mjs';
import { findRuntime } from './runtime.mjs';
import { Watchdog } from './watchdog.mjs';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const maxBodyBytes = 64 * 1024 * 1024;

export function createNexoraServer(config, { monitor = new Monitor(), statePath, overridesPath, onShutdown } = {}) {
	const runtime = findRuntime(config.engine, packageRoot);
	const engine = new Engine(config.engine, runtime);
	const apiKey = process.env.NEXORA_API_KEY;
	const watchdog = new Watchdog({
		engine, monitor,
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
			loaded: engine.modelId === model.id && (engine.state === 'ready' || engine.state === 'loading'),
			engine: engine.status,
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
			// Nexora extensions to the OpenAI model object, read by the Nexora IDE.
			nexora: {
				file: model.path,
				size_bytes: model.sizeBytes,
				context_size: s.contextSize ?? null,
				max_output_tokens: s.maxOutputTokens ?? 4096,
				tool_calling: s.toolCalling ?? true,
				expert_offload: usesExpertOffload(s),
				configured: model.configured,
				default: model.id === config.defaultModel,
				loaded: engine.state === 'ready' && engine.modelId === model.id,
			},
		};
	}

	async function proxy(req, res, path) {
		const body = JSON.parse((await readBody(req)) || '{}');
		const model = resolveModel(body.model);
		engine.checkNotHeld();
		await engine.ensureModel(model);
		body.model = model.id;

		const release = engine.acquire();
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
				return send(res, 200, { status: 'ok', engine: engine.status, model: engine.modelId ?? null });
			}
			if (req.method === 'GET' && (path === '/v1/models' || path === '/models')) {
				return send(res, 200, { object: 'list', data: [...models().values()].map(describe) });
			}
			if (req.method === 'GET' && path === '/nexora/status') {
				return send(res, 200, {
					engine: engine.status,
					model: engine.modelId ?? null,
					error: engine.error ?? null,
					stoppedBy: engine.held?.by ?? null,
					stopReason: engine.held?.reason ?? null,
					defaultModel: config.defaultModel,
					runtime: runtime.source,
					modelsDir: config.modelsDir,
				});
			}
			if (req.method === 'GET' && path === '/nexora/logs') {
				const n = Math.min(Number(url.searchParams.get('n')) || 100, 400);
				return send(res, 200, { lines: engine.log.slice(-n) });
			}
			if (req.method === 'GET' && path === '/nexora/metrics') {
				await monitor.live(); // The machine as it is now, not as of the last 10 s sample.
				return send(res, 200, metrics());
			}
			// Loading a model is an explicit request to run it, so it also clears a stop.
			if (req.method === 'POST' && (path === '/nexora/load' || path === '/nexora/start')) {
				const body = JSON.parse((await readBody(req)) || '{}');
				const model = body.model ? resolveModel(body.model) : engine.lastModel ?? resolveModel(config.defaultModel);
				watchdog.adminActed();
				if (path === '/nexora/load') {
					await engine.start(model);
					return send(res, 200, describe(model));
				}
				// Loading can take minutes: answer now; the admin console follows progress in /nexora/metrics.
				engine.start(model).catch(() => { }); // The error shows in the engine state and logs.
				return send(res, 202, metrics());
			}
			if (req.method === 'POST' && path === '/nexora/stop') {
				const body = JSON.parse((await readBody(req)) || '{}');
				await engine.halt('admin', typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 200) : 'stopped from the admin console');
				return send(res, 200, metrics());
			}
			if (req.method === 'POST' && path === '/nexora/restart') {
				const body = JSON.parse((await readBody(req)) || '{}');
				const model = body.model ? resolveModel(body.model) : engine.lastModel ?? resolveModel(config.defaultModel);
				watchdog.adminActed();
				engine.restart(model, 'requested by an admin').catch(() => { }); // Errors show in the engine state and logs.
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
				const current = resolveModel(body.model ?? engine.modelId);
				if (usesExpertOffload(current.settings) === body.enabled) {
					return send(res, 200, offloadState(current));
				}
				expertOffload[current.id] = body.enabled;
				writeOverrides(overridesPath, { expertOffload });
				const model = resolveModel(current.id);
				const wasLoaded = offloadState(model).loaded;
				if (engine.lastModel?.id === model.id) {
					engine.lastModel = model; // A later start or watchdog restart must not bring back the old settings.
				}
				if (wasLoaded) {
					// The new split only takes effect when llama.cpp loads the model again.
					watchdog.adminActed();
					engine.restart(model, `expert offload turned ${body.enabled ? 'on' : 'off'}`).catch(() => { });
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
			if (req.method === 'POST' && path === '/nexora/unload') {
				await engine.stop();
				return send(res, 200, { engine: engine.state });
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
			engine: {
				state: engine.status,
				model: engine.modelId ?? null,
				error: engine.error ?? null,
				stopped: engine.held ?? null,
				readyAt: engine.readyAt ?? null,
				loadSeconds: engine.loadMs === undefined ? null : Math.round(engine.loadMs / 100) / 10,
				restarts: engine.restarts,
				activeRequests: engine.active,
				runtime: runtime.source,
				defaultModel: config.defaultModel,
			},
			system: monitor.system,
			performance: monitor.performance(15),
			history: monitor.history,
			watchdog: watchdog.state(),
		};
	}

	return { server, engine, runtime, resolveModel, monitor, watchdog };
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
		console.log('Nexora AI server shutting down');
		server.close();
		await engine.stop();
		process.exit(0);
	};
	const overridesPath = process.env.NEXORA_OVERRIDES_FILE || resolve(packageRoot, 'nexora.overrides.json');
	const { server, engine, runtime, resolveModel, monitor, watchdog } = createNexoraServer(config, { statePath, overridesPath, onShutdown: shutdown });
	monitor.start();
	watchdog.start();

	process.on('SIGINT', shutdown);
	process.on('SIGTERM', shutdown);

	server.listen(config.port, config.host, () => {
		console.log(`Nexora AI server listening on http://${config.host}:${config.port}`);
		console.log(`  runtime: ${runtime.source}`);
		console.log(`  models:  ${config.modelsDir}`);
		console.log(`  default: ${config.defaultModel}`);
	});

	if (!process.argv.includes('--no-preload') && config.defaultModel) {
		const started = Date.now();
		try {
			await engine.ensureModel(resolveModel(config.defaultModel));
			console.log(`  ${config.defaultModel} loaded in ${((Date.now() - started) / 1000).toFixed(1)}s`);
		} catch (err) {
			console.error(`  could not load ${config.defaultModel}: ${err.message}`);
		}
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main();
}
