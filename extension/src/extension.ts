import * as vscode from 'vscode';
import { Chats, tabViewType } from './chatView.ts';
import { NexoraClient } from './client.ts';
import { requestPlan, SignIn, signOut } from './auth.ts';
import { connectToServer, Credentials } from './connect.ts';
import { setExpertOffload } from './offload.ts';
import { autoCompactNotice, NexoraServices, setAutoCompact } from './services.ts';
import { deleteSession, renameSession, Sidebar, sidebarViewId } from './sidebar.ts';
import { autoCheckSetting, Updater } from './updates.ts';

/** What a right-click on a conversation in the Session Manager passes to its menu commands. */
interface SessionMenuContext {
	sessionId?: string;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	const credentials = new Credentials(context.secrets);
	await credentials.load();
	const client = new NexoraClient(() => ({ url: credentials.url, ...credentials.token }));
	const services = new NexoraServices(context, client);
	const refresh = () => services.refreshServerStatus();
	const signIn = new SignIn(credentials, context.extension.id, refresh);
	const chats = new Chats(services);
	const sidebar = new Sidebar(services, chats, signIn);
	const updater = new Updater(context, () => credentials.url, () => chats.busyCount);

	const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
	status.command = 'nexora.focus';
	status.text = '$(arrow-up-right) Nexora';
	status.tooltip = 'Open Nexora chat';
	status.show();
	services.onDidChangeStatus(({ ok, text, needsConnect, needsSignIn }) => {
		status.text = ok ? '$(arrow-up-right) Nexora' : needsSignIn ? '$(account) Nexora: Sign in' : '$(warning) Nexora';
		status.tooltip = needsConnect ? `Nexora: ${text}. Click to connect to a server.` : needsSignIn ? `Nexora: ${text}. Click to sign in.` : `Nexora: ${text}`;
		status.command = needsConnect ? 'nexora.connect' : needsSignIn ? 'nexora.signIn' : 'nexora.focus';
	});
	const openPage = (page: string) => vscode.env.openExternal(vscode.Uri.parse(`${credentials.url}/${page}`));

	const sessionCommand = (id: string, run: (sessionId: string) => unknown) =>
		vscode.commands.registerCommand(id, (menu?: SessionMenuContext) => menu?.sessionId && run(menu.sessionId));

	context.subscriptions.push(
		credentials,
		credentials.onDidChange(() => void refresh()),
		vscode.workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('nexora.serverUrl')) {
				void refresh();
				void updater.check(false);
			}
			if (e.affectsConfiguration(autoCheckSetting)) {
				void updater.check(false);
			}
		}),
		vscode.commands.registerCommand('nexora.connect', () => connectToServer(credentials, client, () => signIn.signIn(), refresh)),
		signIn,
		vscode.window.registerUriHandler(signIn),
		vscode.commands.registerCommand('nexora.signIn', () => signIn.signIn()),
		vscode.commands.registerCommand('nexora.enterSignInCode', () => signIn.enterCode()),
		vscode.commands.registerCommand('nexora.signOut', () => signOut(credentials, client, refresh)),
		vscode.commands.registerCommand('nexora.upgradePlan', async () => {
			await refresh();
			await requestPlan(client, services.account, refresh);
		}),
		vscode.commands.registerCommand('nexora.manageAccount', () => openPage('account')),
		vscode.commands.registerCommand('nexora.openAdminConsole', () => openPage('admin')),
		vscode.commands.registerCommand('nexora.setExpertOffload', () => setExpertOffload(client, refresh)),
		vscode.commands.registerCommand('nexora.openMemory', () => services.openMemory()),
		vscode.commands.registerCommand('nexora.toggleAutoCompact', async () => void vscode.window.showInformationMessage(autoCompactNotice(await setAutoCompact()))),
		vscode.commands.registerCommand('nexora.checkForUpdates', () => updater.check(true)),
		updater,
		vscode.commands.registerCommand('nexora.revealSessions', () => services.revealSessions()),
		services,
		chats,
		sidebar,
		status,
		vscode.window.registerWebviewViewProvider(sidebarViewId, sidebar, { webviewOptions: { retainContextWhenHidden: true } }),
		vscode.window.registerWebviewPanelSerializer(tabViewType, chats),
		vscode.commands.registerCommand('nexora.openInNewTab', () => chats.openTab()),
		vscode.commands.registerCommand('nexora.newChat', () => chats.newChat()),
		vscode.commands.registerCommand('nexora.focus', () => chats.focus()),
		vscode.commands.registerCommand('nexora.history', () => chats.showHistory()),
		vscode.commands.registerCommand('nexora.addSelection', () => chats.addSelection()),
		vscode.commands.registerCommand('nexora.stop', () => chats.stop()),
		vscode.commands.registerCommand('nexora.refreshUsage', () => void services.refreshServerStatus()),
		sessionCommand('nexora.session.open', id => chats.openSession(id)),
		sessionCommand('nexora.session.rename', id => renameSession(services, id)),
		sessionCommand('nexora.session.delete', id => deleteSession(services, chats, id)),
		sessionCommand('nexora.session.ungroup', id => services.updateSession(id, { group: undefined })),
		vscode.commands.registerCommand('nexora.showServerStatus', async () => {
			const health = await client.health();
			const message = health.ok ? `Nexora server is up. Model: ${health.model ?? 'none'} (${health.engine}).` : `Nexora server is not reachable (${health.engine}). Start the AI server and the API server.`;
			void (health.ok ? vscode.window.showInformationMessage(message) : vscode.window.showWarningMessage(message));
		}),
	);
	offerResume(services, chats);
	updater.start();
}

/** After VS Code, Windows or the computer went down while Nexora was working, offers to carry on. */
function offerResume(services: NexoraServices, chats: Chats): void {
	const interrupted = services.sessions().filter(s => services.store.interrupted.has(s.id));
	if (interrupted.length === 0) {
		return;
	}
	const latest = interrupted[0];
	const more = interrupted.length > 1 ? ` and ${interrupted.length - 1} other conversation${interrupted.length > 2 ? 's' : ''}` : '';
	void vscode.window.showInformationMessage(`Nexora was working on "${latest.title}"${more} when VS Code closed or reloaded. The conversation is saved.`, 'Continue', 'Open').then(choice => {
		if (choice === 'Continue') {
			chats.resumeSession(latest.id);
		} else if (choice === 'Open') {
			chats.openSession(latest.id);
		}
	});
}

export function deactivate(): void { }
