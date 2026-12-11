/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Arrow. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The public Arrow API: accounts, plans and the admin console's data, and model traffic forwarded to the AI server.
 * One route table on standard Request and Response; the Next.js route handlers (src/app) hand their requests to it,
 * and the tests call it directly. The web pages themselves are Next.js pages, not part of this table.
 */

import { randomBytes } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { Readable } from 'node:stream';
import {
	dummyPasswordHash, FailureLimiter, hashPassword, isAllowedRedirect, isValidChallenge, normalizeEmail, normalizeLogin, openSecret, passwordProblem, pkceMatches, sealSecret,
	verifyPassword,
} from './auth.ts';
import {
	clientIp, cleanNote, cleanText, type ConnectionInfo, cookie, corsHeaders, describeBrowser, HttpError, httpError, isHttps, json, type JsonObject, maxFormBytes,
	readBody, readCookies, readJson, sameOrigin,
} from './http.ts';
import { day, hour, type Plan, type Session, Store, type User, type UserChange } from './store.ts';
import { type Counted, usageCounter } from './usage.ts';
import { VsixReader } from './vsix.ts';

/** OpenAI-compatible routes forwarded to the AI server as they are. */
const inferenceRoutes = new Set(['/v1/chat/completions', '/v1/completions', '/v1/embeddings', '/infill']);
export const sessionCookie = 'nexora_session';
const webSessionTtl = 30 * day;
const editorSessionTtl = 365 * day;
/** How long a new API token may last, in days; 0: it does not expire. */
const tokenDays = [7, 30, 90, 365, 0];
/** API tokens one user may have at once. */
const maxTokens = 20;
/** The periods a user may ask for a plan for, in months. */
const requestMonths = [1, 3, 6, 12];

export type AuthMode = 'accounts' | 'off';

export interface ApiOptions {
	/** Base URL of the AI server, e.g. http://ai-server:8680. */
	aiServerUrl: string;
	/** Base URL of the AI server's supervisor, which turns it on and off. Port 8681 on the AI server's host by default. */
	supervisorUrl?: string;
	/** Static service keys. They may use the model and the admin routes. */
	apiKeys?: string[];
	/** Accounts database (MySQL). The caller opens it and closes it. */
	store: Store;
	/** accounts: model routes need a signed-in user or an API key. off: anyone may use the model. */
	auth?: AuthMode;
	/** Accounts with these emails are admins. When empty, the first account registered is. */
	adminEmails?: string[];
	/**
	 * 32-byte key that encrypts API tokens, so their owners can copy them again. Without one, a random key for this
	 * process: tokens made then cannot be copied after a restart.
	 */
	tokenKey?: Buffer;
	/** The Arrow extension (nexora.vsix) offered at /download/nexora.vsix, when the file exists. */
	extensionFile?: string;
	log?: (line: string) => void;
}

export interface Api {
	/** Answers one request. `info` carries what the Request itself does not: the client's address. */
	handle(request: Request, info?: ConnectionInfo): Promise<Response>;
	readonly store: Store;
	readonly options: Readonly<ApiOptions>;
	/** Stops the timers. The store stays open: whoever opened it closes it. */
	close(): void;
}

type Access = 'public' | 'model' | 'user' | 'admin';

type Caller =
	| { kind: 'key' }
	| { kind: 'user'; user: User; session: Session; viaCookie?: boolean };

type UserCaller = Extract<Caller, { kind: 'user' }>;

interface Context<W> {
	request: Request;
	info: ConnectionInfo;
	who: W;
	params: string[];
	query: URLSearchParams;
	body: () => Promise<JsonObject>;
}

type Handler<W> = (ctx: Context<W>) => Response | Promise<Response>;

/** Who each access level lets through. */
interface Callers {
	public: undefined;
	model: Caller | undefined;
	user: UserCaller;
	admin: Caller;
}

type Route = { [A in Access]: [method: string, pattern: string | RegExp, access: A, handler: Handler<Callers[A]>] }[Access];

const route = <A extends Access>(method: string, pattern: string | RegExp, access: A, handler: Handler<Callers[A]>) => [method, pattern, access, handler] as Route;

/** The admin's account, when an admin (not an API key) is asking. */
const adminUser = (who: Caller): User | undefined => who.kind === 'user' ? who.user : undefined;

export async function createApi(options: ApiOptions): Promise<Api> {
	const ai = options.aiServerUrl.replace(/\/+$/, '');
	const supervisor = (options.supervisorUrl || defaultSupervisorUrl(ai)).replace(/\/+$/, '');
	const keys = new Set(options.apiKeys ?? []);
	const store = options.store;
	const authMode: AuthMode = options.auth ?? 'accounts';
	const adminEmails = new Set((options.adminEmails ?? []).map(e => e.toLowerCase()));
	const log = options.log ?? (line => console.log(line));
	const startedAt = Date.now();
	const stats = { requests: 0, inFlight: 0, errors: 0 };
	const signInFailures = new FailureLimiter({ max: 10, windowMs: 10 * 60_000 });
	const vsix = options.extensionFile ? new VsixReader(options.extensionFile) : undefined;
	const tokenKey = options.tokenKey ?? randomBytes(32);

	for (const email of adminEmails) {
		const user = await store.userByEmail(email);
		if (user && user.role !== 'admin') {
			await store.updateUser(user.id, { role: 'admin' });
			await store.audit(undefined, 'user.promote', `${email} is in NEXORA_ADMIN_EMAILS`);
		}
	}
	const pruneTimer = setInterval(() => void store.pruneExpired().catch(err => log(`${new Date().toISOString()} prune failed: ${(err as Error).message}`)), hour);
	pruneTimer.unref();

	// --- Model traffic -----------------------------------------------------------------------------

	/**
	 * Forwards a request to the AI server and streams its answer back. With `meter`, counts the tokens on the way and
	 * reports them once the answer ends, or when the client stops reading.
	 */
	async function forward(request: Request, aiPath: string, body?: string, meter?: (counted: Counted) => void): Promise<Response> {
		const upstream = new AbortController();
		const onAbort = () => upstream.abort();
		request.signal.addEventListener('abort', onAbort, { once: true });
		let response: Response;
		try {
			response = await fetch(`${ai}${aiPath}`, {
				method: request.method,
				headers: body === undefined ? {} : { 'content-type': 'application/json' },
				body,
				signal: upstream.signal,
			});
		} catch (err) {
			request.signal.removeEventListener('abort', onAbort);
			if (request.signal.aborted) {
				return new Response(null, { status: 499 });
			}
			const error = err as Error & { cause?: { code?: string } };
			throw httpError(502, `The AI server at ${ai} is not reachable: ${error.cause?.code ?? error.message}`);
		}
		const contentType = response.headers.get('content-type') ?? 'application/json';
		const headers = { ...corsHeaders, 'content-type': contentType, 'cache-control': 'no-cache' };
		if (!response.body || [204, 205, 304].includes(response.status)) {
			request.signal.removeEventListener('abort', onAbort);
			return new Response(null, { status: response.status, headers });
		}
		const counter = meter && response.ok ? usageCounter(contentType.includes('event-stream')) : undefined;
		let finished = false;
		const finish = () => {
			if (!finished) {
				finished = true;
				request.signal.removeEventListener('abort', onAbort);
				if (counter) {
					meter!(counter.result());
				}
			}
		};
		const reader = response.body.getReader();
		const stream = new ReadableStream<Uint8Array>({
			async pull(controller) {
				try {
					const { done, value } = await reader.read();
					if (done) {
						finish();
						controller.close();
						return;
					}
					counter?.write(value);
					controller.enqueue(value);
				} catch (err) {
					finish();
					controller.error(err);
				}
			},
			async cancel(reason) {
				finish();
				upstream.abort();
				await reader.cancel(reason).catch(() => { });
			},
		});
		return new Response(stream, { status: response.status, headers });
	}

	async function aiJson(path: string, timeoutMs = 3000): Promise<JsonObject> {
		const response = await fetch(`${ai}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
		return response.json();
	}

	/** Calls the AI server's supervisor. Errors carry the status to answer with. */
	async function supervisorCall(path: string, body?: unknown, timeoutMs = 5000): Promise<JsonObject> {
		let response: Response;
		try {
			response = await fetch(`${supervisor}${path}`, {
				method: body === undefined ? 'GET' : 'POST',
				headers: body === undefined ? {} : { 'content-type': 'application/json' },
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: AbortSignal.timeout(timeoutMs),
			});
		} catch (err) {
			const error = err as Error & { cause?: { code?: string } };
			throw httpError(502, `The AI server's supervisor at ${supervisor} is not reachable (${error.cause?.code ?? error.message}), so the AI server cannot be turned on or off from here.`);
		}
		const result = await response.json().catch(() => ({})) as JsonObject;
		if (!response.ok) {
			throw httpError(response.status, result.error?.message ?? `The supervisor answered HTTP ${response.status}.`);
		}
		return result;
	}

	function unreachable(err: unknown) {
		const error = err as Error & { cause?: { code?: string } };
		return error.cause?.code ?? error.message;
	}

	async function aiState(): Promise<JsonObject> {
		return aiJson('/nexora/status').catch(err => ({ engine: 'unreachable', error: unreachable(err) }));
	}

	// --- Who is asking -----------------------------------------------------------------------------

	/**
	 * The caller: { kind: 'key' } for a static API key, { kind: 'user', user, session } for a signed-in user, or
	 * undefined. A bearer token that is not valid is an error, not "anonymous". The browser's cookie counts only on
	 * the account and admin routes (cookies: true), never on the model routes.
	 */
	async function caller(request: Request, { cookies }: { cookies: boolean }): Promise<Caller | undefined> {
		const header = request.headers.get('authorization') ?? '';
		if (header) {
			const token = header.replace(/^Bearer\s+/i, '').trim();
			if (keys.has(token)) {
				return { kind: 'key' };
			}
			const found = await store.sessionFor(token);
			if (!found || found.session.kind === 'web') {
				throw httpError(401, 'Your sign-in has expired or is not valid. Sign in to Arrow again.', 'invalid_token');
			}
			return { kind: 'user', ...found };
		}
		if (cookies) {
			const found = await store.sessionFor(readCookies(request)[sessionCookie]);
			if (found?.session.kind === 'web') {
				return { kind: 'user', ...found, viaCookie: true };
			}
		}
		return undefined;
	}

	/** access: public, model (whoever the auth mode lets use the model), user (signed in), admin. */
	async function authorize(request: Request, access: Access): Promise<Caller | undefined> {
		const who = access === 'public' ? undefined : await caller(request, { cookies: access !== 'model' });
		if (who?.kind === 'user' && who.user.status !== 'active') {
			throw httpError(403, 'Your Arrow account is disabled. Contact your administrator.', 'account_disabled');
		}
		if (who?.kind === 'user' && who.viaCookie && request.method !== 'GET' && !sameOrigin(request)) {
			throw httpError(403, 'Cross-site request refused.');
		}
		if (access === 'model' && !who && (authMode !== 'off' || keys.size > 0)) {
			throw httpError(401, 'Sign in to Arrow to use the model: run "Arrow: Sign In" in VS Code.', 'not_signed_in');
		}
		if (access === 'user' && who?.kind !== 'user') {
			throw httpError(401, 'Sign in first.', 'not_signed_in');
		}
		if (access === 'admin' && !(who?.kind === 'key' || (who?.kind === 'user' && who.user.role === 'admin'))) {
			throw httpError(who ? 403 : 401, who ? 'Only administrators can do this.' : 'Sign in first.', who ? 'forbidden' : 'not_signed_in');
		}
		return who;
	}

	// --- Accounts ----------------------------------------------------------------------------------

	async function usageState(user: User, plan: Plan | undefined) {
		const now = Date.now();
		const window = async (length: number, limit: number | null) => {
			const used = await store.usageSince(user.id, now - length);
			return { ...used, limit, resetsAt: used.oldest ? used.oldest + length : null };
		};
		return { fiveHour: await window(5 * hour, plan?.fiveHourTokens ?? null), weekly: await window(7 * day, plan?.weeklyTokens ?? null) };
	}

	async function account(user: User) {
		const plan = await store.effectivePlan(user);
		const subscribed = !!user.planId && plan?.id === user.planId;
		return {
			user,
			plan,
			subscribed,
			planExpiresAt: subscribed ? user.planExpiresAt : null,
			usage: await usageState(user, plan),
			pendingRequest: await store.pendingRequest(user.id) ?? null,
			plans: await store.plans({ activeOnly: true }),
			billingNote: await store.setting('billingNote', ''),
			extension: extensionInfo(),
		};
	}

	/**
	 * The extension file people can download, or null when the server has none. Checked each time, so it can be added
	 * or replaced while running. version and id come from the file itself (null when it is not a readable .vsix): the
	 * extension compares the version with its own to offer the update.
	 */
	function extensionInfo() {
		if (!options.extensionFile) {
			return null;
		}
		try {
			const stat = statSync(options.extensionFile);
			if (!stat.isFile()) {
				return null;
			}
			const identity = vsix?.identity();
			return { url: '/download/nexora.vsix', size: stat.size, updatedAt: Math.round(stat.mtimeMs), version: identity?.version ?? null, id: identity?.id ?? null };
		} catch {
			return null;
		}
	}

	/** Refuses a model request when the user has used up a window of their plan. */
	async function checkLimits(user: User) {
		const plan = await store.effectivePlan(user);
		const usage = await usageState(user, plan);
		for (const [label, window] of [['5-hour', usage.fiveHour], ['weekly', usage.weekly]] as const) {
			if (window.limit !== null && window.outputTokens >= window.limit) {
				const resets = window.resetsAt ? ` It frees up from ${new Date(window.resetsAt).toUTCString()}.` : '';
				const message = window.limit === 0
					? `Your ${plan!.name} plan does not include model use. Ask for another plan on your account page.`
					: `You have used your ${plan!.name} plan's ${label} limit of ${window.limit.toLocaleString('en-US')} tokens.${resets} For more, ask for a bigger plan on your account page.`;
				const err = httpError(429, message, 'usage_limit');
				err.retryAfter = window.resetsAt ? Math.max(1, Math.ceil((window.resetsAt - Date.now()) / 1000)) : undefined;
				throw err;
			}
		}
	}

	/** Records the tokens of one model request against the user's plan, once the answer has ended. */
	function meterFor(user: User, raw: string, model: string) {
		return (counted: Counted) => void store.addUsage(user.id, counted.promptTokens ?? Math.ceil(raw.length / 4), counted.outputTokens, model)
			.catch(err => log(`${new Date().toISOString()} usage not recorded for user ${user.id}: ${(err as Error).message}`));
	}

	/** Starts a browser session; returns the Set-Cookie header for it. */
	async function startWebSession(request: Request, info: ConnectionInfo, user: User): Promise<Record<string, string>> {
		const token = await store.createSession(user.id, 'web', describeBrowser(request), webSessionTtl);
		return { 'set-cookie': cookie(sessionCookie, token, { maxAge: webSessionTtl / 1000, secure: isHttps(request, info) }) };
	}

	function guardSignIn(request: Request, info: ConnectionInfo, email?: string) {
		const ip = clientIp(request, info);
		const wait = Math.max(signInFailures.blockedFor(ip), email ? signInFailures.blockedFor(email) : 0);
		if (wait > 0) {
			const err = httpError(429, `Too many attempts. Try again in ${Math.ceil(wait / 60)} minute(s).`, 'rate_limited');
			err.retryAfter = wait;
			throw err;
		}
		return {
			fail: () => { signInFailures.fail(ip); if (email) { signInFailures.fail(email); } },
			succeed: () => { if (email) { signInFailures.succeed(email); } },
		};
	}

	/** Checks the admin console's changes to a user, so the server always keeps an active admin. */
	async function checkAdminChange(actor: User | undefined, target: User, change: UserChange & { delete?: boolean }) {
		const losesAdmin = target.role === 'admin' && ((change.role && change.role !== 'admin') || (change.status && change.status !== 'active') || change.delete);
		if (!losesAdmin) {
			return;
		}
		if (actor?.id === target.id) {
			throw httpError(400, 'You cannot remove your own admin access, or disable or delete yourself. Ask another admin.');
		}
		if (await store.countUsers("role = 'admin' AND status = 'active'") <= 1) {
			throw httpError(400, 'This is the last active admin. Make someone else an admin first.');
		}
	}

	/** How many users are on each plan now, counting expired subscriptions as the default plan. */
	async function planCounts() {
		const counts = new Map<string | undefined, number>();
		for (const user of await store.listUsers({ limit: 1_000_000 })) {
			const id = (await store.effectivePlan(user))?.id;
			counts.set(id, (counts.get(id) ?? 0) + 1);
		}
		return counts;
	}

	// --- Routes ------------------------------------------------------------------------------------

	const routes: Route[] = [
		// What the public landing page shows: the plans on offer and whether people may sign up.
		route('GET', '/api/public', 'public', async () => json(200, {
			plans: (await store.plans({ activeOnly: true })).map(({ id, name, description, price, fiveHourTokens, weeklyTokens, isDefault }) => ({ id, name, description, price, fiveHourTokens, weeklyTokens, isDefault })),
			registration: await store.setting('registration', 'open'),
			extension: extensionInfo(),
		})),
		// The extension's version on offer, which the extension checks to offer an update. Cheap: no database.
		route('GET', '/api/extension', 'public', async () => json(200, { extension: extensionInfo() })),
		route('GET', '/download/nexora.vsix', 'public', async () => {
			const info = extensionInfo();
			if (!info) {
				throw httpError(404, 'The Arrow extension is not available for download on this server. Ask your administrator for nexora.vsix.');
			}
			const file = Readable.toWeb(createReadStream(options.extensionFile!)) as ReadableStream<Uint8Array>;
			return new Response(file, {
				status: 200,
				headers: {
					'content-type': 'application/octet-stream',
					'content-length': String(info.size),
					'content-disposition': 'attachment; filename="nexora.vsix"',
					'cache-control': 'no-cache',
					'x-content-type-options': 'nosniff',
				},
			});
		}),

		route('GET', '/health', 'public', async () => {
			const aiStatus = await aiState();
			const ok = aiStatus.engine !== 'unreachable';
			return json(ok ? 200 : 503, { status: ok ? 'ok' : 'degraded', ai: aiStatus, auth: authMode });
		}),

		// Sign-in
		route('POST', '/auth/register', 'public', async ({ request, info, body }) => {
			const input = await body();
			const email = normalizeEmail(input.email);
			const guard = guardSignIn(request, info);
			if (await store.setting('registration', 'open') !== 'open') {
				throw httpError(403, 'New accounts are closed on this server. Ask your administrator for an account.');
			}
			if (!email) {
				throw httpError(400, 'Enter a valid email address.');
			}
			const problem = passwordProblem(input.password);
			if (problem) {
				throw httpError(400, problem);
			}
			if (await store.userByEmail(email)) {
				guard.fail();
				throw httpError(409, 'An account with this email already exists. Sign in instead.');
			}
			const firstAdmin = adminEmails.size === 0 && await store.countUsers() === 0;
			const role = adminEmails.has(email) || firstAdmin ? 'admin' : 'user';
			const user = await store.createUser({ email, name: cleanText(input.name, 80), passwordHash: await hashPassword(input.password), role });
			await store.audit(user, 'user.register', role === 'admin' ? 'as admin' : '');
			return json(201, { user }, await startWebSession(request, info, user));
		}),
		route('POST', '/auth/login', 'public', async ({ request, info, body }) => {
			const input = await body();
			const email = normalizeLogin(input.email);
			const guard = guardSignIn(request, info, email);
			const user = email ? await store.userByEmail(email) : undefined;
			const ok = await verifyPassword(String(input.password ?? ''), user ? await store.passwordHash(user.id) : await dummyPasswordHash());
			if (!user || !ok) {
				guard.fail();
				throw httpError(401, 'That email and password do not match an account.');
			}
			guard.succeed();
			if (user.status !== 'active') {
				throw httpError(403, 'Your Arrow account is disabled. Contact your administrator.', 'account_disabled');
			}
			return json(200, { user }, await startWebSession(request, info, user));
		}),
		route('POST', '/auth/logout', 'public', async ({ request, info }) => {
			const token = readCookies(request)[sessionCookie];
			if (token) {
				await store.deleteSessionByToken(token);
			}
			return json(200, { ok: true }, { 'set-cookie': cookie(sessionCookie, '', { maxAge: 0, secure: isHttps(request, info) }) });
		}),
		// The signed-in browser makes a one-time code for the editor, bound to the editor's PKCE challenge.
		route('POST', '/auth/authorize', 'user', async ({ who, body }) => {
			const input = await body();
			if (!isValidChallenge(input.code_challenge)) {
				throw httpError(400, 'This sign-in link is incomplete. Start again from VS Code.');
			}
			if (input.redirect_uri && !isAllowedRedirect(input.redirect_uri)) {
				throw httpError(400, 'This sign-in link points to an address Arrow does not send codes to. Start again from VS Code.');
			}
			const code = await store.createAuthCode(who.user.id, input.code_challenge, cleanText(input.label, 80) || 'VS Code');
			let redirectTo = null;
			if (input.redirect_uri) {
				const target = new URL(input.redirect_uri);
				target.searchParams.set('code', code);
				target.searchParams.set('state', String(input.state ?? ''));
				redirectTo = target.toString();
			}
			return json(200, { code, redirect: redirectTo });
		}),
		// The editor trades the code and its PKCE verifier for a long-lived token.
		route('POST', '/auth/token', 'public', async ({ request, info, body }) => {
			const input = await body();
			const guard = guardSignIn(request, info);
			const grant = typeof input.code === 'string' ? await store.takeAuthCode(input.code.trim()) : undefined;
			if (!grant || !pkceMatches(input.code_verifier, grant.challenge)) {
				guard.fail();
				throw httpError(400, 'That sign-in code is not valid or has expired. Sign in again.', 'invalid_grant');
			}
			const user = await store.user(grant.userId);
			if (!user || user.status !== 'active') {
				throw httpError(403, 'Your Arrow account is disabled. Contact your administrator.', 'account_disabled');
			}
			const token = await store.createSession(user.id, 'vscode', grant.label, editorSessionTtl);
			await store.audit(user, 'session.create', grant.label);
			return json(200, { token, user });
		}),
		route('POST', '/auth/revoke', 'user', async ({ who }) => {
			await store.deleteSession(who.user.id, who.session.id);
			return json(200, { ok: true });
		}),

		// The signed-in user's own account
		route('GET', '/api/me', 'user', async ({ who }) => json(200, { ...await account(who.user), registration: await store.setting('registration', 'open') })),
		route('POST', '/api/me', 'user', async ({ who, body }) => {
			const input = await body();
			const user = await store.updateUser(who.user.id, { name: cleanText(input.name, 80) });
			return json(200, { user });
		}),
		route('POST', '/api/me/password', 'user', async ({ request, info, who, body }) => {
			const input = await body();
			const guard = guardSignIn(request, info, who.user.email);
			if (!await verifyPassword(String(input.current ?? ''), await store.passwordHash(who.user.id))) {
				guard.fail();
				throw httpError(400, 'Your current password is not right.');
			}
			const problem = passwordProblem(input.password);
			if (problem) {
				throw httpError(400, problem);
			}
			await store.updateUser(who.user.id, { passwordHash: await hashPassword(input.password) });
			await store.deleteUserSessions(who.user.id, who.session.id, { keepTokens: true });
			await store.audit(who.user, 'user.password', 'changed own password; other sessions signed out');
			return json(200, { ok: true });
		}),
		route('GET', '/api/me/usage', 'user', async ({ who, query }) => {
			const days = Math.min(90, Math.max(1, Math.floor(Number(query.get('days'))) || 14));
			return json(200, { days: await store.usageByDay(days, who.user.id) });
		}),
		route('POST', '/api/me/sessions/revoke-others', 'user', async ({ who }) => {
			await store.deleteUserSessions(who.user.id, who.session.id, { keepTokens: true });
			await store.audit(who.user, 'session.revoke', 'signed out all other devices');
			return json(200, { ok: true });
		}),
		route('GET', '/api/me/sessions', 'user', async ({ who }) =>
			json(200, { sessions: (await store.listSessions(who.user.id, ['web', 'vscode'])).map(s => ({ ...s, current: s.id === who.session.id })) })),
		// API tokens: bearer tokens for scripts and other tools, made on the account page and shown once.
		route('GET', '/api/me/tokens', 'user', async ({ who }) => json(200, { tokens: await store.listSessions(who.user.id, ['token']), max: maxTokens, days: tokenDays })),
		route('POST', '/api/me/tokens', 'user', async ({ who, body }) => {
			// Only from the signed-in browser, so a token that leaks cannot make more of itself.
			if (who.session.kind !== 'web') {
				throw httpError(403, 'Make API tokens on your account page, signed in in the browser.');
			}
			const input = await body();
			const name = cleanText(input.name, 80);
			if (!name) {
				throw httpError(400, 'Give the token a name, so you can tell it apart later.');
			}
			const days = Number(input.days);
			if (!tokenDays.includes(days)) {
				throw httpError(400, `Choose how long the token lasts: ${tokenDays.filter(Boolean).join(', ')} days, or no end date.`);
			}
			if ((await store.listSessions(who.user.id, ['token'])).length >= maxTokens) {
				throw httpError(409, `You have ${maxTokens} API tokens, the most you can have. Revoke one you no longer use first.`);
			}
			const token = await store.createSession(who.user.id, 'token', name, days ? days * day : null, raw => sealSecret(raw, tokenKey));
			const made = (await store.listSessions(who.user.id, ['token']))[0];
			await store.audit(who.user, 'token.create', `${name}${days ? `, ${days} days` : ', no end date'}`);
			return json(201, { token, info: made });
		}),
		// Copying a token again needs the account's password, from the signed-in browser.
		route('POST', /^\/api\/me\/tokens\/(\d+)\/copy$/, 'user', async ({ request, info, who, params, body }) => {
			if (who.session.kind !== 'web') {
				throw httpError(403, 'Copy API tokens on your account page, signed in in the browser.');
			}
			const input = await body();
			const guard = guardSignIn(request, info, who.user.email);
			if (!await verifyPassword(String(input.password ?? ''), await store.passwordHash(who.user.id))) {
				guard.fail();
				throw httpError(400, 'That password is not right.');
			}
			guard.succeed();
			const sealed = await store.tokenSecret(who.user.id, Number(params[0]));
			if (sealed === undefined) {
				throw httpError(404, 'No such token. It may have been revoked or have expired.');
			}
			const token = sealed === null ? undefined : openSecret(sealed, tokenKey);
			if (!token) {
				throw httpError(409, 'This token cannot be copied: it was made before copying was possible, or the server\'s token key has changed. Make a new token instead.');
			}
			await store.audit(who.user, 'token.copy', `#${params[0]}`);
			return json(200, { token });
		}),
		route('POST', /^\/api\/me\/tokens\/(\d+)\/revoke$/, 'user', async ({ who, params }) => {
			if (!await store.deleteSession(who.user.id, Number(params[0]), 'token')) {
				throw httpError(404, 'No such token. It may have been revoked already.');
			}
			await store.audit(who.user, 'token.revoke', `#${params[0]}`);
			return json(200, { ok: true });
		}),
		route('POST', /^\/api\/me\/sessions\/(\d+)\/revoke$/, 'user', async ({ who, params }) => {
			await store.deleteSession(who.user.id, Number(params[0]));
			return json(200, { ok: true });
		}),
		route('GET', '/api/me/requests', 'user', async ({ who }) => json(200, { requests: await store.listRequests({ userId: who.user.id, limit: 50 }) })),
		route('POST', '/api/me/subscription', 'user', async ({ who, body }) => {
			const input = await body();
			const plan = await store.plan(String(input.planId ?? ''));
			if (!plan?.active) {
				throw httpError(400, 'Choose one of the plans offered.');
			}
			const current = await account(who.user);
			if (current.plan?.id === plan.id && !current.planExpiresAt) {
				throw httpError(400, `You are already on the ${plan.name} plan.`);
			}
			if (await store.pendingRequest(who.user.id)) {
				throw httpError(409, 'You already have a request waiting for an admin. Cancel it to ask for another plan.');
			}
			const months = input.months === undefined || input.months === null ? null : Number(input.months);
			if (months !== null && !requestMonths.includes(months)) {
				throw httpError(400, `Choose a period of ${requestMonths.join(', ')} months.`);
			}
			const request = await store.createRequest(who.user.id, plan.id, cleanText(input.note, 500), months);
			await store.audit(who.user, 'subscription.request', `${plan.name}${months ? ` for ${months} month(s)` : ''}`);
			return json(201, { request });
		}),
		route('POST', '/api/me/subscription/cancel', 'user', async ({ who }) => {
			const pending = await store.pendingRequest(who.user.id);
			if (pending) {
				await store.decideRequest(pending.id, { status: 'cancelled' });
				await store.audit(who.user, 'subscription.cancel', pending.planName);
			}
			return json(200, { ok: true });
		}),

		// Admin console
		route('GET', '/api/admin/overview', 'admin', async () => {
			const counts = await planCounts();
			return json(200, {
				users: {
					total: await store.countUsers(),
					admins: await store.countUsers("role = 'admin'"),
					disabled: await store.countUsers("status = 'disabled'"),
					activeWeek: await store.countUsers('last_seen_at >= ?', Date.now() - 7 * day),
					newWeek: await store.countUsers('created_at >= ?', Date.now() - 7 * day),
				},
				pendingRequests: await store.countRequests('pending'),
				plans: (await store.plans()).map(p => ({ id: p.id, name: p.name, users: counts.get(p.id) ?? 0 })),
				usage: await store.usageByDay(14),
				api: { uptimeSeconds: Math.round((Date.now() - startedAt) / 1000), ...stats, auth: authMode, apiKeys: keys.size },
				ai: await aiState(),
			});
		}),
		route('GET', '/api/admin/users', 'admin', async ({ query }) => {
			const users = await Promise.all((await store.listUsers({ query: query.get('q') ?? '' })).map(async u => ({ ...u, effectivePlanId: (await store.effectivePlan(u))?.id ?? null })));
			return json(200, { users });
		}),
		route('POST', '/api/admin/users', 'admin', async ({ who, body }) => {
			const input = await body();
			const email = normalizeLogin(input.email);
			if (!email) {
				throw httpError(400, 'Enter an email address, or a username of letters, digits, dots, dashes and underscores.');
			}
			if (await store.userByEmail(email)) {
				throw httpError(409, 'An account with this email or username already exists.');
			}
			const problem = passwordProblem(input.password);
			if (problem) {
				throw httpError(400, problem);
			}
			const planId = input.planId ? String(input.planId) : null;
			if (planId && !await store.plan(planId)) {
				throw httpError(400, 'Unknown plan.');
			}
			const user = await store.createUser({ email, name: cleanText(input.name, 80), passwordHash: await hashPassword(input.password), role: input.role === 'admin' ? 'admin' : 'user' });
			await store.updateUser(user.id, { planId });
			await store.audit(adminUser(who), 'user.create', `${email}${input.role === 'admin' ? ' (admin)' : ''}`);
			return json(201, { user: await store.user(user.id) });
		}),
		route('GET', /^\/api\/admin\/users\/(\d+)$/, 'admin', async ({ params }) => {
			const user = await store.user(Number(params[0]));
			if (!user) {
				throw httpError(404, 'No such user.');
			}
			return json(200, { ...await account(user), sessions: await store.listSessions(user.id), requests: await store.listRequests({ userId: user.id, limit: 50 }) });
		}),
		route('POST', /^\/api\/admin\/users\/(\d+)$/, 'admin', async ({ who, params, body }) => {
			const input = await body();
			const target = await store.user(Number(params[0]));
			if (!target) {
				throw httpError(404, 'No such user.');
			}
			const change: UserChange = {};
			const notes: string[] = [];
			if (input.name !== undefined) {
				change.name = cleanText(input.name, 80);
			}
			if (input.role !== undefined) {
				if (input.role !== 'admin' && input.role !== 'user') {
					throw httpError(400, 'role is admin or user.');
				}
				change.role = input.role;
				notes.push(`role ${input.role}`);
			}
			if (input.status !== undefined) {
				if (input.status !== 'active' && input.status !== 'disabled') {
					throw httpError(400, 'status is active or disabled.');
				}
				change.status = input.status;
				notes.push(input.status === 'active' ? 'enabled' : 'disabled');
			}
			if (input.planId !== undefined) {
				const planId = input.planId ? String(input.planId) : null;
				if (planId && !await store.plan(planId)) {
					throw httpError(400, 'Unknown plan.');
				}
				change.planId = planId;
				change.planExpiresAt = planId && Number(input.planExpiresAt) > 0 ? Number(input.planExpiresAt) : null;
				notes.push(`plan ${planId ?? 'default'}${change.planExpiresAt ? ` until ${new Date(change.planExpiresAt).toISOString().slice(0, 10)}` : ''}`);
			}
			if (input.password !== undefined) {
				const problem = passwordProblem(input.password);
				if (problem) {
					throw httpError(400, problem);
				}
				change.passwordHash = await hashPassword(input.password);
				notes.push('password reset');
			}
			await checkAdminChange(adminUser(who), target, change);
			const user = await store.updateUser(target.id, change);
			if (change.passwordHash || change.status === 'disabled') {
				// API tokens stay: a disabled account's tokens are refused anyway, and work again if it is enabled.
				await store.deleteUserSessions(target.id, undefined, { keepTokens: true });
			}
			await store.audit(adminUser(who), 'user.update', `${target.email}: ${notes.join(', ') || 'name'}`);
			return json(200, { user });
		}),
		route('POST', /^\/api\/admin\/users\/(\d+)\/signout$/, 'admin', async ({ who, params }) => {
			const target = await store.user(Number(params[0]));
			if (!target) {
				throw httpError(404, 'No such user.');
			}
			const self = who.kind === 'user' && who.user.id === target.id;
			await store.deleteUserSessions(target.id, self ? who.session.id : undefined);
			await store.audit(adminUser(who), 'user.signout', target.email);
			return json(200, { ok: true });
		}),
		route('DELETE', /^\/api\/admin\/users\/(\d+)$/, 'admin', async ({ who, params }) => {
			const target = await store.user(Number(params[0]));
			if (!target) {
				throw httpError(404, 'No such user.');
			}
			if (adminUser(who)?.id === target.id) {
				throw httpError(400, 'You cannot delete your own account here.');
			}
			await checkAdminChange(adminUser(who), target, { delete: true });
			await store.deleteUser(target.id);
			await store.audit(adminUser(who), 'user.delete', target.email);
			return json(200, { ok: true });
		}),

		route('GET', '/api/admin/requests', 'admin', async ({ query }) => json(200, { requests: await store.listRequests({ status: query.get('status') || undefined }) })),
		route('POST', /^\/api\/admin\/requests\/(\d+)\/(approve|reject)$/, 'admin', async ({ who, params, body }) => {
			const input = await body();
			const request = await store.request(Number(params[0]));
			if (!request) {
				throw httpError(404, 'No such request.');
			}
			if (request.status !== 'pending') {
				throw httpError(409, `This request was already ${request.status}.`);
			}
			const adminNote = cleanText(input.note, 500);
			const admin = adminUser(who);
			if (params[1] === 'reject') {
				await store.audit(admin, 'subscription.reject', `${request.email}: ${request.planName}`);
				return json(200, { request: await store.decideRequest(request.id, { status: 'rejected', adminNote, decidedBy: admin?.id }) });
			}
			if (!await store.plan(request.planId)) {
				throw httpError(409, 'The plan of this request no longer exists. Reject it instead.');
			}
			const months = Number(input.months) || 0;
			const expiresAt = months > 0 ? Date.now() + Math.round(months * 30 * day) : null;
			const decided = await store.transaction(async tx => {
				await tx.updateUser(request.userId, { planId: request.planId, planExpiresAt: expiresAt });
				return tx.decideRequest(request.id, { status: 'approved', adminNote, decidedBy: admin?.id, expiresAt });
			});
			await store.audit(admin, 'subscription.approve', `${request.email}: ${request.planName}${months > 0 ? ` for ${months} month(s)` : ''}`);
			return json(200, { request: decided });
		}),

		route('GET', '/api/admin/plans', 'admin', async () => {
			const counts = await planCounts();
			return json(200, { plans: (await store.plans()).map(p => ({ ...p, users: counts.get(p.id) ?? 0 })) });
		}),
		route('POST', '/api/admin/plans', 'admin', async ({ who, body }) => {
			const input = await body();
			const id = String(input.id ?? '').trim().toLowerCase();
			if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) {
				throw httpError(400, 'Plan id: lowercase letters, digits and dashes, e.g. "team".');
			}
			const name = cleanText(input.name, 40);
			if (!name) {
				throw httpError(400, 'Give the plan a name.');
			}
			const limit = (value: unknown) => value === null || value === '' || value === undefined ? null : Math.max(0, Math.floor(Number(value)) || 0);
			const existing = await store.plan(id);
			if (existing?.isDefault && !input.isDefault) {
				throw httpError(400, 'To change the default plan, make another plan the default.');
			}
			if (input.active === false && (input.isDefault || existing?.isDefault)) {
				throw httpError(400, 'The default plan cannot be hidden.');
			}
			const plan = await store.savePlan({
				id, name,
				description: cleanText(input.description, 200),
				price: cleanText(input.price, 40),
				fiveHourTokens: limit(input.fiveHourTokens),
				weeklyTokens: limit(input.weeklyTokens),
				sort: Number(input.sort) || 0,
				isDefault: !!input.isDefault,
				active: input.active !== false,
			});
			await store.audit(adminUser(who), existing ? 'plan.update' : 'plan.create', name);
			return json(existing ? 200 : 201, { plan });
		}),
		route('DELETE', /^\/api\/admin\/plans\/([a-z0-9-]+)$/, 'admin', async ({ who, params }) => {
			const plan = await store.plan(params[0]);
			if (!plan) {
				throw httpError(404, 'No such plan.');
			}
			if (plan.isDefault) {
				throw httpError(400, 'The default plan cannot be deleted. Make another plan the default first.');
			}
			const users = await store.planUsers(plan.id);
			if (users > 0) {
				throw httpError(400, `${users} user(s) are on this plan. Move them to another plan first, or hide the plan so no one new can ask for it.`);
			}
			for (const r of (await store.listRequests({ status: 'pending' })).filter(r => r.planId === plan.id)) {
				await store.decideRequest(r.id, { status: 'rejected', adminNote: 'This plan is no longer offered.', decidedBy: adminUser(who)?.id });
			}
			await store.deletePlan(plan.id);
			await store.audit(adminUser(who), 'plan.delete', plan.name);
			return json(200, { ok: true });
		}),

		route('GET', '/api/admin/settings', 'admin', async () => json(200, {
			registration: await store.setting('registration', 'open'),
			auth: authMode,
			apiKeys: keys.size,
			adminEmails: [...adminEmails],
			billingNote: await store.setting('billingNote', ''),
		})),
		route('POST', '/api/admin/settings', 'admin', async ({ who, body }) => {
			const input = await body();
			if (input.registration !== undefined) {
				if (input.registration !== 'open' && input.registration !== 'closed') {
					throw httpError(400, 'registration is open or closed.');
				}
				await store.setSetting('registration', input.registration);
				await store.audit(adminUser(who), 'settings.registration', input.registration);
			}
			if (input.billingNote !== undefined) {
				await store.setSetting('billingNote', cleanNote(input.billingNote, 2000));
				await store.audit(adminUser(who), 'settings.billing', 'payment instructions updated');
			}
			return json(200, { registration: await store.setting('registration', 'open'), billingNote: await store.setting('billingNote', '') });
		}),
		route('GET', '/api/admin/activity', 'admin', async () => json(200, { activity: await store.auditLog(300) })),
		route('GET', '/api/admin/models', 'admin', async ({ request }) => forward(request, '/v1/models')),

		// The AI server: its use of the machine, its speed, and starting and stopping it
		route('GET', '/api/admin/ai/metrics', 'admin', async () => {
			const metrics = await aiJson('/nexora/metrics', 8000).catch(err => ({ unreachable: true, error: unreachable(err) }));
			return json(metrics.unreachable ? 502 : 200, {
				...metrics,
				api: { uptimeSeconds: Math.round((Date.now() - startedAt) / 1000), ...stats },
				usage: (await store.usageByDay(1)).at(-1) ?? null,
			});
		}),
		route('POST', /^\/api\/admin\/ai\/(start|stop|restart)$/, 'admin', async ({ request, who, params, body }) => {
			const input = await body();
			const forwarded: JsonObject = {};
			if (params[0] !== 'stop' && input.model) {
				forwarded.model = String(input.model);
			}
			if (params[0] === 'stop') {
				forwarded.reason = cleanText(input.reason, 200) || `stopped by ${adminUser(who)?.email ?? 'an API key'}`;
			}
			await store.audit(adminUser(who), `ai.${params[0]}`, forwarded.model ?? forwarded.reason ?? '');
			return forward(request, `/nexora/${params[0]}`, JSON.stringify(forwarded));
		}),
		// The AI server process itself, through its supervisor: whether it runs, and turning it on and off
		route('GET', '/api/admin/ai/server', 'admin', async ({ query }) => {
			const lines = Math.min(500, Math.max(1, Number(query.get('lines')) || 200));
			const status = await supervisorCall(`/status?lines=${lines}`).then(
				s => ({ supervisor: true, ...s }),
				(err: Error) => ({ supervisor: false, error: err.message }));
			return json(200, status);
		}),
		route('POST', /^\/api\/admin\/ai\/server\/(on|off|restart)$/, 'admin', async ({ who, params, body }) => {
			const input = await body();
			const by = adminUser(who)?.email ?? 'an API key';
			const reason = cleanText(input.reason, 200);
			const path = { on: '/start', off: '/stop', restart: '/restart' }[params[0] as 'on' | 'off' | 'restart'];
			// Turning off waits for the model to unload, which can take a while.
			const status = await supervisorCall(path, { by, reason }, 90_000);
			await store.audit(adminUser(who), `ai.server.${params[0]}`, reason);
			return json(200, { supervisor: true, ...status });
		}),
		// MoE expert offload: experts in RAM and the rest on the GPU. Changing it reloads the model if it is loaded.
		route('GET', '/api/admin/ai/offload', 'admin', async ({ request, query }) =>
			forward(request, `/nexora/offload${query.get('model') ? `?model=${encodeURIComponent(query.get('model')!)}` : ''}`)),
		route('POST', '/api/admin/ai/offload', 'admin', async ({ request, who, body }) => {
			const input = await body();
			if (typeof input.enabled !== 'boolean') {
				throw httpError(400, 'enabled must be true or false.');
			}
			const forwarded = { enabled: input.enabled, ...(input.model ? { model: String(input.model) } : {}) };
			const response = await forward(request, '/nexora/offload', JSON.stringify(forwarded));
			if (response.status < 300) {
				await store.audit(adminUser(who), 'ai.offload', `${forwarded.enabled ? 'on' : 'off'}${'model' in forwarded ? ` for ${forwarded.model}` : ''}`);
			}
			return response;
		}),
		route('GET', '/api/admin/ai/watchdog', 'admin', async ({ request }) => forward(request, '/nexora/watchdog')),
		route('POST', '/api/admin/ai/watchdog', 'admin', async ({ request, who, body }) => {
			const input = await body();
			const response = await forward(request, '/nexora/watchdog', JSON.stringify(input));
			if (response.status === 200) {
				await store.audit(adminUser(who), 'ai.watchdog', Object.entries(input).map(([k, v]) => `${k}=${v === null ? 'off' : v}`).join(', ').slice(0, 300));
			}
			return response;
		}),

		// Model traffic and server control
		route('GET', /^\/(v1\/)?models$/, 'model', async ({ request }) => forward(request, '/v1/models')),
		route('GET', '/api/status', 'model', async () => json(200, {
			api: { uptimeSeconds: Math.round((Date.now() - startedAt) / 1000), ...stats, auth: authMode !== 'off' || keys.size > 0 },
			ai: await aiState(),
		})),
		// The web chat (/chat): a signed-in browser talks to the model it picks (the default if none), at the thinking level it picks. Same plan limits and usage
		// counting as the editor; the conversations themselves stay in the browser.
		route('POST', '/api/chat', 'user', async ({ request, who }) => {
			await checkLimits(who.user);
			const raw = await readBody(request);
			const body = webChatBody(JSON.parse(raw || '{}'));
			return forward(request, '/v1/chat/completions', body, meterFor(who.user, body, String(JSON.parse(body).model ?? '')));
		}),
		// The web chat's model picker: each model's id, and whether it is the default or already loaded (so it
		// answers without a wait). Not the rest of /v1/models, such as where the files are on the server.
		route('GET', '/api/chat/models', 'user', async () => {
			const list = await aiJson('/v1/models').catch(err => { throw httpError(503, `The AI server is off or not reachable (${unreachable(err)}).`); });
			const data = Array.isArray(list.data) ? list.data as { id?: unknown; nexora?: { default?: unknown; loaded?: unknown } }[] : [];
			return json(200, { models: data.filter(m => typeof m.id === 'string').map(m => ({ id: m.id, default: m.nexora?.default === true, loaded: m.nexora?.loaded === true })) });
		}),
		route('GET', '/api/logs', 'admin',async ({ request, query }) => forward(request, `/nexora/logs?${query}`)),
		route('POST', '/api/models/load', 'admin', async ({ request, who }) => {
			const raw = await readBody(request, maxFormBytes);
			await store.audit(adminUser(who), 'model.load', String(JSON.parse(raw || '{}').model ?? ''));
			return forward(request, '/nexora/load', raw);
		}),
		route('POST', '/api/models/unload', 'admin', async ({ request, who }) => {
			await store.audit(adminUser(who), 'model.unload');
			return forward(request, '/nexora/unload', '{}');
		}),
	];

	async function dispatch(request: Request, info: ConnectionInfo, path: string): Promise<Response> {
		if (request.method === 'OPTIONS') {
			return new Response(null, { status: 204, headers: corsHeaders });
		}
		if (request.method === 'POST' && inferenceRoutes.has(path)) {
			const who = await authorize(request, 'model');
			if (who?.kind === 'user') {
				await checkLimits(who.user);
			}
			const raw = await readBody(request);
			const parsed = JSON.parse(raw || '{}'); // Reject malformed JSON here, with a clear 400.
			const meter = who?.kind === 'user' ? meterFor(who.user, raw, String(parsed?.model ?? '')) : undefined;
			return forward(request, path, raw, meter);
		}
		for (const [method, pattern, access, handler] of routes) {
			const params = typeof pattern === 'string' ? (pattern === path ? [] : undefined) : pattern.exec(path)?.slice(1);
			if (params && method === request.method) {
				const who = await authorize(request, access);
				const query = new URL(request.url).searchParams;
				return (handler as Handler<Caller | undefined>)({ request, info, who, params, query, body: () => readJson(request) });
			}
		}
		throw httpError(404, `No route for ${request.method} ${path}`);
	}

	async function handle(request: Request, info: ConnectionInfo = {}): Promise<Response> {
		const started = Date.now();
		const path = new URL(request.url).pathname.replace(/\/+$/, '') || '/';
		stats.requests++;
		stats.inFlight++;
		let status = 500;
		try {
			const response = await dispatch(request, info, path);
			status = response.status;
			return response;
		} catch (err) {
			const syntax = err instanceof SyntaxError;
			status = err instanceof HttpError ? err.status : syntax ? 400 : 500;
			stats.errors++;
			if (status >= 500 && status !== 502) {
				log(`${new Date().toISOString()} error: ${(err as Error).stack ?? (err as Error).message}`);
			}
			const retryAfter = err instanceof HttpError && err.retryAfter ? { 'retry-after': String(err.retryAfter) } : undefined;
			const message = syntax ? 'The request body is not valid JSON.' : (err as Error).message;
			return json(status, { error: { message, type: status >= 500 ? 'server_error' : 'invalid_request_error', code: err instanceof HttpError ? err.code : undefined } }, retryAfter);
		} finally {
			stats.inFlight--;
			if (path !== '/health') {
				log(`${new Date().toISOString()} ${request.method} ${path} ${status} ${Date.now() - started}ms`);
			}
		}
	}

	return {
		handle,
		store,
		options,
		close() {
			clearInterval(pruneTimer);
		},
	};
}

/** The supervisor runs next to the AI server, on port 8681 of the same host. */
export function defaultSupervisorUrl(aiServerUrl: string): string {
	try {
		const url = new URL(aiServerUrl);
		url.port = '8681';
		url.pathname = '/';
		return url.origin;
	} catch {
		return 'http://127.0.0.1:8681';
	}
}

/** Messages one web chat request may carry, and characters in all of them together. */
const webChatMaxMessages = 200;
const webChatMaxChars = 200_000;

/**
 * The body sent to the model for a web chat request, built from the browser's: plain text messages only, always
 * streamed, on the AI server's default model (a browser cannot make the server switch models). Throws a 400 when
 * the conversation is empty or too long.
 */
/** The thinking levels the web chat offers. The AI server passes the level to the model's chat template. */
export const reasoningEfforts = ['off', 'low', 'high', 'xhigh'] as const;

export function webChatBody(input: unknown): string {
	const { messages, reasoning_effort: effort, model } = (input ?? {}) as { messages?: unknown; reasoning_effort?: unknown; model?: unknown };
	if (model !== undefined && model !== null && (typeof model !== 'string' || !/^[\w.:/@+-]{1,200}$/.test(model))) {
		throw httpError(400, 'model must be a model id.');
	}
	if (effort !== undefined && effort !== null && !reasoningEfforts.includes(effort as typeof reasoningEfforts[number])) {
		throw httpError(400, `Thinking level must be one of ${reasoningEfforts.join(', ')}.`);
	}
	if (!Array.isArray(messages) || messages.length === 0) {
		throw httpError(400, 'Send at least one message.');
	}
	if (messages.length > webChatMaxMessages) {
		throw httpError(400, `A conversation can have at most ${webChatMaxMessages} messages. Start a new chat.`);
	}
	let chars = 0;
	const clean = messages.map(m => {
		const { role, content } = (m ?? {}) as { role?: unknown; content?: unknown };
		if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string') {
			throw httpError(400, 'Each message needs a role (user or assistant) and text content.');
		}
		chars += content.length;
		return { role, content };
	});
	if (chars > webChatMaxChars) {
		throw httpError(400, 'This conversation is too long for the model. Start a new chat.');
	}
	if (clean[clean.length - 1].role !== 'user') {
		throw httpError(400, 'The last message must be from the user.');
	}
	const system = {
		role: 'system',
		content: `You are Arrow, a helpful AI assistant. Answer clearly and accurately; use Markdown for formatting and fenced code blocks for code. Today is ${new Date().toISOString().slice(0, 10)}.`,
	};
	return JSON.stringify({ ...(model ? { model } : {}), messages: [system, ...clean], stream: true, ...(effort ? { reasoning_effort: effort } : {}) });
}
