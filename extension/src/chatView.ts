/** Chats are shown in editor tabs, one conversation per tab. */

import * as path from 'node:path';
import * as vscode from 'vscode';
import { ChatSession } from './chatSession.ts';
import type { NexoraServices } from './services.ts';
import type { SessionState } from './sidebarProtocol.ts';

export const tabViewType = 'nexora.chatTab';

interface TabState {
	sessionId?: string;
}

export class Chats implements vscode.Disposable, vscode.WebviewPanelSerializer<TabState> {
	private readonly tabs = new Map<vscode.WebviewPanel, ChatSession>();
	/** The tab that commands such as Add Selection act on: the one used last. */
	private active: vscode.WebviewPanel | undefined;
	private readonly services: NexoraServices;

	constructor(services: NexoraServices) {
		this.services = services;
	}

	dispose(): void {
		for (const panel of [...this.tabs.keys()]) {
			panel.dispose();
		}
	}

	get tabCount(): number {
		return this.tabs.size;
	}

	/** How many open conversations Nexora is working in right now. */
	get busyCount(): number {
		return [...this.tabs.values()].filter(chat => chat.busy).length;
	}

	/** State of each conversation that is open in a tab, by session id. */
	states(): Map<string, SessionState> {
		const states = new Map<string, SessionState>();
		for (const chat of this.tabs.values()) {
			states.set(chat.id, chat.busy ? 'running' : 'open');
		}
		return states;
	}

	get activeSessionId(): string | undefined {
		return this.active && this.tabs.get(this.active)?.id;
	}

	// --- Tabs ------------------------------------------------------------------------------------

	/** Opens a new chat tab, showing a saved conversation if given one. */
	openTab(sessionId?: string): ChatSession {
		const column = vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active;
		const panel = vscode.window.createWebviewPanel(tabViewType, 'Nexora', { viewColumn: column, preserveFocus: false }, {
			...this.services.webviewOptions(),
			retainContextWhenHidden: true,
		});
		return this.attachTab(panel, sessionId);
	}

	/** Shows a conversation: brings its tab forward if it is open, else opens it in a new tab. */
	openSession(sessionId: string): void {
		const open = [...this.tabs].find(([, chat]) => chat.id === sessionId)?.[0];
		if (open) {
			open.reveal(open.viewColumn, false);
		} else {
			this.openTab(sessionId);
		}
	}

	/** Opens a conversation that was interrupted by a shutdown and tells Nexora to carry on. */
	resumeSession(sessionId: string): void {
		this.openSession(sessionId);
		const chat = [...this.tabs.values()].find(c => c.id === sessionId);
		chat?.sendWhenReady('continue');
	}

	/** Brings back tabs that were open when VS Code was closed or reloaded. */
	async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: TabState | undefined): Promise<void> {
		this.attachTab(panel, state?.sessionId);
	}

	private attachTab(panel: vscode.WebviewPanel, sessionId: string | undefined): ChatSession {
		const icon = vscode.Uri.joinPath(this.services.extension.extensionUri, 'media', 'logo-color.svg');
		panel.iconPath = { light: icon, dark: icon };
		const chat: ChatSession = new ChatSession(this.services, panel.webview, {
			location: 'tab',
			sessionId,
			onTitle: title => panel.title = shorten(title === 'New chat' ? 'Nexora' : title),
			onActive: () => this.setActive(panel),
			fileColumn: () => otherColumn(panel),
		});
		this.tabs.set(panel, chat);
		this.setActive(panel);
		panel.onDidChangeViewState(() => {
			if (panel.active) {
				this.setActive(panel);
			}
		});
		panel.onDidDispose(() => {
			chat.dispose();
			this.tabs.delete(panel);
			if (this.active === panel) {
				this.active = undefined;
			}
			this.services.fireSessionsChanged();
		});
		this.services.fireSessionsChanged();
		return chat;
	}

	private setActive(panel: vscode.WebviewPanel): void {
		const changed = this.active !== panel;
		this.active = panel;
		const chat = this.tabs.get(panel);
		if (chat) {
			this.services.setActiveContext(chat.contextUsage());
		}
		if (changed) {
			this.services.fireSessionsChanged();
		}
	}

	// --- Commands --------------------------------------------------------------------------------

	/** The chat commands act on: the tab used last, else a new one. */
	private target(): ChatSession {
		const panel = this.active ?? [...this.tabs.keys()].at(-1);
		if (panel) {
			panel.reveal(panel.viewColumn, false);
			return this.tabs.get(panel)!;
		}
		return this.openTab();
	}

	focus(): void {
		this.target();
	}

	newChat(): void {
		this.target().newChat();
	}

	stop(): void {
		const panel = this.active;
		if (panel) {
			this.tabs.get(panel)?.stop();
		}
	}

	showHistory(): void {
		this.target().showHistory();
	}

	/** Closes the tab showing a conversation, e.g. before the conversation is deleted. */
	closeSession(sessionId: string): void {
		for (const [panel, chat] of this.tabs) {
			if (chat.id === sessionId) {
				panel.dispose();
			}
		}
	}

	/** Puts an @-reference to the editor's selection into the chat's input box. */
	addSelection(): void {
		const editor = vscode.window.activeTextEditor;
		const root = this.services.root();
		if (!editor || !root) {
			return;
		}
		const file = path.relative(root.fsPath, editor.document.uri.fsPath).split(path.sep).join('/');
		const { start, end } = editor.selection;
		const range = editor.selection.isEmpty ? '' : `#L${start.line + 1}-${end.line + 1 - (end.character === 0 && end.line > start.line ? 1 : 0)}`;
		this.target().insertText(`@${file}${range} `);
	}
}

/** An editor group other than the chat tab's own, so opened files don't cover the chat. */
function otherColumn(panel: vscode.WebviewPanel): vscode.ViewColumn {
	const other = vscode.window.tabGroups.all.find(group => group.viewColumn !== panel.viewColumn);
	return other?.viewColumn ?? vscode.ViewColumn.Beside;
}

function shorten(title: string): string {
	return title.length > 28 ? `${title.slice(0, 27)}…` : title;
}
