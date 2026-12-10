/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Nexora. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Starts the AI server with the API server. When the supervisor (which runs the AI server) does not answer and it is
 * meant to run on this machine, the API server starts server/ai-server/src/supervisor.mjs as a background process,
 * with its output in ai-server/nexora-ai.log. The API server sends it a heartbeat every 15 s; a supervisor it started
 * shuts down (AI server and llama.cpp included) after NEXORA_AI_IDLE_EXIT_SECONDS (60) without one, so the AI server
 * stops soon after the last API server does, however that one ended. The admin console still turns the AI server
 * itself on and off.
 *
 * NEXORA_AI_AUTOSTART=0 turns this off. NEXORA_AI_SERVER_DIR is the ai-server folder (by default ../ai-server next
 * to the API server; scripts/start.mjs sets it before the production server changes its working folder).
 */

import { spawn } from 'node:child_process';
import { existsSync, openSync } from 'node:fs';
import { join, resolve } from 'node:path';

type Env = Record<string, string | undefined>;

const localHosts = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function aiServerDir(env: Env): string {
	return resolve(/* turbopackIgnore: true */ env.NEXORA_AI_SERVER_DIR || join(/* turbopackIgnore: true */ process.cwd(), '..', 'ai-server'));
}

/** Why the API server will not start the AI server, or undefined when it should (if it is not running yet). */
export function autostartProblem(env: Env, supervisorUrl: string, dir: string): string | undefined {
	if (env.NEXORA_AI_AUTOSTART === '0') {
		return 'NEXORA_AI_AUTOSTART=0';
	}
	let host: string;
	try {
		host = new URL(supervisorUrl).hostname;
	} catch {
		return `the supervisor address ${supervisorUrl} is not a URL`;
	}
	if (!localHosts.has(host)) {
		return `the supervisor is on another machine (${host})`;
	}
	if (!existsSync(join(dir, 'src', 'supervisor.mjs'))) {
		return `no AI server in ${dir} (set NEXORA_AI_SERVER_DIR)`;
	}
	return undefined;
}

async function heartbeat(supervisorUrl: string): Promise<boolean> {
	try {
		const res = await fetch(`${supervisorUrl}/heartbeat`, { method: 'POST', signal: AbortSignal.timeout(5000) });
		return res.ok;
	} catch {
		return false;
	}
}

function startSupervisor(env: Env, dir: string): string {
	const logFile = join(dir, 'nexora-ai.log');
	const log = openSync(logFile, 'a');
	const child = spawn(process.execPath, [join('src', 'supervisor.mjs')], {
		cwd: dir,
		env: { ...process.env, NODE_OPTIONS: undefined, NEXORA_SUPERVISOR_IDLE_EXIT_SECONDS: String(idleExitSeconds(env)) },
		detached: true,
		windowsHide: true,
		stdio: ['ignore', log, log],
	});
	child.on('error', err => console.error(`Could not start the AI server: ${err.message}`));
	child.unref();
	return `started (supervisor pid ${child.pid}, log ${logFile})`;
}

/** How long the AI server keeps running without an API server: NEXORA_AI_IDLE_EXIT_SECONDS, 60 by default. */
export function idleExitSeconds(env: Env): number {
	return Number(env.NEXORA_AI_IDLE_EXIT_SECONDS) || 60;
}

const heartbeatMs = 15_000;
const timerKey = Symbol.for('nexora.aiHeartbeat');
const holder = globalThis as typeof globalThis & { [timerKey]?: NodeJS.Timeout };

/**
 * Starts the supervisor unless it is running, autostart is off, or it belongs to another machine, and keeps it
 * alive with a heartbeat for as long as this API server runs. Returns a line for the log.
 */
export async function ensureAiServer(env: Env, supervisorUrl: string): Promise<string> {
	const dir = aiServerDir(env);
	const problem = autostartProblem(env, supervisorUrl, dir);
	let line: string;
	if (await heartbeat(supervisorUrl)) {
		line = 'already running';
	} else if (problem) {
		return `not started here: ${problem}`;
	} else {
		line = startSupervisor(env, dir);
	}
	if (!problem && !holder[timerKey]) {
		holder[timerKey] = setInterval(() => {
			void heartbeat(supervisorUrl).then(ok => {
				// Gone (it shut down while no API server ran, or it crashed): start it again.
				if (!ok && !autostartProblem(env, supervisorUrl, dir)) {
					console.log(`AI server: not answering; ${startSupervisor(env, dir)}`);
				}
			});
		}, heartbeatMs);
		holder[timerKey].unref();
	}
	return line;
}
