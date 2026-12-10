/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Nexora. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Engine } from '../src/engine.mjs';
import { Monitor, parseNvidiaSmi, timingsReader } from '../src/monitor.mjs';
import { cleanWatchdogSettings, defaultWatchdogSettings, Watchdog } from '../src/watchdog.mjs';

const model = { id: 'm', path: 'm.gguf', settings: {} };
const minute = 60_000;

/** An engine that records what the watchdog asks of it. */
function fakeEngine(overrides = {}) {
	const calls = [];
	const engine = {
		state: 'ready', held: undefined, lastModel: model, process: {}, error: undefined, readyAt: 0, baseUrl: 'http://127.0.0.1:1',
		append: () => { },
		restart: async (m, why) => { calls.push(['restart', why]); },
		halt: async (by, reason) => { calls.push(['halt', reason]); engine.held = { by, reason, at: Date.now() }; },
		start: async () => { calls.push(['start']); engine.held = undefined; },
		...overrides,
	};
	return { engine, calls };
}

function setup({ engine: engineOverrides, settings, responds = true } = {}) {
	const { engine, calls } = fakeEngine(engineOverrides);
	const monitor = new Monitor({ readGpus: async () => ({ gpus: [] }) });
	const watchdog = new Watchdog({ engine, monitor, defaultModel: () => model, settings: { cooldownMinutes: 0, ...settings }, engineResponds: async () => responds });
	return { engine, calls, monitor, watchdog };
}

function speed(monitor, tokensPerSecond, { alone = true, t = Date.now() } = {}) {
	monitor.record({ t, path: '/v1/chat/completions', model: 'm', status: 200, durationMs: 1000, promptTokens: 100, outputTokens: 200, tokensPerSecond, promptPerSecond: 50, alone });
}

describe('monitor', () => {
	it('reads nvidia-smi output, with missing values as null', () => {
		const gpus = parseNvidiaSmi('0, NVIDIA GeForce GTX 1050 Ti, 87, 3500, 4096, 71, 58.20\n1, Other, [N/A], 10, 100, 40, [N/A]\n');
		assert.deepEqual(gpus[0], { index: 0, name: 'NVIDIA GeForce GTX 1050 Ti', utilization: 87, memoryUsedMb: 3500, memoryTotalMb: 4096, temperatureC: 71, powerW: 58.2 });
		assert.equal(gpus[1].utilization, null);
		assert.equal(gpus[1].powerW, null);
	});

	it('finds llama.cpp timings in a stream split across chunks, and in a whole response', () => {
		const stream = timingsReader(true);
		stream.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: {"choices":[],"tim');
		stream.write('ings":{"prompt_n":12,"predicted_n":40,"predicted_per_second":11.7}}\n\ndata: [DONE]\n\n');
		assert.equal(stream.result().predicted_per_second, 11.7);

		const whole = timingsReader(false);
		whole.write(Buffer.from('{"choices":[],"timings":{"predicted_n":3,"predicted_per_second":9}}'));
		assert.equal(whole.result().predicted_n, 3);
	});

	it('records request speed, and whether the request had the engine to itself', () => {
		const monitor = new Monitor({ readGpus: async () => ({ gpus: [] }) });
		const first = monitor.track('/v1/chat/completions', 'm', true);
		const second = monitor.track('/v1/chat/completions', 'm', true);
		first.data('data: {"timings":{"prompt_n":20,"prompt_per_second":100,"predicted_n":50,"predicted_per_second":10}}\n');
		first.end(200);
		second.end(500);
		const perf = monitor.performance();
		assert.equal(perf.requests, 2);
		assert.equal(perf.errors, 1);
		assert.equal(perf.tokensPerSecond, 10);
		assert.equal(perf.tokensPerSecondAlone, null, 'the two requests overlapped');
		assert.equal(perf.outputTokens, 50);
	});

	it('samples CPU, RAM and GPU into its history', async () => {
		const monitor = new Monitor({ readGpus: async () => ({ gpus: parseNvidiaSmi('0, G, 50, 1024, 4096, 60, 40') }) });
		const point = await monitor.sample();
		assert.equal(point.gpu, 50);
		assert.equal(point.vram, 25);
		assert.equal(point.temp, 60);
		assert.ok(point.mem > 0 && point.mem <= 100);
		assert.equal(monitor.history.length, 1);
	});

	it('reads the machine live on demand, at most once per interval, without touching the history', async () => {
		let reads = 0;
		let utilization = 10;
		const monitor = new Monitor({ readGpus: async () => { reads++; return { gpus: parseNvidiaSmi(`0, G, ${utilization}, 1024, 4096, 60, 40`) }; } });
		const [a, b] = await Promise.all([monitor.live(), monitor.live()]);
		assert.equal(reads, 1, 'callers at the same time share one reading');
		assert.equal(a, b);
		assert.equal(a.gpus[0].utilization, 10);
		utilization = 80;
		await monitor.live();
		assert.equal(reads, 1, 'a reading younger than the interval is reused');
		const fresh = await monitor.live(1500, Date.now() + 2000);
		assert.equal(reads, 2);
		assert.equal(fresh.gpus[0].utilization, 80);
		assert.equal(monitor.history.length, 0);
	});

	it('finds streams that stopped receiving output', () => {
		const monitor = new Monitor({ readGpus: async () => ({ gpus: [] }) });
		monitor.track('/v1/chat/completions', 'm', true);
		monitor.track('/v1/chat/completions', 'm', false);
		assert.equal(monitor.stalled(60, Date.now() + 2 * minute).length, 1, 'only the streaming one');
		assert.equal(monitor.stalled(60).length, 0);
	});
});

describe('watchdog', () => {
	it('restarts llama.cpp after a crash', async () => {
		const { calls, watchdog } = setup({ engine: { state: 'error', error: 'llama-server exited with code 1', process: undefined } });
		assert.equal(await watchdog.check(), 'restart');
		assert.match(calls[0][1], /exited with code 1/);
	});

	it('restarts when llama.cpp stops answering, after the configured number of checks', async () => {
		const { calls, watchdog } = setup({ responds: false, settings: { unresponsiveChecks: 2 } });
		assert.equal(await watchdog.check(), undefined);
		assert.equal(await watchdog.check(), 'restart');
		assert.equal(calls.length, 1);
	});

	it('restarts on slow generation, counting only requests that ran alone', async () => {
		const { monitor, watchdog } = setup({ settings: { minTokensPerSecond: 5, slowMinRequests: 3 } });
		speed(monitor, 1, { alone: false });
		speed(monitor, 1, { alone: false });
		speed(monitor, 1, { alone: false });
		assert.equal(await watchdog.check(), undefined, 'slow only because the GPU was shared');
		speed(monitor, 2);
		speed(monitor, 3);
		speed(monitor, 12);
		assert.equal(await watchdog.check(), 'restart');
		assert.equal(monitor.requests.length, 0, 'old speeds are forgotten after the restart');
	});

	it('restarts a stalled stream', async () => {
		const { monitor, watchdog } = setup({ settings: { stallSeconds: 60 } });
		monitor.track('/v1/chat/completions', 'm', true);
		assert.equal(await watchdog.check(Date.now()), undefined);
		assert.equal(await watchdog.check(Date.now() + 2 * minute), 'restart');
	});

	it('waits between actions and gives up after too many restarts in an hour', async () => {
		const { calls, watchdog } = setup({ engine: { state: 'error' }, settings: { cooldownMinutes: 5, maxRestartsPerHour: 2 } });
		const t0 = Date.now();
		assert.equal(await watchdog.check(t0), 'restart');
		assert.equal(await watchdog.check(t0 + minute), undefined, 'cooling down');
		assert.equal(await watchdog.check(t0 + 6 * minute), 'restart');
		assert.equal(await watchdog.check(t0 + 12 * minute), undefined);
		assert.equal(watchdog.state(t0 + 12 * minute).status, 'gave up');
		assert.equal(calls.length, 2);
		watchdog.adminActed();
		assert.notEqual(watchdog.state().status, 'gave up', 'an admin restart gives it a fresh start');
	});

	it('stops the engine while the GPU is too hot, and starts it once it has cooled down', async () => {
		const { engine, calls, monitor, watchdog } = setup({ settings: { maxGpuTempC: 85, resumeGpuTempC: 70 } });
		monitor.system.gpus = [{ temperatureC: 90 }];
		assert.equal(await watchdog.check(), undefined, 'one hot reading is not enough');
		assert.equal(await watchdog.check(), 'stop');
		assert.equal(engine.held.by, 'watchdog');
		monitor.system.gpus = [{ temperatureC: 78 }];
		assert.equal(await watchdog.check(), undefined);
		monitor.system.gpus = [{ temperatureC: 65 }];
		assert.equal(await watchdog.check(), 'start');
		assert.deepEqual(calls.map(c => c[0]), ['halt', 'start']);
	});

	it('leaves an engine an admin stopped alone, and does nothing when off', async () => {
		const stopped = setup({ engine: { state: 'error', held: { by: 'admin', reason: 'maintenance' } } });
		assert.equal(await stopped.watchdog.check(), undefined);
		assert.match(stopped.watchdog.state().status, /admin/);
		const off = setup({ engine: { state: 'error' }, settings: { enabled: false } });
		assert.equal(await off.watchdog.check(), undefined);
	});

	it('checks settings from the admin console and saves them', () => {
		assert.throws(() => cleanWatchdogSettings({ minTokensPerSecond: -1 }), /from 0.1/);
		assert.throws(() => cleanWatchdogSettings({ nope: 1 }), /Unknown/);
		assert.throws(() => cleanWatchdogSettings({ maxGpuTempC: 70, resumeGpuTempC: 80 }), /lower/);
		assert.equal(cleanWatchdogSettings({ stallSeconds: null }).stallSeconds, null);

		const dir = mkdtempSync(join(tmpdir(), 'nexora-watchdog-'));
		try {
			const statePath = join(dir, 'state.json');
			const { engine } = fakeEngine();
			const monitor = new Monitor({ readGpus: async () => ({ gpus: [] }) });
			new Watchdog({ engine, monitor, defaultModel: () => model, statePath }).update({ minTokensPerSecond: 4.5 });
			assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).watchdog.minTokensPerSecond, 4.5);
			const reloaded = new Watchdog({ engine, monitor, defaultModel: () => model, statePath });
			assert.equal(reloaded.settings.minTokensPerSecond, 4.5);
			assert.equal(reloaded.settings.checkSeconds, defaultWatchdogSettings.checkSeconds);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('engine stop', () => {
	it('refuses model requests while stopped, instead of loading the model again', async () => {
		const engine = new Engine({ port: 1, startupTimeoutSeconds: 1 }, { serverPath: 'does-not-exist', libraryDirs: [], source: 'test' });
		await engine.halt('admin', 'maintenance');
		assert.equal(engine.status, 'stopped');
		await assert.rejects(engine.ensureModel(model), err => err.status === 503 && /maintenance/.test(err.message));
	});
});
