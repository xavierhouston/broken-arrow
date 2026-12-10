/**
 * The side bar: one view, scrolled as a whole, with two sections in it: Account & Usage, and Session Manager.
 * The view owns the webview; each section keeps its own state and handles the messages that concern it.
 */

import * as vscode from 'vscode';
import type { Chats } from './chatView.ts';
import type { NexoraServices } from './services.ts';
import type { SignIn } from './auth.ts';
import type { UsageWindowInfo } from './client.ts';
import type { AccountState, FromSidebar, SessionRow, ToSidebar, UsageBar, UsageState } from './sidebarProtocol.ts';

export const sidebarViewId = 'nexora.sessions';

/** What a section needs from the view it is drawn in. */
interface SidebarHost {
	readonly visible: boolean;
	post(message: ToSidebar): void;
}

export class Sidebar implements vscode.WebviewViewProvider, vscode.Disposable, SidebarHost {
	private view: vscode.WebviewView | undefined;
	private readonly services: NexoraServices;
	private readonly disposables: vscode.Disposable[] = [];
	private readonly usage: UsageSection;
	private readonly sessions: SessionsSection;

	constructor(services: NexoraServices, chats: Chats, signIn: SignIn) {
		this.services = services;
		this.usage = new UsageSection(services, chats, this, signIn);
		this.sessions = new SessionsSection(services, chats, this);
	}

	get visible(): boolean {
		return !!this.view?.visible;
	}

	post(message: ToSidebar): void {
		if (this.view?.visible) {
			void this.view.webview.postMessage(message);
		}
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		view.webview.options = this.services.webviewOptions();
		view.webview.html = this.services.html(view.webview, 'sidebar', 'sessions');
		view.webview.onDidReceiveMessage((message: FromSidebar) => {
			void this.usage.onMessage(message);
			void this.sessions.onMessage(message);
		}, undefined, this.disposables);
		view.onDidChangeVisibility(() => {
			if (view.visible) {
				this.usage.update();
				this.sessions.update();
			}
		}, undefined, this.disposables);
	}

	dispose(): void {
		this.usage.dispose();
		this.sessions.dispose();
		this.disposables.forEach(d => d.dispose());
	}
}

abstract class SidebarSection implements vscode.Disposable {
	protected readonly disposables: vscode.Disposable[] = [];
	protected readonly services: NexoraServices;
	protected readonly chats: Chats;
	private readonly host: SidebarHost;

	constructor(services: NexoraServices, chats: Chats, host: SidebarHost) {
		this.services = services;
		this.chats = chats;
		this.host = host;
	}

	dispose(): void {
		this.disposables.forEach(d => d.dispose());
	}

	protected get visible(): boolean {
		return this.host.visible;
	}

	protected post(message: ToSidebar): void {
		this.host.post(message);
	}

	abstract update(): void;
	/** Every message from the view goes to both sections: each ignores the ones that are not its own. */
	abstract onMessage(message: FromSidebar): Promise<void>;
}

// --- Server & Usage --------------------------------------------------------------------------------

class UsageSection extends SidebarSection {
	private details: [string, string][] = [];
	private timer: ReturnType<typeof setInterval> | undefined;
	private readonly signIn: SignIn;

	constructor(services: NexoraServices, chats: Chats, host: SidebarHost, signIn: SignIn) {
		super(services, chats, host);
		this.signIn = signIn;
		this.disposables.push(
			signIn.onDidChange(() => this.update()),
			services.onDidChangeUsage(() => this.update()),
			services.onDidChangeStatus(() => void this.refresh()),
			vscode.workspace.onDidChangeConfiguration(e => e.affectsConfiguration('nexora') && this.update()),
		);
		this.timer = setInterval(() => this.visible && this.update(), 60_000);
	}

	override dispose(): void {
		clearInterval(this.timer);
		super.dispose();
	}

	async onMessage(message: FromSidebar): Promise<void> {
		if (message.type === 'ready' || message.type === 'refresh') {
			await this.refresh();
		} else {
			const commands: Partial<Record<FromSidebar['type'], string>> = {
				connect: 'nexora.connect',
				signIn: 'nexora.signIn',
				signOut: 'nexora.signOut',
				enterCode: 'nexora.enterSignInCode',
				upgrade: 'nexora.upgradePlan',
				manageAccount: 'nexora.manageAccount',
				openAdmin: 'nexora.openAdminConsole',
			};
			if (message.type === 'cancelSignIn') {
				this.signIn.cancel();
			} else if (commands[message.type]) {
				await vscode.commands.executeCommand(commands[message.type]!);
			}
		}
	}

	private accountState(): AccountState {
		const account = this.services.account;
		if (this.signIn.inProgress) {
			return { state: 'signingIn' };
		}
		if (account) {
			const ends = account.planExpiresAt ? `Ends ${new Date(account.planExpiresAt).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}` : account.subscribed ? '' : 'Default plan';
			return {
				state: 'signedIn',
				email: account.user.email,
				name: account.user.name,
				isAdmin: account.user.role === 'admin',
				plan: account.plan?.name,
				planCaption: ends,
				pendingPlan: account.pendingRequest?.planName,
			};
		}
		const kind = this.services.client.tokenKind;
		if (kind === 'apiKey') {
			return { state: 'apiKey' };
		}
		return { state: this.services.serverAuth === 'off' && this.services.status.ok ? 'open' : 'signedOut' };
	}

	private async refresh(): Promise<void> {
		await this.services.refreshServerStatus();
		const details = await this.services.client.status();
		this.details = details ? [
			['Engine', details.engine ?? 'unknown'],
			['Runtime', details.runtime ?? 'unknown'],
			['Models folder', details.modelsDir ?? 'unknown'],
			['Requests served', String(details.requests ?? 0)],
			['Up for', duration(details.uptimeSeconds ?? 0)],
			...(details.error ? [['Error', details.error] as [string, string]] : []),
		] : [];
		this.update();
	}

	update(): void {
		const status = this.services.status;
		const config = vscode.workspace.getConfiguration('nexora');
		const bars: UsageBar[] = [];

		const context = this.services.activeContext;
		bars.push(context
			? { label: 'Context (this chat)', value: percent(context.used / context.size), fraction: context.used / context.size, caption: `${compact(context.used)} of ${compact(context.size)} tokens` }
			: { label: 'Context (this chat)', value: '–', fraction: 0, caption: 'Open a chat to see how full it is' });

		const account = this.services.account;
		if (account) {
			bars.push(planBar('Session (5hr)', account.usage.fiveHour), planBar('Weekly (7 day)', account.usage.weekly));
		}
		for (const [label, hours, limitKey] of account ? [] : [['Session (5hr)', 5, 'usageLimits.fiveHourTokens'], ['Weekly (7 day)', 168, 'usageLimits.weeklyTokens']] as const) {
			const window = this.services.usage(hours);
			const limit = config.get<number>(limitKey, 0);
			const resetText = window.resetsAt ? `Resets ${resetTime(window.resetsAt)}` : 'Starts with your next request';
			bars.push(limit > 0
				? { label, value: percent(window.outputTokens / limit), fraction: Math.min(1, window.outputTokens / limit), caption: `${compact(window.outputTokens)} of ${compact(limit)} tokens · ${resetText}` }
				: { label, value: `${compact(window.outputTokens)} tokens`, caption: `${window.requests} requests · ${compact(window.promptTokens)} read · ${resetText}` });
		}
		bars.push({ label: 'Speed', value: this.services.lastSpeed ? `${this.services.lastSpeed.toFixed(1)} tok/s` : '–', caption: 'Last response' });

		const usage: UsageState = {
			account: this.accountState(),
			server: { ok: status.ok, text: status.text, url: this.services.client.serverUrl, details: this.details, needsConnect: status.needsConnect, needsSignIn: status.needsSignIn },
			bars,
			version: String(this.services.extension.extension.packageJSON.version ?? ''),
		};
		this.post({ type: 'usage', usage });
	}
}

// --- Session Manager -------------------------------------------------------------------------------

class SessionsSection extends SidebarSection {
	constructor(services: NexoraServices, chats: Chats, host: SidebarHost) {
		super(services, chats, host);
		this.disposables.push(services.onDidChangeSessions(() => {
			this.update();
			// A session started from a group's "+" goes into that group once it is saved.
			const pending = this.pendingGroup;
			const session = pending && this.services.session(pending.sessionId);
			if (pending && session) {
				this.pendingGroup = undefined;
				void this.services.updateSession(session.id, { group: pending.group });
			}
		}));
	}

	update(): void {
		const states = this.chats.states();
		const sessions: SessionRow[] = this.services.sessions().map(s => ({
			id: s.id,
			title: s.title,
			updated: s.updated,
			group: s.group,
			state: states.get(s.id) ?? 'saved',
		}));
		this.post({ type: 'sessions', sessions, groups: this.services.groups(), focusedId: this.chats.activeSessionId });
	}

	async onMessage(message: FromSidebar): Promise<void> {
		switch (message.type) {
			case 'ready':
			case 'refresh':
				return this.update();
			case 'newSession': {
				const chat = this.chats.openTab();
				if (message.group) {
					this.pendingGroup = { sessionId: chat.id, group: message.group };
				}
				return;
			}
			case 'openSession':
				return this.chats.openSession(message.id);
			case 'renameSession':
				return renameSession(this.services, message.id);
			case 'deleteSession':
				return deleteSession(this.services, this.chats, message.id);
			case 'moveSession':
				return this.services.updateSession(message.id, { group: message.group });
			case 'newGroup': {
				const name = await vscode.window.showInputBox({ title: 'New group', prompt: 'Name of the group', placeHolder: 'e.g. Refactoring' });
				if (name?.trim()) {
					await this.services.saveGroups([...this.services.groups(), { id: `g${Date.now().toString(36)}`, name: name.trim() }]);
				}
				return;
			}
			case 'renameGroup': {
				const group = this.services.groups().find(g => g.id === message.id);
				const name = group && await vscode.window.showInputBox({ title: 'Rename group', value: group.name });
				if (group && name?.trim()) {
					await this.services.saveGroups(this.services.groups().map(g => g.id === group.id ? { ...g, name: name.trim() } : g));
				}
				return;
			}
			case 'deleteGroup': {
				const group = this.services.groups().find(g => g.id === message.id);
				const answer = group && await vscode.window.showWarningMessage(`Delete the group "${group.name}"? Its conversations are kept.`, { modal: true }, 'Delete Group');
				if (answer) {
					await this.services.deleteGroup(message.id);
				}
				return;
			}
			case 'toggleGroup':
				return this.services.saveGroups(this.services.groups().map(g => g.id === message.id ? { ...g, collapsed: !g.collapsed } : g));
		}
	}

	/** A session started from a group's "+" goes into that group once it is saved. */
	private pendingGroup: { sessionId: string; group: string } | undefined;
}

export async function renameSession(services: NexoraServices, id: string): Promise<void> {
	const session = services.session(id);
	const title = session && await vscode.window.showInputBox({ title: 'Rename conversation', value: session.title });
	if (session && title?.trim()) {
		await services.updateSession(id, { title: title.trim(), renamed: true });
	}
}

export async function deleteSession(services: NexoraServices, chats: Chats, id: string): Promise<void> {
	const session = services.session(id);
	const answer = session && await vscode.window.showWarningMessage(`Delete the conversation "${session.title}"?`, { modal: true }, 'Delete');
	if (answer) {
		chats.closeSession(id);
		await services.deleteSession(id);
	}
}

/** A window of the account's plan, as counted by the server. */
function planBar(label: string, window: UsageWindowInfo): UsageBar {
	const resetText = window.resetsAt ? `Frees up ${resetTime(window.resetsAt)}` : 'Starts with your next request';
	if (window.limit === null) {
		return { label, value: `${compact(window.outputTokens)} tokens`, caption: `${window.requests} requests · no limit on your plan · ${resetText}` };
	}
	const fraction = window.limit === 0 ? 1 : Math.min(1, window.outputTokens / window.limit);
	return { label, value: percent(fraction), fraction, caption: `${compact(window.outputTokens)} of ${compact(window.limit)} tokens · ${resetText}` };
}

function percent(fraction: number): string {
	return `${Math.round(Math.min(1, fraction) * 100)}%`;
}

function compact(n: number): string {
	return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n);
}

function duration(seconds: number): string {
	const h = Math.floor(seconds / 3600);
	const m = Math.floor(seconds % 3600 / 60);
	return h ? `${h}h ${m}m` : `${m}m`;
}

function resetTime(time: number): string {
	const date = new Date(time);
	const sameDay = date.toDateString() === new Date().toDateString();
	const clock = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
	return sameDay ? `at ${clock}` : `${date.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} at ${clock}`;
}
