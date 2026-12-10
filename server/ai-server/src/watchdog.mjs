/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Nexora. All rights reserved.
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
 * Keeps an eye on the engine and acts when its performance is bad: restarts llama.cpp when it crashes, stops
 * answering, stalls or generates too slowly, and stops it while the GPU is too hot. It gives up after a few restarts
 * in an hour, so a model that cannot run well does not restart forever.
 */
export class Watchdog {
	/**
	 * @param {object} options
	 * @param {import('./engine.mjs').Engine} options.engine
	 * @param {import('./monitor.mjs').Monitor} options.monitor
	 * @param {() => import('./config.mjs').ResolvedModel} options.defaultModel  The model to load when none was loaded before.
	 * @param {Partial<WatchdogSettings>} [options.settings]  From nexora.config.json.
	 * @param {string} [options.statePath]  Where changes made in the admin console are saved.
	 * @param {() => Promise<boolean>} [options.engineResponds]
	 */
	constructor({ engine, monitor, defaultModel, settings = {}, statePath, engineResponds }) {
		this.engine = engine;
		this.monitor = monitor;
		this.defaultModel = defaultModel;
		this.statePath = statePath;
		this.engineResponds = engineResponds ?? (() => fetch(`${engine.baseUrl}/health`, { signal: AbortSignal.timeout(5000) }).then(() => true, () => false));
		this.settings = cleanWatchdogSettings({ ...settings, ...this.loadSaved() }, defaultWatchdogSettings);
		/** @type {{ t: number, kind: string, reason: string }[]} */
		this.events = [];
		/** @type {number[]} */
		this.restartTimes = [];
		this.lastActionAt = 0;
		this.missedChecks = 0;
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
		this.missedChecks = 0;
		this.hotChecks = 0;
		this.lastActionAt = Date.now();
		this.monitor.resetPerformance();
	}

	event(kind, reason) {
		this.events.push({ t: Date.now(), kind, reason });
		if (this.events.length > 100) {
			this.events.shift();
		}
		this.engine.append(`[watchdog] ${kind}: ${reason}`);
	}

	state(now = Date.now()) {
		const s = this.settings;
		let status = 'watching';
		if (!s.enabled) {
			status = 'off';
		} else if (this.gaveUp) {
			status = 'gave up';
		} else if (this.engine.held && this.engine.held.by !== 'watchdog') {
			status = 'paused: stopped by an admin';
		} else if (this.engine.held) {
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
		const engine = this.engine;
		this.lastCheckAt = now;
		this.problems = [];
		if (!s.enabled) {
			return undefined;
		}

		// Heat: stop the engine while the GPU is too hot, and start it again once it has cooled down.
		const temps = this.monitor.system.gpus.map(g => g.temperatureC).filter(t => t !== null);
		const hottest = temps.length ? Math.max(...temps) : null;
		if (engine.held?.by === 'watchdog') {
			if (hottest !== null && hottest <= s.resumeGpuTempC && now - this.lastActionAt >= s.cooldownMinutes * 60_000) {
				this.event('start', `GPU cooled down to ${hottest} °C`);
				this.lastActionAt = now;
				this.hotChecks = 0;
				void engine.start(engine.lastModel ?? this.defaultModel()).catch(err => this.event('error', `start failed: ${err.message}`));
				return 'start';
			}
			this.problems.push(`Stopped because the GPU was too hot; starts again at ${s.resumeGpuTempC} °C${hottest !== null ? ` (now ${hottest} °C)` : ''}.`);
			return undefined;
		}
		if (engine.held) {
			return undefined; // An admin stopped it; leave it alone.
		}
		if (s.maxGpuTempC !== null && hottest !== null && hottest >= s.maxGpuTempC) {
			this.hotChecks++;
			this.problems.push(`GPU at ${hottest} °C (limit ${s.maxGpuTempC} °C).`);
			if (this.hotChecks >= 2 && engine.process) {
				this.event('stop', `GPU at ${hottest} °C, at or above ${s.maxGpuTempC} °C`);
				this.lastActionAt = now;
				await engine.halt('watchdog', `GPU too hot (${hottest} °C)`);
				return 'stop';
			}
		} else {
			this.hotChecks = 0;
		}

		if (engine.state === 'loading') {
			this.missedChecks = 0;
			return undefined;
		}

		// What looks wrong right now.
		let reason;
		if (engine.state === 'error' && engine.lastModel) {
			this.problems.push(`llama.cpp stopped: ${engine.error ?? 'unknown error'}`);
			if (s.restartOnCrash) {
				reason = `llama.cpp stopped (${engine.error ?? 'unknown error'})`;
			}
		}
		if (engine.state === 'ready') {
			if (await this.engineResponds()) {
				this.missedChecks = 0;
			} else {
				this.missedChecks++;
				this.problems.push(`llama.cpp did not answer ${this.missedChecks} check(s) in a row.`);
				if (s.unresponsiveChecks > 0 && this.missedChecks >= s.unresponsiveChecks) {
					reason ??= `llama.cpp did not answer ${this.missedChecks} checks in a row`;
				}
			}
			if (s.stallSeconds !== null) {
				const stalled = this.monitor.stalled(s.stallSeconds, now);
				if (stalled.length) {
					this.problems.push(`${stalled.length} response(s) got nothing for over ${s.stallSeconds} s.`);
					reason ??= `${stalled.length} response(s) stalled for over ${s.stallSeconds} s`;
				}
			}
			if (s.minTokensPerSecond !== null) {
				const since = Math.max(now - s.slowWindowMinutes * 60_000, engine.readyAt ?? 0);
				const speeds = this.monitor.requests.filter(r => r.t >= since && r.alone && r.tokensPerSecond !== null).map(r => r.tokensPerSecond).sort((a, b) => a - b);
				if (speeds.length >= s.slowMinRequests) {
					const median = speeds[speeds.length >> 1];
					if (median < s.minTokensPerSecond) {
						this.problems.push(`Generating ${median} tokens/s (minimum ${s.minTokensPerSecond}).`);
						reason ??= `generating ${median} tokens/s over the last ${s.slowWindowMinutes} min, below ${s.minTokensPerSecond}`;
					}
				}
			}
		}
		if (!reason || this.gaveUp) {
			return undefined;
		}
		if (now - this.lastActionAt < s.cooldownMinutes * 60_000) {
			return undefined;
		}
		this.restartTimes = this.restartTimes.filter(t => t > now - 3600_000);
		if (this.restartTimes.length >= s.maxRestartsPerHour) {
			this.gaveUp = true;
			this.event('gave up', `${reason}, but it already restarted ${this.restartTimes.length} times in the last hour. An admin has to look at it.`);
			return undefined;
		}

		this.restartTimes.push(now);
		this.lastActionAt = now;
		this.missedChecks = 0;
		this.event('restart', reason);
		this.monitor.resetPerformance();
		void engine.restart(engine.lastModel ?? this.defaultModel(), `watchdog: ${reason}`)
			.catch(err => this.event('error', `restart failed: ${err.message}`));
		return 'restart';
	}
}
