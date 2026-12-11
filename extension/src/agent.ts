/** The agent loop: sends the conversation to the model, runs the tools it asks for, repeats. */

import type * as vscode from 'vscode';
import type { NexoraClient, ServerModel } from './client.ts';
import { cleanSummary, compactedHistory, compactionRequest, shouldAutoCompact, splitForCompaction } from './compact.ts';
import { compactDiff } from './edits.ts';
import { estimateTokens, fitToBudget, type ChatMessage } from './history.ts';
import type { MemoryStore } from './memory.ts';
import type { ApprovalDecision, EditorContext, Mode, ThinkingLevel, TodoItem, ToolView, ToWebview, TranscriptItem } from './protocol.ts';
import { systemPrompt } from './prompt.ts';
import { ToolCallAccumulator } from './sse.ts';
import { continuationReminder, unfinished } from './todos.ts';
import { commandKey, commandRisk, editRisk, isCompound } from './safety.ts';
import { describeCall, isReadOnlyTool, runTool, toolDefinitions, type ApprovalRequest } from './tools.ts';

export interface AgentSettings {
	readonly model: string;
	readonly temperature: number;
	readonly maxSteps: number;
	readonly commandTimeoutMs: number;
	readonly autoApproveCommands: boolean;
	/** How long the model thinks before each reply. */
	readonly thinking?: ThinkingLevel;
	/** Summarize the conversation when it nears the context window, instead of only cutting old messages. */
	readonly autoCompact?: boolean;
}

export interface AgentHost {
	readonly root: vscode.Uri;
	readonly workspaceName: string;
	settings(): AgentSettings;
	mode(): Mode;
	/** Persistent memory for the workspace, read into every request; undefined when memory is off. */
	memory?(): MemoryStore | undefined;
	post(message: ToWebview): void;
	/** Shows the approval prompt and resolves with the user's answer. */
	askApproval(tool: ToolView, request: ApprovalRequest): Promise<ApprovalDecision>;
	/** Called after each model request with what it used. */
	recordUsage?(usage: RequestUsage): void;
	/**
	 * Takes the messages the user queued while the agent was working, combined into one, or undefined
	 * when there are none. Asked between steps, so the model sees them at its next request.
	 */
	takeQueued?(): UserMessage | undefined;
	/** Saves the conversation as it stands. Called after every model reply and tool result. */
	checkpoint?(): void;
}

/** A message from the user, with the context block that goes in front of it for the model. */
export interface UserMessage {
	readonly text: string;
	readonly contextBlock?: string;
	readonly context?: EditorContext;
}

export interface RequestUsage {
	readonly promptTokens: number;
	readonly outputTokens: number;
	readonly contextSize: number;
	readonly tokensPerSecond?: number;
}

/** How many times one message may be sent back to work when the model stops with tasks still open. */
const maxContinuations = 3;

let nextId = 1;
const newId = (prefix: string) => `${prefix}${Date.now().toString(36)}${(nextId++).toString(36)}`;

export class Agent {
	/** Conversation sent to the model, without the system prompt. */
	messages: ChatMessage[] = [];
	/** What the chat shows, for saving and replaying the conversation. */
	transcript: TranscriptItem[] = [];
	/** The last model request: how full the context window was. */
	lastUsage: RequestUsage | undefined;
	/** The agent's task list, kept across messages until the model replaces it. */
	todos: TodoItem[] = [];

	private controller: AbortController | undefined;
	private modelCache: { at: number; models: ServerModel[] } | undefined;
	private readonly client: NexoraClient;
	private readonly host: AgentHost;
	/** "Yes, don't ask again" choices for this chat. */
	private allowAllEdits = false;
	private readonly allowedCommands = new Set<string>();
	/** Length of `messages` right after the last compaction, so one oversized message cannot cause a compaction loop. */
	private messagesAtCompact = 0;
	/**
	 * Real prompt tokens per estimated token, learned from the token counts the server reports. The estimate
	 * (characters / 3) runs high for most tokenizers; without this, auto-compact fires long before the window is full.
	 */
	private tokenRatio = 1;

	constructor(client: NexoraClient, host: AgentHost) {
		this.client = client;
		this.host = host;
	}

	get busy(): boolean {
		return !!this.controller;
	}

	stop(): void {
		this.controller?.abort();
	}

	async models(force = false): Promise<ServerModel[]> {
		if (!force && this.modelCache && Date.now() - this.modelCache.at < 60_000) {
			return this.modelCache.models;
		}
		const models = await this.client.models();
		this.modelCache = { at: Date.now(), models };
		return models;
	}

	async run(userText: string, contextBlock: string | undefined, context?: EditorContext): Promise<void> {
		if (this.controller) {
			return;
		}
		const controller = new AbortController();
		this.controller = controller;
		this.addUserMessage({ text: userText, contextBlock, context });
		this.host.post({ type: 'busy', busy: true });

		try {
			await this.loop(controller.signal);
		} catch (err) {
			if (controller.signal.aborted) {
				this.notice('Interrupted. What should Arrow do instead?');
			} else {
				this.notice((err as Error).message ?? String(err), true);
			}
		} finally {
			this.controller = undefined;
			this.host.post({ type: 'busy', busy: false });
		}
	}

	private addUserMessage(message: UserMessage): void {
		const time = Date.now();
		this.transcript.push({ kind: 'user', text: message.text, context: message.context, time });
		this.host.post({ type: 'userMessage', text: message.text, context: message.context, time });
		this.messages.push({ role: 'user', content: message.contextBlock ? `${message.contextBlock}\n\n${message.text}` : message.text });
	}

	/** Adds what the user queued during the turn to the conversation. True when there was something. */
	private deliverQueued(): boolean {
		const queued = this.host.takeQueued?.();
		if (!queued) {
			return false;
		}
		this.addUserMessage(queued);
		return true;
	}

	private async resolveModel(): Promise<ServerModel> {
		const settings = this.host.settings();
		const models = await this.models();
		const model = models.find(m => m.id === settings.model) ?? models.find(m => m.isDefault) ?? models[0];
		if (!model) {
			throw new Error('The Arrow server has no models.');
		}
		return model;
	}

	/** The /compact command: summarizes the conversation now, optionally focusing on what `focus` names. */
	async compact(focus?: string): Promise<void> {
		if (this.controller) {
			return;
		}
		const controller = new AbortController();
		this.controller = controller;
		this.host.post({ type: 'busy', busy: true });
		try {
			await this.compactHistory(await this.resolveModel(), controller.signal, false, focus);
		} catch (err) {
			this.notice(controller.signal.aborted ? 'Compaction interrupted; the conversation is unchanged.' : (err as Error).message ?? String(err), !controller.signal.aborted);
		} finally {
			this.controller = undefined;
			this.host.post({ type: 'busy', busy: false });
		}
	}

	/**
	 * Asks the model to summarize the conversation and replaces the history with the summary. In auto mode a
	 * user message waiting to be answered is kept verbatim after it. False when nothing was compacted.
	 */
	private async compactHistory(model: ServerModel, signal: AbortSignal, auto: boolean, focus?: string): Promise<boolean> {
		const { older, kept } = auto ? splitForCompaction(this.messages) : { older: this.messages, kept: [] };
		if (older.length < 2) {
			if (!auto) {
				this.host.post({ type: 'notice', text: 'Nothing to compact yet.' });
			}
			return false;
		}
		const before = Math.round(estimateTokens(this.messages) * this.tokenRatio);
		const view: ToolView = { id: newId('c'), name: 'compact', verb: auto ? 'Auto-compact' : 'Compact', target: 'conversation history', status: 'running' };
		this.host.post({ type: 'tool', tool: view });

		const maxTokens = Math.min(model.maxOutputTokens, 8192, Math.floor(model.contextSize / 4));
		const request = compactionRequest(older, model.contextSize - maxTokens - 256, focus);
		let reply = '';
		let usage: { promptTokens: number; outputTokens: number } | undefined;
		try {
			for await (const delta of this.client.chat({ model: model.id, messages: request, temperature: 0.2, maxTokens }, signal)) {
				reply += delta.content ?? '';
				if (delta.promptTokens !== undefined && delta.outputTokens !== undefined) {
					usage = { promptTokens: delta.promptTokens, outputTokens: delta.outputTokens };
				}
			}
		} catch (err) {
			this.finishTool(view, 'error', signal.aborted ? 'Interrupted.' : `Could not compact the conversation: ${(err as Error).message ?? err}`);
			if (signal.aborted) {
				throw err;
			}
			return false;
		}
		const summary = cleanSummary(reply);
		if (!summary) {
			this.finishTool(view, 'error', 'The model returned an empty summary; the conversation is unchanged.');
			return false;
		}

		this.messages = compactedHistory(summary, kept, auto && kept.length === 0);
		this.messagesAtCompact = this.messages.length;
		const after = Math.round(estimateTokens(this.messages) * this.tokenRatio);
		this.lastUsage = { promptTokens: after, outputTokens: 0, contextSize: model.contextSize };
		if (usage) {
			// The summary request counts toward the user's usage; the context bar shows the estimate set above.
			this.host.recordUsage?.({ ...usage, contextSize: model.contextSize });
		}
		this.finishTool(view, 'done', summary, `~${formatTokens(before)} → ~${formatTokens(after)} tokens. Expand to see the summary.`);
		this.host.checkpoint?.();
		return true;
	}

	private async loop(signal: AbortSignal): Promise<void> {
		const settings = this.host.settings();
		const model = await this.resolveModel();
		// Room always left for the reply. The request may ask for more (up to a third of the window) when the
		// prompt leaves space, but holding a third back permanently made auto-compact fire at about half the window.
		const replyReserve = Math.min(model.maxOutputTokens, Math.max(1024, Math.floor(model.contextSize / 8)));
		const budget = model.contextSize - replyReserve - 256;
		/** Only tasks the model touched during this message keep it working; an old list must not hijack a new question. */
		let tasksTouched = false;
		let continuations = 0;
		// Read memory at the start of each message: another chat, or the user, may have changed it.
		const memory = this.host.memory?.();
		await memory?.refresh();

		for (let step = 0; step < settings.maxSteps; step++) {
			// Messages queued while tools ran reach the model with the tool results, at its next request.
			if (step > 0 && this.deliverQueued()) {
				// Something new from the user gets the full step budget, as if it had been sent on its own.
				step = 0;
				continuations = 0;
			}
			const mode = this.host.mode();
			const system: ChatMessage = {
				role: 'system',
				content: systemPrompt({
					workspaceName: this.host.workspaceName,
					workspacePath: this.host.root.fsPath,
					platform: process.platform,
					date: new Date().toISOString().slice(0, 10),
					mode,
					todos: this.todos,
					memory: memory && model.toolCalling ? memory.promptSection() : undefined,
				}),
			};
			const tools = model.toolCalling ? toolDefinitions(mode === 'plan', !!memory) : [];
			const toolTokens = Math.ceil(JSON.stringify(tools).length / 3);
			// The budget in estimated tokens, corrected by what the server has reported for this chat.
			const estimatedBudget = Math.floor(budget / this.tokenRatio);
			if (settings.autoCompact !== false
				&& shouldAutoCompact(estimateTokens([system, ...this.messages]) + toolTokens, estimatedBudget, this.messages.length - this.messagesAtCompact)) {
				// If it fails, fitToBudget below still shortens the history so the request fits.
				await this.compactHistory(model, signal, true);
			}
			const messages = fitToBudget([system, ...this.messages], estimatedBudget - toolTokens);
			const sentEstimate = estimateTokens(messages) + toolTokens;
			const room = model.contextSize - Math.ceil(sentEstimate * this.tokenRatio) - 256;
			const maxTokens = Math.max(replyReserve, Math.min(model.maxOutputTokens, Math.floor(model.contextSize / 3), room));

			const id = newId('a');
			let text = '';
			let reasoning = '';
			let started = false;
			let tokensPerSecond: number | undefined;
			let usage: { promptTokens: number; outputTokens: number } | undefined;
			const calls = new ToolCallAccumulator();

			try {
				for await (const delta of this.client.chat({ model: model.id, messages, tools, temperature: settings.temperature, maxTokens, reasoningEffort: settings.thinking }, signal)) {
					if (!started && (delta.content || delta.reasoning)) {
						started = true;
						this.host.post({ type: 'assistantStart', id });
					}
					if (delta.reasoning) {
						reasoning += delta.reasoning;
						this.host.post({ type: 'reasoningDelta', id, text: delta.reasoning });
					}
					if (delta.content) {
						text += delta.content;
						this.host.post({ type: 'assistantDelta', id, text: delta.content });
					}
					if (delta.toolCalls) {
						calls.add(delta.toolCalls);
					}
					tokensPerSecond = delta.tokensPerSecond ?? tokensPerSecond;
					if (delta.promptTokens !== undefined && delta.outputTokens !== undefined) {
						usage = { promptTokens: delta.promptTokens, outputTokens: delta.outputTokens };
					}
				}
			} finally {
				if (usage) {
					if (usage.promptTokens > 0 && sentEstimate > 0) {
						// Clamped: one odd report (cached prompt, unusual template) must not make the estimate reckless.
						this.tokenRatio = Math.min(1.5, Math.max(0.6, usage.promptTokens / sentEstimate));
					}
					this.lastUsage = { ...usage, contextSize: model.contextSize, tokensPerSecond };
					this.host.recordUsage?.(this.lastUsage);
				}
				// Keep what was said, even when interrupted.
				if (started) {
					this.host.post({ type: 'assistantEnd', id, tokensPerSecond });
					if (text.trim() || reasoning.trim()) {
						this.transcript.push({ kind: 'assistant', text, reasoning: reasoning || undefined });
					}
				}
			}

			const toolCalls = calls.result();
			this.messages.push({
				role: 'assistant',
				content: text || null,
				...(toolCalls.length ? { tool_calls: toolCalls.map(c => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: c.arguments || '{}' } })) } : {}),
			});
			this.host.checkpoint?.();
			if (toolCalls.length === 0) {
				if (this.deliverQueued()) {
					// Answer what the user queued in this same turn instead of ending it.
					step = -1;
					continuations = 0;
					continue;
				}
				const open = unfinished(this.todos);
				if (mode === 'plan' || !tasksTouched || open.length === 0 || continuations >= maxContinuations) {
					return;
				}
				// The model stopped with work left on its list: send it back to work instead of ending the turn.
				continuations++;
				this.messages.push({ role: 'user', content: continuationReminder(this.todos) });
				continue;
			}

			for (const call of toolCalls) {
				if (call.name === 'todo_write') {
					tasksTouched = true;
				}
				const outcome = await this.runCall(call.id, call.name, call.arguments, signal);
				this.host.checkpoint?.();
				if (outcome === 'stop') {
					// Answer the remaining calls so the history stays well-formed, then wait for the user.
					for (const rest of toolCalls.slice(toolCalls.indexOf(call) + 1)) {
						this.messages.push({ role: 'tool', tool_call_id: rest.id, content: 'Skipped: the user stopped the turn.' });
					}
					return;
				}
			}
		}
		this.notice(`Stopped after ${settings.maxSteps} steps. Send a message to continue.`);
	}

	private async runCall(callId: string, name: string, rawArgs: string, signal: AbortSignal): Promise<'continue' | 'stop'> {
		let args: unknown;
		let parseError: string | undefined;
		try {
			args = JSON.parse(rawArgs || '{}');
		} catch {
			parseError = `Error: the arguments are not valid JSON: ${rawArgs.slice(0, 200)}`;
		}
		const { verb, target, file } = describeCall(name, args);
		let view: ToolView = { id: callId, name, verb, target, file, status: 'running' };
		this.host.post({ type: 'tool', tool: view });

		if (this.host.mode() === 'plan' && !isReadOnlyTool(name)) {
			parseError = 'Error: plan mode is on, so this tool is not available. Present your plan instead.';
		}
		if (parseError) {
			this.finishTool(view, 'error', parseError, 'Failed');
			this.messages.push({ role: 'tool', tool_call_id: callId, content: parseError });
			return 'continue';
		}

		let denied = false;
		const settings = this.host.settings();
		const result = await runTool(name, args, {
			root: this.host.root,
			signal,
			commandTimeoutMs: settings.commandTimeoutMs,
			memory: this.host.memory?.(),
			approve: async request => {
				if (request.kind === 'edit') {
					view = { ...view, diff: compactDiff(request.original ?? '', request.proposed ?? '') };
				}
				const risk = this.riskOf(request);
				if (!risk && this.isPreApproved(request)) {
					return true;
				}
				const decision = await this.host.askApproval(view, risk && this.host.mode() === 'full' ? { ...request, risk } : request);
				if (decision === 'always') {
					if (request.kind === 'edit') {
						this.allowAllEdits = true;
					} else if (request.command) {
						this.allowedCommands.add(commandKey(request.command));
					}
				}
				denied = decision === 'deny';
				this.host.post({ type: 'tool', tool: { ...view, status: denied ? 'denied' : 'running' } });
				return !denied;
			},
		});
		if (signal.aborted) {
			throw new DOMException('Aborted', 'AbortError');
		}

		if (result.todos) {
			this.todos = result.todos;
			view = { ...view, todos: result.todos };
		}
		this.finishTool(view, denied ? 'denied' : result.isError ? 'error' : 'done', result.output, result.preview);
		this.messages.push({ role: 'tool', tool_call_id: callId, content: result.output });
		return denied ? 'stop' : 'continue';
	}

	private isPreApproved(request: ApprovalRequest): boolean {
		const mode = this.host.mode();
		if (request.kind === 'edit') {
			return this.allowAllEdits || mode === 'auto' || mode === 'full';
		}
		return mode === 'full' || this.host.settings().autoApproveCommands || (!!request.command && this.allowedCommands.has(commandKey(request.command)));
	}

	/**
	 * Why an action must still be asked about although it would otherwise be approved, or undefined.
	 * In auto mode that is any risky action. Elsewhere it is only a chained command with a risky part,
	 * which a "don't ask again" for its first command must not let through.
	 */
	private riskOf(request: ApprovalRequest): string | undefined {
		const mode = this.host.mode();
		if (request.kind === 'edit') {
			return mode === 'full' && !this.allowAllEdits ? editRisk(request.file ?? '')?.reason : undefined;
		}
		const command = request.command ?? '';
		if (this.host.settings().autoApproveCommands) {
			return undefined;
		}
		if (this.allowedCommands.has(commandKey(command)) && !isCompound(command)) {
			return undefined;
		}
		return mode === 'full' || isCompound(command) ? commandRisk(command)?.reason : undefined;
	}

	private finishTool(view: ToolView, status: ToolView['status'], output: string, summary?: string): void {
		const done: ToolView = { ...view, status, output, summary: firstLine(summary ?? output) };
		this.host.post({ type: 'tool', tool: done });
		this.transcript.push({ kind: 'tool', tool: done });
	}

	private notice(text: string, isError = false): void {
		this.host.post({ type: 'notice', text, isError });
		this.transcript.push({ kind: 'notice', text, isError });
	}
}


function formatTokens(n: number): string {
	return n >= 1000 ? `${+(n / 1000).toFixed(1)}k` : String(n);
}

function firstLine(text: string): string {
	const line = text.split('\n').find(l => l.trim()) ?? '';
	return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}
