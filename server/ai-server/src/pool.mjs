/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Arrow. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { totalmem } from 'node:os';
import { Engine } from './engine.mjs';

const logLimit = 400;
const gb = 1024 ** 3;

/**
 * Runs each model in its own llama-server process, so users on different models do not take turns reloading them.
 * A model is loaded when it is first asked for, never all at once. Before loading one, the pool checks that it fits
 * next to the models already loaded (within `engine.maxLoadedModels` and the memory budget). If it does not, the pool
 * unloads the least recently used model that has no request running, and waits for one to finish when every loaded
 * model is busy. When llama.cpp cannot load a model next to the others anyway (for example the GPU is out of VRAM),
 * the pool unloads the others and tries once more, alone.
 */
export class EnginePool {
	/**
	 * @param {object} engineConfig the `engine` section of the config
	 * @param {import('./runtime.mjs').Runtime} runtime
	 * @param {object} [options]
	 * @param {number[]} [options.reservedPorts]  Ports llama-server must not use, such as the AI server's own.
	 * @param {() => number} [options.memoryBytes]  Memory the models may use in all; by default VRAM + RAM - `engine.reserveGb`.
	 * @param {(engineConfig: object, name: string, log: string[]) => Engine} [options.createEngine]  For tests.
	 */
	constructor(engineConfig, runtime, { reservedPorts = [], memoryBytes, createEngine } = {}) {
		this.config = engineConfig;
		this.runtime = runtime;
		this.reservedPorts = new Set(reservedPorts);
		this.memoryBytes = memoryBytes ?? (() => totalmem() - (engineConfig.reserveGb ?? 4) * gb);
		this.createEngine = createEngine ?? ((config, name, log) => new Engine(config, runtime, { log, name }));
		/** One engine per model that is loaded, loading, or crashed and waiting for the watchdog. @type {Map<string, Engine>} */
		this.engines = new Map();
		/** @type {string[]} */
		this.log = [];
		/** Loads run one at a time: each decides what to unload from what the others left. */
		this.queue = Promise.resolve();
		/** @type {(() => void)[]} */
		this.idleWaiters = [];
		/** The last model asked for, so a start or restart brings back the same one. */
		this.lastModel = undefined;
		/** Why the last load failed, while no engine shows it. */
		this.lastError = undefined;
		this.restarts = 0;
		/** Set while an admin or the watchdog has stopped every engine. @type {{ by: string, reason: string, at: number } | undefined} */
		this.held = undefined;
	}

	// --- State, over every engine ---------------------------------------------------------------

	/** Engines with a llama-server process, or starting one. */
	get loaded() {
		return [...this.engines.values()].filter(e => e.process || e.state === 'loading');
	}

	/** ready when any model is ready: users of that model are served while another loads. */
	get state() {
		const states = new Set([...this.engines.values()].map(e => e.state));
		return ['ready', 'loading', 'error'].find(s => states.has(s)) ?? (this.lastError ? 'error' : 'idle');
	}

	/** idle, loading, ready or error; stopped while held. */
	get status() {
		return this.held ? 'stopped' : this.state;
	}

	/** The ready model used last. */
	get modelId() {
		return this.byLastUse().find(e => e.state === 'ready')?.modelId;
	}

	/** Every ready model, the one used last first. */
	get readyModels() {
		return this.byLastUse().filter(e => e.state === 'ready').map(e => e.modelId);
	}

	get error() {
		return [...this.engines.values()].find(e => e.state === 'error')?.error ?? this.lastError;
	}

	get active() {
		return [...this.engines.values()].reduce((sum, e) => sum + e.active, 0);
	}

	/** When the engine that has been up the longest became ready. */
	get readyAt() {
		const times = [...this.engines.values()].map(e => e.readyAt).filter(t => t !== undefined);
		return times.length ? Math.min(...times) : undefined;
	}

	/** How long the last load took. */
	get loadMs() {
		return [...this.engines.values()].sort((a, b) => (b.readyAt ?? 0) - (a.readyAt ?? 0))[0]?.loadMs;
	}

	isReady(id) {
		const engine = this.engines.get(id);
		return engine?.state === 'ready' && !!engine.process;
	}

	isLoaded(id) {
		const engine = this.engines.get(id);
		return !!engine && (engine.state === 'ready' || engine.state === 'loading');
	}

	byLastUse() {
		return [...this.engines.values()].sort((a, b) => b.lastUsedAt - a.lastUsedAt);
	}

	/** Refuses work while the engines are stopped. */
	checkNotHeld() {
		if (this.held) {
			const err = new Error(`The AI server is stopped (${this.held.by}: ${this.held.reason}). An administrator can start it from the admin console.`);
			err.status = 503;
			throw err;
		}
	}

	// --- Memory ---------------------------------------------------------------------------------

	/** What a model is expected to take in VRAM and RAM together: its file plus room for the context, or `memoryGb`. */
	static estimate(model) {
		return model.settings.memoryGb ? model.settings.memoryGb * gb : Math.round((model.sizeBytes ?? 0) * 1.2);
	}

	/** Whether `model` fits next to `others` within the model count and the memory budget. */
	fits(model, others) {
		const max = this.config.maxLoadedModels;
		if (max && others.length + 1 > max) {
			return false;
		}
		const used = others.reduce((sum, e) => sum + EnginePool.estimate(e.lastModel), 0);
		return used + EnginePool.estimate(model) <= this.memoryBytes();
	}

	// --- Requests -------------------------------------------------------------------------------

	/**
	 * Loads `model` if it is not loaded, and marks a request as running on it, so the pool does not unload it.
	 * Call `release()` when the request is done.
	 * @returns {Promise<{ engine: Engine, release: () => void }>}
	 */
	async acquire(model) {
		this.checkNotHeld();
		this.lastModel = model;
		const engine = this.engines.get(model.id);
		if (engine && this.isReady(model.id)) {
			return this.take(engine);
		}
		// Taken inside the queue, so the next load in it cannot unload the model before the request starts.
		return this.serial(async () => this.take(await this.load(model)));
	}

	take(engine) {
		engine.lastUsedAt = Date.now();
		const release = engine.acquire();
		let released = false;
		return {
			engine,
			release: () => {
				if (!released) {
					released = true;
					release();
					engine.lastUsedAt = Date.now();
					this.wakeIdleWaiters();
				}
			},
		};
	}

	/** Loads `model` without running a request on it, e.g. at startup or from the admin console. */
	ensureModel(model) {
		this.checkNotHeld();
		this.lastModel = model;
		return this.serial(() => this.load(model));
	}

	serial(task) {
		const run = this.queue.then(task);
		this.queue = run.catch(() => { });
		return run;
	}

	/** Runs in the queue. */
	async load(model) {
		this.checkNotHeld(); // A request queued before a stop must not bring the model back.
		let engine = this.engines.get(model.id);
		if (engine && this.isReady(model.id)) {
			return engine;
		}
		await this.makeRoom(model, engine, false);
		engine = this.engines.get(model.id) ?? this.addEngine(model);
		try {
			await engine.ensureModel(model);
		} catch (err) {
			if (this.held || !this.loaded.some(e => e !== engine)) {
				this.drop(engine, err);
				throw err;
			}
			this.append(`[nexora] ${model.id} did not load next to ${this.loaded.filter(e => e !== engine).map(e => e.modelId).join(', ')}; unloading them and trying again`);
			try {
				await this.makeRoom(model, engine, true);
				await engine.ensureModel(model);
			} catch (again) {
				this.drop(engine, again);
				throw again;
			}
		}
		this.lastError = undefined;
		return engine;
	}

	addEngine(model) {
		const used = new Set([...this.engines.values()].map(e => e.config.port));
		let port = this.config.port;
		while (used.has(port) || this.reservedPorts.has(port)) {
			port--; // Down from engine.port: the ports above it belong to the API server, AI server and supervisor.
		}
		const engine = this.createEngine({ ...this.config, port }, model.id, this.log);
		this.engines.set(model.id, engine);
		return engine;
	}

	/** Forgets an engine whose model failed to load: the next request for the model tries again from scratch. */
	drop(engine, err) {
		void engine.stop();
		for (const [id, e] of this.engines) {
			if (e === engine) {
				this.engines.delete(id);
			}
		}
		this.lastError = err.message;
	}

	/**
	 * Unloads the least recently used idle models until `model` fits, or every other model when `all` is set. While
	 * every other model has requests running, waits for one to finish.
	 */
	async makeRoom(model, engine, all) {
		for (;;) {
			this.checkNotHeld();
			const others = this.loaded.filter(e => e !== engine);
			if (!others.length || (!all && this.fits(model, others))) {
				return;
			}
			// A model that is loading or restarting is not unloaded: it was asked for a moment ago.
			const idle = others.filter(e => e.active === 0 && e.state !== 'loading').sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
			if (idle) {
				this.append(`[nexora] unloading ${idle.modelId} to make room for ${model.id}`);
				await this.unload(idle.modelId);
				continue;
			}
			this.append(`[nexora] ${model.id} waits for a request on ${others.map(e => e.modelId).join(', ')} to finish`);
			await this.waitForIdle();
		}
	}

	/** Resolves when a request finishes, or after a second, in case an engine stopped without one finishing. */
	waitForIdle() {
		return new Promise(resolve => {
			const timer = setTimeout(resolve, 1000);
			this.idleWaiters.push(() => {
				clearTimeout(timer);
				resolve();
			});
		});
	}

	wakeIdleWaiters() {
		this.idleWaiters.splice(0).forEach(wake => wake());
	}

	// --- Control --------------------------------------------------------------------------------

	/** Clears a stop and loads `model`. */
	start(model) {
		this.held = undefined;
		return this.ensureModel(model);
	}

	/** Stops every engine and keeps them stopped until start() or restart(). Running requests are cut off. */
	async halt(by, reason) {
		this.held = { by, reason, at: Date.now() };
		this.append(`[nexora] stopped by ${by}: ${reason}`);
		await this.stop();
	}

	/** Stops llama.cpp for `model`, cutting off its running requests, and loads it again. */
	async restart(model, why = 'restart') {
		this.held = undefined;
		this.restarts++;
		this.lastModel = model;
		const engine = this.engines.get(model.id);
		if (!engine) {
			this.append(`[nexora] loading ${model.id}: ${why}`);
			return this.ensureModel(model);
		}
		// Not through the queue: a load waiting there for this engine's requests to finish would wait forever if it hung.
		return engine.restart(model, why);
	}

	/** Restarts every loaded model, or loads `fallback` when none is. */
	async restartAll(fallback, why = 'restart') {
		const loaded = this.loaded;
		if (!loaded.length) {
			return this.restart(fallback, why);
		}
		await Promise.all(loaded.map(e => this.restart(e.lastModel, why)));
	}

	/** Unloads one model. */
	async unload(id) {
		const engine = this.engines.get(id);
		if (!engine) {
			return;
		}
		this.engines.delete(id);
		await engine.stop();
	}

	/** Unloads every model. */
	async stop() {
		const engines = [...this.engines.values()];
		this.engines.clear();
		await Promise.all(engines.map(e => e.stop()));
	}

	/** For the admin console: each engine, the one used last first. */
	describe() {
		return this.byLastUse().map(e => ({
			model: e.modelId ?? e.lastModel?.id ?? null,
			state: e.state,
			port: e.config.port,
			error: e.error ?? null,
			readyAt: e.readyAt ?? null,
			loadSeconds: e.loadMs === undefined ? null : Math.round(e.loadMs / 100) / 10,
			activeRequests: e.active,
			lastUsedAt: e.lastUsedAt || null,
			memoryBytes: e.lastModel ? EnginePool.estimate(e.lastModel) : null,
		}));
	}

	append(line) {
		this.log.push(line);
		if (this.log.length > logLimit) {
			this.log.splice(0, this.log.length - logLimit);
		}
		if (process.env.NEXORA_VERBOSE) {
			console.log(line);
		}
	}
}
