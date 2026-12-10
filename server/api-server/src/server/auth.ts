/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Nexora. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** Passwords, the PKCE check of the browser sign-in, input checks and a limit on failed sign-ins. */

import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';

const scryptParams = { N: 16384, r: 8, p: 1 };

function scryptAsync(password: string, salt: Buffer, length: number, options: ScryptOptions): Promise<Buffer> {
	return new Promise((resolve, reject) => scrypt(password, salt, length, options, (err, key) => err ? reject(err) : resolve(key)));
}

export const minPasswordLength = 8;

export async function hashPassword(password: string): Promise<string> {
	const salt = randomBytes(16);
	const hash = await scryptAsync(password.normalize('NFKC'), salt, 64, scryptParams);
	return `scrypt$${scryptParams.N}$${scryptParams.r}$${scryptParams.p}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

export async function verifyPassword(password: string, stored: string | undefined): Promise<boolean> {
	const [kind, N, r, p, salt, hash] = (stored ?? '').split('$');
	if (kind !== 'scrypt' || !hash) {
		return false;
	}
	const expected = Buffer.from(hash, 'base64url');
	const actual = await scryptAsync(password.normalize('NFKC'), Buffer.from(salt, 'base64url'), expected.length, { N: Number(N), r: Number(r), p: Number(p) });
	return timingSafeEqual(actual, expected);
}

let dummyHash: Promise<string> | undefined;

/** A hash to compare against when the account does not exist, so a wrong email takes as long as a wrong password. */
export function dummyPasswordHash(): Promise<string> {
	dummyHash ??= hashPassword(randomBytes(12).toString('hex'));
	return dummyHash;
}

/** Encrypts a secret to keep it (AES-256-GCM, a 32-byte key): iv.ciphertext.tag, in base64url. */
export function sealSecret(secret: string, key: Buffer): string {
	const iv = randomBytes(12);
	const cipher = createCipheriv('aes-256-gcm', key, iv);
	const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
	return [iv, data, cipher.getAuthTag()].map(b => b.toString('base64url')).join('.');
}

/** The secret sealSecret kept, or undefined when it was sealed with another key or was changed. */
export function openSecret(sealed: string, key: Buffer): string | undefined {
	try {
		const [iv, data, tag] = sealed.split('.').map(part => Buffer.from(part, 'base64url'));
		const decipher = createDecipheriv('aes-256-gcm', key, iv);
		decipher.setAuthTag(tag);
		return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
	} catch {
		return undefined;
	}
}

/** PKCE (RFC 7636), S256 only: the code verifier must hash to the challenge the sign-in started with. */
export function pkceMatches(verifier: unknown, challenge: string): boolean {
	if (typeof verifier !== 'string' || !/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) {
		return false;
	}
	const actual = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
	const expected = Buffer.from(challenge);
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function isValidChallenge(challenge: unknown): challenge is string {
	return typeof challenge === 'string' && /^[A-Za-z0-9\-_]{43}$/.test(challenge);
}

/**
 * Where the browser may send the one-time code: an editor's own URL scheme (vscode://, vscode-insiders://, cursor://…),
 * or a loopback address. Not web addresses, so a link cannot send someone's code to another site.
 */
export function isAllowedRedirect(value: unknown): boolean {
	let url: URL;
	try {
		url = new URL(String(value));
	} catch {
		return false;
	}
	const scheme = url.protocol.slice(0, -1);
	if (scheme === 'http') {
		return url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
	}
	return /^(vscode|vscode-insiders|vscodium|vscode-exploration|code-oss|cursor|windsurf|positron|trae)$/.test(scheme);
}

export function normalizeEmail(value: unknown): string | undefined {
	const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
	return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254 ? email : undefined;
}

/**
 * An email, or a plain username such as "admin" (letters, digits, . _ -). Usernames are for accounts an admin or
 * the command line creates; people who sign up themselves use an email.
 */
export function normalizeLogin(value: unknown): string | undefined {
	const login = typeof value === 'string' ? value.trim().toLowerCase() : '';
	return normalizeEmail(login) ?? (/^[a-z0-9][a-z0-9._-]{1,31}$/.test(login) ? login : undefined);
}

export function passwordProblem(password: unknown): string | undefined {
	if (typeof password !== 'string' || password.length < minPasswordLength) {
		return `Use a password of at least ${minPasswordLength} characters.`;
	}
	if (password.length > 200) {
		return 'Use a password of at most 200 characters.';
	}
	return undefined;
}

/** Counts failures per key (an IP address, an email) and blocks the key after too many in a window. */
export class FailureLimiter {
	readonly max: number;
	readonly windowMs: number;
	private readonly failures = new Map<string, { first: number; count: number }>();

	constructor({ max = 10, windowMs = 10 * 60_000 }: { max?: number; windowMs?: number } = {}) {
		this.max = max;
		this.windowMs = windowMs;
	}

	/** Seconds until the key may try again, or 0 when it may now. */
	blockedFor(key: string): number {
		const entry = this.failures.get(key);
		if (!entry || Date.now() - entry.first > this.windowMs) {
			return 0;
		}
		return entry.count >= this.max ? Math.ceil((entry.first + this.windowMs - Date.now()) / 1000) : 0;
	}

	fail(key: string): void {
		const now = Date.now();
		const entry = this.failures.get(key);
		if (!entry || now - entry.first > this.windowMs) {
			this.failures.set(key, { first: now, count: 1 });
		} else {
			entry.count++;
		}
		if (this.failures.size > 10_000) {
			for (const [k, e] of this.failures) {
				if (now - e.first > this.windowMs) {
					this.failures.delete(k);
				}
			}
		}
	}

	succeed(key: string): void {
		this.failures.delete(key);
	}
}
