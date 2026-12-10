/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Nexora. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** The server's settings from the environment (NEXORA_*), the start-up checks, and the default admin. */

import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { hashPassword, normalizeEmail, normalizeLogin, passwordProblem } from './auth.ts';
import { type ApiOptions, type AuthMode, defaultSupervisorUrl } from './api.ts';
import { type DatabaseOptions, Store } from './store.ts';

type Env = Record<string, string | undefined>;

export interface ServerConfig extends Required<Pick<ApiOptions, 'aiServerUrl' | 'supervisorUrl' | 'apiKeys' | 'auth' | 'adminEmails' | 'extensionFile' | 'tokenKey'>> {
	dataDir: string;
}

/**
 * The folder of the accounts database (and of nexora.vsix): NEXORA_DATA_DIR, or data/ in the API server's folder.
 * scripts/start.mjs sets NEXORA_DATA_DIR before the production server changes its working folder.
 */
export function dataDir(env: Env): string {
	// Decided when the server starts: the build must not trace (and copy) what is in that folder.
	return resolve(/* turbopackIgnore: true */ env.NEXORA_DATA_DIR || join(/* turbopackIgnore: true */ process.cwd(), 'data'));
}

/** The development password of the MySQL account in docker-compose.yml. Production must set its own. */
export const devMysqlPassword = 'nexora-dev';

/** Where the accounts database is: NEXORA_MYSQL_HOST, _PORT, _USER, _PASSWORD and _DATABASE. */
export function databaseOptions(env: Env): DatabaseOptions {
	return {
		host: env.NEXORA_MYSQL_HOST || '127.0.0.1',
		port: Number(env.NEXORA_MYSQL_PORT) || 3306,
		user: env.NEXORA_MYSQL_USER || 'nexora',
		password: env.NEXORA_MYSQL_PASSWORD ?? devMysqlPassword,
		database: env.NEXORA_MYSQL_DATABASE || 'nexora',
		tls: env.NEXORA_MYSQL_TLS === '1',
	};
}

/** Connects to the accounts database (waiting for MySQL to start) and creates its tables when they are missing. */
export function openStore(env: Env, options?: { waitMs?: number }): Promise<Store> {
	return Store.open(databaseOptions(env), options);
}

export function readConfig(env: Env): ServerConfig {
	const aiServerUrl = env.NEXORA_AI_SERVER_URL || 'http://127.0.0.1:8680';
	return {
		aiServerUrl,
		supervisorUrl: env.NEXORA_AI_SUPERVISOR_URL || defaultSupervisorUrl(aiServerUrl),
		apiKeys: (env.NEXORA_API_KEYS ?? '').split(',').map(k => k.trim()).filter(Boolean),
		adminEmails: (env.NEXORA_ADMIN_EMAILS ?? '').split(',').map(e => normalizeEmail(e)).filter((e): e is string => !!e),
		auth: (env.NEXORA_AUTH === 'off' ? 'off' : 'accounts') satisfies AuthMode,
		// The extension people download from their account page: NEXORA_EXTENSION_FILE, or nexora.vsix in the data folder.
		extensionFile: resolve(/* turbopackIgnore: true */ env.NEXORA_EXTENSION_FILE || join(/* turbopackIgnore: true */ dataDir(env), 'nexora.vsix')),
		dataDir: dataDir(env),
		tokenKey: tokenKey(env),
	};
}

/**
 * The key that encrypts API tokens: NEXORA_TOKEN_KEY (32 bytes, base64 or hex), or else token.key in the data folder,
 * made the first time. Kept out of the database, so a copy of the database alone does not give away the tokens.
 */
export function tokenKey(env: Env): Buffer {
	const given = (env.NEXORA_TOKEN_KEY ?? '').trim();
	if (given) {
		const key = /^[0-9a-f]{64}$/i.test(given) ? Buffer.from(given, 'hex') : Buffer.from(given, 'base64');
		if (key.length !== 32) {
			throw new Error('NEXORA_TOKEN_KEY must be 32 bytes, in base64 or hex. Generate one with: node -e "console.log(crypto.randomBytes(32).toString(\'base64\'))"');
		}
		return key;
	}
	const file = join(/* turbopackIgnore: true */ dataDir(env), 'token.key');
	if (!existsSync(file)) {
		mkdirSync(dataDir(env), { recursive: true });
		writeFileSync(file, randomBytes(32).toString('base64') + '\n', { flag: 'wx', mode: 0o600 });
		try {
			chmodSync(file, 0o600);
		} catch { /* Windows */ }
	}
	return Buffer.from(readFileSync(file, 'utf8').trim(), 'base64');
}

/**
 * Why the server must not start, or undefined. In production (NEXORA_PRODUCTION=1, or the older
 * NEXORA_REQUIRE_API_KEYS=1) it refuses open access, short API keys, and a missing admin list, since without that
 * list whoever registers first becomes the admin.
 */
export function startupProblem(env: Env, apiKeys: string[]): string | undefined {
	if (env.NEXORA_AUTH && env.NEXORA_AUTH !== 'accounts' && env.NEXORA_AUTH !== 'off') {
		return `NEXORA_AUTH is "${env.NEXORA_AUTH}"; use accounts or off.`;
	}
	if (env.NEXORA_PRODUCTION !== '1' && env.NEXORA_REQUIRE_API_KEYS !== '1') {
		return undefined;
	}
	if (env.NEXORA_AUTH === 'off') {
		return 'NEXORA_AUTH=off lets anyone use the model. It is not allowed in production (NEXORA_PRODUCTION=1).';
	}
	if (apiKeys.some(key => key.length < 24)) {
		return 'Every key in NEXORA_API_KEYS must be at least 24 characters. Generate one with: node -e "console.log(crypto.randomBytes(24).toString(\'base64url\'))"';
	}
	if (!env.NEXORA_MYSQL_PASSWORD || env.NEXORA_MYSQL_PASSWORD === devMysqlPassword) {
		return 'Set NEXORA_MYSQL_PASSWORD to the password of the MySQL account (not the development one).';
	}
	if (!(env.NEXORA_ADMIN_EMAILS ?? '').trim()) {
		return 'Set NEXORA_ADMIN_EMAILS to the email(s) of the administrators. Without it, whoever registers first becomes the admin.';
	}
	return undefined;
}

/**
 * Creates the default admin account (root / 1234567890 unless NEXORA_DEFAULT_ADMIN and
 * NEXORA_DEFAULT_ADMIN_PASSWORD say otherwise) the first time the server starts with a database. Once per database:
 * after an admin changes its password or deletes it, restarts leave it alone. NEXORA_DEFAULT_ADMIN= (empty) turns
 * it off. In production it needs NEXORA_DEFAULT_ADMIN_PASSWORD, so a server on the network never gets the
 * well-known password. Returns a line for the log, or undefined.
 */
export async function seedDefaultAdmin(store: Store, env: Env): Promise<string | undefined> {
	if (await store.setting<string>('defaultAdminSeeded', '') === '1') {
		return undefined;
	}
	const login = normalizeLogin(env.NEXORA_DEFAULT_ADMIN ?? 'root');
	if (!login) {
		return env.NEXORA_DEFAULT_ADMIN === '' ? undefined : `NEXORA_DEFAULT_ADMIN "${env.NEXORA_DEFAULT_ADMIN}" is not a valid username or email; no default admin created.`;
	}
	const password = env.NEXORA_DEFAULT_ADMIN_PASSWORD || '1234567890';
	if (env.NEXORA_PRODUCTION === '1' && !env.NEXORA_DEFAULT_ADMIN_PASSWORD) {
		return `No default admin created: in production, set NEXORA_DEFAULT_ADMIN_PASSWORD to create ${login}.`;
	}
	const problem = passwordProblem(password);
	if (problem) {
		return `No default admin created: NEXORA_DEFAULT_ADMIN_PASSWORD: ${problem}`;
	}
	let line;
	if (await store.userByEmail(login)) {
		line = `default admin: ${login} already exists; left as it is`;
	} else {
		await store.createUser({ email: login, name: '', passwordHash: await hashPassword(password), role: 'admin' });
		await store.audit(undefined, 'user.create', `${login} (default admin)`);
		line = `default admin created: ${login}${env.NEXORA_DEFAULT_ADMIN_PASSWORD ? '' : ' / 1234567890 (change this password on the account page)'}`;
	}
	await store.setSetting('defaultAdminSeeded', '1');
	return line;
}
