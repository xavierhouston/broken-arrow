/** HTTP client for the Arrow API server. No VS Code dependencies. */

import type { ChatMessage } from './history.ts';
import type { ThinkingLevel } from './protocol.ts';
import { readServerSentEvents, type StreamDelta, toDelta } from './sse.ts';

export interface ServerSettings {
	readonly url: string;
	/** Bearer token: the signed-in account's token, or an API key. Empty for none. */
	readonly token: string;
	/** What the token is, for error messages. */
	readonly tokenKind?: 'account' | 'apiKey';
}

/** A plan on the server. Limits count generated tokens; null means no limit. */
export interface PlanInfo {
	readonly id: string;
	readonly name: string;
	readonly description: string;
	readonly price: string;
	readonly fiveHourTokens: number | null;
	readonly weeklyTokens: number | null;
}

export interface UsageWindowInfo {
	readonly outputTokens: number;
	readonly promptTokens: number;
	readonly requests: number;
	readonly limit: number | null;
	/** When the oldest request in the window drops out of it. */
	readonly resetsAt: number | null;
}

/** The signed-in user's account, from /api/me. */
export interface AccountInfo {
	readonly user: { readonly id: number; readonly email: string; readonly name: string; readonly role: 'admin' | 'user' };
	readonly plan?: PlanInfo;
	/** On a plan an admin approved, rather than the default plan. */
	readonly subscribed: boolean;
	readonly planExpiresAt: number | null;
	readonly usage: { readonly fiveHour: UsageWindowInfo; readonly weekly: UsageWindowInfo };
	readonly pendingRequest: { readonly id: number; readonly planId: string; readonly planName: string; readonly createdAt: number } | null;
	readonly plans: PlanInfo[];
}

export interface ServerModel {
	readonly id: string;
	readonly contextSize: number;
	readonly maxOutputTokens: number;
	readonly toolCalling: boolean;
	readonly isDefault: boolean;
	readonly loaded: boolean;
	readonly sizeBytes?: number;
	/** MoE expert weights kept in RAM with everything else on the GPU. Undefined when the server doesn't say. */
	readonly expertOffload?: boolean;
}

/** A model's expert offload on the AI server, from /api/admin/ai/offload. */
export interface ExpertOffloadState {
	readonly model: string;
	readonly enabled: boolean;
	/** The model is being loaded again with the new setting. */
	readonly reloading?: boolean;
}

export interface ServerDetails {
	readonly uptimeSeconds?: number;
	readonly requests?: number;
	readonly engine?: string;
	readonly model?: string;
	readonly runtime?: string;
	readonly modelsDir?: string;
	readonly error?: string;
}

export interface ToolDefinition {
	type: 'function';
	function: { name: string; description: string; parameters: object };
}

export interface ChatRequest {
	model: string;
	messages: ChatMessage[];
	tools?: ToolDefinition[];
	temperature?: number;
	maxTokens?: number;
	/** How long the model thinks first. Left out: the model's default. */
	reasoningEffort?: ThinkingLevel;
}

export class ServerError extends Error {
	readonly status?: number;
	constructor(message: string, status?: number) {
		super(message);
		this.status = status;
	}
}

export class NexoraClient {
	private readonly settings: () => ServerSettings;

	constructor(settings: () => ServerSettings) {
		this.settings = settings;
	}

	private url(path: string): string {
		return `${this.settings().url.replace(/\/+$/, '')}${path}`;
	}

	private headers(): Record<string, string> {
		const { token } = this.settings();
		return { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) };
	}

	private async request(path: string, init: RequestInit = {}): Promise<Response> {
		let response: Response;
		try {
			response = await fetch(this.url(path), { ...init, headers: this.headers() });
		} catch (err) {
			if ((err as Error).name === 'AbortError') {
				throw err;
			}
			throw new ServerError(`Cannot reach the Arrow server at ${this.settings().url}. Is it running?`);
		}
		if (!response.ok) {
			let message = `HTTP ${response.status}`;
			try {
				const body = await response.json() as { error?: { message?: string } };
				message = body.error?.message ?? message;
			} catch {
				// Not JSON.
			}
			if (response.status === 401) {
				const { token, tokenKind } = this.settings();
				message = !token
					? 'Sign in to use Arrow: run "Arrow: Sign In", or click Sign in in the Arrow panel.'
					: tokenKind === 'apiKey'
						? 'The Arrow server did not accept your API key. Run "Arrow: Connect to Server" to enter a new one, or sign in instead.'
						: 'Your Arrow sign-in has expired or was signed out. Run "Arrow: Sign In" to sign in again.';
			}
			throw new ServerError(message, response.status);
		}
		return response;
	}

	/**
	 * Whether the server is up and lets us in. engine is the AI engine's state, 'unreachable' when the API server
	 * doesn't answer, 'offline' when it answers but its AI server does not, or 'unauthorized' when it rejects the API key.
	 */
	async health(): Promise<{ ok: boolean; model?: string; engine?: string; auth?: string }> {
		let body: { status?: string; auth?: string; ai?: { engine?: string; model?: string } };
		let ok: boolean;
		try {
			const response = await fetch(this.url('/health'), { signal: AbortSignal.timeout(3000) });
			body = await response.json() as typeof body;
			ok = response.ok;
		} catch {
			return { ok: false, engine: 'unreachable' };
		}
		// /health needs no key; check the key against a route that does.
		try {
			const auth = await fetch(this.url('/v1/models'), { headers: this.headers(), signal: AbortSignal.timeout(5000) });
			if (auth.status === 401) {
				return { ok: false, engine: 'unauthorized', model: body.ai?.model ?? undefined, auth: body.auth };
			}
		} catch {
			// Reached /health a moment ago; treat as a passing hiccup.
		}
		// The API server answered, so its AI server being unreachable is 'offline': the account still works, only the model does not.
		const engine = body.ai?.engine === 'unreachable' ? 'offline' : body.ai?.engine;
		return { ok: ok && engine !== 'error' && engine !== 'offline', engine, model: body.ai?.model ?? undefined, auth: body.auth };
	}

	/** Details from the API server's /api/status, or undefined when it can't be reached. */
	async status(): Promise<ServerDetails | undefined> {
		try {
			const response = await fetch(this.url('/api/status'), { headers: this.headers(), signal: AbortSignal.timeout(3000) });
			if (!response.ok) {
				return undefined;
			}
			const body = await response.json() as any;
			return {
				uptimeSeconds: body.api?.uptimeSeconds,
				requests: body.api?.requests,
				engine: body.ai?.engine,
				model: body.ai?.model ?? undefined,
				runtime: body.ai?.runtime ?? undefined,
				modelsDir: body.ai?.modelsDir ?? undefined,
				error: body.ai?.error ?? undefined,
			};
		} catch {
			return undefined;
		}
	}

	get serverUrl(): string {
		return this.settings().url;
	}

	get hasToken(): boolean {
		return !!this.settings().token;
	}

	get tokenKind(): 'account' | 'apiKey' | undefined {
		const { token, tokenKind } = this.settings();
		return token ? tokenKind ?? 'apiKey' : undefined;
	}

	// --- Accounts --------------------------------------------------------------------------------

	/** The signed-in account, or undefined when not signed in (or the token is not accepted). */
	async account(): Promise<AccountInfo | undefined> {
		if (this.tokenKind !== 'account') {
			return undefined;
		}
		try {
			const response = await this.request('/api/me', { signal: AbortSignal.timeout(5000) });
			return await response.json() as AccountInfo;
		} catch (err) {
			if (err instanceof ServerError && (err.status === 401 || err.status === 403)) {
				return undefined;
			}
			throw err;
		}
	}

	/** Trades the one-time code from the browser, and the PKCE verifier, for a token. Uses `url`, not the saved server. */
	static async exchangeCode(url: string, code: string, verifier: string): Promise<{ token: string; user: AccountInfo['user'] }> {
		let response: Response;
		try {
			response = await fetch(`${url.replace(/\/+$/, '')}/auth/token`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ code, code_verifier: verifier }),
				signal: AbortSignal.timeout(15_000),
			});
		} catch {
			throw new ServerError(`Cannot reach the Arrow server at ${url}.`);
		}
		const body = await response.json().catch(() => ({})) as { token?: string; user?: AccountInfo['user']; error?: { message?: string } };
		if (!response.ok || !body.token || !body.user) {
			throw new ServerError(body.error?.message ?? `Sign-in failed (HTTP ${response.status}).`, response.status);
		}
		return { token: body.token, user: body.user };
	}

	/** Signs this editor out on the server. Best effort: the token is forgotten locally either way. */
	async revokeToken(): Promise<void> {
		await fetch(this.url('/auth/revoke'), { method: 'POST', headers: this.headers(), signal: AbortSignal.timeout(5000) }).catch(() => undefined);
	}

	async requestPlan(planId: string, note: string): Promise<void> {
		await this.request('/api/me/subscription', { method: 'POST', body: JSON.stringify({ planId, note }), signal: AbortSignal.timeout(10_000) });
	}

	async cancelPlanRequest(): Promise<void> {
		await this.request('/api/me/subscription/cancel', { method: 'POST', body: '{}', signal: AbortSignal.timeout(10_000) });
	}

	async models(): Promise<ServerModel[]> {
		const response = await this.request('/v1/models', { signal: AbortSignal.timeout(10_000) });
		const body = await response.json() as { data?: any[] };
		return (body.data ?? []).map(entry => ({
			id: entry.id,
			contextSize: entry.nexora?.context_size || 8192,
			maxOutputTokens: entry.nexora?.max_output_tokens ?? 4096,
			toolCalling: entry.nexora?.tool_calling ?? true,
			isDefault: !!entry.nexora?.default,
			loaded: !!entry.nexora?.loaded,
			sizeBytes: entry.nexora?.size_bytes,
			expertOffload: entry.nexora?.expert_offload,
		}));
	}

	/** Turns MoE expert offload on or off for `model`. Admins only; reloads the model if it is loaded. */
	async setExpertOffload(model: string, enabled: boolean): Promise<ExpertOffloadState> {
		const response = await this.request('/api/admin/ai/offload', {
			method: 'POST',
			body: JSON.stringify({ model, enabled }),
			signal: AbortSignal.timeout(15_000),
		});
		return await response.json() as ExpertOffloadState;
	}

	/** Streams one chat completion. */
	async *chat(request: ChatRequest, signal: AbortSignal): AsyncGenerator<StreamDelta> {
		const response = await this.request('/v1/chat/completions', {
			method: 'POST',
			signal,
			body: JSON.stringify({
				model: request.model,
				messages: request.messages,
				tools: request.tools?.length ? request.tools : undefined,
				temperature: request.temperature,
				max_tokens: request.maxTokens,
				reasoning_effort: request.reasoningEffort,
				stream: true,
			}),
		});
		if (!response.body) {
			throw new ServerError('The server sent an empty response.');
		}
		for await (const chunk of readServerSentEvents(response.body as unknown as AsyncIterable<Uint8Array>)) {
			const error = (chunk as { error?: { message?: string } }).error;
			if (error) {
				throw new ServerError(error.message ?? 'The model reported an error.');
			}
			yield toDelta(chunk);
		}
	}
}
