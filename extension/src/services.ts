/** What every open chat (the side bar and each editor tab) shares: server, saved conversations, editor state. */

import * as path from 'node:path';
import * as vscode from 'vscode';
import type { AgentSettings } from './agent.ts';
import type { AccountInfo, NexoraClient } from './client.ts';
import { memoryFolder, MemoryStore } from './memory.ts';
import { sessionsFolder, SessionStore, type SessionGroup, type StoredSession } from './sessionStore.ts';
import { defaultThinkingLevel, type EditorContext, type Mode, type SessionSummary, type ThinkingLevel, thinkingLevels, type UsageWindowView } from './protocol.ts';

export const diffScheme = 'nexora-diff';
const sessionsKey = 'nexora.sessions';
const modeKey = 'nexora.mode';
const groupsKey = 'nexora.groups';
const usageKey = 'nexora.usage';
const week = 7 * 24 * 3600_000;

export type { SessionGroup, StoredSession };

/** One model request, for the usage figures. */
interface UsageRecord {
	t: number;
	in: number;
	out: number;
}

export interface UsageWindow {
	readonly outputTokens: number;
	readonly promptTokens: number;
	readonly requests: number;
}

export interface ServerStatus {
	readonly ok: boolean;
	readonly text: string;
	/** The server can't be reached: offer Connect to Server. */
	readonly needsConnect?: boolean;
	/** The server wants a sign-in, or rejected ours: offer Sign In. */
	readonly needsSignIn?: boolean;
}

/** Serves the before/after text of a proposed edit to VS Code's diff editor. */
export class ProposedContentProvider implements vscode.TextDocumentContentProvider {
	private readonly contents = new Map<string, string>();

	set(uri: vscode.Uri, text: string): void {
		this.contents.set(uri.toString(), text);
	}

	delete(uri: vscode.Uri): void {
		this.contents.delete(uri.toString());
	}

	provideTextDocumentContent(uri: vscode.Uri): string {
		return this.contents.get(uri.toString()) ?? '';
	}
}

export class NexoraServices implements vscode.Disposable {
	readonly proposed = new ProposedContentProvider();
	private readonly disposables: vscode.Disposable[] = [];
	private fileIndex: { at: number; files: string[] } | undefined;
	private serverTimer: ReturnType<typeof setInterval> | undefined;
	private lastStatus: ServerStatus = { ok: false, text: 'Connecting…' };

	private readonly sessionsChanged = new vscode.EventEmitter<void>();
	readonly onDidChangeSessions = this.sessionsChanged.event;
	private readonly statusChanged = new vscode.EventEmitter<ServerStatus>();
	readonly onDidChangeStatus = this.statusChanged.event;
	private readonly usageChanged = new vscode.EventEmitter<void>();
	readonly onDidChangeUsage = this.usageChanged.event;
	/** Speed of the last response, in tokens per second. */
	lastSpeed: number | undefined;
	private readonly editorChanged = new vscode.EventEmitter<void>();
	/** The active editor or its selection changed. */
	readonly onDidChangeEditor = this.editorChanged.event;

	readonly extension: vscode.ExtensionContext;
	readonly client: NexoraClient;

	constructor(extension: vscode.ExtensionContext, client: NexoraClient) {
		this.extension = extension;
		this.client = client;
		this.disposables.push(
			vscode.workspace.registerTextDocumentContentProvider(diffScheme, this.proposed),
			vscode.window.onDidChangeActiveTextEditor(() => this.editorChanged.fire()),
			vscode.window.onDidChangeTextEditorSelection(debounce(() => this.editorChanged.fire(), 150)),
			this.sessionsChanged,
			this.statusChanged,
			this.usageChanged,
			this.editorChanged,
		);
		this.serverTimer = setInterval(() => void this.refreshServerStatus(), 15_000);
		void this.refreshServerStatus();
	}

	dispose(): void {
		clearInterval(this.serverTimer);
		this.disposables.forEach(d => d.dispose());
	}

	// --- Server ----------------------------------------------------------------------------------

	get status(): ServerStatus {
		return this.lastStatus;
	}

	/** The signed-in account, its plan and usage, as of the last refresh. */
	account: AccountInfo | undefined;
	/** The server's sign-in mode from /health: accounts or off. */
	serverAuth: string | undefined;

	async refreshServerStatus(): Promise<ServerStatus> {
		const health = await this.client.health();
		this.serverAuth = health.auth;
		const kind = this.client.tokenKind;
		const text = !health.ok
			? health.engine === 'unreachable' ? 'Arrow server is not reachable'
				: health.engine === 'unauthorized' ? (kind === 'account' ? 'Sign-in expired' : kind === 'apiKey' ? 'API key not accepted' : 'Sign in to use Arrow')
				: health.engine === 'offline' ? 'The model server is not running'
				: `Model engine: ${health.engine}`
			: health.engine === 'loading' ? `Loading ${health.model ?? 'model'}…` : `${health.model ?? 'ready'}`;
		const status: ServerStatus = { ok: health.ok, text, needsConnect: health.engine === 'unreachable', needsSignIn: health.engine === 'unauthorized' };
		const before = JSON.stringify(this.account);
		this.account = health.engine === 'unreachable' ? this.account : await this.client.account().catch(() => this.account);
		if (status.ok !== this.lastStatus.ok || status.text !== this.lastStatus.text || status.needsSignIn !== this.lastStatus.needsSignIn) {
			this.lastStatus = status;
			this.statusChanged.fire(status);
		}
		if (JSON.stringify(this.account) !== before) {
			this.usageChanged.fire();
		}
		return status;
	}

	// --- Saved conversations ---------------------------------------------------------------------

	private sessionStore: SessionStore | undefined;

	/**
	 * Saved conversations of this workspace, one file each under the extension's storage. Sessions kept by
	 * older versions in VS Code's workspace state are moved there the first time.
	 */
	get store(): SessionStore {
		if (!this.sessionStore) {
			const workspace = vscode.workspace.workspaceFile?.scheme === 'file' ? vscode.workspace.workspaceFile.fsPath : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
			const store = new SessionStore(sessionsFolder(this.extension.globalStorageUri.fsPath, workspace));
			const legacy = this.extension.workspaceState.get<StoredSession[]>(sessionsKey);
			const legacyGroups = this.extension.workspaceState.get<SessionGroup[]>(groupsKey);
			if (legacy || legacyGroups) {
				if (store.isEmpty) {
					legacy?.forEach(session => store.save({ ...session, workspace }));
					store.saveGroups(legacyGroups ?? []);
				}
				void this.extension.workspaceState.update(sessionsKey, undefined);
				void this.extension.workspaceState.update(groupsKey, undefined);
			}
			this.sessionStore = store;
		}
		return this.sessionStore;
	}

	/** The folder the conversations are saved in. */
	async revealSessions(): Promise<void> {
		const folder = this.store.folder;
		await vscode.workspace.fs.createDirectory(vscode.Uri.file(folder));
		await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(folder));
	}

	sessions(): StoredSession[] {
		return this.store.list();
	}

	summaries(): SessionSummary[] {
		return this.sessions().map(({ id, title, updated }) => ({ id, title, updated }));
	}

	session(id: string): StoredSession | undefined {
		return this.store.get(id);
	}

	/** Writes the session's file. Called after every step, so it is current if VS Code closes mid-task. */
	async saveSession(session: StoredSession): Promise<void> {
		const existing = this.session(session.id);
		const merged: StoredSession = existing
			? { ...session, group: existing.group, renamed: existing.renamed, title: existing.renamed ? existing.title : session.title }
			: session;
		const changedList = !existing || existing.title !== merged.title || existing.running !== merged.running;
		this.store.save(merged);
		if (changedList) {
			this.sessionsChanged.fire();
		}
	}

	async updateSession(id: string, change: Partial<Pick<StoredSession, 'title' | 'renamed' | 'group'>>): Promise<void> {
		const session = this.session(id);
		if (session) {
			this.store.save({ ...session, ...change });
		}
		this.sessionsChanged.fire();
	}

	/** Lets open chats tell the session manager that they started or stopped working. */
	fireSessionsChanged(): void {
		this.sessionsChanged.fire();
	}

	// --- Groups ----------------------------------------------------------------------------------

	groups(): SessionGroup[] {
		return this.store.groups();
	}

	async saveGroups(groups: SessionGroup[]): Promise<void> {
		this.store.saveGroups(groups);
		this.sessionsChanged.fire();
	}

	async deleteGroup(id: string): Promise<void> {
		for (const session of this.sessions().filter(s => s.group === id)) {
			this.store.save({ ...session, group: undefined });
		}
		await this.saveGroups(this.groups().filter(g => g.id !== id));
	}

	// --- Usage -----------------------------------------------------------------------------------

	async recordUsage(promptTokens: number, outputTokens: number, tokensPerSecond?: number): Promise<void> {
		const now = Date.now();
		const records = this.extension.globalState.get<UsageRecord[]>(usageKey, []).filter(r => now - r.t < week);
		records.push({ t: now, in: promptTokens, out: outputTokens });
		this.lastSpeed = tokensPerSecond ?? this.lastSpeed;
		await this.extension.globalState.update(usageKey, records);
		this.usageChanged.fire();
	}

	/**
	 * Usage in the current window of `hours` hours, across all workspaces. A window starts with the first request
	 * after the previous window ended, and resets `hours` later.
	 */
	usage(hours: number): UsageWindow & { resetsAt?: number } {
		const start = this.windowStart(hours);
		if (start === undefined) {
			return { outputTokens: 0, promptTokens: 0, requests: 0 };
		}
		const records = this.extension.globalState.get<UsageRecord[]>(usageKey, []).filter(r => r.t >= start);
		return {
			outputTokens: records.reduce((sum, r) => sum + r.out, 0),
			promptTokens: records.reduce((sum, r) => sum + r.in, 0),
			requests: records.length,
			resetsAt: start + hours * 3600_000,
		};
	}

	/**
	 * The 5-hour window for the chat toolbar's clock: the account's, as the server counts it, or else the one
	 * counted in this VS Code against `nexora.usageLimits.fiveHourTokens`. Undefined when no window is running.
	 */
	sessionWindow(): UsageWindowView | undefined {
		const tokens = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n);
		const server = this.account?.usage.fiveHour;
		const window = server
			? { outputTokens: server.outputTokens, requests: server.requests, resetsAt: server.resetsAt ?? undefined, limit: server.limit ?? 0 }
			: { ...this.usage(5), limit: vscode.workspace.getConfiguration('nexora').get<number>('usageLimits.fiveHourTokens', 0) };
		if (!window.resetsAt || window.resetsAt <= Date.now()) {
			return undefined;
		}
		const limited = server ? server.limit !== null : window.limit > 0;
		return limited
			? { resetsAt: window.resetsAt, fraction: window.limit === 0 ? 1 : Math.min(1, window.outputTokens / window.limit), detail: `${tokens(window.outputTokens)} of ${tokens(window.limit)} tokens` }
			: { resetsAt: window.resetsAt, detail: `${tokens(window.outputTokens)} tokens · ${window.requests} ${window.requests === 1 ? 'request' : 'requests'}` };
	}

	private windowStart(hours: number): number | undefined {
		const length = hours * 3600_000;
		let start: number | undefined;
		for (const record of this.extension.globalState.get<UsageRecord[]>(usageKey, [])) {
			if (start === undefined || record.t >= start + length) {
				start = record.t;
			}
		}
		return start !== undefined && Date.now() < start + length ? start : undefined;
	}

	/** Usage of the chat the user worked in last, for the context bar. */
	activeContext: { title: string; used: number; size: number } | undefined;

	setActiveContext(context: { title: string; used: number; size: number } | undefined): void {
		this.activeContext = context;
		this.usageChanged.fire();
	}

	async deleteSession(id: string): Promise<void> {
		this.store.delete(id);
		this.sessionsChanged.fire();
	}

	// --- Mode ------------------------------------------------------------------------------------

	/** The mode a new chat starts in: the one last picked in this workspace. */
	defaultMode(): Mode {
		return this.extension.workspaceState.get<Mode>(modeKey) ?? (readSettings().autoApproveEdits ? 'auto' : 'ask');
	}

	async rememberMode(mode: Mode): Promise<void> {
		await this.extension.workspaceState.update(modeKey, mode);
	}

	// --- Memory ----------------------------------------------------------------------------------

	private readonly memoryStores = new Map<string, MemoryStore>();

	/** The persistent memory of a workspace folder, kept outside it in the extension's storage; undefined when turned off. */
	memory(root: vscode.Uri | undefined = this.root()): MemoryStore | undefined {
		if (!root || !vscode.workspace.getConfiguration('nexora').get<boolean>('memory.enabled', true)) {
			return undefined;
		}
		const folder = memoryFolder(this.extension.globalStorageUri.fsPath, root.fsPath);
		let store = this.memoryStores.get(folder);
		if (!store) {
			store = new MemoryStore(folder);
			this.memoryStores.set(folder, store);
		}
		return store;
	}

	/** Opens MEMORY.md, the index of what Arrow remembers about this workspace. */
	async openMemory(): Promise<void> {
		const store = this.memory();
		if (!store) {
			void vscode.window.showInformationMessage(this.root() ? 'Arrow memory is turned off (setting nexora.memory.enabled).' : 'Open a folder first: Arrow keeps a memory per workspace folder.');
			return;
		}
		const index = await store.ensureIndex();
		await vscode.window.showTextDocument(vscode.Uri.file(index), { preview: false });
		const count = (await store.list()).length;
		void vscode.window.showInformationMessage(`Arrow remembers ${count} thing${count === 1 ? '' : 's'} about this workspace. Edit or delete the files in this folder to change its memory.`, 'Reveal Folder').then(choice => {
			if (choice) {
				void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(index));
			}
		});
	}

	// --- Workspace and editor --------------------------------------------------------------------

	root(): vscode.Uri | undefined {
		const active = vscode.window.activeTextEditor?.document.uri;
		const folder = (active && vscode.workspace.getWorkspaceFolder(active)) ?? vscode.workspace.workspaceFolders?.[0];
		return folder?.uri;
	}

	editorContext(): EditorContext | undefined {
		const editor = vscode.window.activeTextEditor;
		const root = this.root();
		if (!editor || !root || editor.document.uri.scheme !== 'file') {
			return undefined;
		}
		const relative = path.relative(root.fsPath, editor.document.uri.fsPath);
		if (relative.startsWith('..') || path.isAbsolute(relative)) {
			return undefined;
		}
		const file = relative.split(path.sep).join('/');
		const selection = editor.selection;
		if (selection.isEmpty) {
			return { path: file };
		}
		return { path: file, startLine: selection.start.line + 1, endLine: selection.end.line + 1 };
	}

	async searchFiles(query: string): Promise<string[]> {
		const root = this.root();
		if (!root) {
			return [];
		}
		if (!this.fileIndex || Date.now() - this.fileIndex.at > 30_000) {
			const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(root, '**/*'), '**/{node_modules,.git,dist,out,build}/**', 5000);
			this.fileIndex = { at: Date.now(), files: uris.map(u => path.relative(root.fsPath, u.fsPath).split(path.sep).join('/')).sort() };
		}
		const q = query.toLowerCase();
		const scored = this.fileIndex.files
			.map(file => {
				const lower = file.toLowerCase();
				const base = lower.slice(lower.lastIndexOf('/') + 1);
				const score = !q ? 1 : base.startsWith(q) ? 3 : base.includes(q) ? 2 : lower.includes(q) ? 1 : 0;
				return { file, score };
			})
			.filter(entry => entry.score > 0);
		scored.sort((a, b) => b.score - a.score || a.file.length - b.file.length);
		return scored.slice(0, 12).map(entry => entry.file);
	}

	/** Opens a workspace file. column: where to show it; the active editor group when left out. */
	async openFile(file: string, line?: number, column?: vscode.ViewColumn): Promise<void> {
		const root = this.root();
		if (!root) {
			return;
		}
		const document = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(root, file));
		const position = new vscode.Position(Math.max(0, (line ?? 1) - 1), 0);
		await vscode.window.showTextDocument(document, { selection: new vscode.Range(position, position), preview: true, viewColumn: column });
	}

	// --- Webview ---------------------------------------------------------------------------------

	webviewOptions(): vscode.WebviewOptions {
		return { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extension.extensionUri, 'dist')] };
	}

	/** Page for a webview. bundle: 'webview' for a chat, 'sessions' for the side bar sections. */
	html(webview: vscode.Webview, location: string, bundle: 'webview' | 'sessions' = 'webview'): string {
		const dist = vscode.Uri.joinPath(this.extension.extensionUri, 'dist');
		const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
		const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, `${bundle}.js`));
		const style = webview.asWebviewUri(vscode.Uri.joinPath(dist, `${bundle}.css`));
		return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src ${webview.cspSource} data:; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${style}">
<title>Arrow</title>
</head>
<body data-location="${location}">
<div id="app"></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
	}
}

export function readSettings(): AgentSettings & { autoApproveEdits: boolean; promptSuggestions: boolean; autoCompact: boolean } {
	const config = vscode.workspace.getConfiguration('nexora');
	return {
		model: config.get<string>('model', ''),
		temperature: config.get<number>('temperature', 0.2),
		maxSteps: config.get<number>('maxSteps', 50),
		commandTimeoutMs: config.get<number>('commandTimeoutSeconds', 120) * 1000,
		autoApproveCommands: config.get<boolean>('autoApproveCommands', false),
		thinking: readThinkingLevel(),
		autoApproveEdits: config.get<boolean>('autoApproveEdits', false),
		promptSuggestions: config.get<boolean>('promptSuggestions', true),
		autoCompact: config.get<boolean>('autoCompact', true),
	};
}

/** The nexora.thinkingLevel setting; the default level when it holds something else. */
export function readThinkingLevel(): ThinkingLevel {
	const value = vscode.workspace.getConfiguration('nexora').get<string>('thinkingLevel', defaultThinkingLevel);
	return thinkingLevels.includes(value as ThinkingLevel) ? value as ThinkingLevel : defaultThinkingLevel;
}

/** Turns auto-compact on or off in the user settings; with no value it flips the current one. Returns the new value. */
export async function setAutoCompact(on?: boolean): Promise<boolean> {
	const next = on ?? !readSettings().autoCompact;
	await vscode.workspace.getConfiguration('nexora').update('autoCompact', next, vscode.ConfigurationTarget.Global);
	return next;
}

/** The notice shown after auto-compact is turned on or off. */
export function autoCompactNotice(on: boolean): string {
	return on
		? 'Auto-compact is on: when the conversation nears the context window, Arrow summarizes it and continues.'
		: 'Auto-compact is off: when the conversation nears the context window, the oldest messages are dropped instead. Run /compact to summarize it yourself.';
}

function debounce(fn: () => void, ms: number): () => void {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return () => {
		clearTimeout(timer);
		timer = setTimeout(fn, ms);
	};
}
