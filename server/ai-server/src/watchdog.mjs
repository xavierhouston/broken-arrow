/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Arrow. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { existsSync, readFileSync, writeFileSync } from 'node:fs';

/**
 * @typedef {object} WatchdogSettings
 * @property {boolean} enabled
 * @property {number} checkSeconds          How often it checks.
 * @property {boolean} restartOnCrash       Restart llama.cpp when it exits on its own.
 * @property {number} unresponsiveChecks    Restart after this many checks in a row where llama.cpp does not answer. 0: never.
 * @property {number|null} stallSeconds     Restart when a streaming response gets nothing for this long. null: never.
 * @property {number|null} minTokensPerSecond Restart when generation is slower than this. null: never.
 * @property {number} slowWindowMinutes     Speed is judged over this many minutes...
 * @property {number} slowMinRequests       ...and only with at least this many requests that ran alone.
 * @property {number|null} maxGpuTempC      Stop the engine when the GPU reaches this temperature. null: never.
 * @property {number} resumeGpuTempC        Start it again when the GPU has cooled to this.
 * @property {number} cooldownMinutes       Wait at least this long between two actions.
 * @property {number} maxRestartsPerHour    After this many restarts in an hour, stop trying and leave it to an admin.
 */

/** @type {WatchdogSettings} */
export const defaultWatchdogSettings = {
	enabled: true,
	checkSeconds: 15,
	restartOnCrash: true,
	unresponsiveChecks: 3,
	stallSeconds: 300,
	minTokensPerSecond: 2,
	slowWindowMinutes: 10,
	slowMinRequests: 3,
	maxGpuTempC: 90,
	resumeGpuTempC: 75,
	cooldownMinutes: 5,
	maxRestartsPerHour: 3,
};

const numberLimits = {
	checkSeconds: [5, 600, false],
	unresponsiveChecks: [0, 100, false],
	stallSeconds: [30, 7200, true],
	minTokensPerSecond: [0.1, 10_000, true],
	slowWindowMinutes: [1, 60, false],
	slowMinRequests: [1, 1000, false],
	maxGpuTempC: [50, 120, true],
	resumeGpuTempC: [30, 110, false],
	cooldownMinutes: [0, 240, false],
	maxRestartsPerHour: [1, 60, false],
};

/** Checks and cleans settings from the admin console. Throws an Error with a message for the admin. */
export function cleanWatchdogSettings(input, current = defaultWatchdogSettings) {
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw new Error('Send the watchdog settings as a JSON object.');
	}
	const next = { ...current };
	for (const [key, value] of Object.entries(input)) {
		if (key === 'enabled' || key === 'restartOnCrash') {
			if (typeof value !== 'boolean') {
				throw new Error(`${key} is true or false.`);
			}
			next[key] = value;
		} else if (key in numberLimits) {
			const [min, max, nullable] = numberLimits[key];
			if ((value === null || value === '') && nullable) {
				next[key] = null;
				continue;
			}
			const n = Number(value);
			if (value === null || value === '' || !Number.isFinite(n) || n < min || n > max) {
				throw new Error(`${key} must be a number from ${min} to ${max}${nullable ? ', or empty to turn it off' : ''}.`);
			}
			next[key] = key === 'minTokensPerSecond' ? n : Math.round(n);
		} else {
			throw new Error(`Unknown watchdog setting "${key}".`);
		}
	}
	if (next.maxGpuTempC !== null && next.resumeGpuTempC >= next.maxGpuTempC) {
		throw new Error('The resume temperature must be lower than the stop temperature.');
	}
	return next;
}

/**
 * Keeps an eye on the loaded models and acts when one performs badly: restarts its llama.cpp when it crashes, stops
 * answering, stalls or generates too slowly, and stops every model while the GPU is too hot. It gives up after a few
 * restarts in an hour, so a model that cannot run well does not restart forever.
 */
export class Watchdog {
	/**
	 * @param {object} options
	 * @param {import('./pool.mjs').EnginePool} options.pool
	 * @param {import('./monitor.mjs').Monitor} options.monitor
	 * @param {() => import('./config.mjs').ResolvedModel} options.defaultModel  The model to load when none was loaded before.
	 * @param {Partial<WatchdogSettings>} [options.settings]  From nexora.config.json.
	 * @param {string} [options.statePath]  Where changes made in the admin console are saved.
	 * @param {(engine: import('./engine.mjs').Engine) => Promise<boolean>} [options.engineResponds]
	 */
	constructor({ pool, monitor, defaultModel, settings = {}, statePath, engineResponds }) {
		this.pool = pool;
		this.monitor = monitor;
		this.defaultModel = defaultModel;
		this.statePath = statePath;
		this.engineResponds = engineResponds ?? (engine => fetch(`${engine.baseUrl}/health`, { signal: AbortSignal.timeout(5000) }).then(() => true, () => false));
		this.settings = cleanWatchdogSettings({ ...settings, ...this.loadSaved() }, defaultWatchdogSettings);
		/** @type {{ t: number, kind: string, reason: string }[]} */
		this.events = [];
		/** @type {number[]} */
		this.restartTimes = [];
		this.lastActionAt = 0;
		/** Checks in a row each engine did not answer. @type {WeakMap<object, number>} */
		this.missedChecks = new WeakMap();
		this.hotChecks = 0;
		this.gaveUp = false;
		this.busy = false;
		this.lastCheckAt = null;
		/** What is wrong right now, for the admin console. @type {string[]} */
		this.problems = [];
		this.timer = undefined;
	}

	start() {
		this.schedule();
	}

	stop() {
		clearTimeout(this.timer);
		this.timer = undefined;
	}

	schedule() {
		clearTimeout(this.timer);
		this.timer = setTimeout(async () => {
			await this.check().catch(err => this.event('error', `check failed: ${err.message}`));
			this.schedule();
		}, this.settings.checkSeconds * 1000);
		this.timer.unref();
	}

	loadSaved() {
		try {
			return this.statePath && existsSync(this.statePath) ? JSON.parse(readFileSync(this.statePath, 'utf8')).watchdog ?? {} : {};
		} catch {
			return {};
		}
	}

	/** Applies settings from the admin console and saves them, so they survive a restart of the AI server. */
	update(input) {
		this.settings = cleanWatchdogSettings(input, this.settings);
		if (this.statePath) {
			try {
				writeFileSync(this.statePath, `${JSON.stringify({ watchdog: this.settings }, null, '\t')}\n`);
			} catch (err) {
				this.event('warning', `settings apply now but could not be saved: ${err.message}`);
			}
		}
		this.gaveUp = false;
		this.schedule();
		return this.settings;
	}

	/** An admin started or restarted the engine: give the watchdog a fresh start. */
	adminActed() {
		this.gaveUp = false;
		this.missedChecks = new WeakMap();
		this.hotChecks = 0;
		this.lastActionAt = Date.now();
		this.monitor.resetPerformance();
	}

	event(kind, reason) {
		this.events.push({ t: Date.now(), kind, reason });
		if (this.events.length > 100) {
			this.events.shift();
		}
		this.pool.append(`[watchdog] ${kind}: ${reason}`);
	}

	state(now = Date.now()) {
		const s = this.settings;
		let status = 'watching';
		if (!s.enabled) {
			status = 'off';
		} else if (this.gaveUp) {
			status = 'gave up';
		} else if (this.pool.held && this.pool.held.by !== 'watchdog') {
			status = 'paused: stopped by an admin';
		} else if (this.pool.held) {
			status = 'stopped the engine';
		} else if (now - this.lastActionAt < s.cooldownMinutes * 60_000) {
			status = 'cooling down';
		}
		return {
			settings: s,
			status,
			problems: this.problems,
			lastCheckAt: this.lastCheckAt,
			restartsLastHour: this.restartTimes.filter(t => t > now - 3600_000).length,
			events: this.events.slice(-30).reverse(),
		};
	}

	/** One round of checks. Returns what it did, for tests: undefined, 'restart', 'stop' or 'start'. */
	async check(now = Date.now()) {
		if (this.busy) {
			return undefined;
		}
		this.busy = true;
		try {
			return await this.checkOnce(now);
		} finally {
			this.busy = false;
		}
	}

	async checkOnce(now) {
		const s = this.settings;
		const pool = this.pool;
		this.lastCheckAt = now;
		this.problems = [];
		if (!s.enabled) {
			return undefined;
		}

		// Heat: stop every model while the GPU is too hot, and start the last one used again once it has cooled down.
		const temps = this.monitor.system.gpus.map(g => g.temperatureC).filter(t => t !== null);
		const hottest = temps.length ? Math.max(...temps) : null;
		if (pool.held?.by === 'watchdog') {
			if (hottest !== null && hottest <= s.resumeGpuTempC && now - this.lastActionAt >= s.cooldownMinutes * 60_000) {
				this.event('start', `GPU cooled down to ${hottest} °C`);
				this.lastActionAt = now;
				this.hotChecks = 0;
				void pool.start(pool.lastModel ?? this.defaultModel()).catch(err => this.event('error', `start failed: ${err.message}`));
				return 'start';
			}
			this.problems.push(`Stopped because the GPU was too hot; starts again at ${s.resumeGpuTempC} °C${hottest !== null ? ` (now ${hottest} °C)` : ''}.`);
			return undefined;
		}
		if (pool.held) {
			return undefined; // An admin stopped it; leave it alone.
		}
		if (s.maxGpuTempC !== null && hottest !== null && hottest >= s.maxGpuTempC) {
			this.hotChecks++;
			this.problems.push(`GPU at ${hottest} °C (limit ${s.maxGpuTempC} °C).`);
			if (this.hotChecks >= 2 && pool.loaded.length) {
				this.event('stop', `GPU at ${hottest} °C, at or above ${s.maxGpuTempC} °C`);
				this.lastActionAt = now;
				await pool.halt('watchdog', `GPU too hot (${hottest} °C)`);
				return 'stop';
			}
		} else {
			this.hotChecks = 0;
		}

		// Each model on its own: the first one that looks wrong is restarted.
		let found;
		for (const engine of pool.engines.values()) {
			const reason = await this.problem(engine, now);
			found ??= reason && { engine, reason };
		}
		if (!found || this.gaveUp) {
			return undefined;
		}
		if (now - this.lastActionAt < s.cooldownMinutes * 60_000) {
			return undefined;
		}
		const { engine, reason } = found;
		this.restartTimes = this.restartTimes.filter(t => t > now - 3600_000);
		if (this.restartTimes.length >= s.maxRestartsPerHour) {
			this.gaveUp = true;
			this.event('gave up', `${reason}, but it already restarted ${this.restartTimes.length} times in the last hour. An admin has to look at it.`);
			return undefined;
		}

		this.restartTimes.push(now);
		this.lastActionAt = now;
		this.missedChecks.delete(engine);
		this.event('restart', reason);
		this.monitor.resetPerformance();
		void pool.restart(engine.lastModel ?? this.defaultModel(), `watchdog: ${reason}`)
			.catch(err => this.event('error', `restart failed: ${err.message}`));
		return 'restart';
	}

	/** What is wrong with one engine, added to `problems`; the reason to restart it, if any. */
	async problem(engine, now) {
		const s = this.settings;
		const id = engine.modelId ?? engine.lastModel?.id;
		const named = text => this.pool.engines.size > 1 ? `${id}: ${text}` : text;
		if (engine.state === 'loading') {
			this.missedChecks.delete(engine);
			return undefined;
		}
		let reason;
		if (engine.state === 'error' && engine.lastModel) {
			this.problems.push(named(`llama.cpp stopped: ${engine.error ?? 'unknown error'}`));
			if (s.restartOnCrash) {
				reason = named(`llama.cpp stopped (${engine.error ?? 'unknown error'})`);
			}
		}
		if (engine.state !== 'ready') {
			return reason;
		}
		if (await this.engineResponds(engine)) {
			this.missedChecks.delete(engine);
		} else {
			const missed = (this.missedChecks.get(engine) ?? 0) + 1;
			this.missedChecks.set(engine, missed);
			this.problems.push(named(`llama.cpp did not answer ${missed} check(s) in a row.`));
			if (s.unresponsiveChecks > 0 && missed >= s.unresponsiveChecks) {
				reason ??= named(`llama.cpp did not answer ${missed} checks in a row`);
			}
		}
		if (s.stallSeconds !== null) {
			const stalled = this.monitor.stalled(s.stallSeconds, now).filter(r => r.model === id);
			if (stalled.length) {
				this.problems.push(named(`${stalled.length} response(s) got nothing for over ${s.stallSeconds} s.`));
				reason ??= named(`${stalled.length} response(s) stalled for over ${s.stallSeconds} s`);
			}
		}
		if (s.minTokensPerSecond !== null) {
			const since = Math.max(now - s.slowWindowMinutes * 60_000, engine.readyAt ?? 0);
			const speeds = this.monitor.requests.filter(r => r.model === id && r.t >= since && r.alone && r.tokensPerSecond !== null).map(r => r.tokensPerSecond).sort((a, b) => a - b);
			if (speeds.length >= s.slowMinRequests) {
				const median = speeds[speeds.length >> 1];
				if (median < s.minTokensPerSecond) {
					this.problems.push(named(`Generating ${median} tokens/s (minimum ${s.minTokensPerSecond}).`));
					reason ??= named(`generating ${median} tokens/s over the last ${s.slowWindowMinutes} min, below ${s.minTokensPerSecond}`);
				}
			}
		}
		return reason;
	}
}
