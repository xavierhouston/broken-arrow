/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Nexora. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Accounts, sign-in sessions, plans, subscription requests and usage, in MySQL (8.4; the `mysql` service of
 * docker-compose.yml). Tokens and codes are stored only as SHA-256 hashes. Times are milliseconds since 1970.
 */

import { createHash, randomBytes } from 'node:crypto';
import mysql, { type Pool, type PoolConnection, type ResultSetHeader } from 'mysql2/promise';

export const hour = 3600_000;
export const day = 24 * hour;

export type Role = 'user' | 'admin';
export type UserStatus = 'active' | 'disabled';
/** web: a browser's cookie. vscode: the extension's sign-in. token: an API token the user made on their account page. */
export type SessionKind = 'web' | 'vscode' | 'token';
export type RequestStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export interface User {
	id: number;
	email: string;
	name: string;
	role: Role;
	status: UserStatus;
	planId: string | null;
	planExpiresAt: number | null;
	createdAt: number;
	lastSeenAt: number | null;
}

export interface UserWithUsage extends User {
	weekOutputTokens: number;
	weekPromptTokens: number;
	weekRequests: number;
}

export interface Plan {
	id: string;
	name: string;
	description: string;
	price: string;
	/** Tokens the model may write per rolling 5 hours; null: no limit. */
	fiveHourTokens: number | null;
	/** Tokens per rolling 7 days; null: no limit. */
	weeklyTokens: number | null;
	sort: number;
	isDefault: boolean;
	active: boolean;
}

export interface PlanInput {
	id: string;
	name: string;
	description?: string;
	price?: string;
	fiveHourTokens?: number | null;
	weeklyTokens?: number | null;
	sort?: number;
	isDefault?: boolean;
	active?: boolean;
}

export interface Session {
	id: number;
	kind: SessionKind;
	label: string;
	createdAt: number;
	lastUsedAt: number;
	/** When it stops working; null: never (API tokens made without an end date). */
	expiresAt: number | null;
	/** API tokens: whether the server kept it encrypted, so its owner can copy it again. */
	copyable?: boolean;
}

/** expires_at of what never expires: the column has no NULL. */
const never = 253402300799000; // 9999-12-31

export interface SubscriptionRequest {
	id: number;
	userId: number;
	email: string;
	name: string;
	planId: string;
	planName: string;
	currentPlanId: string | null;
	note: string;
	/** How long the user asked for, in months; null: they did not say. */
	months: number | null;
	status: RequestStatus;
	adminNote: string;
	createdAt: number;
	decidedAt: number | null;
	/** The email of the admin who decided. */
	decidedBy: string | null;
	expiresAt: number | null;
}

export interface UsageTotals {
	promptTokens: number;
	outputTokens: number;
	requests: number;
	/** When the oldest request counted was made: the window starts to free up from then. */
	oldest: number | null;
}

export interface UsageDay {
	start: number;
	promptTokens: number;
	outputTokens: number;
	requests: number;
	users: number;
}

export interface AuditEntry {
	id: number;
	t: number;
	actor: string;
	action: string;
	detail: string;
}

export type UserChange = Partial<{
	name: string;
	role: Role;
	status: UserStatus;
	planId: string | null;
	planExpiresAt: number | null;
	passwordHash: string;
	lastSeenAt: number;
}>;

/** Where the database is. */
export interface DatabaseOptions {
	host: string;
	port: number;
	user: string;
	password: string;
	database: string;
	/**
	 * Connect over TLS, checking the server's certificate against the system's CAs: for a MySQL elsewhere on the
	 * network. Without it the password is protected with the server's RSA key, fetched when connecting, which is
	 * safe only where nobody can sit between the two: on this machine or the Docker network, as Nexora runs it.
	 */
	tls?: boolean;
}

type Value = string | number | boolean | null;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const table = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_ci';

/**
 * The tables, created when missing. Text compares case-insensitively (emails: Bob@ and bob@ are one account) but
 * accent-sensitively. One statement each: the connection does not allow several per query.
 */
const schema = [
	`CREATE TABLE IF NOT EXISTS users (
		id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
		email VARCHAR(254) NOT NULL,
		name VARCHAR(255) NOT NULL DEFAULT '',
		password_hash VARCHAR(255) NOT NULL,
		role VARCHAR(16) NOT NULL DEFAULT 'user',
		status VARCHAR(16) NOT NULL DEFAULT 'active',
		plan_id VARCHAR(32) NULL,
		plan_expires_at BIGINT NULL,
		created_at BIGINT NOT NULL,
		last_seen_at BIGINT NULL,
		UNIQUE KEY users_email (email)
	) ${table}`,
	`CREATE TABLE IF NOT EXISTS sessions (
		id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
		token_hash CHAR(64) NOT NULL,
		user_id INT UNSIGNED NOT NULL,
		kind VARCHAR(16) NOT NULL,
		label VARCHAR(255) NOT NULL DEFAULT '',
		created_at BIGINT NOT NULL,
		last_used_at BIGINT NOT NULL,
		expires_at BIGINT NOT NULL,
		token_secret VARCHAR(255) NULL,
		UNIQUE KEY sessions_token (token_hash),
		KEY sessions_user (user_id),
		CONSTRAINT sessions_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
	) ${table}`,
	`CREATE TABLE IF NOT EXISTS auth_codes (
		code_hash CHAR(64) NOT NULL PRIMARY KEY,
		user_id INT UNSIGNED NOT NULL,
		challenge VARCHAR(64) NOT NULL,
		label VARCHAR(255) NOT NULL DEFAULT '',
		expires_at BIGINT NOT NULL,
		CONSTRAINT auth_codes_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
	) ${table}`,
	`CREATE TABLE IF NOT EXISTS plans (
		id VARCHAR(32) NOT NULL PRIMARY KEY,
		name VARCHAR(64) NOT NULL,
		description VARCHAR(255) NOT NULL DEFAULT '',
		price VARCHAR(64) NOT NULL DEFAULT '',
		five_hour_tokens BIGINT NULL,
		weekly_tokens BIGINT NULL,
		sort INT NOT NULL DEFAULT 0,
		is_default TINYINT(1) NOT NULL DEFAULT 0,
		active TINYINT(1) NOT NULL DEFAULT 1
	) ${table}`,
	`CREATE TABLE IF NOT EXISTS subscription_requests (
		id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
		user_id INT UNSIGNED NOT NULL,
		plan_id VARCHAR(32) NOT NULL,
		note VARCHAR(1000) NOT NULL DEFAULT '',
		months INT NULL,
		status VARCHAR(16) NOT NULL DEFAULT 'pending',
		admin_note VARCHAR(1000) NOT NULL DEFAULT '',
		created_at BIGINT NOT NULL,
		decided_at BIGINT NULL,
		decided_by INT UNSIGNED NULL,
		expires_at BIGINT NULL,
		KEY requests_user_status (user_id, status),
		KEY requests_status (status, created_at),
		CONSTRAINT requests_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
	) ${table}`,
	`CREATE TABLE IF NOT EXISTS usage_log (
		id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
		user_id INT UNSIGNED NOT NULL,
		t BIGINT NOT NULL,
		prompt_tokens INT UNSIGNED NOT NULL,
		output_tokens INT UNSIGNED NOT NULL,
		model VARCHAR(255) NOT NULL DEFAULT '',
		KEY usage_user_t (user_id, t),
		KEY usage_t (t),
		CONSTRAINT usage_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
	) ${table}`,
	`CREATE TABLE IF NOT EXISTS settings (
		name VARCHAR(64) NOT NULL PRIMARY KEY,
		value MEDIUMTEXT NOT NULL
	) ${table}`,
	`CREATE TABLE IF NOT EXISTS audit (
		id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
		t BIGINT NOT NULL,
		actor_id INT UNSIGNED NULL,
		actor VARCHAR(254) NOT NULL DEFAULT '',
		action VARCHAR(64) NOT NULL,
		detail TEXT NOT NULL
	) ${table}`,
];

/** Changes to tables made by an older version, run on every start. */
const migrations = [
	// API tokens, encrypted so their owner can copy them again (after entering their password).
	'ALTER TABLE sessions ADD COLUMN token_secret VARCHAR(255) NULL',
];

/** Plans created on first start. Admins edit them in the admin console. null means no limit. */
const defaultPlans: PlanInput[] = [
	{ id: 'free', name: 'Free', description: 'For trying Nexora out.', price: '', fiveHourTokens: 50_000, weeklyTokens: 300_000, sort: 0, isDefault: true },
	{ id: 'pro', name: 'Pro', description: 'For everyday coding.', price: '', fiveHourTokens: 500_000, weeklyTokens: 3_000_000, sort: 1 },
	{ id: 'max', name: 'Max', description: 'No usage limits.', price: '', fiveHourTokens: null, weeklyTokens: null, sort: 2 },
];

export function hashToken(token: string): string {
	return createHash('sha256').update(token).digest('hex');
}

export function newToken(prefix = ''): string {
	return prefix + randomBytes(32).toString('base64url');
}

const num = (value: unknown): number | null => value === null || value === undefined ? null : Number(value);

/** Row to the shape the API returns. Never includes the password hash. */
function toUser(row: Row | undefined): User | undefined {
	return row && {
		id: Number(row.id),
		email: row.email,
		name: row.name,
		role: row.role,
		status: row.status,
		planId: row.plan_id ?? null,
		planExpiresAt: num(row.plan_expires_at),
		createdAt: Number(row.created_at),
		lastSeenAt: num(row.last_seen_at),
	};
}

function toSession(row: Row): Session {
	const expiresAt = Number(row.expires_at);
	return {
		id: Number(row.id), kind: row.kind, label: row.label, createdAt: Number(row.created_at), lastUsedAt: Number(row.last_used_at), expiresAt: expiresAt >= never ? null : expiresAt,
		...row.kind === 'token' && row.copyable !== undefined ? { copyable: !!Number(row.copyable) } : {},
	};
}

function toPlan(row: Row | undefined): Plan | undefined {
	return row && {
		id: row.id,
		name: row.name,
		description: row.description,
		price: row.price,
		fiveHourTokens: num(row.five_hour_tokens),
		weeklyTokens: num(row.weekly_tokens),
		sort: Number(row.sort),
		isDefault: !!row.is_default,
		active: !!row.active,
	};
}

function toRequest(row: Row | undefined): SubscriptionRequest | undefined {
	return row && {
		id: Number(row.id),
		userId: Number(row.user_id),
		email: row.email,
		name: row.name,
		planId: row.plan_id,
		planName: row.plan_name ?? row.plan_id,
		currentPlanId: row.current_plan_id ?? null,
		note: row.note,
		months: num(row.months),
		status: row.status,
		adminNote: row.admin_note,
		createdAt: Number(row.created_at),
		decidedAt: num(row.decided_at),
		decidedBy: row.decided_by_email ?? null,
		expiresAt: num(row.expires_at),
	};
}

const requestSelect = `
	SELECT r.*, u.email, u.name, u.plan_id AS current_plan_id, p.name AS plan_name, d.email AS decided_by_email
	FROM subscription_requests r
	JOIN users u ON u.id = r.user_id
	LEFT JOIN plans p ON p.id = r.plan_id
	LEFT JOIN users d ON d.id = r.decided_by`;

export class Store {
	/** The pool, shared by a store and the stores of its transactions. */
	readonly pool: Pool;
	/** Where this store's queries go: the pool, or the one connection of a transaction. */
	private readonly db: Pool | PoolConnection;

	private constructor(pool: Pool, db: Pool | PoolConnection) {
		this.pool = pool;
		this.db = db;
	}

	/**
	 * Connects, creates the tables and the default plans when missing. Waits up to `waitMs` for the database to
	 * accept connections: MySQL takes a while to start the first time its container runs.
	 */
	static async open(options: DatabaseOptions, { waitMs = 60_000 }: { waitMs?: number } = {}): Promise<Store> {
		const { tls, ...connection } = options;
		const pool = mysql.createPool({
			...connection,
			// MySQL 8.4 signs in with caching_sha2_password, which needs TLS or the server's RSA key.
			...tls ? { ssl: { rejectUnauthorized: true } } : { allowPublicKeyRetrieval: true },
			charset: 'utf8mb4',
			timezone: 'Z',
			connectionLimit: 10,
			waitForConnections: true,
			// Sums and averages as numbers, not strings.
			decimalNumbers: true,
			supportBigNumbers: true,
			bigNumberStrings: false,
		});
		const store = new Store(pool, pool);
		const until = Date.now() + waitMs;
		for (;;) {
			try {
				await pool.query('SELECT 1');
				break;
			} catch (err) {
				const code = (err as { code?: string }).code ?? '';
				// A wrong password or database name will not fix itself: say so at once.
				if (/ACCESS_DENIED|BAD_DB_ERROR|DBACCESS_DENIED/.test(code) || Date.now() > until) {
					await pool.end().catch(() => { });
					throw new Error(`Cannot use the MySQL database ${options.database} at ${options.host}:${options.port} as ${options.user}: ${(err as Error).message}`);
				}
				await new Promise(resolve => setTimeout(resolve, 1000));
			}
		}
		for (const sql of schema) {
			await pool.query(sql);
		}
		// Columns added after a table was first made. MySQL has no ADD COLUMN IF NOT EXISTS: a duplicate is fine.
		for (const sql of migrations) {
			await pool.query(sql).catch(err => {
				if ((err as { code?: string }).code !== 'ER_DUP_FIELDNAME') {
					throw err;
				}
			});
		}
		if ((await store.get('SELECT COUNT(*) AS n FROM plans'))!.n === 0) {
			for (const plan of defaultPlans) {
				await store.savePlan(plan);
			}
		}
		return store;
	}

	async close(): Promise<void> {
		await this.pool.end().catch(() => { });
	}

	async all(sql: string, ...values: Value[]): Promise<Row[]> {
		const [rows] = await this.db.query(sql, values);
		return rows as Row[];
	}

	async get(sql: string, ...values: Value[]): Promise<Row | undefined> {
		return (await this.all(sql, ...values))[0];
	}

	async run(sql: string, ...values: Value[]): Promise<ResultSetHeader> {
		const [result] = await this.db.query(sql, values);
		return result as ResultSetHeader;
	}

	/**
	 * Runs `fn` in a transaction, on one connection: its store `tx` sees the transaction's writes, and they are
	 * kept only if `fn` succeeds. Inside a transaction already, `fn` simply joins it.
	 */
	async transaction<T>(fn: (tx: Store) => Promise<T>): Promise<T> {
		if (this.db !== this.pool) {
			return fn(this);
		}
		const connection = await this.pool.getConnection();
		try {
			await connection.beginTransaction();
			const result = await fn(new Store(this.pool, connection));
			await connection.commit();
			return result;
		} catch (err) {
			await connection.rollback().catch(() => { });
			throw err;
		} finally {
			connection.release();
		}
	}

	// --- Users -----------------------------------------------------------------------------------

	async createUser({ email, name = '', passwordHash, role = 'user' }: { email: string; name?: string; passwordHash: string; role?: Role }): Promise<User> {
		const { insertId } = await this.run('INSERT INTO users (email, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)', email, name, passwordHash, role, Date.now());
		return (await this.user(insertId))!;
	}

	async user(id: number): Promise<User | undefined> {
		return toUser(await this.get('SELECT * FROM users WHERE id = ?', id));
	}

	async userByEmail(email: string): Promise<User | undefined> {
		return toUser(await this.get('SELECT * FROM users WHERE email = ?', email));
	}

	async passwordHash(id: number): Promise<string | undefined> {
		return (await this.get('SELECT password_hash FROM users WHERE id = ?', id))?.password_hash;
	}

	async updateUser(id: number, fields: UserChange): Promise<User | undefined> {
		const columns: Record<keyof UserChange, string> = {
			name: 'name', role: 'role', status: 'status', planId: 'plan_id', planExpiresAt: 'plan_expires_at', passwordHash: 'password_hash', lastSeenAt: 'last_seen_at',
		};
		const sets: string[] = [];
		const values: Value[] = [];
		for (const [key, column] of Object.entries(columns) as [keyof UserChange, string][]) {
			if (fields[key] !== undefined) {
				sets.push(`${column} = ?`);
				values.push(fields[key]);
			}
		}
		if (sets.length) {
			await this.run(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, ...values, id);
		}
		return this.user(id);
	}

	async deleteUser(id: number): Promise<void> {
		await this.run('DELETE FROM users WHERE id = ?', id);
	}

	/** Users with their usage over the last 7 days, newest first. query matches email or name. */
	async listUsers({ query = '', limit = 500 }: { query?: string; limit?: number } = {}): Promise<UserWithUsage[]> {
		const since = Date.now() - 7 * day;
		const like = `%${query.replace(/[%_!]/g, c => `!${c}`)}%`;
		const rows = await this.all(`
			SELECT u.*, COALESCE(SUM(g.output_tokens), 0) AS week_output, COALESCE(SUM(g.prompt_tokens), 0) AS week_prompt, COUNT(g.id) AS week_requests
			FROM users u LEFT JOIN usage_log g ON g.user_id = u.id AND g.t >= ?
			WHERE u.email LIKE ? ESCAPE '!' OR u.name LIKE ? ESCAPE '!'
			GROUP BY u.id ORDER BY u.created_at DESC, u.id DESC LIMIT ?`, since, like, like, limit);
		return rows.map(row => ({ ...toUser(row)!, weekOutputTokens: Number(row.week_output), weekPromptTokens: Number(row.week_prompt), weekRequests: Number(row.week_requests) }));
	}

	/** where: a fixed SQL condition; values fill its ? placeholders. */
	async countUsers(where = '1', ...values: Value[]): Promise<number> {
		return Number((await this.get(`SELECT COUNT(*) AS n FROM users WHERE ${where}`, ...values))!.n);
	}

	// --- Sign-in sessions ------------------------------------------------------------------------

	/**
	 * kind: 'web' (browser cookie), 'vscode' (the extension's bearer token) or 'token' (an API token). ttlMs null: it
	 * never expires. Returns the raw token: only its hash is kept, so it cannot be shown again.
	 */
	async createSession(userId: number, kind: SessionKind, label: string, ttlMs: number | null, seal?: (token: string) => string): Promise<string> {
		const token = newToken({ web: 'aw_', vscode: 'nexora_', token: 'nexora_pat_' }[kind]);
		const now = Date.now();
		await this.run('INSERT INTO sessions (token_hash, user_id, kind, label, created_at, last_used_at, expires_at, token_secret) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
			hashToken(token), userId, kind, label, now, now, ttlMs === null ? never : now + ttlMs, seal ? seal(token) : null);
		return token;
	}

	/** The encrypted copy of one of a user's API tokens that have not expired: null when none was kept, undefined when there is no such token. */
	async tokenSecret(userId: number, id: number): Promise<string | null | undefined> {
		const row = await this.get("SELECT token_secret FROM sessions WHERE user_id = ? AND id = ? AND kind = 'token' AND expires_at > ?", userId, id, Date.now());
		return row ? row.token_secret ?? null : undefined;
	}

	/** The session and its user for a raw token, or undefined when unknown or expired. Marks it used. */
	async sessionFor(token: string | undefined): Promise<{ session: Session; user: User } | undefined> {
		if (!token) {
			return undefined;
		}
		const row = await this.get('SELECT * FROM sessions WHERE token_hash = ?', hashToken(token));
		const now = Date.now();
		if (!row || Number(row.expires_at) < now) {
			return undefined;
		}
		const user = await this.user(Number(row.user_id));
		if (!user) {
			return undefined;
		}
		const lastUsedAt = Number(row.last_used_at);
		// Writing on every request is wasteful; a minute's precision is enough for "last used".
		if (now - lastUsedAt > 60_000) {
			await this.run('UPDATE sessions SET last_used_at = ? WHERE id = ?', now, row.id);
			await this.run('UPDATE users SET last_seen_at = ? WHERE id = ?', now, user.id);
		}
		return { session: toSession({ ...row, last_used_at: lastUsedAt }), user };
	}

	async deleteSessionByToken(token: string): Promise<void> {
		await this.run('DELETE FROM sessions WHERE token_hash = ?', hashToken(token));
	}

	/** kind: delete it only when it is of this kind. */
	async deleteSession(userId: number, id: number, kind?: SessionKind): Promise<boolean> {
		return (await this.run('DELETE FROM sessions WHERE user_id = ? AND id = ? AND (? IS NULL OR kind = ?)', userId, id, kind ?? null, kind ?? null)).affectedRows > 0;
	}

	/** All of a user's sessions but `exceptId`; with keepTokens, their API tokens stay too. */
	async deleteUserSessions(userId: number, exceptId?: number, { keepTokens = false }: { keepTokens?: boolean } = {}): Promise<void> {
		await this.run(`DELETE FROM sessions WHERE user_id = ? AND NOT (id <=> ?) ${keepTokens ? "AND kind <> 'token'" : ''}`, userId, exceptId ?? null);
	}

	/** A user's sessions that have not expired, last used first. kinds: only these. */
	async listSessions(userId: number, kinds?: SessionKind[]): Promise<Session[]> {
		const only = kinds?.length ? `AND kind IN (${kinds.map(() => '?').join(', ')})` : '';
		const rows = await this.all(`SELECT id, kind, label, created_at, last_used_at, expires_at, token_secret IS NOT NULL AS copyable FROM sessions WHERE user_id = ? AND expires_at > ? ${only} ORDER BY last_used_at DESC, id DESC`,
			userId, Date.now(), ...kinds ?? []);
		return rows.map(toSession);
	}

	async pruneExpired(): Promise<void> {
		const now = Date.now();
		await this.run('DELETE FROM sessions WHERE expires_at < ?', now);
		await this.run('DELETE FROM auth_codes WHERE expires_at < ?', now);
		await this.run('DELETE FROM usage_log WHERE t < ?', now - 90 * day);
	}

	// --- One-time codes of the browser sign-in ----------------------------------------------------

	async createAuthCode(userId: number, challenge: string, label: string): Promise<string> {
		const code = newToken();
		await this.run('INSERT INTO auth_codes (code_hash, user_id, challenge, label, expires_at) VALUES (?, ?, ?, ?, ?)', hashToken(code), userId, challenge, label, Date.now() + 10 * 60_000);
		return code;
	}

	/** Returns and deletes a code, so it works once (even when two ask at the same moment). undefined when unknown or expired. */
	async takeAuthCode(code: string): Promise<{ userId: number; challenge: string; label: string } | undefined> {
		const hash = hashToken(code);
		return this.transaction(async tx => {
			const row = await tx.get('SELECT * FROM auth_codes WHERE code_hash = ? FOR UPDATE', hash);
			if (!row) {
				return undefined;
			}
			await tx.run('DELETE FROM auth_codes WHERE code_hash = ?', hash);
			return Number(row.expires_at) >= Date.now() ? { userId: Number(row.user_id), challenge: row.challenge, label: row.label } : undefined;
		});
	}

	// --- Plans -----------------------------------------------------------------------------------

	async plans({ activeOnly = false }: { activeOnly?: boolean } = {}): Promise<Plan[]> {
		return (await this.all(`SELECT * FROM plans ${activeOnly ? 'WHERE active = 1' : ''} ORDER BY sort, name`)).map(row => toPlan(row)!);
	}

	async plan(id: string): Promise<Plan | undefined> {
		return toPlan(await this.get('SELECT * FROM plans WHERE id = ?', id));
	}

	async defaultPlan(): Promise<Plan | undefined> {
		return toPlan(await this.get('SELECT * FROM plans WHERE is_default = 1 LIMIT 1')) ?? toPlan(await this.get('SELECT * FROM plans ORDER BY sort LIMIT 1'));
	}

	async savePlan(plan: PlanInput): Promise<Plan> {
		await this.transaction(async tx => {
			if (plan.isDefault) {
				await tx.run('UPDATE plans SET is_default = 0');
			}
			await tx.run(`
				INSERT INTO plans (id, name, description, price, five_hour_tokens, weekly_tokens, sort, is_default, active)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) AS new
				ON DUPLICATE KEY UPDATE name = new.name, description = new.description, price = new.price,
					five_hour_tokens = new.five_hour_tokens, weekly_tokens = new.weekly_tokens, sort = new.sort,
					is_default = new.is_default, active = new.active`,
			plan.id, plan.name, plan.description ?? '', plan.price ?? '', plan.fiveHourTokens ?? null, plan.weeklyTokens ?? null,
			plan.sort ?? 0, plan.isDefault ? 1 : 0, plan.active === false ? 0 : 1);
		});
		return (await this.plan(plan.id))!;
	}

	async deletePlan(id: string): Promise<void> {
		await this.run('DELETE FROM plans WHERE id = ?', id);
	}

	async planUsers(id: string): Promise<number> {
		return this.countUsers('plan_id = ?', id);
	}

	/** The plan a user is on now: their own while it has not expired, otherwise the default plan. */
	async effectivePlan(user: User): Promise<Plan | undefined> {
		const own = user.planId && (!user.planExpiresAt || user.planExpiresAt > Date.now()) ? await this.plan(user.planId) : undefined;
		return own ?? this.defaultPlan();
	}

	// --- Subscription requests -------------------------------------------------------------------

	/** months: how long the user asks for, or null to leave it to the admin. */
	async createRequest(userId: number, planId: string, note: string, months: number | null = null): Promise<SubscriptionRequest> {
		const { insertId } = await this.run('INSERT INTO subscription_requests (user_id, plan_id, note, months, created_at) VALUES (?, ?, ?, ?, ?)', userId, planId, note, months, Date.now());
		return (await this.request(insertId))!;
	}

	async request(id: number): Promise<SubscriptionRequest | undefined> {
		return toRequest(await this.get(`${requestSelect} WHERE r.id = ?`, id));
	}

	async pendingRequest(userId: number): Promise<SubscriptionRequest | undefined> {
		return toRequest(await this.get(`${requestSelect} WHERE r.user_id = ? AND r.status = 'pending' ORDER BY r.id DESC LIMIT 1`, userId));
	}

	async listRequests({ status, userId, limit = 200 }: { status?: string; userId?: number; limit?: number } = {}): Promise<SubscriptionRequest[]> {
		const where: string[] = [];
		const values: Value[] = [];
		if (status) {
			where.push('r.status = ?');
			values.push(status);
		}
		if (userId) {
			where.push('r.user_id = ?');
			values.push(userId);
		}
		const rows = await this.all(`${requestSelect} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY r.created_at DESC, r.id DESC LIMIT ?`, ...values, limit);
		return rows.map(row => toRequest(row)!);
	}

	/** status: approved, rejected or cancelled. expiresAt: when an approved plan ends, or null for never. */
	async decideRequest(id: number, { status, adminNote = '', decidedBy = null, expiresAt = null }:
		{ status: Exclude<RequestStatus, 'pending'>; adminNote?: string; decidedBy?: number | null; expiresAt?: number | null }): Promise<SubscriptionRequest> {
		await this.run('UPDATE subscription_requests SET status = ?, admin_note = ?, decided_at = ?, decided_by = ?, expires_at = ? WHERE id = ?',
			status, adminNote, Date.now(), decidedBy, expiresAt, id);
		return (await this.request(id))!;
	}

	async countRequests(status: RequestStatus): Promise<number> {
		return Number((await this.get('SELECT COUNT(*) AS n FROM subscription_requests WHERE status = ?', status))!.n);
	}

	// --- Usage -----------------------------------------------------------------------------------

	async addUsage(userId: number, promptTokens: number, outputTokens: number, model = ''): Promise<void> {
		await this.run('INSERT INTO usage_log (user_id, t, prompt_tokens, output_tokens, model) VALUES (?, ?, ?, ?, ?)', userId, Date.now(), promptTokens, outputTokens, model.slice(0, 255));
	}

	/** Totals since `since`, and the time of the oldest request counted (when the window starts to free up). */
	async usageSince(userId: number, since: number): Promise<UsageTotals> {
		const row = (await this.get('SELECT COALESCE(SUM(prompt_tokens), 0) AS prompt, COALESCE(SUM(output_tokens), 0) AS output, COUNT(*) AS requests, MIN(t) AS oldest FROM usage_log WHERE user_id = ? AND t >= ?',
			userId, since))!;
		return { promptTokens: Number(row.prompt), outputTokens: Number(row.output), requests: Number(row.requests), oldest: num(row.oldest) };
	}

	/** Totals per day for the last `days` days, oldest first: server-wide, or one user's when userId is given. */
	async usageByDay(days: number, userId?: number): Promise<UsageDay[]> {
		// Buckets count back from now (0: the last 24 hours), so a request made in this very millisecond is in today's.
		const now = Date.now();
		const since = now - days * day;
		const rows = await this.all(`
			SELECT FLOOR((? - t) / ?) AS ago, SUM(prompt_tokens) AS prompt, SUM(output_tokens) AS output, COUNT(*) AS requests, COUNT(DISTINCT user_id) AS users
			FROM usage_log WHERE t > ? AND t <= ? ${userId === undefined ? '' : 'AND user_id = ?'} GROUP BY ago`, now, day, since, now, ...(userId === undefined ? [] : [userId]));
		return Array.from({ length: days }, (_, i) => {
			const row = rows.find(r => Number(r.ago) === days - 1 - i);
			return { start: since + i * day, promptTokens: Number(row?.prompt ?? 0), outputTokens: Number(row?.output ?? 0), requests: Number(row?.requests ?? 0), users: Number(row?.users ?? 0) };
		});
	}

	// --- Settings --------------------------------------------------------------------------------

	async setting<T>(key: string, fallback: T): Promise<T> {
		const row = await this.get('SELECT value FROM settings WHERE name = ?', key);
		return row ? JSON.parse(row.value) as T : fallback;
	}

	async setSetting(key: string, value: unknown): Promise<void> {
		await this.run('INSERT INTO settings (name, value) VALUES (?, ?) AS new ON DUPLICATE KEY UPDATE value = new.value', key, JSON.stringify(value));
	}

	// --- Activity log ----------------------------------------------------------------------------

	async audit(actor: Pick<User, 'id' | 'email'> | undefined, action: string, detail = ''): Promise<void> {
		await this.run('INSERT INTO audit (t, actor_id, actor, action, detail) VALUES (?, ?, ?, ?, ?)', Date.now(), actor?.id ?? null, actor?.email ?? 'system', action, detail);
	}

	async auditLog(limit = 200): Promise<AuditEntry[]> {
		return (await this.all('SELECT * FROM audit ORDER BY id DESC LIMIT ?', limit))
			.map(row => ({ id: Number(row.id), t: Number(row.t), actor: row.actor, action: row.action, detail: row.detail }));
	}
}
