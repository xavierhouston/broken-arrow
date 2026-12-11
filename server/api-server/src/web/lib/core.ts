// Shared by the sign-in, account and admin pages: talking to the API, and formatting numbers and dates.

import type { Account } from './types';

/** An API error: the server's message, with the HTTP status and the API's error code. */
export interface ApiError extends Error {
	status?: number;
	code?: string;
}

/** Calls the API with the browser's session cookie. Throws an ApiError with the server's message on failure. */
export async function api<T = Record<string, unknown>>(path: string, { method = 'GET', body }: { method?: string; body?: unknown } = {}): Promise<T> {
	const response = await fetch(path, {
		method,
		credentials: 'same-origin',
		headers: body === undefined ? {} : { 'content-type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	let data: { error?: { message?: string; code?: string } } = {};
	try {
		data = await response.json();
	} catch {
		// Not JSON.
	}
	if (!response.ok) {
		const error: ApiError = new Error(data.error?.message ?? `Request failed (HTTP ${response.status}).`);
		error.status = response.status;
		error.code = data.error?.code;
		throw error;
	}
	return data as T;
}

/** The signed-in account, or undefined when signed out. */
export async function currentAccount(): Promise<Account | undefined> {
	try {
		return await api<Account>('/api/me');
	} catch (err) {
		if ((err as ApiError).status === 401) {
			return undefined;
		}
		throw err;
	}
}

/** Sends the browser to the sign-in page, coming back here afterwards. */
export function goToSignIn(): void {
	location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`;
}

export async function signOut(): Promise<void> {
	await api('/auth/logout', { method: 'POST' }).catch(() => { });
	location.href = '/login';
}

export function compact(n: number | null | undefined): string {
	if (n === null || n === undefined) {
		return '∞';
	}
	return n >= 1e9 ? `${trim(n / 1e9)}B` : n >= 1e6 ? `${trim(n / 1e6)}M` : n >= 1e3 ? `${trim(n / 1e3)}k` : String(n);
}

function trim(value: number): string {
	return value.toFixed(value < 10 ? 1 : 0).replace(/\.0$/, '');
}

export function limitText(n: number | null | undefined): string {
	return n === null || n === undefined ? 'Unlimited' : n === 0 ? 'No model use' : `${compact(n)} tokens`;
}

export function formatDate(time: number | null | undefined, withTime = false): string {
	if (!time) {
		return '–';
	}
	const date = new Date(time);
	return withTime
		? date.toLocaleString([], { month: 'short', day: 'numeric', year: date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric', hour: 'numeric', minute: '2-digit' })
		: date.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
}

export function timeAgo(time: number | null | undefined): string {
	if (!time) {
		return 'never';
	}
	const seconds = Math.round((Date.now() - time) / 1000);
	if (seconds < 60) { return 'just now'; }
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) { return `${minutes} min ago`; }
	const hours = Math.round(minutes / 60);
	if (hours < 24) { return `${hours} h ago`; }
	const days = Math.round(hours / 24);
	return days < 30 ? `${days} d ago` : formatDate(time);
}

export function timeUntil(time: number): string {
	const minutes = Math.max(1, Math.round((time - Date.now()) / 60000));
	if (minutes < 60) { return `${minutes} min`; }
	const hours = Math.floor(minutes / 60);
	if (hours < 48) { return `${hours} h ${minutes % 60} min`; }
	return `${Math.round(hours / 24)} days`;
}

export function duration(seconds: number): string {
	const d = Math.floor(seconds / 86400);
	const hrs = Math.floor((seconds % 86400) / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	return d ? `${d} d ${hrs} h` : hrs ? `${hrs} h ${m} min` : m ? `${m} min` : `${Math.max(0, Math.floor(seconds))} s`;
}

export function initials(user: { name?: string; email?: string }): string {
	const source = (user.name || user.email || '?').trim();
	const parts = source.split(/[\s@._-]+/).filter(Boolean);
	return ((parts[0]?.[0] ?? '?') + (user.name && parts[1] ? parts[1][0] : '')).toUpperCase();
}

/**
 * A generated avatar: a left-right mirrored 5x5 pattern and a hue, both taken from a hash of the user's email
 * (or name), so the same person always gets the same picture. Keep in step with extension/webview/identicon.ts.
 */
export interface Identicon {
	/** The filled cells of the 5x5 grid, as [column, row]. */
	cells: [number, number][];
	/** Fill colour of the cells. */
	color: string;
	/** Background colour. */
	background: string;
}

export function identicon(user: { name?: string; email?: string }): Identicon {
	const key = (user.email || user.name || '?').trim().toLowerCase();
	// FNV-1a, then a murmur-style finalizer so neighbouring keys spread over all bits.
	let h = 0x811c9dc5;
	for (let i = 0; i < key.length; i++) {
		h = Math.imul(h ^ key.charCodeAt(i), 0x01000193);
	}
	h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
	h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
	h = (h ^ (h >>> 16)) >>> 0;

	const cells: [number, number][] = [];
	// 15 bits for the left three columns; columns 3 and 4 mirror 1 and 0.
	for (let col = 0; col < 3; col++) {
		for (let row = 0; row < 5; row++) {
			if ((h >>> (col * 5 + row)) & 1) {
				cells.push([col, row]);
				if (col < 2) {
					cells.push([4 - col, row]);
				}
			}
		}
	}
	if (cells.length === 0) {
		cells.push([2, 2]);
	}
	const hue = (h >>> 15) % 360;
	return { cells, color: `hsl(${hue} 62% 48%)`, background: `hsl(${hue} 60% 92%)` };
}

export function percentText(value: number | null | undefined): string {
	return typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value)}%` : '–';
}

export function bytesText(bytes: number): string {
	return bytes >= 2 ** 30 ? `${(bytes / 2 ** 30).toFixed(1)} GB` : `${Math.round(bytes / 2 ** 20)} MB`;
}

export function plural(n: number, word: string): string {
	return `${n} ${word}${n === 1 ? '' : 's'}`;
}
