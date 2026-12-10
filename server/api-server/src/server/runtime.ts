/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Nexora. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The one API instance of this server process, made from the environment. Kept on globalThis: Next.js may load
 * this module more than once (route bundles, reloads in development), and there must be one database connection,
 * one sign-in limiter and one set of counters. src/instrumentation.ts starts it before the first request.
 */

import { type Api, createApi } from './api.ts';
import { existsSync } from 'node:fs';
import { ensureAiServer } from './aiAutostart.ts';
import { databaseOptions, openStore, readConfig, seedDefaultAdmin, startupProblem } from './config.ts';

const key = Symbol.for('nexora.api');
const builtWith = Symbol.for('nexora.api.createApi');
const holder = globalThis as typeof globalThis & { [key]?: Promise<Api>; [builtWith]?: typeof createApi };

export function getApi(): Promise<Api> {
	// In development Next.js reloads the server code as you save it, but the API made from the old code would stay:
	// make it again from the new code, so new and changed routes work without a restart.
	if (holder[key] && holder[builtWith] !== createApi && process.env.NODE_ENV !== 'production') {
		holder[builtWith] = createApi;
		// A new store too: the old one runs the old store.ts. The old pool closes once its requests are likely done.
		holder[key] = holder[key].then(async old => {
			old.close();
			setTimeout(() => void old.store.close(), 30_000).unref();
			return createApi({ ...readConfig(process.env), store: await openStore(process.env) });
		});
		holder[key].catch(() => { holder[key] = undefined; });
	}
	if (!holder[key]) {
		holder[builtWith] = createApi;
		const config = readConfig(process.env);
		holder[key] = openStore(process.env).then(store => createApi({ ...config, store }));
		// A failed start is not cached: the next request tries again.
		holder[key].catch(() => { holder[key] = undefined; });
	}
	return holder[key];
}

/** Checks the settings, creates the default admin on a new database, and logs how the server is set up. */
export async function startServer(): Promise<void> {
	const config = readConfig(process.env);
	const problem = startupProblem(process.env, config.apiKeys);
	if (problem) {
		console.error(problem);
		process.exit(1);
	}
	let api;
	try {
		api = await getApi();
	} catch (err) {
		console.error(`Cannot open the accounts database (MySQL at ${databaseOptions(process.env).host}:${databaseOptions(process.env).port}): ${(err as Error).message}`);
		process.exit(1);
	}
	const seeded = await seedDefaultAdmin(api.store, process.env);
	if (seeded) {
		console.log(seeded);
	}
	console.log(`Nexora API server (Next.js)`);
	console.log(`  AI server: ${config.aiServerUrl} (supervisor: ${config.supervisorUrl}): ${await ensureAiServer(process.env, config.supervisorUrl)}`);
	console.log(`  auth: ${config.auth === 'off' ? 'off (anyone may use the model)' : 'accounts'}${config.apiKeys.length ? `, plus ${config.apiKeys.length} API key(s)` : ''}`);
	console.log(`  admins: ${config.adminEmails.length ? config.adminEmails.join(', ') : 'the first account registered'}`);
	const db = databaseOptions(process.env);
	console.log(`  accounts: mysql://${db.user}@${db.host}:${db.port}/${db.database}`);
	console.log(`  pages: / (landing)   /account (customer portal)   /admin (admin console)`);
	console.log(`  extension download: ${config.extensionFile}${existsSync(config.extensionFile) ? '' : ' (not there: /download/nexora.vsix is off)'}`);
	const shutdown = () => {
		api.close();
		void api.store.close();
	};
	// The connections end with the process; this only stops the timers and starts closing the pool.
	process.once('exit', shutdown);
}
