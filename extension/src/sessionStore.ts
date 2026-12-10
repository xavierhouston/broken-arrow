/**
 * Saved conversations, one JSON file per session in a folder per workspace, like Claude Code's project folders.
 *
 * Chats save after every model reply and tool result, so a conversation survives VS Code, Windows or the
 * computer going down mid-task. A session that was still working when that happened is repaired on the next
 * start: unfinished tool calls get an "interrupted" result, so the conversation can carry on where it stopped.
 * No VS Code dependencies.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { ChatMessage } from './history.ts';
import { workspaceFolderName } from './memory.ts';
import type { TranscriptItem } from './protocol.ts';

export interface StoredSession {
	id: string;
	title: string;
	updated: number;
	messages: ChatMessage[];
	transcript: TranscriptItem[];
	/** Group in the session manager. */
	group?: string;
	/** Set when the user renamed it, so the first message no longer sets the title. */
	renamed?: boolean;
	/** How full the context window was after the last request. */
	contextTokens?: number;
	contextSize?: number;
	/** True while the agent works on it. Still true on start-up means VS Code closed mid-task. */
	running?: boolean;
	/** The workspace folder the conversation belongs to. */
	workspace?: string;
}

export interface SessionGroup {
	id: string;
	name: string;
	collapsed?: boolean;
}

const maxSessions = 200;
const groupsFile = 'groups.json';
const idPattern = /^[\w-]{1,64}$/;

export const interruptedNotice = 'Nexora was interrupted: VS Code closed or the computer restarted while it was working. The conversation is saved. Send "continue" to pick up where it left off.';

/** The sessions folder for a workspace. */
export function sessionsFolder(baseDir: string, workspacePath: string | undefined): string {
	return path.join(baseDir, 'sessions', workspacePath ? workspaceFolderName(workspacePath) : 'no-folder');
}

/**
 * Makes a conversation that stopped mid-task safe to continue: every tool call gets a result (the model API
 * refuses a history without one), tool lines still spinning are marked interrupted, and a notice says what happened.
 */
export function repairInterrupted(session: StoredSession): StoredSession {
	const messages: ChatMessage[] = [];
	for (let i = 0; i < session.messages.length; i++) {
		const message = session.messages[i];
		messages.push(message);
		if (message.role !== 'assistant' || !message.tool_calls?.length) {
			continue;
		}
		// Results follow their assistant message directly; add one for each call that has none.
		let j = i + 1;
		const answered = new Set<string>();
		while (j < session.messages.length && session.messages[j].role === 'tool') {
			answered.add(session.messages[j].tool_call_id ?? '');
			messages.push(session.messages[j]);
			j++;
		}
		for (const call of message.tool_calls) {
			if (!answered.has(call.id)) {
				messages.push({ role: 'tool', tool_call_id: call.id, content: 'Interrupted: VS Code closed before this finished. Check its effect before repeating it.' });
			}
		}
		i = j - 1;
	}
	if (messages.at(-1)?.role === 'user') {
		// Stopped before the model answered: keep user and assistant turns alternating, as some chat templates require.
		messages.push({ role: 'assistant', content: '(Interrupted before answering.)' });
	}
	const transcript: TranscriptItem[] = session.transcript.map(item =>
		item.kind === 'tool' && (item.tool.status === 'running' || item.tool.status === 'awaiting-approval')
			? { kind: 'tool', tool: { ...item.tool, status: 'error', approval: undefined, summary: 'Interrupted' } }
			: item);
	transcript.push({ kind: 'notice', text: interruptedNotice });
	return { ...session, messages, transcript, running: false };
}

export class SessionStore {
	readonly folder: string;
	private cache: Map<string, StoredSession> | undefined;
	private groupCache: SessionGroup[] | undefined;
	/** Sessions found still running when the store was first read, i.e. interrupted by a shutdown. */
	readonly interrupted = new Set<string>();

	constructor(folder: string) {
		this.folder = folder;
	}

	/** Newest first. */
	list(): StoredSession[] {
		return [...this.load().values()].sort((a, b) => b.updated - a.updated);
	}

	get(id: string): StoredSession | undefined {
		return this.load().get(id);
	}

	save(session: StoredSession): void {
		if (!idPattern.test(session.id)) {
			throw new Error(`Invalid session id ${session.id}.`);
		}
		const sessions = this.load();
		sessions.set(session.id, session);
		this.writeJson(this.fileOf(session.id), session);
		// Keep the newest sessions; delete the files of the rest.
		for (const old of this.list().slice(maxSessions)) {
			this.delete(old.id);
		}
	}

	delete(id: string): void {
		this.load().delete(id);
		if (idPattern.test(id)) {
			rmSync(this.fileOf(id), { force: true });
		}
	}

	groups(): SessionGroup[] {
		if (!this.groupCache) {
			this.groupCache = this.readJson<SessionGroup[]>(path.join(this.folder, groupsFile)) ?? [];
		}
		return this.groupCache;
	}

	saveGroups(groups: SessionGroup[]): void {
		this.groupCache = groups;
		this.writeJson(path.join(this.folder, groupsFile), groups);
	}

	/** True when the folder holds no sessions yet, e.g. before moving old ones in. */
	get isEmpty(): boolean {
		return this.load().size === 0 && !existsSync(path.join(this.folder, groupsFile));
	}

	private load(): Map<string, StoredSession> {
		if (this.cache) {
			return this.cache;
		}
		const sessions = new Map<string, StoredSession>();
		let files: string[] = [];
		try {
			files = readdirSync(this.folder).filter(f => f.endsWith('.json') && f !== groupsFile);
		} catch {
			// No folder yet.
		}
		for (const file of files) {
			const session = this.readJson<StoredSession>(path.join(this.folder, file));
			if (session && typeof session.id === 'string' && Array.isArray(session.messages) && Array.isArray(session.transcript)) {
				sessions.set(session.id, session);
			}
		}
		this.cache = sessions;
		for (const session of sessions.values()) {
			if (session.running) {
				this.interrupted.add(session.id);
				this.save(repairInterrupted(session));
			}
		}
		return sessions;
	}

	private fileOf(id: string): string {
		return path.join(this.folder, `${id}.json`);
	}

	private readJson<T>(file: string): T | undefined {
		try {
			return JSON.parse(readFileSync(file, 'utf8')) as T;
		} catch {
			return undefined;
		}
	}

	/** Writes to a temporary file, then renames it over the old one, so a crash never leaves half a file. */
	private writeJson(file: string, value: unknown): void {
		mkdirSync(this.folder, { recursive: true });
		const text = JSON.stringify(value);
		const temp = `${file}.${process.pid}.tmp`;
		try {
			writeFileSync(temp, text, 'utf8');
			renameSync(temp, file);
		} catch {
			// Renaming can fail on Windows while a scanner holds the file; write it in place instead.
			rmSync(temp, { force: true });
			writeFileSync(file, text, 'utf8');
		}
	}
}
