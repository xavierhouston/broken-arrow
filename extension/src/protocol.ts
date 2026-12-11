/** Messages between the extension and the chat webview. Shared by both sides. */

import type { DiffLine } from './edits.ts';

export type { DiffLine };

export type ToolStatus = 'running' | 'awaiting-approval' | 'done' | 'error' | 'denied';

/**
 * How the agent asks for approval. ask: before each edit. auto: edits run, commands ask.
 * full: auto mode, where edits and commands run and only risky actions ask. plan: read-only tools.
 */
export type Mode = 'ask' | 'auto' | 'full' | 'plan';

/** How long the model thinks before it answers: the levels the model's chat template takes. */
export type ThinkingLevel = 'off' | 'low' | 'high' | 'xhigh';
export const thinkingLevels: readonly ThinkingLevel[] = ['off', 'low', 'high', 'xhigh'];
export const defaultThinkingLevel: ThinkingLevel = 'high';

/** allow: once. always: for the rest of this chat. deny: refuse and stop so the user can redirect. */
export type ApprovalDecision = 'allow' | 'always' | 'deny';

export type TodoStatus = 'pending' | 'in_progress' | 'completed';

/** One entry of the agent's task list. */
export interface TodoItem {
	readonly content: string;
	readonly status: TodoStatus;
}

export interface ModelOption {
	readonly id: string;
	readonly label: string;
	readonly isDefault: boolean;
}

export interface EditorContext {
	readonly path: string;
	readonly startLine?: number;
	readonly endLine?: number;
}

export interface ToolView {
	readonly id: string;
	readonly name: string;
	/** Short verb shown in bold, e.g. "Read", "Edit", "Run". */
	readonly verb: string;
	/** What it acts on, e.g. a path or a command line. */
	readonly target: string;
	readonly status: ToolStatus;
	/** One-line result summary, e.g. "120 lines" or "+3 lines". */
	readonly summary?: string;
	/** Full output, shown when the line is expanded. */
	readonly output?: string;
	/** Set while waiting for the user. */
	readonly approval?: {
		readonly kind: 'edit' | 'command';
		readonly question: string;
		/** Text of the "don't ask again" option. */
		readonly alwaysLabel: string;
		/** In auto mode: why this action still needs the user. */
		readonly reason?: string;
	};
	/** Workspace-relative file, opened when the target is clicked. */
	readonly file?: string;
	/** For edits: the changed lines, shown inline. */
	readonly diff?: readonly DiffLine[];
	/** For task list updates: the whole list, shown as a checklist. */
	readonly todos?: readonly TodoItem[];
}

export interface SessionSummary {
	readonly id: string;
	readonly title: string;
	readonly updated: number;
}

/** A finished item of a conversation, as stored for replay. */
export type TranscriptItem =
	| { kind: 'user'; text: string; context?: EditorContext; time?: number }
	| { kind: 'assistant'; text: string; reasoning?: string }
	| { kind: 'tool'; tool: ToolView }
	| { kind: 'notice'; text: string; isError?: boolean };

/** A message typed while Arrow was working, waiting to be delivered. */
export interface QueuedView {
	readonly id: string;
	readonly text: string;
}

/** Where a chat is shown: the side bar view, or an editor tab. */
export type ChatLocation = 'sidebar' | 'tab';

export type ToWebview =
	| { type: 'init'; models: ModelOption[]; model: string; mode: Mode; thinking: ThinkingLevel; location: ChatLocation }
	| { type: 'thinking'; thinking: ThinkingLevel }
	| { type: 'server'; ok: boolean; text: string }
	| { type: 'busy'; busy: boolean }
	| { type: 'transcript'; items: TranscriptItem[] }
	| { type: 'userMessage'; text: string; context?: EditorContext; time?: number }
	| { type: 'assistantStart'; id: string }
	| { type: 'assistantDelta'; id: string; text: string }
	| { type: 'reasoningDelta'; id: string; text: string }
	| { type: 'assistantEnd'; id: string; tokensPerSecond?: number }
	| { type: 'tool'; tool: ToolView }
	| { type: 'notice'; text: string; isError?: boolean }
	| { type: 'editorContext'; context?: EditorContext }
	| { type: 'insertText'; text: string }
	| { type: 'mode'; mode: Mode }
	| { type: 'sessions'; sessions: SessionSummary[]; currentId: string }
	| { type: 'fileResults'; query: string; files: string[] }
	| { type: 'showHistory' }
	/** Messages waiting to be sent: the whole list, replacing the one shown. */
	| { type: 'queue'; items: QueuedView[] }
	/** Text to put back in the input box, e.g. queued messages after the user stops the turn. */
	| { type: 'restoreInput'; text: string }
	/** A guess at the user's next message, shown in the empty input box. Undefined clears it. */
	| { type: 'suggestion'; text?: string }
	/** The 5-hour usage window, for the clock in the toolbar. Undefined: no window is running. */
	| { type: 'usageWindow'; window?: UsageWindowView };

/** The current 5-hour usage window: when it resets, and how much of it is used. */
export interface UsageWindowView {
	readonly resetsAt: number;
	/** Share of the plan's limit used, 0–1; undefined when there is no limit. */
	readonly fraction?: number;
	/** E.g. "12.3k of 200k tokens" or "12.3k tokens · 8 requests". */
	readonly detail: string;
}

export type FromWebview =
	| { type: 'ready' }
	| { type: 'focus' }
	| { type: 'send'; text: string; includeContext: boolean }
	| { type: 'stop' }
	| { type: 'newChat' }
	| { type: 'approve'; toolId: string; decision: ApprovalDecision }
	| { type: 'setModel'; model: string }
	| { type: 'setMode'; mode: Mode }
	| { type: 'setThinking'; thinking: ThinkingLevel }
	| { type: 'openFile'; path: string; line?: number }
	| { type: 'listSessions' }
	| { type: 'loadSession'; id: string }
	| { type: 'deleteSession'; id: string }
	| { type: 'openInTab' }
	/** The /offload command: opens the GPU expert offload picker. */
	| { type: 'setExpertOffload' }
	/** The /memory command: opens what Arrow remembers about this workspace. */
	| { type: 'openMemory' }
	| { type: 'searchFiles'; query: string }
	/** Takes a queued message off the queue, e.g. to edit it. */
	| { type: 'unqueue'; id: string }
	/** The clock in the toolbar: shows Server & Usage in the side bar. */
	| { type: 'showUsage' };
