/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Nexora. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** Moves the accounts of the SQLite database (data/nexora.db) the server used before MySQL. */

import type { Store } from './store.ts';

/** The tables of the SQLite database (nexora.db) the server used before MySQL, in the order foreign keys need. */
const tables: [from: string, to: string, columns: string[]][] = [
	['users', 'users', ['id', 'email', 'name', 'password_hash', 'role', 'status', 'plan_id', 'plan_expires_at', 'created_at', 'last_seen_at']],
	['plans', 'plans', ['id', 'name', 'description', 'price', 'five_hour_tokens', 'weekly_tokens', 'sort', 'is_default', 'active']],
	['sessions', 'sessions', ['id', 'token_hash', 'user_id', 'kind', 'label', 'created_at', 'last_used_at', 'expires_at']],
	['auth_codes', 'auth_codes', ['code_hash', 'user_id', 'challenge', 'label', 'expires_at']],
	['subscription_requests', 'subscription_requests', ['id', 'user_id', 'plan_id', 'note', 'months', 'status', 'admin_note', 'created_at', 'decided_at', 'decided_by', 'expires_at']],
	['usage', 'usage_log', ['id', 'user_id', 't', 'prompt_tokens', 'output_tokens', 'model']],
	['settings', 'settings', ['key', 'value']],
	['audit', 'audit', ['id', 't', 'actor_id', 'actor', 'action', 'detail']],
];

/**
 * Copies every row of the old SQLite database into MySQL, keeping ids, so signed-in editors stay signed in.
 * Only into a database without accounts, unless `replace`: then the accounts there are deleted first. The plans
 * and settings of the SQLite database replace the ones MySQL starts with. The SQLite file is only read.
 * Returns what it copied; throws, copying nothing, when it cannot.
 */
export async function importSqlite(store: Store, file: string, replace: boolean): Promise<string> {
	const { DatabaseSync } = await import('node:sqlite');
	const source = new DatabaseSync(file, { readOnly: true });
	try {
		const existing = Number((await store.get('SELECT COUNT(*) AS n FROM users'))?.n);
		if (existing && !replace) {
			throw new Error(`The MySQL database already has ${existing} account(s). Add --replace to delete them and import ${file}.`);
		}
		const present = new Set(source.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => String(row.name)));
		const counts: string[] = [];
		await store.transaction(async tx => {
			await tx.run('SET FOREIGN_KEY_CHECKS = 0');
			try {
				// Plans and settings stay as they are when the old database has none; everything about accounts goes.
				for (const [from, to] of [...tables].reverse()) {
					if (present.has(from) || (to !== 'plans' && to !== 'settings')) {
						await tx.run(`DELETE FROM ${to}`);
					}
				}
				for (const [from, to, columns] of tables) {
					if (!present.has(from)) {
						continue;
					}
					const have = new Set(source.prepare(`PRAGMA table_info("${from}")`).all().map(row => String(row.name)));
					const cols = columns.filter(c => have.has(c));
					const rows = source.prepare(`SELECT ${cols.map(c => `"${c}"`).join(', ')} FROM "${from}"`).all();
					const target = cols.map(c => c === 'key' ? 'name' : c);
					for (const row of rows) {
						await tx.run(`INSERT INTO ${to} (${target.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
							...cols.map(c => {
								const value = row[c];
								return typeof value === 'bigint' ? Number(value) : value as string | number | null;
							}));
					}
					counts.push(`${rows.length} ${to}`);
				}
			} finally {
				await tx.run('SET FOREIGN_KEY_CHECKS = 1');
			}
		});
		await store.audit(undefined, 'import.sqlite', file);
		return `Imported ${file}: ${counts.join(', ')}.`;
	} finally {
		source.close();
	}
}
