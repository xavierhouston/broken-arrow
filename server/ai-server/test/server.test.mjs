/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Arrow. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { discoverModels, withExpertOffload } from '../src/config.mjs';
import { buildArgs } from '../src/engine.mjs';
import { applyReasoningEffort, createNexoraServer } from '../src/main.mjs';

describe('discoverModels', () => {
	let dir;

	before(() => {
		dir = mkdtempSync(join(tmpdir(), 'nexora-models-'));
		mkdirSync(join(dir, 'org', 'Big-GGUF'), { recursive: true });
		mkdirSync(join(dir, 'org', 'Small-GGUF'), { recursive: true });
		writeFileSync(join(dir, 'org', 'Big-GGUF', 'Big-Q4.gguf'), 'x');
		writeFileSync(join(dir, 'org', 'Big-GGUF', 'mmproj-Big-BF16.gguf'), 'x');
		writeFileSync(join(dir, 'org', 'Small-GGUF', 'Small-Q8.gguf'), 'xx');
	});

	after(() => rmSync(dir, { recursive: true, force: true }));

	it('lists configured models under their id, scanned ones by file name, and skips projectors', () => {
		const models = discoverModels({
			modelsDir: dir,
			models: {
				big: { file: 'org/Big-GGUF/Big-Q4.gguf', cpuMoe: true },
				missing: { file: 'org/nope.gguf' },
			},
		});
		assert.deepEqual([...models.keys()], ['big', 'small-q8']);
		assert.equal(models.get('big').configured, true);
		assert.equal(models.get('small-q8').configured, false);
		assert.equal(models.get('small-q8').settings.gpuLayers, 'auto');
	});
});

describe('buildArgs', () => {
	const engine = { port: 9000, threads: 8 };

	it('keeps MoE experts on the CPU and every other layer on the GPU', () => {
		const args = buildArgs({ id: 'qwen', path: 'q.gguf', settings: { contextSize: 16384, gpuLayers: 99, cpuMoe: true } }, engine);
		assert.deepEqual(args, [
			'-m', 'q.gguf', '--alias', 'qwen', '--host', '127.0.0.1', '--port', '9000', '--no-mmproj', '--jinja', '-fa', 'auto',
			'-c', '16384', '-ngl', '99', '--cpu-moe', '-t', '8',
		]);
	});

	it('lets llama.cpp fit layers to free VRAM when gpuLayers is auto', () => {
		const args = buildArgs({ id: 'm', path: 'm.gguf', settings: { gpuLayers: 'auto', nCpuMoe: 10, extraArgs: ['--foo'] } }, { port: 1 });
		assert.ok(!args.includes('-ngl'));
		assert.deepEqual(args.slice(-3), ['--n-cpu-moe', '10', '--foo']);
	});
});

describe('withExpertOffload', () => {
	it('puts every layer but the experts on the GPU when on', () => {
		assert.deepEqual(withExpertOffload({ file: 'f', gpuLayers: 'auto', nCpuMoe: 10 }, true), { file: 'f', gpuLayers: 99, cpuMoe: true });
	});

	it('hands the layer split back to llama.cpp when off', () => {
		assert.deepEqual(withExpertOffload({ file: 'f', gpuLayers: 99, cpuMoe: true }, false), { file: 'f', gpuLayers: 'auto' });
		assert.deepEqual(withExpertOffload({ file: 'f', gpuLayers: 20 }, false), { file: 'f', gpuLayers: 20 }, 'a model without offload keeps its layers');
	});
});

describe('/nexora/offload', () => {
	let dir;
	let config;

	before(() => {
		dir = mkdtempSync(join(tmpdir(), 'nexora-offload-'));
		writeFileSync(join(dir, 'big.gguf'), 'x');
		writeFileSync(join(dir, 'small.gguf'), 'x');
		config = {
			host: '127.0.0.1', port: 0, engine: { port: 1 }, modelsDir: dir, defaultModel: 'big',
			models: { big: { file: 'big.gguf', gpuLayers: 99, cpuMoe: true, contextSize: 16384 } },
		};
	});

	after(() => rmSync(dir, { recursive: true, force: true }));

	async function start(overridesPath) {
		const nexora = createNexoraServer(config, { overridesPath });
		const base = await new Promise(resolve => nexora.server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${nexora.server.address().port}`)));
		const call = async (path, body) => {
			const response = await fetch(`${base}${path}`, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) });
			return { status: response.status, data: await response.json() };
		};
		return { ...nexora, call, close: () => new Promise(resolve => nexora.server.close(resolve)) };
	}

	it('turns offload off and on, keeps the choice across restarts, and reloads a loaded model', async () => {
		const overridesPath = join(dir, 'overrides.json');
		const first = await start(overridesPath);
		try {
			assert.equal((await first.call('/nexora/offload')).data.enabled, true, 'from the config file');
			assert.equal((await first.call('/nexora/offload', { model: 'big', enabled: 'yes' })).status, 400);

			const off = await first.call('/nexora/offload', { model: 'big', enabled: false });
			assert.equal(off.status, 200, 'not loaded: nothing to reload');
			assert.deepEqual([off.data.enabled, off.data.overridden, off.data.reloading], [false, true, false]);
			const models = (await first.call('/v1/models')).data.data;
			assert.equal(models.find(m => m.id === 'big').nexora.expert_offload, false);
			assert.equal(models.find(m => m.id === 'big').nexora.context_size, 16384, 'other settings stay');
			assert.ok(!buildArgs(first.resolveModel('big'), { port: 1 }).includes('--cpu-moe'));
		} finally {
			await first.close();
		}

		const second = await start(overridesPath);
		try {
			assert.equal((await second.call('/nexora/offload?model=big')).data.enabled, false, 'the choice survives a restart');

			const restarted = [];
			second.pool.engines.set('big', { state: 'ready', modelId: 'big', process: {}, lastModel: second.resolveModel('big'), lastUsedAt: 1, active: 0 });
			second.pool.lastModel = second.resolveModel('big');
			second.pool.restart = async model => { restarted.push(model); };
			const on = await second.call('/nexora/offload', { enabled: true });
			assert.equal(on.status, 202);
			assert.deepEqual([on.data.model, on.data.enabled, on.data.reloading], ['big', true, true]);
			assert.equal(restarted.length, 1);
			assert.ok(buildArgs(restarted[0], { port: 1 }).includes('--cpu-moe'), 'reloaded with the new setting');
			assert.equal(second.pool.lastModel.settings.cpuMoe, true);
			assert.equal(second.pool.engines.get('big').lastModel.settings.cpuMoe, true, 'the loaded engine too');

			assert.equal((await second.call('/nexora/offload', { enabled: true })).status, 200, 'no change, no reload');
			assert.equal(restarted.length, 1);
		} finally {
			await second.close();
		}
	});
});

describe('applyReasoningEffort', () => {
	it('moves reasoning_effort into chat_template_kwargs, keeping other kwargs', () => {
		const body = applyReasoningEffort({ messages: [], reasoning_effort: 'low', chat_template_kwargs: { foo: 1 } });
		assert.deepEqual(body, { messages: [], chat_template_kwargs: { foo: 1, reasoning_effort: 'low' } });
	});

	it('leaves a request without a level alone', () => {
		assert.deepEqual(applyReasoningEffort({ messages: [] }), { messages: [] });
		assert.deepEqual(applyReasoningEffort({ messages: [], reasoning_effort: null }), { messages: [] });
	});

	it('refuses an unknown level with a 400', () => {
		assert.throws(() => applyReasoningEffort({ reasoning_effort: 'medium' }), err => err.status === 400);
		assert.throws(() => applyReasoningEffort({ reasoning_effort: 3 }), err => err.status === 400);
	});
});
