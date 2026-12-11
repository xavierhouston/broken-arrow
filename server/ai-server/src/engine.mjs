/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Arrow. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'node:child_process';
import { delimiter } from 'node:path';

const logLimit = 400;

/**
 * Owns one llama-server process, which runs one model at a time. The pool (pool.mjs) keeps one engine per loaded
 * model. Switching an engine to another model waits for in-flight requests on the current model to finish.
 */
export class Engine {
	/**
	 * @param {object} engineConfig the `engine` section of the config; `port` is this engine's llama-server port
	 * @param {import('./runtime.mjs').Runtime} runtime
	 * @param {{ log?: string[], name?: string }} [options] a log shared with other engines, and the name its lines carry there
	 */
	constructor(engineConfig, runtime, { log = [], name } = {}) {
		this.config = engineConfig;
		this.runtime = runtime;
		this.name = name;
		/** @type {'idle'|'loading'|'ready'|'error'} */
		this.state = 'idle';
		/** @type {string|undefined} */
		this.modelId = undefined;
		/** @type {string|undefined} */
		this.error = undefined;
		/** @type {string[]} */
		this.log = log;
		this.process = undefined;
		this.active = 0;
		this.idleWaiters = [];
		this.queue = Promise.resolve();
		/** When the engine became ready, for uptime. */
		this.readyAt = undefined;
		/** How long the last load took. */
		this.loadMs = undefined;
		/** The last model asked for, so a restart brings back the same one. */
		this.lastModel = undefined;
		this.restarts = 0;
		/** When a request last started or finished on this engine, so the pool unloads the least recently used. */
		this.lastUsedAt = 0;
		/**
		 * Set while an admin or the watchdog has stopped the engine: model requests are refused, instead of loading
		 * the model again, until it is started.
		 * @type {{ by: string, reason: string, at: number } | undefined}
		 */
		this.held = undefined;
	}

	/** idle, loading, ready or error; stopped while held. */
	get status() {
		return this.held ? 'stopped' : this.state;
	}

	/** Refuses work while the engine is stopped. */
	checkNotHeld() {
		if (this.held) {
			const err = new Error(`The AI server is stopped (${this.held.by}: ${this.held.reason}). An administrator can start it from the admin console.`);
			err.status = 503;
			throw err;
		}
	}

	/** Clears a stop and loads `model`. */
	start(model) {
		this.held = undefined;
		return this.ensureModel(model);
	}

	/** Stops the engine and keeps it stopped until start() or restart(). Running requests are cut off. */
	async halt(by, reason) {
		this.held = { by, reason, at: Date.now() };
		this.append(`[nexora] stopped by ${by}: ${reason}`);
		await this.stop();
	}

	/** Stops llama.cpp, cutting off running requests, and loads the model again. */
	async restart(model, why = 'restart') {
		this.held = undefined;
		this.restarts++;
		this.append(`[nexora] restarting: ${why}`);
		const stopping = this.stop();
		this.state = 'loading'; // Not "ready" while the old process stops.
		await stopping;
		return this.ensureModel(model);
	}

	get baseUrl() {
		return `http://127.0.0.1:${this.config.port}`;
	}

	/** Makes `model` the loaded model. Concurrent calls are serialized. */
	ensureModel(model) {
		const run = this.queue.then(() => this.load(model));
		this.queue = run.catch(() => { });
		return run;
	}

	/** Marks a request as running on the current model, so a model switch waits for it. */
	acquire() {
		this.active++;
		let released = false;
		return () => {
			if (released) {
				return;
			}
			released = true;
			this.active--;
			if (this.active === 0) {
				this.idleWaiters.splice(0).forEach(resolve => resolve());
			}
		};
	}

	async load(model) {
		this.checkNotHeld(); // A request queued before a stop must not bring the model back.
		if (this.state === 'ready' && this.modelId === model.id && this.process) {
			return;
		}
		if (this.active > 0) {
			await new Promise(resolve => this.idleWaiters.push(resolve));
		}
		await this.stop();

		this.state = 'loading';
		this.modelId = model.id;
		this.lastModel = model;
		this.readyAt = undefined;
		const loadStarted = Date.now();
		this.error = undefined;
		this.append(`[nexora] loading ${model.id} from ${model.path} using ${this.runtime.source}`);

		const args = buildArgs(model, this.config);
		this.append(`[nexora] ${this.runtime.serverPath} ${args.join(' ')}`);

		const env = { ...process.env };
		const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path') ?? 'PATH';
		env[pathKey] = [...this.runtime.libraryDirs, env[pathKey]].filter(Boolean).join(delimiter);
		if (process.platform !== 'win32') {
			env.LD_LIBRARY_PATH = [...this.runtime.libraryDirs, env.LD_LIBRARY_PATH].filter(Boolean).join(delimiter);
		}

		const child = spawn(this.runtime.serverPath, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
		this.process = child;
		child.stdout.setEncoding('utf8').on('data', chunk => this.appendChunk(chunk));
		child.stderr.setEncoding('utf8').on('data', chunk => this.appendChunk(chunk));

		const exited = new Promise(resolve => {
			child.once('error', err => resolve(`could not start llama-server: ${err.message}`));
			child.once('exit', code => resolve(`llama-server exited with code ${code}`));
		});
		exited.then(reason => {
			if (this.process === child) {
				this.process = undefined;
				this.state = 'error';
				this.error = reason;
				this.append(`[nexora] ${reason}`);
			}
		});

		try {
			await Promise.race([
				this.waitHealthy(),
				exited.then(reason => { throw new Error(`${reason}\n${this.tail(15)}`); }),
			]);
			this.state = 'ready';
			this.readyAt = Date.now();
			this.loadMs = this.readyAt - loadStarted;
			this.append(`[nexora] ${model.id} is ready`);
		} catch (err) {
			this.state = 'error';
			this.error = err.message;
			await this.stop();
			this.state = 'error';
			throw err;
		}
	}

	async waitHealthy() {
		const deadline = Date.now() + this.config.startupTimeoutSeconds * 1000;
		while (Date.now() < deadline) {
			try {
				const res = await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(2000) });
				if (res.ok) {
					return;
				}
			} catch {
				// Not listening yet.
			}
			await new Promise(resolve => setTimeout(resolve, 1000));
		}
		throw new Error(`model did not become ready within ${this.config.startupTimeoutSeconds}s`);
	}

	async stop() {
		const child = this.process;
		if (!child) {
			return;
		}
		this.process = undefined;
		const exited = new Promise(resolve => child.once('exit', () => resolve(true)));
		const timeout = ms => new Promise(resolve => setTimeout(() => resolve(false), ms));
		child.kill();
		if (!await Promise.race([exited, timeout(10_000)])) {
			// A hung llama-server can ignore SIGTERM and keep holding the port and the GPU.
			this.append('[nexora] llama-server did not stop; killing it');
			child.kill('SIGKILL');
			await Promise.race([exited, timeout(5_000)]);
		}
		this.state = 'idle';
		this.modelId = undefined;
		this.readyAt = undefined;
	}

	appendChunk(chunk) {
		for (const line of chunk.split(/\r?\n/)) {
			if (line && !line.includes('unused tensor')) {
				this.append(line);
			}
		}
	}

	append(line) {
		if (this.name) {
			line = `[${this.name}] ${line}`;
		}
		this.log.push(line);
		if (this.log.length > logLimit) {
			this.log.splice(0, this.log.length - logLimit);
		}
		if (process.env.NEXORA_VERBOSE) {
			console.log(line);
		}
	}

	tail(n) {
		return this.log.slice(-n).join('\n');
	}
}

/** @param {import('./config.mjs').ResolvedModel} model */
export function buildArgs(model, engineConfig) {
	const s = model.settings;
	const args = [
		'-m', model.path,
		'--alias', model.id,
		'--host', '127.0.0.1',
		'--port', String(engineConfig.port),
		'--no-mmproj',
		'--jinja',
		'-fa', 'auto',
	];
	if (s.contextSize) {
		args.push('-c', String(s.contextSize));
	}
	if (s.gpuLayers !== undefined && s.gpuLayers !== 'auto') {
		args.push('-ngl', String(s.gpuLayers));
	}
	if (s.cpuMoe) {
		args.push('--cpu-moe');
	} else if (s.nCpuMoe) {
		args.push('--n-cpu-moe', String(s.nCpuMoe));
	}
	if (engineConfig.threads) {
		args.push('-t', String(engineConfig.threads));
	}
	args.push(...(s.extraArgs ?? []));
	return args;
}
