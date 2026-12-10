/** The agent's task list: how it plans and tracks multi-step work. No VS Code dependencies. */

import type { TodoItem, TodoStatus, TranscriptItem } from './protocol.ts';

const statuses: readonly TodoStatus[] = ['pending', 'in_progress', 'completed'];
const maxTodos = 30;

/** Checks the model's todo_write arguments. Returns the list, or an error message for the model. */
export function parseTodos(args: unknown): { ok: true; todos: TodoItem[] } | { ok: false; error: string } {
	const raw = (args as { todos?: unknown } | undefined)?.todos;
	if (!Array.isArray(raw)) {
		return { ok: false, error: 'todos must be an array of {content, status}.' };
	}
	if (raw.length > maxTodos) {
		return { ok: false, error: `At most ${maxTodos} tasks; group small steps together.` };
	}
	const todos: TodoItem[] = [];
	for (const [i, item] of raw.entries()) {
		const content = typeof item?.content === 'string' ? item.content.trim() : '';
		if (!content) {
			return { ok: false, error: `Task ${i + 1} has no content.` };
		}
		const status = statuses.includes(item?.status) ? item.status as TodoStatus : undefined;
		if (!status) {
			return { ok: false, error: `Task ${i + 1} ("${content}") has status ${JSON.stringify(item?.status)}; use pending, in_progress or completed.` };
		}
		todos.push({ content, status });
	}
	const active = todos.filter(t => t.status === 'in_progress').length;
	if (active > 1) {
		return { ok: false, error: `${active} tasks are in_progress; work on one at a time and mark the others pending or completed.` };
	}
	return { ok: true, todos };
}

/** The task list as plain text, for the model. */
export function formatTodos(todos: readonly TodoItem[]): string {
	if (todos.length === 0) {
		return '(no tasks)';
	}
	const mark: Record<TodoStatus, string> = { pending: '[ ]', in_progress: '[>]', completed: '[x]' };
	return todos.map((t, i) => `${i + 1}. ${mark[t.status]} ${t.content}`).join('\n');
}

/** Short summary for the chat line, e.g. "2 of 5 done". */
export function todoSummary(todos: readonly TodoItem[]): string {
	if (todos.length === 0) {
		return 'Cleared';
	}
	const done = todos.filter(t => t.status === 'completed').length;
	return done === todos.length ? `All ${done} done` : `${done} of ${todos.length} done`;
}

export function unfinished(todos: readonly TodoItem[]): TodoItem[] {
	return todos.filter(t => t.status !== 'completed');
}

/** The latest task list in a saved conversation, to restore it when the conversation is opened again. */
export function latestTodos(transcript: readonly TranscriptItem[]): TodoItem[] {
	for (let i = transcript.length - 1; i >= 0; i--) {
		const item = transcript[i];
		if (item.kind === 'tool' && item.tool.todos && item.tool.status === 'done') {
			return [...item.tool.todos];
		}
	}
	return [];
}

/** Sent to the model when it ends its turn with tasks still open. */
export function continuationReminder(todos: readonly TodoItem[]): string {
	return `<reminder>Your task list still has unfinished tasks:
${formatTodos(todos)}

Continue with the next task now; do not wait for the user. If a task is finished, mark it completed with todo_write. If it no longer applies, remove it. If you are truly blocked and need the user, update the list, then say exactly what you need.</reminder>`;
}
