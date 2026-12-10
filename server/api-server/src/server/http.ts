/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Nexora. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** HTTP helpers for the API, on the standard Request and Response that Next.js route handlers use. */

export const maxBodyBytes = 64 * 1024 * 1024;
export const maxFormBytes = 64 * 1024;

export const corsHeaders: Record<string, string> = {
	'access-control-allow-origin': '*',
	'access-control-allow-headers': 'authorization, content-type',
	'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
};

/** An error with the HTTP status (and API error code) to answer with. */
export class HttpError extends Error {
	readonly status: number;
	readonly code: string | undefined;
	retryAfter: number | undefined;

	constructor(status: number, message: string, code?: string) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

export function httpError(status: number, message: string, code?: string): HttpError {
	return new HttpError(status, message, code);
}

export function json(status: number, body: unknown, headers: HeadersInit = {}): Response {
	const all = new Headers({ ...corsHeaders, 'content-type': 'application/json', 'cache-control': 'no-store' });
	for (const [key, value] of new Headers(headers)) {
		all.append(key, value);
	}
	return new Response(JSON.stringify(body), { status, headers: all });
}

/** The request body as text, refused past `limit` bytes. */
export async function readBody(request: Request, limit = maxBodyBytes): Promise<string> {
	if (!request.body) {
		return '';
	}
	const declared = Number(request.headers.get('content-length'));
	if (declared > limit) {
		throw httpError(413, 'Request body is too large.');
	}
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			break;
		}
		size += value.byteLength;
		if (size > limit) {
			await reader.cancel().catch(() => { });
			throw httpError(413, 'Request body is too large.');
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString('utf8');
}

export type JsonObject = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** The body as a JSON object. Malformed JSON throws a SyntaxError, which the API answers with a 400. */
export async function readJson(request: Request): Promise<JsonObject> {
	const value = JSON.parse(await readBody(request, maxFormBytes) || '{}');
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw httpError(400, 'Send a JSON object.');
	}
	return value;
}

export function cleanText(value: unknown, max: number): string {
	return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '';
}

/** Like cleanText, but keeps line breaks: for text people write in paragraphs. */
export function cleanNote(value: unknown, max: number): string {
	return typeof value === 'string' ? value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, max) : '';
}

export function readCookies(request: Request): Record<string, string> {
	const cookies: Record<string, string> = {};
	for (const part of (request.headers.get('cookie') ?? '').split(';')) {
		const index = part.indexOf('=');
		if (index > 0) {
			try {
				cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
			} catch {
				// Malformed cookie from someone else's site on the same host: ignore it.
			}
		}
	}
	return cookies;
}

export function cookie(name: string, value: string, { maxAge, secure }: { maxAge: number; secure: boolean }): string {
	return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.round(maxAge)}${secure ? '; Secure' : ''}`;
}

/** Facts about the connection a Request does not carry: the server that receives it fills them in. */
export interface ConnectionInfo {
	/** The client's address. */
	ip?: string;
	/** Whether the connection to this server is TLS. */
	https?: boolean;
}

export function isHttps(request: Request, info: ConnectionInfo): boolean {
	return !!info.https || new URL(request.url).protocol === 'https:' || (request.headers.get('x-forwarded-proto') ?? '').split(',')[0].trim() === 'https';
}

/** A browser request with a cookie must come from the server's own pages. */
export function sameOrigin(request: Request): boolean {
	const origin = request.headers.get('origin');
	if (!origin) {
		const site = request.headers.get('sec-fetch-site');
		return site === null || site === 'same-origin';
	}
	const host = (request.headers.get('x-forwarded-host') ?? request.headers.get('host') ?? '').split(',')[0].trim();
	try {
		return new URL(origin).host === host;
	} catch {
		return false;
	}
}

export function clientIp(request: Request, info: ConnectionInfo): string {
	return (request.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || info.ip || '';
}

export function describeBrowser(request: Request): string {
	const agent = request.headers.get('user-agent') ?? '';
	const browser = /Edg\//.test(agent) ? 'Edge' : /Firefox\//.test(agent) ? 'Firefox' : /Chrome\//.test(agent) ? 'Chrome' : /Safari\//.test(agent) ? 'Safari' : 'Browser';
	const os = /Windows/.test(agent) ? 'Windows' : /Mac OS X/.test(agent) ? 'macOS' : /Android/.test(agent) ? 'Android' : /iPhone|iPad/.test(agent) ? 'iOS' : /Linux/.test(agent) ? 'Linux' : '';
	return os ? `${browser} on ${os}` : browser;
}
