/**
 * Sign in to an Arrow account through the browser, like signing in to Claude Code:
 *
 *   1. Arrow opens <server>/login with a PKCE challenge and a vscode:// address to come back to.
 *   2. The user signs in (or creates an account) in the browser and clicks Authorize.
 *   3. The browser opens vscode://nexora.nexora/auth?code=…; VS Code hands it to handleUri below.
 *      If that does not work, the page shows the code and the user pastes it ("Arrow: Enter Sign-In Code").
 *   4. Arrow trades the code and its PKCE verifier for a token, kept in secret storage.
 */

import { createHash, randomBytes } from 'node:crypto';
import * as os from 'node:os';
import * as vscode from 'vscode';
import { NexoraClient, type AccountInfo } from './client.ts';
import type { Credentials } from './connect.ts';

const signInTimeoutMs = 15 * 60_000;

interface Pending {
	readonly state: string;
	readonly verifier: string;
	readonly url: string;
	readonly resolve: (code: string) => void;
	readonly reject: (error: Error) => void;
}

export class SignIn implements vscode.UriHandler, vscode.Disposable {
	private pending: Pending | undefined;
	/** The state of the last sign-in the browser handed back, so a repeat of the same link is ignored. */
	private lastState: string | undefined;
	private readonly changed = new vscode.EventEmitter<void>();
	/** Fires when a sign-in starts or ends. */
	readonly onDidChange = this.changed.event;
	private readonly credentials: Credentials;
	private readonly extensionId: string;
	private readonly onSignedIn: () => Promise<unknown>;

	constructor(credentials: Credentials, extensionId: string, onSignedIn: () => Promise<unknown>) {
		this.credentials = credentials;
		this.extensionId = extensionId;
		this.onSignedIn = onSignedIn;
	}

	dispose(): void {
		this.cancel();
		this.changed.dispose();
	}

	get inProgress(): boolean {
		return !!this.pending;
	}

	/** The browser coming back: vscode://nexora.nexora/auth?code=…&state=… */
	handleUri(uri: vscode.Uri): void {
		if (uri.path !== '/auth') {
			return;
		}
		const query = new URLSearchParams(uri.query);
		const code = query.get('code');
		if (!this.pending) {
			if (query.get('state') === this.lastState) {
				return; // The browser opened the same link twice; the first one already signed in.
			}
			void vscode.window.showWarningMessage('Arrow got a sign-in from the browser, but no sign-in was waiting for it. Choose Sign In again.');
			return;
		}
		if (!code || query.get('state') !== this.pending.state) {
			void vscode.window.showErrorMessage('That sign-in did not come from the sign-in Arrow started. Choose Sign In again.');
			return;
		}
		this.lastState = this.pending.state;
		this.pending.resolve(code);
	}

	cancel(): void {
		this.pending?.reject(new vscode.CancellationError());
	}

	/** For when the browser cannot open VS Code: the user pastes the code the page shows. */
	async enterCode(): Promise<void> {
		if (!this.pending) {
			const answer = await vscode.window.showInformationMessage('Start signing in first: Arrow opens your browser, which then shows the code.', 'Sign In');
			if (answer) {
				await this.signIn();
			}
			return;
		}
		const pending = this.pending;
		const code = await vscode.window.showInputBox({
			title: 'Arrow sign-in code',
			prompt: 'Paste the code the browser shows after you click Authorize.',
			ignoreFocusOut: true,
			validateInput: value => value.trim().length < 20 ? 'Paste the whole code.' : undefined,
		});
		if (code?.trim() && this.pending === pending) {
			pending.resolve(code.trim());
		}
	}

	/** Signs in through the browser. Resolves true once signed in. */
	async signIn(): Promise<boolean> {
		this.cancel();
		const url = this.credentials.url;
		const verifier = randomBytes(32).toString('base64url');
		const challenge = createHash('sha256').update(verifier).digest('base64url');
		const state = randomBytes(16).toString('base64url');

		const callback = await vscode.env.asExternalUri(vscode.Uri.parse(`${vscode.env.uriScheme}://${this.extensionId}/auth`));
		const params = new URLSearchParams({
			client: 'vscode',
			redirect_uri: callback.toString(true),
			state,
			code_challenge: challenge,
			code_challenge_method: 'S256',
			label: `${vscode.env.appName} on ${os.hostname()}`,
		});
		const loginUrl = `${url}/login?${params}`;

		const code = new Promise<string>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('Sign-in timed out. Choose Sign In to try again.')), signInTimeoutMs);
			const finish = () => {
				clearTimeout(timer);
				if (this.pending?.state === state) {
					this.pending = undefined;
					this.changed.fire();
				}
			};
			this.pending = {
				state, verifier, url,
				resolve: value => { finish(); resolve(value); },
				reject: error => { finish(); reject(error); },
			};
		});
		this.changed.fire();

		// A string, not a Uri: Uri.parse would re-encode the nested redirect_uri. openExternal accepts both.
		const opened = await vscode.env.openExternal(loginUrl as unknown as vscode.Uri);
		if (!opened) {
			void vscode.window.showWarningMessage('Arrow could not open your browser. Copy the sign-in link and open it yourself.', 'Copy Link').then(answer => {
				if (answer) {
					void vscode.env.clipboard.writeText(loginUrl);
				}
			});
		}

		try {
			const received = await vscode.window.withProgress({
				location: vscode.ProgressLocation.Notification,
				title: 'Signing in to Arrow: finish in your browser…',
				cancellable: true,
			}, (_progress, token) => {
				token.onCancellationRequested(() => this.cancel());
				return code;
			});
			const { token, user } = await NexoraClient.exchangeCode(url, received, verifier);
			await this.credentials.saveSession({ url, token, email: user.email });
			await this.onSignedIn();
			void vscode.window.showInformationMessage(`Signed in to Arrow as ${user.email}.`);
			return true;
		} catch (err) {
			if (!(err instanceof vscode.CancellationError)) {
				void vscode.window.showErrorMessage(`Arrow sign-in failed: ${(err as Error).message}`, 'Try Again').then(answer => {
					if (answer) {
						void this.signIn();
					}
				});
			}
			return false;
		}
	}
}

/** Signs this editor out of its account, here and on the server. */
export async function signOut(credentials: Credentials, client: NexoraClient, onSignedOut: () => Promise<unknown>): Promise<void> {
	const account = credentials.account;
	if (!account) {
		void vscode.window.showInformationMessage('Arrow is not signed in to an account.');
		return;
	}
	await client.revokeToken();
	await credentials.saveSession(undefined);
	await onSignedOut();
	void vscode.window.showInformationMessage(`Signed out of Arrow (${account.email}).`);
}

/** Lets the user ask for another plan. An admin approves it in the admin console; nothing is paid here. */
export async function requestPlan(client: NexoraClient, account: AccountInfo | undefined, onChanged: () => Promise<unknown>): Promise<void> {
	if (!account) {
		void vscode.window.showInformationMessage('Sign in to Arrow to see the plans.', 'Sign In').then(answer => answer && vscode.commands.executeCommand('nexora.signIn'));
		return;
	}
	type Item = vscode.QuickPickItem & { planId?: string; cancel?: boolean };
	const limit = (n: number | null) => n === null ? 'no limit' : n === 0 ? 'no model use' : `${n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${+(n / 1e3).toFixed(1)}k` : n} tokens`;
	const items: Item[] = [];
	if (account.pendingRequest) {
		items.push(
			{ label: `$(clock) Waiting for an admin: ${account.pendingRequest.planName}`, kind: vscode.QuickPickItemKind.Separator },
			{ label: '$(close) Cancel my request', cancel: true },
		);
	}
	items.push({ label: 'Plans', kind: vscode.QuickPickItemKind.Separator });
	for (const plan of account.plans) {
		const current = plan.id === account.plan?.id;
		items.push({
			label: `${current ? '$(check) ' : ''}${plan.name}`,
			description: [current ? 'current plan' : '', plan.price].filter(Boolean).join(' · '),
			detail: `${limit(plan.fiveHourTokens)} per 5 hours · ${limit(plan.weeklyTokens)} per week${plan.description ? ` · ${plan.description}` : ''}`,
			planId: current && !account.planExpiresAt ? undefined : plan.id,
		});
	}
	const picked = await vscode.window.showQuickPick(items, {
		title: `Arrow plan: you are on ${account.plan?.name ?? 'no plan'}`,
		placeHolder: account.pendingRequest ? 'You can have one request at a time.' : 'Choose a plan to ask for. An administrator approves requests.',
	});
	if (!picked) {
		return;
	}
	try {
		if (picked.cancel) {
			await client.cancelPlanRequest();
			void vscode.window.showInformationMessage('Plan request cancelled.');
		} else if (picked.planId) {
			if (account.pendingRequest) {
				void vscode.window.showWarningMessage('Cancel your request first to ask for another plan.');
				return;
			}
			const note = await vscode.window.showInputBox({ title: `Ask for ${picked.label}`, prompt: 'Note for the admin (optional), e.g. what you need it for.', ignoreFocusOut: true });
			if (note === undefined) {
				return;
			}
			await client.requestPlan(picked.planId, note.trim());
			void vscode.window.showInformationMessage('Request sent. An administrator will review it; your plan changes when they approve it.');
		}
		await onChanged();
	} catch (err) {
		void vscode.window.showErrorMessage((err as Error).message);
	}
}
