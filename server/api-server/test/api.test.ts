/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Arrow. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { webChatBody } from '../src/server/api.ts';
import { isAllowedRedirect } from '../src/server/auth.ts';
import { seedDefaultAdmin, startupProblem } from '../src/server/config.ts';
import { importSqlite } from '../src/server/import-sqlite.ts';
import { usageCounter } from '../src/server/usage.ts';
import { type ApiServer, createApiServer, listen, makeZip, openTestStore } from './helpers.ts';

type Received = { method?: string; url?: string; body: any };

/** A stand-in for the AI server that records what it was sent. Each chat reports 10 tokens read and 5 written. */
function fakeAiServer(): { server: Server; received: Received[] } {
	const received: Received[] = [];
	const server = createServer((req, res) => {
		let body = '';
		req.on('data', c => body += c).on('end', () => {
			received.push({ method: req.method, url: req.url, body });
			if (req.url === '/nexora/status') {
				res.writeHead(200, { 'content-type': 'application/json' }).end('{"engine":"ready","model":"m"}');
			} else if (req.url === '/nexora/metrics') {
				res.writeHead(200, { 'content-type': 'application/json' }).end('{"engine":{"state":"ready","model":"m"},"system":{"cpuPercent":12},"performance":{"tokensPerSecond":11.5},"history":[],"watchdog":{"status":"watching"}}');
			} else if (/^\/nexora\/(start|stop|restart|watchdog|offload)$/.test(req.url!)) {
				res.writeHead(req.url === '/nexora/watchdog' && body.includes('"bad"') ? 400 : 200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, got: body }));
			} else if (req.url === '/v1/models') {
				res.writeHead(200, { 'content-type': 'application/json' }).end('{"object":"list","data":[{"id":"m","nexora":{"file":"C:/models/m.gguf","default":true,"loaded":true}},{"id":"other","nexora":{"file":"C:/models/other.gguf","default":false,"loaded":false}}]}');
			} else if (req.url === '/v1/chat/completions') {
				res.writeHead(200, { 'content-type': 'text/event-stream' });
				res.write('data: {"choices":[{"delta":{"content":"he"}}]}\n\n');
				setTimeout(() => res.end('data: {"choices":[{"delta":{"content":"llo"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}],"timings":{"prompt_n":10,"predicted_n":5}}\n\ndata: [DONE]\n\n'), 20);
			} else {
				res.writeHead(404).end();
			}
		});
	});
	return { server, received };
}

/** A stand-in for the AI server's supervisor, which turns the AI server on and off. */
function fakeSupervisor(): { server: Server; received: Received[] } {
	const received: Received[] = [];
	let on = true;
	const server = createServer((req, res) => {
		let body = '';
		req.on('data', c => body += c).on('end', () => {
			received.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : undefined });
			if (req.url === '/stop') {
				on = false;
			} else if (req.url === '/start' || req.url === '/restart') {
				on = true;
			} else if (!req.url!.startsWith('/status')) {
				res.writeHead(404).end();
				return;
			}
			res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ state: on ? 'on' : 'off', pid: on ? 42 : null, lines: ['hello'] }));
		});
	});
	return { server, received };
}

const chatBody = JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] });

describe('API server', () => {
	const ai = fakeAiServer();
	let aiUrl: string, openApi: ApiServer, securedApi: ApiServer, openUrl: string, securedUrl: string;

	before(async () => {
		aiUrl = await listen(ai.server);
		openApi = await createApiServer({ aiServerUrl: aiUrl, apiKeys: [], auth: 'off', log: () => { } });
		securedApi = await createApiServer({ aiServerUrl: aiUrl, apiKeys: ['secret'], log: () => { } });
		openUrl = await listen(openApi);
		securedUrl = await listen(securedApi);
	});

	after(() => {
		ai.server.close();
		openApi.close();
		securedApi.close();
	});

	it('streams chat completions through unchanged', async () => {
		const res = await fetch(`${openUrl}/v1/chat/completions`, { method: 'POST', body: chatBody });
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('content-type'), 'text/event-stream');
		const text = await res.text();
		assert.match(text, /"he".*"llo".*\[DONE\]/s);
		assert.equal(JSON.parse(ai.received.at(-1)!.body).model, 'm');
	});

	it('lists models from the AI server', async () => {
		const res = await fetch(`${openUrl}/v1/models`);
		assert.deepEqual((await res.json()).data.map((m: { id: string }) => m.id), ['m', 'other']);
	});

	it('rejects malformed JSON without calling the AI server', async () => {
		const before = ai.received.length;
		const res = await fetch(`${openUrl}/v1/chat/completions`, { method: 'POST', body: '{nope' });
		assert.equal(res.status, 400);
		assert.equal(ai.received.length, before);
	});

	it('requires sign-in or a valid API key, except for /health', async () => {
		assert.equal((await fetch(`${securedUrl}/v1/models`)).status, 401);
		assert.equal((await fetch(`${securedUrl}/v1/models`, { headers: { authorization: 'Bearer wrong' } })).status, 401);
		assert.equal((await fetch(`${securedUrl}/v1/models`, { headers: { authorization: 'Bearer secret' } })).status, 200);
		assert.equal((await fetch(`${securedUrl}/health`)).status, 200);
	});

	it('reports 502 and a degraded health when the AI server is down', async () => {
		const down = await createApiServer({ aiServerUrl: 'http://127.0.0.1:1', apiKeys: [], auth: 'off', log: () => { } });
		const url = await listen(down);
		try {
			const res = await fetch(`${url}/v1/chat/completions`, { method: 'POST', body: '{}' });
			assert.equal(res.status, 502);
			assert.match((await res.json()).error.message, /not reachable/);
			assert.equal((await fetch(`${url}/health`)).status, 503);
		} finally {
			down.close();
		}
	});

	it('gives the landing page its public plan list without sign-in', async () => {
		const info = await (await fetch(`${securedUrl}/api/public`)).json();
		assert.equal(info.registration, 'open');
		assert.deepEqual(info.plans.map((p: any) => p.id), ['free', 'pro', 'max']);
		assert.equal(info.plans.find((p: any) => p.isDefault).id, 'free');
		assert.deepEqual(Object.keys(info.plans[0]).sort(), ['description', 'fiveHourTokens', 'id', 'isDefault', 'name', 'price', 'weeklyTokens']);
		await securedApi.store.savePlan({ ...(await securedApi.store.plan('max'))!, active: false });
		assert.deepEqual((await (await fetch(`${securedUrl}/api/public`)).json()).plans.map((p: any) => p.id), ['free', 'pro'], 'hidden plans are not shown');
	});
});

/** A browser: keeps the session cookie and sends the Origin header of the server's own pages. */
type Browser = (path: string, options?: { method?: string; body?: unknown; origin?: string }) => Promise<{ status: number; data: any }>;

function browser(base: string): Browser {
	let cookie = '';
	return async (path, { method = 'GET', body, origin = base } = {}) => {
		const res = await fetch(`${base}${path}`, {
			method,
			headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...(method !== 'GET' ? { origin } : {}) },
			body: body ? JSON.stringify(body) : undefined,
		});
		const set = res.headers.get('set-cookie');
		if (set) {
			cookie = set.split(';')[0];
		}
		const text = await res.text();
		let data: any;
		try {
			data = JSON.parse(text);
		} catch {
			data = text;
		}
		return { status: res.status, data };
	};
}

function pkce() {
	const verifier = randomBytes(32).toString('base64url');
	return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

describe('accounts', () => {
	const ai = fakeAiServer();
	const supervisor = fakeSupervisor();
	let api: ApiServer, base: string;

	before(async () => {
		api = await createApiServer({ aiServerUrl: await listen(ai.server), supervisorUrl: await listen(supervisor.server), log: () => { } });
		base = await listen(api);
	});

	after(() => {
		ai.server.close();
		supervisor.server.close();
		api.close();
	});

	/** Signs a browser in and trades a code for an editor token, as the VS Code extension does. */
	async function editorToken(user: Browser): Promise<string> {
		const { verifier, challenge } = pkce();
		const { status, data } = await user('/auth/authorize', { method: 'POST', body: { code_challenge: challenge, state: 's1', redirect_uri: 'vscode://nexora.nexora/auth', label: 'VS Code test' } });
		assert.equal(status, 200);
		assert.match(data.redirect, /^vscode:\/\/nexora\.nexora\/auth\?code=.+&state=s1$/);
		const res = await fetch(`${base}/auth/token`, { method: 'POST', body: JSON.stringify({ code: data.code, code_verifier: verifier }) });
		assert.equal(res.status, 200);
		return (await res.json()).token;
	}

	const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

	it('makes the first account an admin, and later ones users', async () => {
		const admin = browser(base);
		const first = await admin('/auth/register', { method: 'POST', body: { email: 'Admin@Example.com', password: 'correct horse', name: 'Ada' } });
		assert.equal(first.status, 201);
		assert.equal(first.data.user.role, 'admin');
		assert.equal(first.data.user.email, 'admin@example.com');
		const second = await browser(base)('/auth/register', { method: 'POST', body: { email: 'bob@example.com', password: 'correct horse' } });
		assert.equal(second.data.user.role, 'user');
		assert.equal((await browser(base)('/auth/register', { method: 'POST', body: { email: 'bob@example.com', password: 'correct horse' } })).status, 409);
		assert.equal((await browser(base)('/auth/register', { method: 'POST', body: { email: 'carl@example.com', password: 'short' } })).status, 400);
	});

	it('signs in with the right password only, and keeps the browser signed in', async () => {
		const bob = browser(base);
		assert.equal((await bob('/auth/login', { method: 'POST', body: { email: 'bob@example.com', password: 'wrong password' } })).status, 401);
		assert.equal((await bob('/api/me')).status, 401);
		assert.equal((await bob('/auth/login', { method: 'POST', body: { email: 'BOB@example.com', password: 'correct horse' } })).status, 200);
		const me = await bob('/api/me');
		assert.equal(me.data.user.email, 'bob@example.com');
		assert.equal(me.data.plan.id, 'free');
		assert.equal(me.data.usage.fiveHour.limit, 50_000);
	});

	it('gives VS Code a token through the browser, with PKCE', async () => {
		const bob = browser(base);
		await bob('/auth/login', { method: 'POST', body: { email: 'bob@example.com', password: 'correct horse' } });

		// Only the holder of the verifier can use the code, and only once.
		const { verifier, challenge } = pkce();
		const { data } = await bob('/auth/authorize', { method: 'POST', body: { code_challenge: challenge } });
		const wrong = await fetch(`${base}/auth/token`, { method: 'POST', body: JSON.stringify({ code: data.code, code_verifier: pkce().verifier }) });
		assert.equal(wrong.status, 400);
		const reused = await fetch(`${base}/auth/token`, { method: 'POST', body: JSON.stringify({ code: data.code, code_verifier: verifier }) });
		assert.equal(reused.status, 400, 'a failed attempt uses the code up');

		const token = await editorToken(bob);
		assert.equal((await fetch(`${base}/v1/models`, { headers: bearer(token) })).status, 200);
		const me = await (await fetch(`${base}/api/me`, { headers: bearer(token) })).json();
		assert.equal(me.user.email, 'bob@example.com');

		// The browser's cookie does not work on model routes, and codes go only to editors.
		assert.equal((await bob('/v1/models')).status, 401);
		assert.equal((await bob('/auth/authorize', { method: 'POST', body: { code_challenge: challenge, redirect_uri: 'https://evil.example/cb' } })).status, 400);

		// Signing out of VS Code revokes its token.
		assert.equal((await fetch(`${base}/auth/revoke`, { method: 'POST', headers: bearer(token) })).status, 200);
		assert.equal((await fetch(`${base}/v1/models`, { headers: bearer(token) })).status, 401);
	});

	it('refuses cross-site requests made with the cookie', async () => {
		const bob = browser(base);
		await bob('/auth/login', { method: 'POST', body: { email: 'bob@example.com', password: 'correct horse' } });
		assert.equal((await bob('/api/me', { method: 'POST', body: { name: 'Mallory' }, origin: 'https://evil.example' })).status, 403);
		assert.equal((await bob('/api/me', { method: 'POST', body: { name: 'Bob' } })).status, 200);
	});

	it('counts usage and enforces the plan limits', async () => {
		const bob = browser(base);
		await bob('/auth/login', { method: 'POST', body: { email: 'bob@example.com', password: 'correct horse' } });
		const token = await editorToken(bob);
		const chat = () => fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: bearer(token), body: chatBody });

		const res = await chat();
		assert.equal(res.status, 200);
		await res.text();
		await new Promise(resolve => setTimeout(resolve, 20));
		const me = await (await fetch(`${base}/api/me`, { headers: bearer(token) })).json();
		assert.equal(me.usage.fiveHour.outputTokens, 5);
		assert.equal(me.usage.fiveHour.promptTokens, 10);
		assert.equal(me.usage.weekly.requests, 1);

		const admin = browser(base);
		await admin('/auth/login', { method: 'POST', body: { email: 'admin@example.com', password: 'correct horse' } });
		await admin('/api/admin/plans', { method: 'POST', body: { id: 'free', name: 'Free', fiveHourTokens: 5, weeklyTokens: null, isDefault: true } });
		const limited = await chat();
		assert.equal(limited.status, 429);
		assert.match((await limited.json()).error.message, /5-hour limit/);
		assert.ok(Number(limited.headers.get('retry-after')) > 0);
		await admin('/api/admin/plans', { method: 'POST', body: { id: 'free', name: 'Free', fiveHourTokens: 50_000, weeklyTokens: 300_000, isDefault: true } });
	});

	it('lets a signed-in browser chat on the web, counted against the plan', async () => {
		assert.equal((await browser(base)('/api/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }] } })).status, 401);
		const bob = browser(base);
		await bob('/auth/login', { method: 'POST', body: { email: 'bob@example.com', password: 'correct horse' } });
		const before = (await bob('/api/me')).data.usage.weekly.requests;

		assert.equal((await browser(base)('/api/chat/models')).status, 401);
		assert.deepEqual((await bob('/api/chat/models')).data, { models: [{ id: 'm', default: true, loaded: true }, { id: 'other', default: false, loaded: false }] },
			'the picker gets ids and states, not where the model files are');

		const res = await bob('/api/chat', { method: 'POST', body: { model: 'other', messages: [{ role: 'user', content: 'hi' }] } });
		assert.equal(res.status, 200);
		assert.match(res.data, /"content":"he"/);
		const sent = JSON.parse(ai.received.at(-1)!.body);
		assert.equal(sent.stream, true);
		assert.equal(sent.model, 'other', 'the browser picks the model, as the editor can');
		assert.equal(sent.messages[0].role, 'system');
		assert.deepEqual(sent.messages.slice(1), [{ role: 'user', content: 'hi' }]);
		await new Promise(resolve => setTimeout(resolve, 20));
		assert.equal((await bob('/api/me')).data.usage.weekly.requests, before + 1);

		assert.equal((await bob('/api/chat', { method: 'POST', body: { messages: [] } })).status, 400);
		assert.equal((await bob('/api/chat', { method: 'POST', body: { messages: [{ role: 'system', content: 'x' }] } })).status, 400);
		assert.equal((await bob('/api/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }] }, origin: 'https://evil.example' })).status, 403);
	});

	it('counts the tokens streamed before the client stops reading', async () => {
		const bob = browser(base);
		await bob('/auth/login', { method: 'POST', body: { email: 'bob@example.com', password: 'correct horse' } });
		const token = await editorToken(bob);
		const weekly = async () => (await (await fetch(`${base}/api/me`, { headers: bearer(token) })).json()).usage.weekly;
		const before = await weekly();
		const controller = new AbortController();
		const res = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: bearer(token), body: chatBody, signal: controller.signal });
		await res.body!.getReader().read(); // The first piece; the fake AI server sends the rest 20 ms later.
		controller.abort();
		await new Promise(resolve => setTimeout(resolve, 100));
		const after = await weekly();
		assert.equal(after.requests, before.requests + 1);
		assert.equal(after.outputTokens - before.outputTokens, 1, 'one streamed piece, counted when the client left');
	});

	it('lets a user ask for a plan and an admin approve it', async () => {
		const bob = browser(base);
		await bob('/auth/login', { method: 'POST', body: { email: 'bob@example.com', password: 'correct horse' } });
		const asked = await bob('/api/me/subscription', { method: 'POST', body: { planId: 'pro', note: 'big refactor' } });
		assert.equal(asked.status, 201);
		assert.equal((await bob('/api/me/subscription', { method: 'POST', body: { planId: 'max' } })).status, 409, 'one request at a time');
		assert.equal((await bob('/api/admin/requests')).status, 403, 'users cannot see the admin routes');

		const admin = browser(base);
		await admin('/auth/login', { method: 'POST', body: { email: 'admin@example.com', password: 'correct horse' } });
		const { data } = await admin('/api/admin/requests?status=pending');
		assert.equal(data.requests.length, 1);
		assert.equal(data.requests[0].note, 'big refactor');
		const approved = await admin(`/api/admin/requests/${data.requests[0].id}/approve`, { method: 'POST', body: { months: 1, note: 'enjoy' } });
		assert.equal(approved.status, 200);
		assert.equal((await admin(`/api/admin/requests/${data.requests[0].id}/reject`, { method: 'POST', body: {} })).status, 409);

		const me = await bob('/api/me');
		assert.equal(me.data.plan.id, 'pro');
		assert.ok(me.data.planExpiresAt > Date.now() + 29 * 24 * 3600_000);
		assert.equal(me.data.pendingRequest, null);
		assert.equal((await admin('/api/admin/activity')).data.activity.some((a: any) => a.action === 'subscription.approve'), true);
	});

	it('lets a user cancel a request, and an admin reject one', async () => {
		const bob = browser(base);
		await bob('/auth/login', { method: 'POST', body: { email: 'bob@example.com', password: 'correct horse' } });
		await bob('/api/me/subscription', { method: 'POST', body: { planId: 'max' } });
		await bob('/api/me/subscription/cancel', { method: 'POST' });
		assert.equal((await bob('/api/me')).data.pendingRequest, null);

		await bob('/api/me/subscription', { method: 'POST', body: { planId: 'max' } });
		const admin = browser(base);
		await admin('/auth/login', { method: 'POST', body: { email: 'admin@example.com', password: 'correct horse' } });
		const pending = (await admin('/api/admin/requests?status=pending')).data.requests[0];
		await admin(`/api/admin/requests/${pending.id}/reject`, { method: 'POST', body: { note: 'not now' } });
		const history = (await bob('/api/me/requests')).data.requests;
		assert.equal(history[0].status, 'rejected');
		assert.equal(history[0].adminNote, 'not now');
		assert.equal((await bob('/api/me')).data.plan.id, 'pro');
	});

	it('keeps at least one admin, and signs out disabled users', async () => {
		const admin = browser(base);
		const { data } = await admin('/auth/login', { method: 'POST', body: { email: 'admin@example.com', password: 'correct horse' } });
		assert.equal((await admin(`/api/admin/users/${data.user.id}`, { method: 'POST', body: { role: 'user' } })).status, 400);
		assert.equal((await admin(`/api/admin/users/${data.user.id}`, { method: 'DELETE' })).status, 400);

		const bob = browser(base);
		const signedIn = await bob('/auth/login', { method: 'POST', body: { email: 'bob@example.com', password: 'correct horse' } });
		const token = await editorToken(bob);
		assert.equal((await admin(`/api/admin/users/${signedIn.data.user.id}`, { method: 'POST', body: { status: 'disabled' } })).status, 200);
		assert.equal((await fetch(`${base}/v1/models`, { headers: bearer(token) })).status, 401);
		assert.equal((await bob('/auth/login', { method: 'POST', body: { email: 'bob@example.com', password: 'correct horse' } })).status, 403);
		await admin(`/api/admin/users/${signedIn.data.user.id}`, { method: 'POST', body: { status: 'active' } });
	});

	it('shows admins the AI server usage and lets them start, stop and restart it', async () => {
		const bob = browser(base);
		await bob('/auth/login', { method: 'POST', body: { email: 'bob@example.com', password: 'correct horse' } });
		assert.equal((await bob('/api/admin/ai/metrics')).status, 403, 'users cannot see the AI server');
		assert.equal((await bob('/api/admin/ai/stop', { method: 'POST', body: {} })).status, 403, 'users cannot stop it');

		const admin = browser(base);
		await admin('/auth/login', { method: 'POST', body: { email: 'admin@example.com', password: 'correct horse' } });
		const metrics = await admin('/api/admin/ai/metrics');
		assert.equal(metrics.status, 200);
		assert.equal(metrics.data.performance.tokensPerSecond, 11.5);
		assert.equal(typeof metrics.data.api.requests, 'number');

		const stopped = await admin('/api/admin/ai/stop', { method: 'POST', body: { reason: 'maintenance', model: 'ignored' } });
		assert.equal(stopped.status, 200);
		assert.deepEqual(JSON.parse(ai.received.at(-1)!.body), { reason: 'maintenance' });
		assert.equal((await admin('/api/admin/ai/start', { method: 'POST', body: { model: 'm' } })).status, 200);
		assert.deepEqual(JSON.parse(ai.received.at(-1)!.body), { model: 'm' });
		assert.equal((await admin('/api/admin/ai/restart', { method: 'POST', body: {} })).status, 200);
		assert.equal(ai.received.at(-1)!.url, '/nexora/restart');
		assert.equal((await admin('/api/admin/ai/stop', { method: 'POST', body: {}, origin: 'https://evil.example' })).status, 403, 'no cross-site stop');

		assert.equal((await bob('/api/admin/ai/offload', { method: 'POST', body: { enabled: false } })).status, 403, 'users cannot change expert offload');
		assert.equal((await admin('/api/admin/ai/offload', { method: 'POST', body: { enabled: 'no' } })).status, 400);
		assert.equal((await admin('/api/admin/ai/offload', { method: 'POST', body: { enabled: false, model: 'm', extra: 1 } })).status, 200);
		assert.deepEqual(JSON.parse(ai.received.at(-1)!.body), { enabled: false, model: 'm' });
		assert.equal((await admin('/api/admin/ai/watchdog', { method: 'POST', body: { minTokensPerSecond: 'bad' } })).status, 400);
		assert.equal((await admin('/api/admin/ai/watchdog', { method: 'POST', body: { enabled: false } })).status, 200);
		const actions = (await admin('/api/admin/activity')).data.activity.map((a: any) => a.action);
		for (const action of ['ai.stop', 'ai.start', 'ai.restart', 'ai.watchdog', 'ai.offload']) {
			assert.ok(actions.includes(action), `${action} is in the activity log`);
		}
		assert.equal(actions.filter((a: string) => a === 'ai.watchdog').length, 1, 'a refused change is not logged');
	});

	it('lets admins turn the AI server process on and off through its supervisor', async () => {
		const bob = browser(base);
		await bob('/auth/login', { method: 'POST', body: { email: 'bob@example.com', password: 'correct horse' } });
		assert.equal((await bob('/api/admin/ai/server')).status, 403, 'users cannot see it');
		assert.equal((await bob('/api/admin/ai/server/off', { method: 'POST', body: {} })).status, 403, 'users cannot turn it off');

		const admin = browser(base);
		await admin('/auth/login', { method: 'POST', body: { email: 'admin@example.com', password: 'correct horse' } });
		const status = await admin('/api/admin/ai/server');
		assert.equal(status.status, 200);
		assert.deepEqual(status.data, { supervisor: true, state: 'on', pid: 42, lines: ['hello'] });

		const off = await admin('/api/admin/ai/server/off', { method: 'POST', body: { reason: 'maintenance' } });
		assert.equal(off.data.state, 'off');
		assert.deepEqual(supervisor.received.at(-1)!, { method: 'POST', url: '/stop', body: { by: 'admin@example.com', reason: 'maintenance' } });
		assert.equal((await admin('/api/admin/ai/server/on', { method: 'POST', body: {} })).data.state, 'on');
		assert.equal(supervisor.received.at(-1)!.url, '/start');
		assert.equal((await admin('/api/admin/ai/server/restart', { method: 'POST', body: {} })).status, 200);
		assert.equal(supervisor.received.at(-1)!.url, '/restart');
		assert.equal((await admin('/api/admin/ai/server/off', { method: 'POST', body: {}, origin: 'https://evil.example' })).status, 403, 'no cross-site turn-off');

		const actions = (await admin('/api/admin/activity')).data.activity.map((a: any) => a.action);
		for (const action of ['ai.server.off', 'ai.server.on', 'ai.server.restart']) {
			assert.ok(actions.includes(action), `${action} is in the activity log`);
		}
	});

	it('says so when the supervisor is not running', async () => {
		const store = await openTestStore();
		const down = await createApiServer({ aiServerUrl: 'http://127.0.0.1:1', supervisorUrl: 'http://127.0.0.1:1', apiKeys: ['k'.repeat(24)], store, log: () => { } });
		const url = await listen(down);
		try {
			const key = { authorization: `Bearer ${'k'.repeat(24)}` };
			const status = await (await fetch(`${url}/api/admin/ai/server`, { headers: key })).json();
			assert.equal(status.supervisor, false);
			assert.match(status.error, /supervisor .* not reachable/);
			const on = await fetch(`${url}/api/admin/ai/server/on`, { method: 'POST', headers: key, body: '{}' });
			assert.equal(on.status, 502);
		} finally {
			down.close();
			await store.close();
		}
	});

	it('lets admins create username accounts, which sign in by username', async () => {
		const admin = browser(base);
		await admin('/auth/login', { method: 'POST', body: { email: 'admin@example.com', password: 'correct horse' } });
		assert.equal((await admin('/api/admin/users', { method: 'POST', body: { email: 'root', password: '1234567890', role: 'admin' } })).status, 201);
		const root = browser(base);
		const signedIn = await root('/auth/login', { method: 'POST', body: { email: 'Root', password: '1234567890' } });
		assert.equal(signedIn.status, 200);
		assert.equal(signedIn.data.user.role, 'admin');
		assert.equal((await browser(base)('/auth/register', { method: 'POST', body: { email: 'eve', password: 'correct horse' } })).status, 400, 'sign-up needs an email');
	});

	it('closes sign-ups when the admin says so', async () => {
		const admin = browser(base);
		await admin('/auth/login', { method: 'POST', body: { email: 'admin@example.com', password: 'correct horse' } });
		await admin('/api/admin/settings', { method: 'POST', body: { registration: 'closed' } });
		assert.equal((await browser(base)('/auth/register', { method: 'POST', body: { email: 'dan@example.com', password: 'correct horse' } })).status, 403);
		const created = await admin('/api/admin/users', { method: 'POST', body: { email: 'dan@example.com', password: 'correct horse', planId: 'pro' } });
		assert.equal(created.status, 201);
		assert.equal(created.data.user.planId, 'pro');
		await admin('/api/admin/settings', { method: 'POST', body: { registration: 'open' } });
	});
});

describe('customer portal', () => {
	const ai = fakeAiServer();
	const dir = mkdtempSync(join(tmpdir(), 'nexora-portal-'));
	const extensionFile = join(dir, 'nexora.vsix');
	let api: ApiServer, base: string;

	before(async () => {
		api = await createApiServer({ aiServerUrl: await listen(ai.server), extensionFile, log: () => { } });
		base = await listen(api);
		await browser(base)('/auth/register', { method: 'POST', body: { email: 'admin@example.com', password: 'correct horse' } });
	});

	after(() => {
		ai.server.close();
		api.close();
		rmSync(dir, { recursive: true, force: true });
	});

	async function signedIn(email: string): Promise<Browser> {
		const user = browser(base);
		const registered = await user('/auth/register', { method: 'POST', body: { email, password: 'correct horse' } });
		if (registered.status === 409) {
			await user('/auth/login', { method: 'POST', body: { email, password: 'correct horse' } });
		}
		return user;
	}

	it('sends the period a customer asks for to the admin, and refuses other periods', async () => {
		const cy = await signedIn('cy@example.com');
		assert.equal((await cy('/api/me/subscription', { method: 'POST', body: { planId: 'pro', months: 2 } })).status, 400);
		const asked = await cy('/api/me/subscription', { method: 'POST', body: { planId: 'pro', months: 6, note: 'team of 3' } });
		assert.equal(asked.status, 201);
		assert.equal(asked.data.request.months, 6);
		assert.equal((await cy('/api/me')).data.pendingRequest.months, 6);

		const admin = await signedIn('admin@example.com');
		const pending = (await admin('/api/admin/requests?status=pending')).data.requests;
		assert.equal(pending[0].months, 6);
		await admin(`/api/admin/requests/${pending[0].id}/approve`, { method: 'POST', body: { months: 6 } });
		assert.ok((await cy('/api/me')).data.planExpiresAt > Date.now() + 179 * 24 * 3600_000);
	});

	it('still takes requests without a period, as older VS Code extensions send them', async () => {
		const dee = await signedIn('dee@example.com');
		const asked = await dee('/api/me/subscription', { method: 'POST', body: { planId: 'max', note: '' } });
		assert.equal(asked.status, 201);
		assert.equal(asked.data.request.months, null);
	});

	it('shows customers the payment instructions an admin writes', async () => {
		const admin = await signedIn('admin@example.com');
		const eve = await signedIn('eve@example.com');
		assert.equal((await eve('/api/me')).data.billingNote, '');
		assert.equal((await eve('/api/admin/settings', { method: 'POST', body: { billingNote: 'free money' } })).status, 403);
		const saved = await admin('/api/admin/settings', { method: 'POST', body: { billingNote: 'Pay by transfer.\r\nReference: your email.\u0007' } });
		assert.equal(saved.status, 200);
		assert.equal((await eve('/api/me')).data.billingNote, 'Pay by transfer.\nReference: your email.');
		assert.equal((await admin('/api/admin/settings')).data.billingNote, 'Pay by transfer.\nReference: your email.');
	});

	it('gives each customer their own usage per day', async () => {
		const fay = await signedIn('fay@example.com');
		const id = (await fay('/api/me')).data.user.id;
		await api.store.addUsage(id, 100, 40, 'm');
		await api.store.addUsage(id, 10, 2, 'm');
		const { data } = await fay('/api/me/usage?days=7');
		assert.equal(data.days.length, 7);
		assert.equal(data.days.at(-1).outputTokens, 42);
		assert.equal(data.days.at(-1).requests, 2);
		const other = await signedIn('gus@example.com');
		assert.equal((await other('/api/me/usage')).data.days.reduce((n: number, d: any) => n + d.outputTokens, 0), 0, 'only their own usage');
		assert.equal((await fetch(`${base}/api/me/usage`)).status, 401);
	});

	it('signs out every other device but keeps this browser', async () => {
		const here = await signedIn('hal@example.com');
		const there = browser(base);
		await there('/auth/login', { method: 'POST', body: { email: 'hal@example.com', password: 'correct horse' } });
		assert.equal((await here('/api/me/sessions')).data.sessions.length, 2);
		assert.equal((await here('/api/me/sessions/revoke-others', { method: 'POST' })).status, 200);
		assert.equal((await there('/api/me')).status, 401);
		assert.equal((await here('/api/me')).status, 200);
		assert.equal((await here('/api/me/sessions')).data.sessions.length, 1);
	});

	it('makes API tokens that work as bearer tokens until revoked', async () => {
		const me = await signedIn('ida@example.com');
		assert.equal((await me('/api/me/tokens', { method: 'POST', body: { name: '', days: 30 } })).status, 400, 'needs a name');
		assert.equal((await me('/api/me/tokens', { method: 'POST', body: { name: 'ci', days: 12 } })).status, 400, 'only the offered lifetimes');
		const made = await me('/api/me/tokens', { method: 'POST', body: { name: 'ci', days: 30 } });
		assert.equal(made.status, 201);
		assert.match(made.data.token, /^nexora_pat_/);
		assert.equal(made.data.info.label, 'ci');
		assert.ok(made.data.info.expiresAt > Date.now() + 29 * 86_400_000);
		const forever = await me('/api/me/tokens', { method: 'POST', body: { name: 'forever', days: 0 } });
		assert.equal(forever.data.info.expiresAt, null);

		const auth = { authorization: `Bearer ${made.data.token}` };
		assert.equal((await fetch(`${base}/v1/models`, { headers: auth })).status, 200, 'the token uses the model');
		assert.equal((await fetch(`${base}/api/me/tokens`, { method: 'POST', headers: auth, body: JSON.stringify({ name: 'more', days: 30 }) })).status, 403, 'a token cannot make tokens');

		const copyOf = (id: number, password: string) => me(`/api/me/tokens/${id}/copy`, { method: 'POST', body: { password } });
		assert.equal((await copyOf(made.data.info.id, 'wrong password')).status, 400, 'copying needs the password');
		const copied = await copyOf(made.data.info.id, 'correct horse');
		assert.equal(copied.status, 200);
		assert.equal(copied.data.token, made.data.token, 'the same token comes back');
		assert.equal((await fetch(`${base}/api/me/tokens/${made.data.info.id}/copy`, { method: 'POST', headers: auth, body: JSON.stringify({ password: 'correct horse' }) })).status, 403, 'not with a token');

		const list = (await me('/api/me/tokens')).data;
		assert.deepEqual(list.tokens.map((t: any) => t.label).sort(), ['ci', 'forever']);
		assert.ok(list.tokens.every((t: any) => t.copyable === true));
		assert.ok(!(await me('/api/me/sessions')).data.sessions.some((s: any) => s.kind === 'token'), 'tokens are not devices');

		await me('/api/me/sessions/revoke-others', { method: 'POST' });
		assert.equal((await fetch(`${base}/v1/models`, { headers: auth })).status, 200, 'signing out other devices keeps tokens');
		assert.equal((await me('/api/me/password', { method: 'POST', body: { current: 'correct horse', password: 'battery staple' } })).status, 200);
		assert.equal((await fetch(`${base}/v1/models`, { headers: auth })).status, 200, 'changing the password keeps tokens');

		assert.equal((await me(`/api/me/tokens/${made.data.info.id}/revoke`, { method: 'POST' })).status, 200);
		assert.equal((await fetch(`${base}/v1/models`, { headers: auth })).status, 401, 'a revoked token stops working');
		const other = await signedIn('jay@example.com');
		assert.equal((await other(`/api/me/tokens/${forever.data.info.id}/revoke`, { method: 'POST' })).status, 404, 'only your own tokens');
		assert.equal((await other(`/api/me/tokens/${forever.data.info.id}/copy`, { method: 'POST', body: { password: 'correct horse' } })).status, 404, 'only your own tokens are copied');
	});

	it('offers the extension for download only when the file is there', async () => {
		assert.equal((await fetch(`${base}/download/nexora.vsix`)).status, 404);
		assert.equal((await (await fetch(`${base}/api/public`)).json()).extension, null);
		writeFileSync(extensionFile, 'PK fake vsix');
		const res = await fetch(`${base}/download/nexora.vsix`);
		assert.equal(res.status, 200);
		assert.match(res.headers.get('content-disposition')!, /attachment; filename="nexora\.vsix"/);
		assert.equal(await res.text(), 'PK fake vsix');
		const ivy = await signedIn('ivy@example.com');
		assert.deepEqual({ ...(await ivy('/api/me')).data.extension, updatedAt: 0 }, { url: '/download/nexora.vsix', size: 12, updatedAt: 0, version: null, id: null });
	});

	it('tells the extension which version it offers, read from the .vsix', async () => {
		writeFileSync(extensionFile, makeZip({ 'extension/package.json': JSON.stringify({ publisher: 'nexora', name: 'nexora', version: '0.2.0' }) }));
		const body = await (await fetch(`${base}/api/extension`)).json();
		assert.equal(body.extension.version, '0.2.0');
		assert.equal(body.extension.id, 'nexora.nexora');
		writeFileSync(extensionFile, makeZip({ 'extension/package.json': JSON.stringify({ publisher: 'nexora', name: 'nexora', version: '0.2.10' }) }));
		assert.equal((await (await fetch(`${base}/api/extension`)).json()).extension.version, '0.2.10');
	});
});

describe('importSqlite', () => {
	it('copies the accounts of the old SQLite database, keeping ids, and only into an empty one', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'nexora-import-'));
		const file = join(dir, 'nexora.db');
		const store = await openTestStore();
		try {
			const old = new DatabaseSync(file);
			old.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL DEFAULT '',
				password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user', status TEXT NOT NULL DEFAULT 'active', plan_id TEXT,
				plan_expires_at INTEGER, created_at INTEGER NOT NULL, last_seen_at INTEGER);
				CREATE TABLE subscription_requests (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, plan_id TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
				status TEXT NOT NULL DEFAULT 'pending', admin_note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, decided_at INTEGER, decided_by INTEGER, expires_at INTEGER);
				CREATE TABLE usage (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, t INTEGER NOT NULL, prompt_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, model TEXT NOT NULL DEFAULT '');
				CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
				INSERT INTO users (id, email, password_hash, role, plan_id, created_at) VALUES (7, 'old@example.com', 'hash', 'admin', 'pro', 1);
				INSERT INTO subscription_requests (id, user_id, plan_id, created_at) VALUES (3, 7, 'max', 2);
				INSERT INTO usage (user_id, t, prompt_tokens, output_tokens) VALUES (7, ${Date.now()}, 5, 6);
				INSERT INTO settings VALUES ('billingNote', '"Pay later"');`);
			old.close();
			assert.match(await importSqlite(store, file, false), /1 users.*1 subscription_requests.*1 usage_log.*1 settings/);
			const user = (await store.userByEmail('OLD@example.com'))!;
			assert.deepEqual([user.id, user.role, user.planId], [7, 'admin', 'pro']);
			assert.equal((await store.pendingRequest(7))?.months, null);
			assert.equal(await store.setting('billingNote', ''), 'Pay later');
			assert.equal((await store.plans()).length, 3, 'the default plans stay when the old database has none');
			await assert.rejects(importSqlite(store, file, false), /already has 1 account/);
			assert.match(await importSqlite(store, file, true), /1 users/);
		} finally {
			await store.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('usageCounter', () => {
	const encode = (text: string) => new TextEncoder().encode(text);

	it('uses the usage the server reports, even across chunk boundaries', () => {
		const counter = usageCounter(true);
		counter.write(encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\ndata: {"choices":[],"usa'));
		counter.write(encode('ge":{"prompt_tokens":7,"completion_tokens":3}}\n\ndata: [DONE]\n\n'));
		assert.deepEqual(counter.result(), { promptTokens: 7, outputTokens: 3 });
	});

	it('counts streamed pieces when the stream stops before the usage', () => {
		const counter = usageCounter(true);
		counter.write(encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\ndata: {"choices":[{"delta":{"content":"b"}}]}\n\n'));
		assert.deepEqual(counter.result(), { promptTokens: undefined, outputTokens: 2 });
	});

	it('reads the usage of a whole JSON response', () => {
		const counter = usageCounter(false);
		counter.write(encode('{"choices":[],"usage":{"prompt_tokens":4,'));
		counter.write(encode('"completion_tokens":9}}'));
		assert.deepEqual(counter.result(), { promptTokens: 4, outputTokens: 9 });
	});
});

describe('isAllowedRedirect', () => {
	it('allows editor URL schemes and loopback, not web sites', () => {
		assert.equal(isAllowedRedirect('vscode://nexora.nexora/auth'), true);
		assert.equal(isAllowedRedirect('cursor://nexora.nexora/auth?windowId=2'), true);
		assert.equal(isAllowedRedirect('http://127.0.0.1:5123/cb'), true);
		assert.equal(isAllowedRedirect('https://evil.example/cb'), false);
		assert.equal(isAllowedRedirect('javascript:alert(1)'), false);
		assert.equal(isAllowedRedirect('not a url'), false);
	});
});

describe('startupProblem', () => {
	it('allows anything in development', () => {
		assert.equal(startupProblem({}, []), undefined);
		assert.equal(startupProblem({ NEXORA_AUTH: 'off' }, []), undefined);
	});

	it('rejects an unknown auth mode', () => {
		assert.match(startupProblem({ NEXORA_AUTH: 'none' }, []) ?? '', /NEXORA_AUTH/);
	});

	it('in production, needs admin emails and long keys, and refuses open access', () => {
		const env = { NEXORA_PRODUCTION: '1', NEXORA_ADMIN_EMAILS: 'a@example.com', NEXORA_MYSQL_PASSWORD: 'a long database password' };
		assert.equal(startupProblem(env, []), undefined);
		assert.match(startupProblem({ ...env, NEXORA_MYSQL_PASSWORD: '' }, []) ?? '', /NEXORA_MYSQL_PASSWORD/);
		assert.match(startupProblem({ ...env, NEXORA_MYSQL_PASSWORD: 'nexora-dev' }, []) ?? '', /NEXORA_MYSQL_PASSWORD/);
		assert.match(startupProblem({ ...env, NEXORA_ADMIN_EMAILS: '' }, []) ?? '', /NEXORA_ADMIN_EMAILS/);
		assert.match(startupProblem(env, ['short']) ?? '', /at least 24 characters/);
		assert.match(startupProblem({ ...env, NEXORA_AUTH: 'off' }, []) ?? '', /not allowed in production/);
		assert.equal(startupProblem({ NEXORA_REQUIRE_API_KEYS: '1', NEXORA_ADMIN_EMAILS: 'a@example.com', NEXORA_MYSQL_PASSWORD: 'secret' }, ['x'.repeat(32)]), undefined);
	});
});

describe('default admin', () => {
	it('creates root / 1234567890 once, and can sign in with it', async () => {
		const store = await openTestStore();
		assert.match(await seedDefaultAdmin(store, {}) ?? '', /created: root/);
		const api = await createApiServer({ aiServerUrl: 'http://127.0.0.1:1', store, log: () => { } });
		const base = await listen(api);
		try {
			const root = browser(base);
			const signedIn = await root('/auth/login', { method: 'POST', body: { email: 'root', password: '1234567890' } });
			assert.equal(signedIn.status, 200);
			assert.equal(signedIn.data.user.role, 'admin');
			// Once the admin deletes or changes it, a restart leaves it alone.
			await store.deleteUser(signedIn.data.user.id);
			assert.equal(await seedDefaultAdmin(store, {}), undefined);
			assert.equal(await store.userByEmail('root'), undefined);
		} finally {
			api.close();
			await store.close();
		}
	});

	it('can be turned off, and needs a chosen password in production', async () => {
		const off = await openTestStore();
		assert.equal(await seedDefaultAdmin(off, { NEXORA_DEFAULT_ADMIN: '' }), undefined);
		assert.equal(await off.countUsers(), 0);
		const prod = await openTestStore();
		assert.match(await seedDefaultAdmin(prod, { NEXORA_PRODUCTION: '1' }) ?? '', /set NEXORA_DEFAULT_ADMIN_PASSWORD/);
		assert.equal(await prod.countUsers(), 0);
		assert.match(await seedDefaultAdmin(prod, { NEXORA_PRODUCTION: '1', NEXORA_DEFAULT_ADMIN_PASSWORD: 'a long chosen secret' }) ?? '', /created: root$/);
		await off.close();
		await prod.close();
	});
});

describe('webChatBody thinking level', () => {
	const messages = [{ role: 'user', content: 'hi' }];

	it('passes a chosen level on to the AI server', () => {
		assert.equal(JSON.parse(webChatBody({ messages, reasoning_effort: 'low' })).reasoning_effort, 'low');
	});

	it('leaves the level out when none is chosen, so the model uses its default', () => {
		assert.equal('reasoning_effort' in JSON.parse(webChatBody({ messages })), false);
	});

	it('refuses an unknown level', () => {
		assert.throws(() => webChatBody({ messages, reasoning_effort: 'turbo' }), (err: { status?: number }) => err.status === 400);
	});

	it('passes a chosen model on, and leaves it out for the default', () => {
		assert.equal(JSON.parse(webChatBody({ messages, model: 'qwen4-35b-a3b-q4_k_m' })).model, 'qwen4-35b-a3b-q4_k_m');
		assert.equal('model' in JSON.parse(webChatBody({ messages })), false);
	});

	it('refuses a model that is not a model id', () => {
		assert.throws(() => webChatBody({ messages, model: 42 }), (err: { status?: number }) => err.status === 400);
		assert.throws(() => webChatBody({ messages, model: 'a b\nc' }), (err: { status?: number }) => err.status === 400);
	});
});
