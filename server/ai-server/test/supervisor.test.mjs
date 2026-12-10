/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Nexora. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { createSupervisor } from '../src/supervisor.mjs';

// A stand-in for the AI server: answers /health, shuts down on /nexora/shutdown, and crashes when CRASH is set.
const fakeAiServer = `
import { createServer } from 'node:http';
if (process.env.CRASH) { console.log('crashing'); process.exit(3); }
const server = createServer((req, res) => {
	if (req.url === '/nexora/shutdown') { res.writeHead(202).end('{}'); setImmediate(() => process.exit(0)); return; }
	res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}');
});
server.listen(Number(process.env.PORT), '127.0.0.1', () => console.log('fake AI server up'));
`;

function freePort() {
	return new Promise(resolvePort => {
		const s = createServer().listen(0, '127.0.0.1', () => {
			const { port } = s.address();
			s.close(() => resolvePort(port));
		});
	});
}

async function until(check, ms = 5000) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check()) {
			return;
		}
		await new Promise(r => setTimeout(r, 50));
	}
	assert.fail('timed out waiting');
}

describe('supervisor', () => {
	let dir;
	let script;
	let supervisor;

	before(() => {
		dir = mkdtempSync(join(tmpdir(), 'nexora-supervisor-'));
		script = join(dir, 'fake.mjs');
		writeFileSync(script, fakeAiServer);
	});
	afterEach(async () => {
		await supervisor?.close();
		supervisor = undefined;
	});
	after(() => rmSync(dir, { recursive: true, force: true }));

	async function make(extra = {}) {
		const port = await freePort();
		const statePath = join(dir, `state-${port}.json`);
		supervisor = createSupervisor({
			command: process.execPath, args: [script], cwd: dir,
			env: { ...process.env, PORT: String(port), ...extra.env },
			aiUrl: `http://127.0.0.1:${port}`, statePath, print: () => { },
			restartDelayMs: 50, stopTimeoutMs: 5000, ...extra.options,
		});
		return { statePath };
	}

	it('calls onIdle when the heartbeats stop, and not while they come', async () => {
		let idle = 0;
		await make({ options: { idleExitMs: 400, onIdle: () => { idle++; } } });
		const port = await freePort();
		await new Promise(r => supervisor.server.listen(port, '127.0.0.1', r));
		try {
			for (let i = 0; i < 6; i++) {
				const res = await fetch(`http://127.0.0.1:${port}/heartbeat`, { method: 'POST' });
				assert.equal(res.status, 200);
				await new Promise(r => setTimeout(r, 150));
			}
			assert.equal(idle, 0, 'heartbeats keep it alive');
			await until(() => idle === 1, 3000);
			await new Promise(r => setTimeout(r, 600));
			assert.equal(idle, 1, 'called once');
		} finally {
			await new Promise(r => supervisor.server.close(r));
		}
	});

	it('turns the AI server on and off, and saves "off" so it stays off', async () => {
		const { statePath } = await make();
		await supervisor.boot();
		await until(async () => (await supervisor.status()).state === 'on');
		assert.ok((await supervisor.status()).lines.includes('fake AI server up'));

		const off = await supervisor.stop('admin@example.com', 'maintenance');
		assert.equal(off.state, 'off');
		assert.equal(off.answering, false);
		assert.deepEqual({ ...off.turnedOff, at: 0 }, { by: 'admin@example.com', reason: 'maintenance', at: 0 });
		assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).on, false);

		// A new supervisor (as after a reboot) leaves it off.
		const again = createSupervisor({
			command: process.execPath, args: [script], cwd: dir, env: process.env,
			aiUrl: 'http://127.0.0.1:1', statePath, print: () => { },
		});
		await again.boot();
		assert.equal((await again.status()).state, 'off');

		const on = await supervisor.start('admin@example.com');
		assert.notEqual(on.pid, null);
		await until(async () => (await supervisor.status()).state === 'on');
		assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).on, true);
	});

	it('restarts the AI server', async () => {
		await make();
		await supervisor.boot();
		await until(async () => (await supervisor.status()).state === 'on');
		const before = (await supervisor.status()).pid;
		await supervisor.restart('admin');
		await until(async () => (await supervisor.status()).state === 'on');
		const after = await supervisor.status();
		assert.notEqual(after.pid, before);
		assert.equal(after.starts, 2);
	});

	it('starts a crashed AI server again, and gives up when it keeps crashing', async () => {
		await make({ env: { CRASH: '1' }, options: { maxCrashes: 3 } });
		await supervisor.boot();
		await until(async () => (await supervisor.status()).state === 'failed');
		const status = await supervisor.status();
		assert.equal(status.starts, 3);
		assert.equal(status.lastExit.code, 3);
	});

	it('will not start a second AI server over one it did not start', async () => {
		const port = await freePort();
		const other = createSupervisor({
			command: process.execPath, args: [script], cwd: dir, env: { ...process.env, PORT: String(port) },
			aiUrl: `http://127.0.0.1:${port}`, print: () => { },
		});
		other.boot();
		await until(async () => (await other.status()).state === 'on');
		try {
			supervisor = createSupervisor({
				command: process.execPath, args: [script], cwd: dir, env: process.env,
				aiUrl: `http://127.0.0.1:${port}`, print: () => { },
			});
			await supervisor.boot();
			const status = await supervisor.status();
			assert.equal(status.state, 'external');
			assert.equal(status.starts, 0, 'does not crash-loop on the taken port');
			await assert.rejects(supervisor.start('admin'), { status: 409 });
		} finally {
			await other.close();
		}
	});
});
