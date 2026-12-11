/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Arrow. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The built Next.js server, end to end: the pages and their security headers, and the API through Next's route
 * handlers, model streaming included. Needs `npm run build` first; skipped when there is no build.
 */

import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createTestDatabase, dropTestDatabase, listen } from './helpers.ts';

const root = join(import.meta.dirname, '..');
const built = existsSync(join(root, '.next', 'standalone', 'server.js'));

/** A stand-in AI server: answers a chat as two streamed pieces, 300 ms apart. */
function fakeAi(): Server {
	return createServer((req, res) => {
		req.resume().on('end', () => {
			if (req.url === '/nexora/status') {
				res.writeHead(200, { 'content-type': 'application/json' }).end('{"engine":"ready"}');
			} else if (req.url === '/v1/chat/completions') {
				res.writeHead(200, { 'content-type': 'text/event-stream' });
				res.write('data: {"choices":[{"delta":{"content":"he"}}]}\n\n');
				setTimeout(() => res.end('data: {"choices":[{"delta":{"content":"llo"}}],"timings":{"prompt_n":3,"predicted_n":2}}\n\ndata: [DONE]\n\n'), 300);
			} else {
				res.writeHead(404).end();
			}
		});
	});
}

describe('Next.js server', { skip: built ? false : 'not built: run npm run build' }, () => {
	const ai = fakeAi();
	const dataDir = mkdtempSync(join(tmpdir(), 'nexora-next-'));
	const port = 18000 + Math.floor(Math.random() * 2000);
	const base = `http://127.0.0.1:${port}`;
	let server: ChildProcess;
	let database = '';

	before(async () => {
		const aiUrl = await listen(ai);
		const db = await createTestDatabase();
		database = db.database;
		server = spawn(process.execPath, [join(root, 'scripts', 'start.mjs')], {
			env: {
				...process.env, NEXORA_API_PORT: String(port), NEXORA_DATA_DIR: dataDir, NEXORA_AI_SERVER_URL: aiUrl, NEXORA_AUTH: 'off',
				NEXORA_MYSQL_HOST: db.host, NEXORA_MYSQL_PORT: String(db.port), NEXORA_MYSQL_USER: db.user, NEXORA_MYSQL_PASSWORD: db.password, NEXORA_MYSQL_DATABASE: db.database,
			},
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		let output = '';
		server.stdout!.on('data', d => output += d);
		server.stderr!.on('data', d => output += d);
		for (let i = 0; ; i++) {
			try {
				if ((await fetch(`${base}/health`)).status < 500) {
					break;
				}
			} catch {
				// Not listening yet.
			}
			if (i > 150 || server.exitCode !== null) {
				throw new Error(`The server did not start:\n${output}`);
			}
			await new Promise(resolve => setTimeout(resolve, 200));
		}
	});

	after(async () => {
		server?.kill();
		ai.close();
		if (database) {
			await new Promise(resolve => server.exitCode !== null ? resolve(undefined) : server.once('exit', resolve));
			await dropTestDatabase(database);
		}
		rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	});

	it('serves the pages with a strict content security policy and a new nonce each time', async () => {
		for (const path of ['/', '/login', '/register', '/account', '/admin', '/chat']) {
			const res = await fetch(`${base}${path}`, { redirect: 'manual' });
			assert.equal(res.status, 200, path);
			assert.match(res.headers.get('content-type')!, /text\/html/);
			const csp = res.headers.get('content-security-policy')!;
			const page = await res.text();
			const nonce = /<meta name="csp-nonce" content="([^"]+)"/.exec(page)?.[1];
			assert.ok(nonce, `${path} carries the nonce for MUI`);
			assert.ok(csp.includes(`script-src 'self' 'nonce-${nonce}'`), csp);
			assert.ok(csp.includes(`style-src 'self' 'nonce-${nonce}'`), csp);
			assert.ok(!csp.includes('unsafe-inline') && !csp.includes('unsafe-eval'), csp);
			assert.equal(res.headers.get('x-frame-options'), 'DENY');
			// With 'strict-dynamic', browsers ignore 'self': every script, files included, needs the nonce to run.
			for (const [, attr] of page.matchAll(/<script\b([^>]*)>/g)) {
				assert.ok(attr.includes(`nonce="${nonce}"`), `every script on ${path} has the nonce: <script${attr}>`);
			}
		}
		const again = await (await fetch(`${base}/login`)).text();
		const first = await (await fetch(`${base}/login`)).text();
		assert.notEqual(/csp-nonce" content="([^"]+)"/.exec(again)?.[1], /csp-nonce" content="([^"]+)"/.exec(first)?.[1]);
	});

	it('serves the icons, and nothing outside public/', async () => {
		const logo = await fetch(`${base}/static/logo.png`);
		assert.equal(logo.status, 200);
		assert.equal(logo.headers.get('content-type'), 'image/png');
		assert.equal((await fetch(`${base}/static/..%2Fsrc%2Fserver%2Fapi.ts`)).status, 404);
		assert.equal((await fetch(`${base}/static/..%2F..%2Fpackage.json`)).status, 404);
	});

	it('answers the API through the route handlers', async () => {
		const info = await (await fetch(`${base}/api/public`)).json();
		assert.deepEqual(info.plans.map((p: { id: string }) => p.id), ['free', 'pro', 'max']);
		assert.equal((await fetch(`${base}/api/me`)).status, 401);
		const missing = await fetch(`${base}/api/nothing-here`);
		assert.equal(missing.status, 404);
		assert.match((await missing.json()).error.message, /No route/);
		const preflight = await fetch(`${base}/v1/chat/completions`, { method: 'OPTIONS' });
		assert.equal(preflight.status, 204);
		assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
		assert.equal((await fetch(`${base}/auth/login`, { method: 'POST', body: '{"email":"nobody@example.com","password":"wrong password"}' })).status, 401);
	});

	it('creates the default admin at start, who can sign in', async () => {
		const res = await fetch(`${base}/auth/login`, { method: 'POST', headers: { origin: base }, body: JSON.stringify({ email: 'root', password: '1234567890' }) });
		assert.equal(res.status, 200);
		assert.match(res.headers.get('set-cookie')!, /^nexora_session=aw_.+HttpOnly; SameSite=Lax/);
	});

	it('streams model answers as they come, not all at once', async () => {
		const started = Date.now();
		const res = await fetch(`${base}/v1/chat/completions`, { method: 'POST', body: '{"model":"m","stream":true,"messages":[]}' });
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('content-type'), 'text/event-stream');
		const reader = res.body!.getReader();
		const first = new TextDecoder().decode((await reader.read()).value);
		assert.match(first, /"he"/);
		assert.ok(Date.now() - started < 250, 'the first piece arrives before the second is sent');
		let rest = '';
		for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
			rest += new TextDecoder().decode(chunk.value);
		}
		assert.match(rest, /"llo".*\[DONE\]/s);
	});
});
