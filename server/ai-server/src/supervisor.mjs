#!/usr/bin/env node
/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Nexora. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The AI server supervisor: a small process that runs the AI server (src/main.mjs) as its child, starts it again
// when it crashes, and lets the admin console turn it on and off. The API server in Docker cannot start a process
// on this machine; it asks the supervisor, which listens next to the AI server on 127.0.0.1:8681.
//
//   API server ──HTTP──▶ supervisor (:8681) ──runs──▶ AI server (:8680) ──runs──▶ llama-server
//
// Whether the admin turned the AI server off is saved, so it stays off after the supervisor or the machine restarts.

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const maxLines = 500;

/**
 * @typedef {object} SupervisorOptions
 * @property {string} command          Program to run (node).
 * @property {string[]} args           Its arguments (src/main.mjs and the AI server's options).
 * @property {string} [cwd]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {string} aiUrl            Where the AI server answers, for health checks and shutdown.
 * @property {string} [apiKey]         The AI server's NEXORA_API_KEY, if it has one.
 * @property {string} [statePath]      Where "turned off" is saved.
 * @property {number} [restartDelayMs] Wait before starting a crashed AI server again.
 * @property {number} [maxCrashes]     Crashes within crashWindowMs after which the supervisor stops trying.
 * @property {number} [crashWindowMs]
 * @property {number} [stopTimeoutMs]  How long the AI server gets to shut down (and stop llama.cpp) before it is killed.
 * @property {number} [idleExitMs]     With a value: onIdle is called when no POST /heartbeat came for that long
 *                                     (the API server that started the supervisor sends one every 15 s).
 * @property {() => void} [onIdle]
 * @property {(line: string) => void} [print]
 */

export function createSupervisor(/** @type {SupervisorOptions} */ options) {
	const {
		command, args, cwd = packageRoot, env = process.env, aiUrl, apiKey, statePath,
		restartDelayMs = 5000, maxCrashes = 5, crashWindowMs = 10 * 60_000, stopTimeoutMs = 30_000,
		idleExitMs, onIdle, print = line => console.log(line),
	} = options;

	let lastHeartbeat = Date.now();
	/** @type {NodeJS.Timeout | undefined} */
	let idleTimer;
	if (idleExitMs && onIdle) {
		idleTimer = setInterval(() => {
			if (Date.now() - lastHeartbeat >= idleExitMs) {
				clearInterval(idleTimer);
				note(`no API server for ${Math.round(idleExitMs / 1000)} s: shutting down`);
				onIdle();
			}
		}, Math.min(5000, idleExitMs));
		idleTimer.unref?.();
	}

	/** @type {{ on: boolean, by?: string, reason?: string, at?: number }} */
	let desired = { on: true };
	if (statePath && existsSync(statePath)) {
		try {
			desired = { on: true, ...JSON.parse(readFileSync(statePath, 'utf8')) };
		} catch {
			// A damaged file: run the AI server, as when there is none.
		}
	}

	/** @type {import('node:child_process').ChildProcess | undefined} */
	let child;
	let startedAt;
	let stopping;
	let restartTimer;
	let gaveUp = false;
	let closing = false;
	let starts = 0;
	/** @type {number[]} */
	let crashes = [];
	/** @type {{ code: number | null, signal: string | null, at: number } | undefined} */
	let lastExit;
	/** @type {string[]} */
	const lines = [];

	function note(line) {
		const stamped = `[supervisor] ${line}`;
		lines.push(stamped);
		lines.splice(0, Math.max(0, lines.length - maxLines));
		print(stamped);
	}

	function saveDesired() {
		if (!statePath) {
			return;
		}
		try {
			writeFileSync(statePath, JSON.stringify(desired, null, '\t'));
		} catch (err) {
			note(`could not save ${statePath}: ${err.message}`);
		}
	}

	async function healthy(timeoutMs = 1500) {
		try {
			const response = await fetch(`${aiUrl}/health`, { signal: AbortSignal.timeout(timeoutMs) });
			return response.ok;
		} catch {
			return false;
		}
	}

	function spawnChild() {
		clearTimeout(restartTimer);
		restartTimer = undefined;
		starts++;
		note(`starting the AI server: ${[command, ...args].join(' ')}`);
		const proc = spawn(command, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
		child = proc;
		startedAt = Date.now();
		let partial = '';
		const take = chunk => {
			const text = partial + chunk.toString('utf8');
			const parts = text.split(/\r?\n/);
			partial = parts.pop() ?? '';
			for (const line of parts) {
				lines.push(line);
				print(line);
			}
			lines.splice(0, Math.max(0, lines.length - maxLines));
		};
		proc.stdout.on('data', take);
		proc.stderr.on('data', take);
		proc.on('error', err => note(`could not start the AI server: ${err.message}`));
		proc.once('exit', (code, signal) => {
			if (partial) {
				lines.push(partial);
			}
			lastExit = { code, signal, at: Date.now() };
			if (child === proc) {
				child = undefined;
			}
			if (stopping || closing || !desired.on) {
				note(`the AI server stopped (${signal ?? `code ${code}`})`);
				return;
			}
			const now = Date.now();
			crashes = [...crashes.filter(t => now - t < crashWindowMs), now];
			if (crashes.length >= maxCrashes) {
				gaveUp = true;
				note(`the AI server exited (${signal ?? `code ${code}`}) ${crashes.length} times in ${Math.round(crashWindowMs / 60_000)} min; not starting it again until an admin does`);
				return;
			}
			note(`the AI server exited (${signal ?? `code ${code}`}); starting it again in ${Math.round(restartDelayMs / 1000)} s`);
			restartTimer = setTimeout(spawnChild, restartDelayMs);
		});
	}

	/** Asks the AI server to shut down (so it stops llama.cpp too), then kills it if it does not. */
	async function stopChild() {
		clearTimeout(restartTimer);
		restartTimer = undefined;
		const proc = child;
		if (!proc || proc.exitCode !== null) {
			return;
		}
		const exited = new Promise(resolveExit => proc.once('exit', () => resolveExit(true)));
		const wait = ms => {
			let timer;
			return Promise.race([exited, new Promise(r => { timer = setTimeout(() => r(false), ms); })]).finally(() => clearTimeout(timer));
		};
		note('stopping the AI server');
		try {
			await fetch(`${aiUrl}/nexora/shutdown`, {
				method: 'POST',
				headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
				signal: AbortSignal.timeout(5000),
			});
		} catch {
			// Not answering: the fallbacks below.
		}
		if (await wait(stopTimeoutMs)) {
			return;
		}
		note('the AI server did not stop; killing it and its llama.cpp');
		if (process.platform === 'win32') {
			// Killing node alone would leave llama-server holding the GPU and its port.
			spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => proc.kill());
		} else {
			proc.kill('SIGTERM');
			if (await wait(15_000)) {
				return;
			}
			proc.kill('SIGKILL');
		}
		await wait(10_000);
	}

	async function start(by = 'an admin') {
		if (stopping) {
			await stopping;
		}
		if (!child && await healthy()) {
			throw httpError(409, `An AI server is already answering at ${aiUrl}, but the supervisor did not start it. Stop that one first (close its window, or stop its service), then turn it on here.`);
		}
		desired = { on: true, by, at: Date.now() };
		saveDesired();
		gaveUp = false;
		crashes = [];
		if (!child) {
			note(`turned on by ${by}`);
			spawnChild();
		}
		return status();
	}

	async function stop(by = 'an admin', reason = '') {
		desired = { on: false, by, reason, at: Date.now() };
		saveDesired();
		note(`turned off by ${by}${reason ? `: ${reason}` : ''}`);
		gaveUp = false;
		if (!stopping) {
			stopping = stopChild().finally(() => { stopping = undefined; });
		}
		await stopping;
		return status();
	}

	async function restart(by = 'an admin') {
		note(`restart requested by ${by}`);
		if (!stopping) {
			stopping = stopChild().finally(() => { stopping = undefined; });
		}
		await stopping;
		return start(by);
	}

	/** Stops the AI server without saving "off", for when the supervisor itself exits. */
	async function close() {
		closing = true;
		clearInterval(idleTimer);
		await (stopping ?? stopChild());
	}

	async function status(lineCount = 100) {
		const answering = await healthy();
		let state;
		if (stopping) {
			state = 'stopping';
		} else if (child) {
			state = answering ? 'on' : 'starting';
		} else if (answering) {
			state = 'external'; // Something else runs the AI server: its window, or an older service.
		} else if (!desired.on) {
			state = 'off';
		} else if (gaveUp) {
			state = 'failed';
		} else if (restartTimer) {
			state = 'restarting';
		} else {
			state = 'off';
		}
		return {
			state,
			answering,
			pid: child?.pid ?? null,
			startedAt: child ? startedAt : null,
			starts,
			lastExit: lastExit ?? null,
			turnedOff: desired.on ? null : { by: desired.by ?? null, reason: desired.reason || null, at: desired.at ?? null },
			lines: lines.slice(-Math.min(Math.max(1, lineCount), maxLines)),
		};
	}

	const server = createServer(async (req, res) => {
		const url = new URL(req.url, 'http://localhost');
		const path = url.pathname.replace(/\/+$/, '') || '/';
		try {
			// /heartbeat needs no key: the API server has none for the supervisor, and it only keeps the supervisor alive.
			if (apiKey && path !== '/health' && path !== '/heartbeat' && req.headers.authorization !== `Bearer ${apiKey}`) {
				throw httpError(401, 'Missing or wrong API key.');
			}
			if (req.method === 'GET' && path === '/health') {
				return send(res, 200, { status: 'ok' });
			}
			if (req.method === 'POST' && path === '/heartbeat') {
				lastHeartbeat = Date.now();
				return send(res, 200, { ok: true, idleExitMs: idleExitMs ?? null });
			}
			if (req.method === 'GET' && path === '/status') {
				return send(res, 200, await status(Number(url.searchParams.get('lines')) || 100));
			}
			if (req.method === 'POST' && ['/start', '/stop', '/restart'].includes(path)) {
				const body = JSON.parse((await readBody(req)) || '{}');
				const by = typeof body.by === 'string' && body.by.trim() ? body.by.trim().slice(0, 200) : 'an admin';
				const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 200) : '';
				const result = path === '/start' ? await start(by) : path === '/stop' ? await stop(by, reason) : await restart(by);
				return send(res, 200, result);
			}
			throw httpError(404, `No route for ${req.method} ${path}`);
		} catch (err) {
			const code = err.status ?? (err instanceof SyntaxError ? 400 : 500);
			send(res, code, { error: { message: err.message } });
		}
	});

	return {
		server, start, stop, restart, close, status,
		/** Starts the AI server unless an admin turned it off. */
		async boot() {
			if (desired.on && await healthy()) {
				note(`an AI server that the supervisor did not start is already answering at ${aiUrl}; not starting another. Stop it, then turn the AI server on in the admin console.`);
			} else if (desired.on) {
				spawnChild();
			} else {
				note(`the AI server stays off: turned off by ${desired.by ?? 'an admin'}${desired.at ? ` at ${new Date(desired.at).toLocaleString()}` : ''}. Turn it on in the admin console.`);
			}
		},
	};
}

function send(res, status, body) {
	res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

function httpError(status, message) {
	return Object.assign(new Error(message), { status });
}

function readBody(req) {
	return new Promise((resolveBody, rejectBody) => {
		const chunks = [];
		req.on('data', chunk => chunks.push(chunk));
		req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
		req.on('error', rejectBody);
	});
}

function main() {
	const config = loadConfig();
	const aiHost = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
	const port = Number(process.env.NEXORA_SUPERVISOR_PORT || config.supervisorPort || 8681);
	// Set by the API server that starts the supervisor: without its heartbeats for this long, everything stops.
	const idleExitSeconds = Number(process.env.NEXORA_SUPERVISOR_IDLE_EXIT_SECONDS) || 0;
	let shutdown = async () => {};
	const supervisor = createSupervisor({
		idleExitMs: idleExitSeconds > 0 ? idleExitSeconds * 1000 : undefined,
		onIdle: () => void shutdown(),
		command: process.execPath,
		args: [join(packageRoot, 'src', 'main.mjs'), ...process.argv.slice(2)],
		aiUrl: `http://${aiHost.includes(':') ? `[${aiHost}]` : aiHost}:${config.port}`,
		apiKey: process.env.NEXORA_API_KEY,
		statePath: process.env.NEXORA_SUPERVISOR_STATE_FILE || join(packageRoot, 'nexora.supervisor.json'),
	});

	supervisor.server.on('error', err => {
		console.error(`[supervisor] cannot listen on ${config.host}:${port}: ${err.message}. Is another supervisor running?`);
		process.exit(1);
	});
	supervisor.server.listen(port, config.host, () => {
		console.log(`[supervisor] Nexora AI server supervisor listening on http://${config.host}:${port}`);
		supervisor.boot();
	});

	let exiting = false;
	shutdown = async () => {
		if (exiting) {
			return;
		}
		exiting = true;
		supervisor.server.close();
		await supervisor.close();
		process.exit(0);
	};
	process.on('SIGINT', shutdown);
	process.on('SIGTERM', shutdown);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main();
}
