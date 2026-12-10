/**
 * Keeps the extension up to date with the one the Nexora server offers. When the dev team puts a newer nexora.vsix on
 * the server, every open VS Code window asks to update, also while Nexora is working in a conversation: the update
 * downloads and installs beside the running work, and only the reload that starts the new version stops it. Then the
 * conversation is saved as interrupted and offered for continuing, as after any restart.
 */

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { isNewer } from './version.ts';

const checkEvery = 30 * 60_000;
const firstCheckAfter = 10_000;
/** On a window coming to the front, check again when the last check is older than this. */
const recheckOnFocusAfter = 10 * 60_000;
const snoozeFor = 4 * 3600_000;
const snoozeKey = 'nexora.update.snoozed';
/** Written to the extension's global storage, which every window shares, when a window installs an update. */
const installedFile = 'installed-update.json';
export const autoCheckSetting = 'nexora.updates.autoCheck';
export const autoInstallSetting = 'nexora.updates.autoInstall';

/** What the server's GET /api/extension says about the extension it offers. */
interface OfferedExtension {
	readonly url: string;
	readonly version: string | null;
	readonly id: string | null;
}

interface Snooze {
	readonly version: string;
	readonly until: number;
}

interface InstalledMarker {
	readonly version: string;
	readonly at: number;
}

export class Updater implements vscode.Disposable {
	private readonly context: vscode.ExtensionContext;
	private readonly serverUrl: () => string;
	private readonly busyCount: () => number;
	private readonly disposables: vscode.Disposable[] = [];
	private readonly activatedAt = Date.now();
	private timer: ReturnType<typeof setInterval> | undefined;
	private firstTimer: ReturnType<typeof setTimeout> | undefined;
	private waitTimer: ReturnType<typeof setInterval> | undefined;
	private lastCheck = 0;
	/** A dialog is open or an update is under way: checks wait for it. */
	private busyUpdating = false;

	/**
	 * @param serverUrl the Nexora server's address.
	 * @param busyCount how many conversations Nexora is working in right now.
	 */
	constructor(context: vscode.ExtensionContext, serverUrl: () => string, busyCount: () => number) {
		this.context = context;
		this.serverUrl = serverUrl;
		this.busyCount = busyCount;
		this.disposables.push(
			vscode.window.onDidChangeWindowState(state => {
				if (state.focused && Date.now() - this.lastCheck > recheckOnFocusAfter) {
					void this.check(false);
				}
			}),
		);
	}

	/** Checks now and then every half hour. Not when the extension runs from source, for development or tests. */
	start(): void {
		if (this.context.extensionMode !== vscode.ExtensionMode.Production) {
			return;
		}
		this.firstTimer = setTimeout(() => void this.check(false), firstCheckAfter);
		this.timer = setInterval(() => void this.check(false), checkEvery);
	}

	dispose(): void {
		clearTimeout(this.firstTimer);
		clearInterval(this.timer);
		clearInterval(this.waitTimer);
		this.disposables.forEach(d => d.dispose());
	}

	private get currentVersion(): string {
		return String(this.context.extension.packageJSON.version ?? '0.0.0');
	}

	/** Asks the server for its version and offers it when it is newer. `manual`: the user asked, so say what happened. */
	async check(manual: boolean): Promise<void> {
		if (!manual && (!vscode.workspace.getConfiguration().get<boolean>(autoCheckSetting, true) || this.context.extensionMode !== vscode.ExtensionMode.Production)) {
			return;
		}
		if (this.busyUpdating) {
			if (manual) {
				void vscode.window.showInformationMessage('A Nexora update is already under way.');
			}
			return;
		}
		this.lastCheck = Date.now();
		let offered: OfferedExtension | null;
		try {
			offered = await this.fetchOffered();
		} catch (err) {
			if (manual) {
				void vscode.window.showWarningMessage(`Could not check for Nexora updates: ${(err as Error).message}`);
			}
			return;
		}
		const latest = offered?.version;
		if (!offered || !latest || (offered.id && offered.id !== this.context.extension.id.toLowerCase())) {
			if (manual) {
				void vscode.window.showInformationMessage(`The Nexora server does not offer the extension for download. You have version ${this.currentVersion}.`);
			}
			return;
		}
		if (!isNewer(latest, this.currentVersion)) {
			if (manual) {
				void vscode.window.showInformationMessage(`Nexora is up to date (version ${this.currentVersion}).`);
			}
			return;
		}
		const snooze = this.context.globalState.get<Snooze>(snoozeKey);
		if (!manual && snooze?.version === latest && snooze.until > Date.now()) {
			return;
		}
		this.busyUpdating = true;
		try {
			// Another window may have installed it already: then this one only needs a reload.
			const installed = await this.readInstalled();
			if (installed && !isNewer(latest, installed.version)) {
				await this.offerReload(installed.version, latest, true);
			} else {
				await this.offerUpdate(offered, latest);
			}
		} finally {
			this.busyUpdating = false;
		}
	}

	private async fetchOffered(): Promise<OfferedExtension | null> {
		const base = this.serverUrl().replace(/\/+$/, '');
		let response: Response;
		try {
			response = await fetch(`${base}/api/extension`, { signal: AbortSignal.timeout(10_000) });
		} catch {
			throw new Error(`cannot reach the Nexora server at ${base}`);
		}
		if (response.status === 404) {
			// A server from before updates were offered.
			return null;
		}
		if (!response.ok) {
			throw new Error(`the server answered HTTP ${response.status}`);
		}
		const body = await response.json() as { extension?: OfferedExtension | null };
		return body.extension ?? null;
	}

	private async offerUpdate(offered: OfferedExtension, latest: string): Promise<void> {
		// Automatic updates (the default): install without asking; only the reload that starts it is a question.
		if (vscode.workspace.getConfiguration().get<boolean>(autoInstallSetting, true)) {
			if (await this.install(offered, latest)) {
				await this.offerReload(latest, latest, false);
			}
			return;
		}
		const busy = this.busyCount();
		const working = busy > 0
			? `Nexora is working in ${plural(busy, 'conversation')} right now. It keeps working while the update downloads and installs; you choose when to reload.`
			: 'It downloads and installs in the background; then a reload of the window starts it.';
		const choice = await vscode.window.showInformationMessage(
			`A new version of Nexora is available: ${latest}`,
			{ modal: true, detail: `You have version ${this.currentVersion}. ${working}` },
			'Update Now',
			'Later',
		);
		if (choice !== 'Update Now') {
			await this.snooze(latest);
			return;
		}
		if (await this.install(offered, latest)) {
			await this.offerReload(latest, latest, false);
		}
	}

	/** Downloads the .vsix and installs it. True when it was installed. */
	private async install(offered: OfferedExtension, version: string): Promise<boolean> {
		const base = this.serverUrl().replace(/\/+$/, '');
		const url = /^https?:\/\//i.test(offered.url) ? offered.url : `${base}${offered.url.startsWith('/') ? '' : '/'}${offered.url}`;
		// A file: path. VS Code installs a .vsix only from one: globalStorageUri can be vscode-userdata:, which it
		// refuses with "No Servers".
		const folder = vscode.Uri.file(tmpdir());
		const file = vscode.Uri.file(join(tmpdir(), `nexora-${version}-${Date.now()}.vsix`));
		try {
			await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Updating Nexora to ${version}`, cancellable: true }, async (progress, token) => {
				progress.report({ message: 'Downloading…' });
				const controller = new AbortController();
				const cancel = token.onCancellationRequested(() => controller.abort());
				let data: Uint8Array;
				try {
					const response = await fetch(url, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10 * 60_000)]) });
					if (!response.ok) {
						throw new Error(`the download failed (HTTP ${response.status})`);
					}
					data = new Uint8Array(await response.arrayBuffer());
				} catch (err) {
					throw token.isCancellationRequested ? new vscode.CancellationError() : err;
				} finally {
					cancel.dispose();
				}
				// A .vsix is a zip file: it starts with "PK".
				if (data.length < 4 || data[0] !== 0x50 || data[1] !== 0x4b) {
					throw new Error('the server sent something that is not an extension package');
				}
				await vscode.workspace.fs.createDirectory(folder);
				await vscode.workspace.fs.writeFile(file, data);
				progress.report({ message: 'Installing…' });
				await vscode.commands.executeCommand('workbench.extensions.installExtension', file);
			});
		} catch (err) {
			if (err instanceof vscode.CancellationError) {
				return false;
			}
			const choice = await vscode.window.showErrorMessage(`Could not update Nexora: ${describeError(err)}`, 'Try Again');
			return choice === 'Try Again' ? this.install(offered, version) : false;
		} finally {
			void vscode.workspace.fs.delete(file).then(undefined, () => undefined);
		}
		await this.writeInstalled({ version, at: Date.now() });
		return true;
	}

	/**
	 * Offers the reload that starts the installed version. When Nexora is working, offers to wait for it to finish.
	 * `fromOtherWindow`: another window installed it; `Later` then snoozes like the update dialog.
	 */
	private async offerReload(installed: string, latest: string, fromOtherWindow: boolean): Promise<void> {
		const busy = this.busyCount();
		const how = fromOtherWindow ? `Nexora ${installed} was installed from another window.` : `Nexora ${installed} is installed.`;
		const detail = busy > 0
			? `Nexora is still working in ${plural(busy, 'conversation')}. Reloading now stops it: the conversation is saved and you can continue it after the reload. Or let this window reload by itself when Nexora finishes.`
			: 'Open chats come back after the reload.';
		const actions = busy > 0 ? ['Reload When Nexora Finishes', 'Reload Now'] : ['Reload Now', 'Later'];
		const choice = await vscode.window.showInformationMessage(`${how} Reload the window to start using it.`, { modal: true, detail }, ...actions);
		if (choice === 'Reload Now') {
			await vscode.commands.executeCommand('workbench.action.reloadWindow');
		} else if (choice === 'Reload When Nexora Finishes') {
			this.reloadWhenIdle(installed);
		} else {
			await this.snooze(latest);
		}
	}

	private reloadWhenIdle(version: string): void {
		clearInterval(this.waitTimer);
		void vscode.window.setStatusBarMessage(`$(sync) Nexora reloads to start version ${version} when it finishes`, 10_000);
		this.waitTimer = setInterval(() => {
			if (this.busyCount() === 0) {
				clearInterval(this.waitTimer);
				void vscode.commands.executeCommand('workbench.action.reloadWindow');
			}
		}, 2000);
	}

	private snooze(version: string): Thenable<void> {
		return this.context.globalState.update(snoozeKey, { version, until: Date.now() + snoozeFor } satisfies Snooze);
	}

	/**
	 * The version a window installed and this one has not started yet. A marker older than this window's start is
	 * stale: the window started after the install, so it runs what was installed.
	 */
	private async readInstalled(): Promise<InstalledMarker | undefined> {
		try {
			const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(this.context.globalStorageUri, installedFile));
			const marker = JSON.parse(new TextDecoder().decode(bytes)) as InstalledMarker;
			return typeof marker.version === 'string' && marker.at > this.activatedAt ? marker : undefined;
		} catch {
			return undefined;
		}
	}

	private async writeInstalled(marker: InstalledMarker): Promise<void> {
		try {
			await vscode.workspace.fs.createDirectory(this.context.globalStorageUri);
			await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(this.context.globalStorageUri, installedFile), new TextEncoder().encode(JSON.stringify(marker)));
		} catch {
			// Only other windows' prompts depend on it.
		}
	}
}

/** What went wrong, also when VS Code rejects with a string or a plain object rather than an Error. */
export function describeError(err: unknown): string {
	if (err instanceof Error && err.message) {
		return err.message;
	}
	if (typeof err === 'string' && err) {
		return err;
	}
	const message = (err as { message?: unknown } | null)?.message;
	if (typeof message === 'string' && message) {
		return message;
	}
	try {
		const json = JSON.stringify(err);
		if (json && json !== '{}') {
			return json;
		}
	} catch {
		// Not serializable: the fallback below.
	}
	return 'unknown error';
}

function plural(n: number, word: string): string {
	return `${n} ${word}${n === 1 ? '' : 's'}`;
}
