/** One conversation shown in one webview: the side bar view or an editor tab. */

import * as path from 'node:path';
import * as vscode from 'vscode';
import { Agent, type UserMessage } from './agent.ts';
import { commandPrefix } from './safety.ts';
import { withLineNumbers } from './edits.ts';
import type { ApprovalDecision, ChatLocation, EditorContext, FromWebview, Mode, ToolView, ToWebview } from './protocol.ts';
import { autoCompactNotice, diffScheme, readSettings, readThinkingLevel, setAutoCompact, type NexoraServices } from './services.ts';
import type { ApprovalRequest } from './tools.ts';
import { latestTodos } from './todos.ts';
import { suggestNextPrompt } from './suggest.ts';

const maxMentionLines = 300;

export interface ChatSessionOptions {
	readonly location: ChatLocation;
	/** A saved conversation to show when the webview is ready. */
	readonly sessionId?: string;
	/** Called when the conversation's title changes, e.g. to rename the editor tab. */
	readonly onTitle?: (title: string) => void;
	/** Called when the webview gets focus or a message is sent, so commands act on this chat. */
	readonly onActive?: () => void;
	/** Editor group to open files in; the active one when it returns undefined. */
	readonly fileColumn?: () => vscode.ViewColumn | undefined;
}

export class ChatSession implements vscode.Disposable {
	private agent: Agent | undefined;
	private sessionId: string;
	private mode: Mode;
	private ready = false;
	/** Messages sent while the agent was working, oldest first. */
	private queue: (UserMessage & { id: string })[] = [];
	private nextQueueId = 1;
	/** True from a message being sent until the agent has answered it and everything queued behind it. */
	private running = false;
	/** A message to send once the webview is ready and the conversation loaded, e.g. "continue" after a restart. */
	private pendingSend: string | undefined;
	/** The request guessing the user's next message, if one is running. */
	private suggestion: AbortController | undefined;
	private readonly pendingApprovals = new Map<string, (decision: ApprovalDecision) => void>();
	private readonly disposables: vscode.Disposable[] = [];
	private readonly services: NexoraServices;
	private readonly webview: vscode.Webview;
	private readonly options: ChatSessionOptions;

	constructor(services: NexoraServices, webview: vscode.Webview, options: ChatSessionOptions) {
		this.services = services;
		this.webview = webview;
		this.options = options;
		this.sessionId = options.sessionId ?? newSessionId();
		this.mode = services.defaultMode();
		webview.options = services.webviewOptions();
		webview.html = services.html(webview, options.location);
		this.disposables.push(
			webview.onDidReceiveMessage((message: FromWebview) => this.onMessage(message)),
			// The thinking level is one setting for every chat: keep this view's picker on it.
			vscode.workspace.onDidChangeConfiguration(e => e.affectsConfiguration('nexora.thinkingLevel') && this.post({ type: 'thinking', thinking: readThinkingLevel() })),
			services.onDidChangeEditor(() => this.postEditorContext()),
			services.onDidChangeSessions(() => this.postSessions()),
			services.onDidChangeStatus(status => {
				this.post({ type: 'server', ...status });
				if (status.ok && this.ready) {
					void this.postModels();
				}
			}),
			services.onDidChangeUsage(() => this.postUsageWindow()),
		);
	}

	dispose(): void {
		this.stop();
		this.clearSuggestion();
		this.disposables.forEach(d => d.dispose());
	}

	get busy(): boolean {
		return this.agent?.busy ?? false;
	}

	get id(): string {
		return this.sessionId;
	}

	/** The context bar figures for this chat. */
	contextUsage(): { title: string; used: number; size: number } | undefined {
		const usage = this.agent?.lastUsage;
		if (usage) {
			return { title: this.title, used: usage.promptTokens + usage.outputTokens, size: usage.contextSize };
		}
		const stored = this.services.session(this.sessionId);
		return stored?.contextTokens && stored.contextSize ? { title: stored.title, used: stored.contextTokens, size: stored.contextSize } : undefined;
	}

	get title(): string {
		return this.services.session(this.sessionId)?.title ?? 'New chat';
	}

	// --- Commands --------------------------------------------------------------------------------

	newChat(): void {
		this.stop();
		this.clearSuggestion();
		this.clearQueue();
		this.agent = undefined;
		this.sessionId = newSessionId();
		this.post({ type: 'transcript', items: [] });
		this.postSessions();
		this.services.fireSessionsChanged();
	}

	/** Interrupts the agent. Queued messages are not sent: they go back to the input box to edit or send. */
	stop(): void {
		if (this.queue.length) {
			this.post({ type: 'restoreInput', text: this.queue.map(item => item.text).join('\n\n') });
			this.clearQueue();
		}
		this.agent?.stop();
		for (const resolve of this.pendingApprovals.values()) {
			resolve('deny');
		}
	}

	/** Sends a message as if typed, once the chat is ready. */
	sendWhenReady(text: string): void {
		if (this.ready) {
			void this.send(text, false);
		} else {
			this.pendingSend = text;
		}
	}

	insertText(text: string): void {
		this.post({ type: 'insertText', text });
	}

	showHistory(): void {
		this.post({ type: 'showHistory' });
	}

	// --- Webview messages ------------------------------------------------------------------------

	private async onMessage(message: FromWebview): Promise<void> {
		if (message.type !== 'ready' && message.type !== 'listSessions') {
			this.options.onActive?.();
		}
		switch (message.type) {
			case 'ready':
				this.ready = true;
				if (!this.agent && this.services.session(this.sessionId)) {
					this.loadSession(this.sessionId);
				}
				await this.sendInit();
				this.postEditorContext();
				this.post({ type: 'transcript', items: this.agent?.transcript ?? [] });
				this.post({ type: 'busy', busy: this.busy });
				this.postQueue();
				this.postSessions();
				this.postUsageWindow();
				if (this.pendingSend) {
					const text = this.pendingSend;
					this.pendingSend = undefined;
					await this.send(text, false);
				}
				return;
			case 'focus':
				return;
			case 'send':
				return this.send(message.text, message.includeContext);
			case 'stop':
				return this.stop();
			case 'newChat':
				return this.newChat();
			case 'approve':
				this.pendingApprovals.get(message.toolId)?.(message.decision);
				return;
			case 'setModel':
				await vscode.workspace.getConfiguration('nexora').update('model', message.model, vscode.ConfigurationTarget.Global);
				return;
			case 'setThinking':
				await vscode.workspace.getConfiguration('nexora').update('thinkingLevel', message.thinking, vscode.ConfigurationTarget.Global);
				return;
			case 'setMode':
				this.mode = message.mode;
				await this.services.rememberMode(message.mode);
				this.post({ type: 'mode', mode: message.mode });
				return;
			case 'openFile':
				return this.services.openFile(message.path, message.line, this.options.fileColumn?.());
			case 'listSessions':
				return this.postSessions();
			case 'loadSession':
				this.loadSession(message.id);
				return;
			case 'deleteSession':
				if (message.id === this.sessionId) {
					this.newChat();
				}
				return this.services.deleteSession(message.id);
			case 'openInTab':
				await vscode.commands.executeCommand('nexora.openInNewTab');
				return;
			case 'setExpertOffload':
				await vscode.commands.executeCommand('nexora.setExpertOffload');
				return;
			case 'openMemory':
				return this.services.openMemory();
			case 'searchFiles':
				this.post({ type: 'fileResults', query: message.query, files: await this.services.searchFiles(message.query) });
				return;
			case 'unqueue':
				this.queue = this.queue.filter(item => item.id !== message.id);
				this.postQueue();
				return;
			case 'showUsage':
				await vscode.commands.executeCommand('nexora.sessions.focus');
				return;
		}
	}

	private postUsageWindow(): void {
		this.post({ type: 'usageWindow', window: this.services.sessionWindow() });
	}

	private async send(text: string, includeContext: boolean): Promise<void> {
		const root = this.services.root();
		if (!root) {
			this.post({ type: 'notice', text: 'Open a folder first: Arrow works on the files of a workspace folder.', isError: true });
			return;
		}
		this.clearSuggestion();
		const command = text.trim().toLowerCase();
		if (command === '/clear' || command === '/new') {
			return this.newChat();
		}
		const autoCompact = /^\/auto-?compact(?:\s+(\S+))?$/i.exec(text.trim());
		if (autoCompact) {
			return this.setAutoCompact(autoCompact[1]);
		}
		const compact = /^\/compact(?:\s+([\s\S]*))?$/i.exec(text.trim());
		if (compact) {
			return this.compact(root, compact[1]);
		}
		const agent = this.ensureAgent(root);
		// Read the editor now: by the time a queued message is delivered the user may be elsewhere.
		const context = includeContext ? this.services.editorContext() : undefined;
		const contextBlock = await this.contextBlock(root, text, context);
		if (this.running || agent.busy) {
			this.queue.push({ id: `q${this.nextQueueId++}`, text, contextBlock, context });
			this.postQueue();
			return;
		}
		return this.runMessages(root, { text, contextBlock, context });
	}

	/** Runs the agent on a message, then on what was queued meanwhile, until the queue is empty. */
	private async runMessages(root: vscode.Uri, first: UserMessage): Promise<void> {
		this.running = true;
		let next: UserMessage | undefined = first;
		let switched = false;
		try {
			while (next) {
				const agent = this.ensureAgent(root);
				const isFirst = agent.transcript.length === 0;
				const run = agent.run(next.text, next.contextBlock, next.context);
				if (isFirst) {
					// Save straight away so the tab and the history list get the title.
					await this.saveSession();
				}
				await run;
				if (this.agent !== agent) {
					// The user switched to another chat meanwhile.
					switched = true;
					break;
				}
				await this.saveSession();
				// What was queued after the agent's last step, e.g. while the user declined an edit.
				next = this.takeQueued();
			}
		} finally {
			this.running = false;
		}
		// Messages queued for a chat the user switched to while this one was finishing.
		const rest = this.takeQueued();
		if (rest) {
			await this.runMessages(root, rest);
			return;
		}
		if (!switched) {
			void this.suggestNext();
		}
	}

	/** The /auto-compact command: `on`, `off`, or nothing to switch it. */
	private async setAutoCompact(arg: string | undefined): Promise<void> {
		const word = arg?.toLowerCase();
		const value = word === undefined || word === 'toggle' ? undefined
			: ['on', 'true', 'yes', 'enable'].includes(word) ? true
			: ['off', 'false', 'no', 'disable'].includes(word) ? false
			: null;
		if (value === null) {
			this.post({ type: 'notice', text: 'Use /auto-compact on, /auto-compact off, or /auto-compact alone to switch it.', isError: true });
			return;
		}
		this.post({ type: 'notice', text: autoCompactNotice(await setAutoCompact(value)) });
	}

	/** The /compact command: summarizes the conversation to free up context. */
	private async compact(root: vscode.Uri, focus: string | undefined): Promise<void> {
		if (this.running || this.agent?.busy) {
			this.post({ type: 'notice', text: 'Arrow is working. Run /compact once it has finished.' });
			return;
		}
		if (!this.agent?.messages.length) {
			this.post({ type: 'notice', text: 'Nothing to compact yet.' });
			return;
		}
		const agent = this.ensureAgent(root);
		await agent.compact(focus);
		if (this.agent === agent) {
			await this.saveSession();
			this.services.setActiveContext(this.contextUsage());
		}
	}

	/** After a finished turn, guesses the user's next message and shows it in the input box. */
	private async suggestNext(): Promise<void> {
		const agent = this.agent;
		// Not after an interruption or an error: the last item is then a notice.
		if (!agent || agent.busy || agent.transcript.at(-1)?.kind !== 'assistant' || !readSettings().promptSuggestions) {
			return;
		}
		this.clearSuggestion();
		const controller = new AbortController();
		this.suggestion = controller;
		try {
			const settings = readSettings();
			const models = await agent.models();
			const model = models.find(m => m.id === settings.model) ?? models.find(m => m.isDefault) ?? models[0];
			if (!model) {
				return;
			}
			const text = await suggestNextPrompt(this.services.client, model.id, agent.transcript, controller.signal);
			if (text && this.suggestion === controller && this.agent === agent && !agent.busy) {
				this.post({ type: 'suggestion', text });
			}
		} catch {
			// A suggestion is optional: say nothing when it fails.
		} finally {
			if (this.suggestion === controller) {
				this.suggestion = undefined;
			}
		}
	}

	/** Stops a running suggestion request and takes the one shown away. */
	private clearSuggestion(): void {
		this.suggestion?.abort();
		this.suggestion = undefined;
		this.post({ type: 'suggestion' });
	}

	/** All queued messages as one, in the order they were typed; empties the queue. */
	private takeQueued(): UserMessage | undefined {
		if (this.queue.length === 0) {
			return undefined;
		}
		const items = this.queue;
		this.clearQueue();
		const blocks = items.map(item => item.contextBlock).filter(Boolean);
		return {
			text: items.map(item => item.text).join('\n\n'),
			contextBlock: blocks.length ? blocks.join('\n\n') : undefined,
			context: items.find(item => item.context)?.context,
		};
	}

	private clearQueue(): void {
		if (this.queue.length) {
			this.queue = [];
			this.postQueue();
		}
	}

	private postQueue(): void {
		this.post({ type: 'queue', items: this.queue.map(({ id, text }) => ({ id, text })) });
	}

	private ensureAgent(root: vscode.Uri): Agent {
		if (!this.agent) {
			const folder = vscode.workspace.getWorkspaceFolder(root);
			this.agent = new Agent(this.services.client, {
				root,
				workspaceName: folder?.name ?? path.basename(root.fsPath),
				settings: () => readSettings(),
				mode: () => this.mode,
				memory: () => this.services.memory(root),
				post: message => this.post(message),
				askApproval: (tool, request) => this.askApproval(tool, request),
				takeQueued: () => this.takeQueued(),
				checkpoint: () => void this.saveSession(),
				recordUsage: usage => {
					void this.services.recordUsage(usage.promptTokens, usage.outputTokens, usage.tokensPerSecond);
					this.services.setActiveContext(this.contextUsage());
				},
			});
		}
		return this.agent;
	}

	// --- Approvals -------------------------------------------------------------------------------

	private async askApproval(tool: ToolView, request: ApprovalRequest): Promise<ApprovalDecision> {
		const approval = request.kind === 'edit'
			? { kind: 'edit' as const, question: `Make this edit to ${request.file}?`, alwaysLabel: 'Yes, allow all edits during this chat' }
			: { kind: 'command' as const, question: 'Run this command?', alwaysLabel: `Yes, and don't ask again for "${commandPrefix(request.command ?? '')}" commands` };
		const reason = request.risk ? `Auto mode paused: this ${request.kind === 'edit' ? 'edit' : 'command'} ${request.risk}.` : undefined;
		this.post({ type: 'tool', tool: { ...tool, status: 'awaiting-approval', approval: { ...approval, reason } } });

		const diff = request.kind === 'edit' ? await this.showDiff(tool.id, request) : undefined;
		try {
			return await new Promise<ApprovalDecision>(resolve => this.pendingApprovals.set(tool.id, resolve));
		} finally {
			this.pendingApprovals.delete(tool.id);
			if (diff) {
				await closeDiff(diff.right);
				this.services.proposed.delete(diff.left);
				this.services.proposed.delete(diff.right);
			}
		}
	}

	private async showDiff(id: string, request: ApprovalRequest): Promise<{ left: vscode.Uri; right: vscode.Uri }> {
		const file = request.file ?? 'file';
		const left = vscode.Uri.from({ scheme: diffScheme, path: `/${file}`, query: `${id}-original` });
		const right = vscode.Uri.from({ scheme: diffScheme, path: `/${file}`, query: `${id}-proposed` });
		this.services.proposed.set(left, request.original ?? '');
		this.services.proposed.set(right, request.proposed ?? '');
		await vscode.commands.executeCommand('vscode.diff', left, right, `${path.basename(file)} ↔ Arrow's edit`, {
			preview: true,
			preserveFocus: true,
			viewColumn: this.options.fileColumn?.(),
		});
		return { left, right };
	}

	// --- Context ---------------------------------------------------------------------------------

	private postEditorContext(): void {
		this.post({ type: 'editorContext', context: this.services.editorContext() });
	}

	/** Text added in front of the user's message: the open file, the selection and @-mentioned files. */
	private async contextBlock(root: vscode.Uri, text: string, context: EditorContext | undefined): Promise<string | undefined> {
		const parts: string[] = [];
		if (context) {
			const editor = vscode.window.activeTextEditor;
			if (context.startLine && editor) {
				const selected = editor.document.getText(editor.selection);
				parts.push(`The user selected lines ${context.startLine}-${context.endLine} of ${context.path}:\n\`\`\`\n${withLineNumbers(selected, context.startLine)}\n\`\`\``);
			} else {
				parts.push(`The user has ${context.path} open in the editor.`);
			}
		}
		for (const mention of parseMentions(text).slice(0, 4)) {
			const uri = vscode.Uri.joinPath(root, mention.path);
			try {
				const lines = (await vscode.workspace.openTextDocument(uri)).getText().split(/\r?\n/);
				const start = mention.startLine ?? 1;
				const end = Math.min(mention.endLine ?? lines.length, start + maxMentionLines - 1);
				const note = end < (mention.endLine ?? lines.length) ? `\n(First ${maxMentionLines} lines; use read_file for the rest.)` : '';
				parts.push(`Contents of ${mention.path}${mention.startLine ? ` lines ${start}-${end}` : ''}:\n\`\`\`\n${withLineNumbers(lines.slice(start - 1, end).join('\n'), start)}\n\`\`\`${note}`);
			} catch {
				// Not a file; leave the text as typed.
			}
		}
		return parts.length ? `<context>\n${parts.join('\n\n')}\n</context>` : undefined;
	}

	// --- Sessions --------------------------------------------------------------------------------

	private async saveSession(): Promise<void> {
		if (!this.agent || this.agent.transcript.length === 0) {
			return;
		}
		const firstUser = this.agent.transcript.find(item => item.kind === 'user');
		const title = firstUser?.kind === 'user' ? firstUser.text.replace(/\s+/g, ' ').slice(0, 80) : 'Chat';
		const usage = this.agent.lastUsage;
		await this.services.saveSession({
			id: this.sessionId, title, updated: Date.now(), messages: this.agent.messages, transcript: this.agent.transcript,
			contextTokens: usage ? usage.promptTokens + usage.outputTokens : undefined, contextSize: usage?.contextSize,
			running: this.agent.busy, workspace: this.services.root()?.fsPath,
		});
	}

	loadSession(id: string): void {
		const session = this.services.session(id);
		const root = this.services.root();
		if (!session || !root) {
			return;
		}
		this.stop();
		this.clearSuggestion();
		this.agent = undefined;
		const agent = this.ensureAgent(root);
		agent.messages = session.messages;
		agent.transcript = session.transcript;
		agent.todos = latestTodos(session.transcript);
		this.sessionId = session.id;
		this.post({ type: 'transcript', items: session.transcript });
		this.postSessions();
		this.services.fireSessionsChanged();
	}

	private postSessions(): void {
		this.post({ type: 'sessions', sessions: this.services.summaries(), currentId: this.sessionId });
		this.options.onTitle?.(this.title);
	}

	// --- Server ----------------------------------------------------------------------------------

	private async sendInit(): Promise<void> {
		await this.postModels();
		this.post({ type: 'server', ...(await this.services.refreshServerStatus()) });
	}

	/** Lists the server's models in the picker. Called again whenever the server comes up, as the list is empty while it is down. */
	private async postModels(): Promise<void> {
		let models: { id: string; label: string; isDefault: boolean }[] = [];
		try {
			const list = this.agent ? await this.agent.models(true) : await this.services.client.models();
			models = list.map(m => ({ id: m.id, label: m.sizeBytes ? `${m.id} · ${(m.sizeBytes / 1e9).toFixed(0)} GB` : m.id, isDefault: m.isDefault }));
		} catch {
			// Shown through the server status instead.
		}
		this.post({ type: 'init', models, model: readSettings().model, mode: this.mode, thinking: readThinkingLevel(), location: this.options.location });
	}

	private post(message: ToWebview): void {
		if (message.type === 'busy') {
			this.services.fireSessionsChanged();
		}
		if (this.ready) {
			void this.webview.postMessage(message);
		}
	}
}

/** Finds @path and @path#L10-20 references in a message. */
export function parseMentions(text: string): { path: string; startLine?: number; endLine?: number }[] {
	const mentions: { path: string; startLine?: number; endLine?: number }[] = [];
	for (const match of text.matchAll(/(?:^|\s)@([\w./\\-]+?)(?:#L(\d+)(?:-(\d+))?)?(?=[\s,;:!?)]|$)/g)) {
		const start = match[2] ? Number(match[2]) : undefined;
		mentions.push({ path: match[1].replace(/\\/g, '/'), startLine: start, endLine: match[3] ? Number(match[3]) : start });
	}
	return mentions;
}

async function closeDiff(right: vscode.Uri): Promise<void> {
	for (const group of vscode.window.tabGroups.all) {
		for (const tab of group.tabs) {
			if (tab.input instanceof vscode.TabInputTextDiff && tab.input.modified.toString() === right.toString()) {
				await vscode.window.tabGroups.close(tab);
			}
		}
	}
}

function newSessionId(): string {
	return `s${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
}
