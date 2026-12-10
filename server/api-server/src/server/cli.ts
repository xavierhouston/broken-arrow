/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Nexora. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Account commands, for setting up a server and for when no admin can sign in. Run with Node (22.18 or later runs
 * TypeScript as it is), from the api-server folder:
 *   node src/server/cli.ts create-user <email or username> <password> [--admin]
 *   node src/server/cli.ts make-admin <email>
 *   node src/server/cli.ts set-password <email> [password]     (a random one is printed when left out)
 *   node src/server/cli.ts import-sqlite <nexora.db> [--replace]  (copies the accounts of the old SQLite database)
 * The database is the MySQL one of NEXORA_MYSQL_* (see .env.example).
 */

import { randomBytes } from 'node:crypto';
import { hashPassword, normalizeLogin, passwordProblem } from './auth.ts';
import { openStore } from './config.ts';
import { importSqlite } from './import-sqlite.ts';

const usage = 'Usage: node src/server/cli.ts create-user <email or username> <password> [--admin] | make-admin <email> | set-password <email> [password] | import-sqlite <nexora.db> [--replace]';

async function run([command, email, password, flag]: string[]): Promise<void> {
	if (command !== 'create-user' && command !== 'make-admin' && command !== 'set-password' && command !== 'import-sqlite') {
		console.error(usage);
		process.exit(1);
	}
	const store = await openStore(process.env, { waitMs: 15_000 });
	try {
		if (command === 'import-sqlite') {
			if (!email) {
				console.error(usage);
				process.exitCode = 1;
				return;
			}
			try {
				console.log(await importSqlite(store, email, password === '--replace'));
			} catch (err) {
				console.error((err as Error).message);
				process.exitCode = 1;
			}
			return;
		}
		if (command === 'create-user') {
			const login = normalizeLogin(email);
			const problem = !login ? 'Give an email address or a username (letters, digits, . _ -).' : passwordProblem(password);
			if (problem || !login) {
				console.error(`${problem}\n${usage}`);
				process.exitCode = 1;
				return;
			}
			const role = flag === '--admin' ? 'admin' : 'user';
			const existing = await store.userByEmail(login);
			if (existing) {
				await store.updateUser(existing.id, { passwordHash: await hashPassword(password), role, status: 'active' });
				console.log(`Updated ${login}: new password, role ${role}.`);
			} else {
				await store.createUser({ email: login, name: '', passwordHash: await hashPassword(password), role });
				console.log(`Created ${login} (${role}).`);
			}
			await store.audit(undefined, existing ? 'user.update' : 'user.create', `${login} (command line, ${role})`);
			return;
		}
		const user = email ? await store.userByEmail(email) : undefined;
		if (!user) {
			console.error(email ? `No account with the email ${email}.` : usage);
			process.exitCode = 1;
			return;
		}
		if (command === 'make-admin') {
			await store.updateUser(user.id, { role: 'admin', status: 'active' });
			await store.audit(undefined, 'user.promote', `${user.email} (command line)`);
			console.log(`${user.email} is now an admin.`);
			return;
		}
		const newPassword = password || randomBytes(12).toString('base64url');
		const problem = passwordProblem(newPassword);
		if (problem) {
			console.error(problem);
			process.exitCode = 1;
			return;
		}
		await store.updateUser(user.id, { passwordHash: await hashPassword(newPassword) });
		await store.deleteUserSessions(user.id);
		await store.audit(undefined, 'user.password', `${user.email} (command line)`);
		console.log(`New password for ${user.email}: ${newPassword}\nSign in with it, then change it on the account page.`);
	} finally {
		await store.close();
	}
}

await run(process.argv.slice(2));
