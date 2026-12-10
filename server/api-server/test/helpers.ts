/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Nexora. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Test helpers: the API behind a plain Node HTTP server, as Next.js puts it behind its own, and throwaway MySQL
 * databases. The tests need MySQL: `docker compose up -d mysql` in server/. They sign in as root
 * (NEXORA_TEST_MYSQL_HOST, _PORT, _USER, _PASSWORD; the development container's by default), create a database
 * named nexora_test_<random> for each store, and drop it when the store closes.
 */

import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { deflateRawSync } from 'node:zlib';
import mysql from 'mysql2/promise';
import { type ApiOptions, createApi } from '../src/server/api.ts';
import { type DatabaseOptions, Store } from '../src/server/store.ts';

export type ApiServer = Server & { store: Store };

function toRequest(req: IncomingMessage, signal: AbortSignal): Request {
	const headers = new Headers();
	for (const [key, value] of Object.entries(req.headers)) {
		for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
			headers.append(key, v);
		}
	}
	const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
	return new Request(`http://${req.headers.host ?? 'localhost'}${req.url}`, {
		method: req.method,
		headers,
		body: hasBody ? Readable.toWeb(req) as ReadableStream : undefined,
		signal,
		// @ts-expect-error: Node's fetch needs this for a streamed body; the DOM types do not know it.
		duplex: 'half',
	});
}

const root = {
	host: process.env.NEXORA_TEST_MYSQL_HOST || '127.0.0.1',
	port: Number(process.env.NEXORA_TEST_MYSQL_PORT) || 3306,
	user: process.env.NEXORA_TEST_MYSQL_USER || 'root',
	password: process.env.NEXORA_TEST_MYSQL_PASSWORD ?? 'nexora-dev-root',
};

async function asRoot(sql: string): Promise<void> {
	const connection = await mysql.createConnection(root);
	try {
		await connection.query(sql);
	} finally {
		await connection.end();
	}
}

/** Creates an empty database for one test; drop it with dropTestDatabase. */
export async function createTestDatabase(): Promise<DatabaseOptions> {
	const database = `nexora_test_${randomBytes(6).toString('hex')}`;
	await asRoot(`CREATE DATABASE ${database}`);
	return { ...root, database };
}

export function dropTestDatabase(database: string): Promise<void> {
	return asRoot(`DROP DATABASE IF EXISTS ${database}`);
}

/** A store on a new, empty database. Closing it drops the database. */
export async function openTestStore(): Promise<Store> {
	const options = await createTestDatabase();
	const store = await Store.open(options, { waitMs: 5_000 });
	const close = store.close.bind(store);
	store.close = async () => {
		await close();
		await dropTestDatabase(options.database);
	};
	return store;
}

/**
 * An HTTP server answering with the API; closing it closes the API, and the store when the options have none (a
 * test store then). Listen on it with listen().
 */
export async function createApiServer(options: Omit<ApiOptions, 'store'> & { store?: Store }): Promise<ApiServer> {
	const ownStore = !options.store;
	const store = options.store ?? await openTestStore();
	const api = await createApi({ ...options, store });
	const server = createServer(async (req, res) => {
		const controller = new AbortController();
		res.on('close', () => { if (!res.writableFinished) { controller.abort(); } });
		const response = await api.handle(toRequest(req, controller.signal), { ip: req.socket.remoteAddress });
		const headers: Record<string, string | string[]> = {};
		response.headers.forEach((value, key) => { headers[key] = value; });
		const cookies = response.headers.getSetCookie();
		if (cookies.length) {
			headers['set-cookie'] = cookies;
		}
		res.writeHead(response.status, headers);
		if (!response.body) {
			res.end();
			return;
		}
		try {
			const reader = response.body.getReader();
			for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
				res.write(chunk.value);
			}
			res.end();
		} catch {
			res.destroy();
		}
	});
	server.on('close', () => {
		api.close();
		if (ownStore) {
			void store.close();
		}
	});
	return Object.assign(server, { store: api.store });
}

export function listen(server: Server): Promise<string> {
	return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
}

/** A zip file holding `files`, deflated (or stored with `store`), as vsce writes a .vsix. */
export function makeZip(files: Record<string, string>, { store = false, comment = '' } = {}): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const [name, text] of Object.entries(files)) {
		const raw = Buffer.from(text, 'utf8');
		const data = store ? raw : deflateRawSync(raw);
		const nameBytes = Buffer.from(name, 'utf8');
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(store ? 0 : 8, 8);
		local.writeUInt32LE(data.length, 18);
		local.writeUInt32LE(raw.length, 22);
		local.writeUInt16LE(nameBytes.length, 26);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(store ? 0 : 8, 10);
		central.writeUInt32LE(data.length, 20);
		central.writeUInt32LE(raw.length, 24);
		central.writeUInt16LE(nameBytes.length, 28);
		central.writeUInt32LE(offset, 42);
		locals.push(local, nameBytes, data);
		centrals.push(central, nameBytes);
		offset += local.length + nameBytes.length + data.length;
	}
	const directory = Buffer.concat(centrals);
	const commentBytes = Buffer.from(comment, 'utf8');
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(Object.keys(files).length, 8);
	end.writeUInt16LE(Object.keys(files).length, 10);
	end.writeUInt32LE(directory.length, 12);
	end.writeUInt32LE(offset, 16);
	end.writeUInt16LE(commentBytes.length, 20);
	return Buffer.concat([...locals, directory, end, commentBytes]);
}
