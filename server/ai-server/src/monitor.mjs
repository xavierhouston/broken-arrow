/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Nexora. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFile } from 'node:child_process';
import { cpus, freemem, totalmem } from 'node:os';

const historyLength = 360; // One hour of samples, at the default 10 s interval.
const requestMemory = 60 * 60_000; // Finished requests are kept for an hour.

/**
 * @typedef {object} GpuReading
 * @property {number} index
 * @property {string} name
 * @property {number|null} utilization  Percent.
 * @property {number|null} memoryUsedMb
 * @property {number|null} memoryTotalMb
 * @property {number|null} temperatureC
 * @property {number|null} powerW
 */

/**
 * @typedef {object} RequestSample
 * @property {number} t              When it finished.
 * @property {string} path
 * @property {string} model
 * @property {number} status
 * @property {number} durationMs
 * @property {number|null} promptTokens
 * @property {number|null} outputTokens
 * @property {number|null} tokensPerSecond   Generation speed, from llama.cpp's timings.
 * @property {number|null} promptPerSecond   Prompt reading speed.
 * @property {boolean} alone          No other request ran on the engine at the same time.
 */

/** Reads the GPUs with nvidia-smi. Resolves undefined when there is no NVIDIA driver. */
export function readNvidiaGpus(command = 'nvidia-smi') {
	const fields = 'index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw';
	return new Promise(resolve => {
		execFile(command, [`--query-gpu=${fields}`, '--format=csv,noheader,nounits'], { timeout: 5000, windowsHide: true }, (err, stdout) => {
			if (err) {
				resolve({ error: err.code === 'ENOENT' ? 'nvidia-smi was not found' : err.message.split('\n')[0] });
				return;
			}
			resolve({ gpus: parseNvidiaSmi(stdout) });
		});
	});
}

/** @returns {GpuReading[]} */
export function parseNvidiaSmi(text) {
	const num = value => {
		const n = Number(value);
		return value === undefined || value.trim() === '' || Number.isNaN(n) ? null : n;
	};
	return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
		const [index, name, utilization, memoryUsedMb, memoryTotalMb, temperatureC, powerW] = line.split(',').map(s => s.trim());
		return {
			index: Number(index), name,
			utilization: num(utilization), memoryUsedMb: num(memoryUsedMb), memoryTotalMb: num(memoryTotalMb),
			temperatureC: num(temperatureC), powerW: num(powerW),
		};
	});
}

function cpuTimes() {
	let idle = 0, total = 0;
	for (const cpu of cpus()) {
		for (const [kind, ms] of Object.entries(cpu.times)) {
			total += ms;
			if (kind === 'idle') {
				idle += ms;
			}
		}
	}
	return { idle, total };
}

function median(values) {
	if (!values.length) {
		return null;
	}
	const sorted = [...values].sort((a, b) => a - b);
	const mid = sorted.length >> 1;
	return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const round1 = n => n === null || n === undefined ? null : Math.round(n * 10) / 10;

/**
 * Watches the machine (CPU, RAM, GPU) and the model requests going through the AI server, and keeps an hour of
 * history for the admin console.
 */
export class Monitor {
	/**
	 * @param {{ intervalMs?: number, readGpus?: () => Promise<{gpus?: GpuReading[], error?: string}> }} [options]
	 */
	constructor(options = {}) {
		this.intervalMs = options.intervalMs ?? 10_000;
		this.readGpus = options.readGpus ?? (() => readNvidiaGpus());
		/** @type {RequestSample[]} */
		this.requests = [];
		/** @type {Map<number, {start: number, lastDataAt: number, path: string, model: string, streaming: boolean, alone: boolean}>} */
		this.active = new Map();
		this.nextId = 1;
		this.history = [];
		this.system = { cpuPercent: null, cpuCount: cpus().length, memTotalBytes: totalmem(), memUsedBytes: totalmem() - freemem(), gpus: [], gpuError: null };
		this.lastCpu = cpuTimes();
		this.liveCpu = { ...this.lastCpu, at: Date.now() };
		this.liveAt = 0;
		this.livePending = undefined;
		this.gpuMissing = false;
		this.timer = undefined;
	}

	/**
	 * Fresh readings of the machine for someone watching (the admin console polls every few seconds), at most one
	 * per `maxAgeMs`, however many ask at once. CPU use is measured since the previous live reading, on its own
	 * baseline, so the history's 10 s samples are not shortened. Costs nothing while nobody asks.
	 */
	live(maxAgeMs = 1500, now = Date.now()) {
		if (now - this.liveAt < maxAgeMs) {
			return Promise.resolve(this.system);
		}
		this.livePending ??= (async () => {
			try {
				const times = cpuTimes();
				const total = times.total - this.liveCpu.total;
				const idle = times.idle - this.liveCpu.idle;
				// Too short a gap measures noise: keep the last value then.
				if (total > 0 && Date.now() - this.liveCpu.at >= 500) {
					this.system.cpuPercent = round1(100 * (1 - idle / total));
					this.liveCpu = { ...times, at: Date.now() };
				}
				this.system.memTotalBytes = totalmem();
				this.system.memUsedBytes = totalmem() - freemem();
				if (!this.gpuMissing) {
					const reading = await this.readGpus();
					this.system.gpus = reading.gpus ?? [];
					this.system.gpuError = reading.error ?? null;
					this.gpuMissing = reading.error === 'nvidia-smi was not found';
				}
				this.liveAt = Date.now();
				return this.system;
			} finally {
				this.livePending = undefined;
			}
		})();
		return this.livePending;
	}

	start() {
		if (!this.timer) {
			void this.sample();
			this.timer = setInterval(() => void this.sample(), this.intervalMs);
			this.timer.unref();
		}
	}

	stop() {
		clearInterval(this.timer);
		this.timer = undefined;
	}

	async sample(now = Date.now()) {
		const times = cpuTimes();
		const total = times.total - this.lastCpu.total;
		const idle = times.idle - this.lastCpu.idle;
		this.lastCpu = times;
		this.system.cpuPercent = total > 0 ? round1(100 * (1 - idle / total)) : this.system.cpuPercent;
		this.system.memTotalBytes = totalmem();
		this.system.memUsedBytes = totalmem() - freemem();

		if (!this.gpuMissing) {
			const reading = await this.readGpus();
			this.system.gpus = reading.gpus ?? [];
			this.system.gpuError = reading.error ?? null;
			// Without a driver it will not appear later: stop spawning nvidia-smi every few seconds.
			this.gpuMissing = reading.error === 'nvidia-smi was not found';
		}

		const since = now - this.intervalMs;
		const recent = this.requests.filter(r => r.t > since && r.tokensPerSecond !== null);
		const gpu = this.system.gpus[0];
		this.history.push({
			t: now,
			cpu: this.system.cpuPercent,
			mem: round1(100 * this.system.memUsedBytes / this.system.memTotalBytes),
			gpu: gpu?.utilization ?? null,
			vram: gpu?.memoryTotalMb ? round1(100 * gpu.memoryUsedMb / gpu.memoryTotalMb) : null,
			temp: gpu?.temperatureC ?? null,
			tps: round1(median(recent.map(r => r.tokensPerSecond))),
			active: this.active.size,
		});
		if (this.history.length > historyLength) {
			this.history.splice(0, this.history.length - historyLength);
		}
		return this.history.at(-1);
	}

	/**
	 * Starts tracking one model request. Call `data(chunk)` for every piece of the response and `end(status)` once.
	 */
	track(path, model, streaming) {
		const id = this.nextId++;
		const now = Date.now();
		const entry = { start: now, lastDataAt: now, path, model, streaming, alone: this.active.size === 0 };
		for (const other of this.active.values()) {
			other.alone = false;
		}
		this.active.set(id, entry);
		const timings = timingsReader(streaming);
		let ended = false;
		return {
			data: chunk => {
				entry.lastDataAt = Date.now();
				timings.write(chunk);
			},
			end: status => {
				if (ended) {
					return;
				}
				ended = true;
				this.active.delete(id);
				const t = timings.result();
				this.record({
					t: Date.now(), path, model, status,
					durationMs: Date.now() - entry.start,
					promptTokens: t?.prompt_n ?? null,
					outputTokens: t?.predicted_n ?? null,
					tokensPerSecond: t && t.predicted_n >= 8 ? round1(t.predicted_per_second) : null,
					promptPerSecond: t && t.prompt_n >= 8 ? round1(t.prompt_per_second) : null,
					alone: entry.alone,
				});
			},
		};
	}

	record(sample) {
		this.requests.push(sample);
		const cutoff = sample.t - requestMemory;
		while (this.requests.length && this.requests[0].t < cutoff) {
			this.requests.shift();
		}
	}

	/** Forgets speed measurements, e.g. after the engine restarts, so old ones do not judge the new process. */
	resetPerformance() {
		this.requests = [];
	}

	/** Streaming requests that have received nothing for `seconds`. */
	stalled(seconds, now = Date.now()) {
		return [...this.active.values()].filter(r => r.streaming && now - r.lastDataAt > seconds * 1000);
	}

	/** Request counts and speeds over the last `minutes`. */
	performance(minutes = 15, now = Date.now()) {
		const recent = this.requests.filter(r => r.t >= now - minutes * 60_000);
		const speeds = recent.filter(r => r.tokensPerSecond !== null);
		return {
			windowMinutes: minutes,
			requests: recent.length,
			errors: recent.filter(r => r.status >= 400).length,
			promptTokens: recent.reduce((sum, r) => sum + (r.promptTokens ?? 0), 0),
			outputTokens: recent.reduce((sum, r) => sum + (r.outputTokens ?? 0), 0),
			tokensPerSecond: round1(median(speeds.map(r => r.tokensPerSecond))),
			tokensPerSecondAlone: round1(median(speeds.filter(r => r.alone).map(r => r.tokensPerSecond))),
			promptPerSecond: round1(median(recent.filter(r => r.promptPerSecond !== null).map(r => r.promptPerSecond))),
			medianDurationMs: median(recent.map(r => r.durationMs)),
			active: this.active.size,
			lastRequestAt: this.requests.at(-1)?.t ?? null,
		};
	}
}

/** Picks llama.cpp's `timings` object out of a response, streamed (SSE) or not. */
export function timingsReader(streaming) {
	const decoder = new TextDecoder();
	let buffer = '';
	let found;
	let tooBig = false;
	const read = text => {
		if (!text.includes('"timings"')) {
			return;
		}
		try {
			found = JSON.parse(text).timings ?? found;
		} catch {
			// Not JSON: nothing to read.
		}
	};
	return {
		write(chunk) {
			const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
			if (!streaming) {
				if (!tooBig) {
					buffer += text;
					tooBig = buffer.length > 8 * 1024 * 1024;
				}
				return;
			}
			buffer += text;
			let newline;
			while ((newline = buffer.indexOf('\n')) !== -1) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (line.startsWith('data:')) {
					read(line.slice(5).trim());
				}
			}
		},
		result() {
			if (buffer && !tooBig) {
				read(streaming ? buffer.trim().replace(/^data:/, '').trim() : buffer);
			}
			return found;
		},
	};
}
