/**
 * Server address and how Nexora signs in to it: an account (signed in through the browser, see auth.ts) or an API
 * key. Both live in VS Code's secret storage, not in settings.json.
 */

import * as vscode from 'vscode';
import type { NexoraClient } from './client.ts';

const apiKeySecret = 'nexora.apiKey';
const sessionSecret = 'nexora.session';

/** A signed-in account. Valid only on the server it was signed in to. */
export interface StoredSession {
	readonly url: string;
	readonly token: string;
	readonly email: string;
}

export class Credentials implements vscode.Disposable {
	private apiKey = '';
	private session: StoredSession | undefined;
	private readonly disposables: vscode.Disposable[] = [];
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChange = this.changed.event;
	private readonly secrets: vscode.SecretStorage;

	constructor(secrets: vscode.SecretStorage) {
		this.secrets = secrets;
		this.disposables.push(
			this.changed,
			secrets.onDidChange(async e => {
				if (e.key === apiKeySecret || e.key === sessionSecret) {
					await this.load();
				}
			}),
			vscode.workspace.onDidChangeConfiguration(e => e.affectsConfiguration('nexora.serverUrl') && this.changed.fire()),
		);
	}

	dispose(): void {
		this.disposables.forEach(d => d.dispose());
	}

	/** Reads the stored key and session. A key left in the old nexora.apiKey setting is moved into secret storage. */
	async load(): Promise<void> {
		const config = vscode.workspace.getConfiguration('nexora');
		const fromSettings = config.get<string>('apiKey', '');
		let stored = await this.secrets.get(apiKeySecret) ?? '';
		if (!stored && fromSettings) {
			await this.secrets.store(apiKeySecret, fromSettings);
			stored = fromSettings;
			await config.update('apiKey', undefined, vscode.ConfigurationTarget.Global);
		}
		let session: StoredSession | undefined;
		try {
			const raw = await this.secrets.get(sessionSecret);
			session = raw ? JSON.parse(raw) as StoredSession : undefined;
		} catch {
			session = undefined;
		}
		if (stored !== this.apiKey || session?.token !== this.session?.token) {
			this.apiKey = stored;
			this.session = session;
			this.changed.fire();
		}
	}

	get url(): string {
		return vscode.workspace.getConfiguration('nexora').get<string>('serverUrl', 'http://127.0.0.1:8679').replace(/\/+$/, '');
	}

	/** The account signed in to the current server, if any. */
	get account(): StoredSession | undefined {
		return this.session && this.session.url === this.url ? this.session : undefined;
	}

	get key(): string {
		return this.apiKey;
	}

	/** The bearer token to send: the signed-in account's, else the API key. */
	get token(): { token: string; tokenKind?: 'account' | 'apiKey' } {
		const account = this.account;
		return account ? { token: account.token, tokenKind: 'account' } : this.apiKey ? { token: this.apiKey, tokenKind: 'apiKey' } : { token: '' };
	}

	async saveUrl(url: string): Promise<void> {
		await vscode.workspace.getConfiguration('nexora').update('serverUrl', url.replace(/\/+$/, ''), vscode.ConfigurationTarget.Global);
	}

	async saveApiKey(key: string): Promise<void> {
		if (key) {
			await this.secrets.store(apiKeySecret, key);
		} else {
			await this.secrets.delete(apiKeySecret);
		}
		await this.load();
	}

	async saveSession(session: StoredSession | undefined): Promise<void> {
		if (session) {
			await this.secrets.store(sessionSecret, JSON.stringify(session));
		} else {
			await this.secrets.delete(sessionSecret);
		}
		await this.load();
	}
}

/** Asks for a server address, checks it, and validates the http/https choice. Returns the address, or undefined. */
export async function askServerAddress(credentials: Credentials, title: string): Promise<string | undefined> {
	const url = await vscode.window.showInputBox({
		title,
		prompt: 'Address of the Nexora server, from your administrator',
		value: credentials.url,
		placeHolder: 'https://nexora.example.com',
		ignoreFocusOut: true,
		validateInput: value => {
			try {
				const parsed = new URL(value.trim());
				return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? undefined : 'Use an http:// or https:// address.';
			} catch {
				return 'Enter a full address, e.g. https://nexora.example.com';
			}
		},
	});
	if (url === undefined) {
		return undefined;
	}
	const address = url.trim().replace(/\/+$/, '');
	const host = new URL(address).hostname;
	const local = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
	if (!local && address.startsWith('http:')) {
		const answer = await vscode.window.showWarningMessage(
			'This address uses http://, so your sign-in and the code Nexora sends to the model travel unencrypted. Ask your administrator for an https:// address if one exists.',
			{ modal: true },
			'Connect Anyway',
		);
		if (answer !== 'Connect Anyway') {
			return undefined;
		}
	}
	return address;
}

/** Asks for the server address and how to sign in to it: an account (browser sign-in) or an API key. */
export async function connectToServer(credentials: Credentials, client: NexoraClient, signIn: () => Promise<unknown>, onSaved: () => Promise<unknown>): Promise<void> {
	const address = await askServerAddress(credentials, 'Connect to Nexora Server (1/2)');
	if (address === undefined) {
		return;
	}
	type Choice = vscode.QuickPickItem & { id: 'signIn' | 'apiKey' | 'none' };
	const items: Choice[] = [
		{ id: 'signIn', label: '$(account) Sign in with your Nexora account', description: 'Recommended', detail: 'Opens your browser to sign in or create an account.' },
		{ id: 'apiKey', label: '$(key) Use an API key', detail: 'A key your administrator gave you.' },
		{ id: 'none', label: '$(circle-slash) No sign-in', detail: 'For a server that lets anyone use the model, e.g. one on this PC with NEXORA_AUTH=off.' },
	];
	const choice = await vscode.window.showQuickPick(items, { title: 'Connect to Nexora Server (2/2)', placeHolder: 'How do you sign in to this server?', ignoreFocusOut: true });
	if (!choice) {
		return;
	}
	await credentials.saveUrl(address);
	if (choice.id === 'signIn') {
		await onSaved();
		await signIn();
		return;
	}
	if (choice.id === 'apiKey') {
		const key = await vscode.window.showInputBox({
			title: 'API key',
			prompt: 'API key from your administrator.',
			value: credentials.key,
			password: true,
			ignoreFocusOut: true,
		});
		if (key === undefined) {
			return;
		}
		await credentials.saveApiKey(key.trim());
	} else {
		await credentials.saveApiKey('');
	}
	if (credentials.account) {
		await credentials.saveSession(undefined);
	}
	await onSaved();
	const health = await client.health();
	if (health.ok) {
		void vscode.window.showInformationMessage(`Connected to the Nexora server at ${address}. Model: ${health.model ?? 'loading'}.`);
	} else if (health.engine === 'unauthorized') {
		void vscode.window.showErrorMessage(choice.id === 'apiKey' ? 'The Nexora server did not accept that API key.' : 'This Nexora server needs you to sign in.', 'Sign In').then(answer => {
			if (answer) {
				void signIn();
			}
		});
	} else if (health.engine === 'unreachable') {
		void vscode.window.showErrorMessage(`Cannot reach an Nexora server at ${address}. Check the address, and that you are on the right network or VPN.`, 'Try Again').then(answer => {
			if (answer) {
				void connectToServer(credentials, client, signIn, onSaved);
			}
		});
	} else {
		void vscode.window.showWarningMessage(`Connected to ${address}, but the model engine is ${health.engine}. Ask your administrator to check the AI server.`);
	}
}
