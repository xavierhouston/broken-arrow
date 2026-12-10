/** The "Set GPU Expert Offload" command: turns MoE expert offload on the AI server on or off. */

import * as vscode from 'vscode';
import type { NexoraClient, ServerModel } from './client.ts';

const reloadTimeoutMs = 15 * 60_000;
const pollMs = 3000;

interface ModeItem extends vscode.QuickPickItem {
	readonly enabled: boolean;
}

export async function setExpertOffload(client: NexoraClient, refresh: () => Promise<unknown>): Promise<void> {
	let models: ServerModel[];
	try {
		models = await client.models();
	} catch (err) {
		void vscode.window.showErrorMessage(`Nexora: could not list the server's models. ${(err as Error).message}`);
		return;
	}
	const model = await pickModel(models);
	if (!model) {
		return;
	}

	const current = model.expertOffload;
	const mark = (enabled: boolean) => current === enabled ? '$(check) current' : '';
	const items: ModeItem[] = [
		{
			label: 'On',
			enabled: true,
			description: mark(true),
			detail: 'Keep the expert weights in RAM and put every other layer on the GPU. Best for large mixture-of-experts models on a small GPU.',
		},
		{
			label: 'Off',
			enabled: false,
			description: mark(false),
			detail: 'Let llama.cpp split whole layers between the GPU and RAM itself. Best for models that fit on the GPU, or models that are not mixture-of-experts.',
		},
	];
	const choice = await vscode.window.showQuickPick(items, {
		title: `GPU expert offload for ${model.id}`,
		placeHolder: model.loaded ? 'Changing it reloads the model, which can take a few minutes.' : 'It takes effect the next time the model loads.',
	});
	if (!choice || choice.enabled === current) {
		return;
	}

	let state;
	try {
		state = await client.setExpertOffload(model.id, choice.enabled);
	} catch (err) {
		void vscode.window.showErrorMessage(`Nexora: could not change expert offload. ${(err as Error).message}`);
		return;
	}
	const turned = `Expert offload is ${state.enabled ? 'on' : 'off'} for ${model.id}`;
	if (!state.reloading) {
		void vscode.window.showInformationMessage(`Nexora: ${turned}. It takes effect the next time the model loads.`);
		return;
	}

	const engine = await vscode.window.withProgress(
		{ location: vscode.ProgressLocation.Notification, title: `Nexora: ${turned}. Reloading the model…` },
		() => waitForEngine(client));
	void refresh();
	if (engine === 'ready') {
		void vscode.window.showInformationMessage(`Nexora: ${turned}. The model is loaded again.`);
	} else {
		void vscode.window.showWarningMessage(`Nexora: ${turned}, but the model did not load again (${engine}). Run "Nexora: Show Server Status", or check the AI server's log in the admin console.`);
	}
}

/** The loaded model, the only model, or the one the user picks. */
async function pickModel(models: ServerModel[]): Promise<ServerModel | undefined> {
	if (models.length === 0) {
		void vscode.window.showWarningMessage('Nexora: the server has no models.');
		return undefined;
	}
	if (models.length === 1) {
		return models[0];
	}
	const sorted = [...models].sort((a, b) => Number(b.loaded) - Number(a.loaded) || Number(b.isDefault) - Number(a.isDefault));
	const picked = await vscode.window.showQuickPick(
		sorted.map(m => ({
			label: m.id,
			description: [m.loaded ? 'loaded' : '', m.isDefault ? 'default' : '', m.expertOffload ? 'expert offload on' : ''].filter(Boolean).join(' · '),
			model: m,
		})),
		{ title: 'GPU expert offload', placeHolder: 'Which model?' });
	return picked?.model;
}

/** Waits for the AI engine to leave the loading state; returns its final state. */
async function waitForEngine(client: NexoraClient): Promise<string> {
	const deadline = Date.now() + reloadTimeoutMs;
	let engine = 'loading';
	while (Date.now() < deadline) {
		await new Promise(resolve => setTimeout(resolve, pollMs));
		engine = (await client.health()).engine ?? 'unknown';
		if (engine !== 'loading' && engine !== 'idle') {
			return engine;
		}
	}
	return `still ${engine} after ${reloadTimeoutMs / 60_000} minutes`;
}
