/**
 * Compaction: when the conversation nears the context window, the model summarizes it and the summary
 * replaces the history, so a long session keeps going without losing what it was about. No VS Code dependencies.
 */

import { estimateTokens, type ChatMessage } from './history.ts';

/** Compact automatically once the conversation fills this share of the space it may use. */
export const autoCompactThreshold = 0.85;

/** Fewest messages since the last compaction before compacting again: stops a loop when one message alone is too big. */
const minMessagesBetween = 4;

/** Marks the message that carries a summary, so a later compaction can recognise it. */
export const summaryTag = 'conversation-summary';

const instructions = `You are summarizing a conversation between a developer and Nexora, an AI coding agent working in their VS Code workspace. \
The summary will replace the conversation, so the agent can carry on the work from it alone. Keep every detail needed to continue; drop what is not.

Write the summary in Markdown with these sections:
1. Primary request and intent: everything the developer asked for, in detail, including changes of direction.
2. Key technical concepts: technologies, frameworks and conventions that matter.
3. Files and code: each file read, created or changed, why it matters, and short snippets of the important code as it now stands.
4. Errors and fixes: errors met and how they were solved, and any feedback the developer gave on them.
5. Problem solving: what was figured out, and open questions.
6. All developer messages: list every message the developer wrote (not tool results), close to verbatim.
7. Pending tasks: what was asked for and is not done yet.
8. Current work: exactly what was being worked on just before this summary, with file names and code.
9. Next step: the next step, only if it follows directly from the developer's latest request; quote that request.

Reply with the summary only, no preamble.`;

/** True when the conversation is close enough to the limit that it should be compacted before the next request. */
export function shouldAutoCompact(usedTokens: number, budget: number, messagesSinceCompact: number): boolean {
	return budget > 0 && usedTokens > budget * autoCompactThreshold && messagesSinceCompact >= minMessagesBetween;
}

/** Splits off the user message(s) at the end of the history: the request about to be answered stays verbatim. */
export function splitForCompaction(messages: readonly ChatMessage[]): { older: ChatMessage[]; kept: ChatMessage[] } {
	let cut = messages.length;
	while (cut > 0 && messages[cut - 1].role === 'user') {
		cut--;
	}
	return { older: messages.slice(0, cut), kept: messages.slice(cut) };
}

/** One message as plain text for the summarizer; tool output clipped to `toolLimit` characters. */
function renderMessage(message: ChatMessage, toolNames: Map<string, string>, toolLimit: number): string {
	switch (message.role) {
		case 'user':
			return `Developer: ${message.content ?? ''}`;
		case 'assistant': {
			const calls = (message.tool_calls ?? []).map(call => {
				toolNames.set(call.id, call.function.name);
				const args = call.function.arguments.length > 600 ? `${call.function.arguments.slice(0, 600)}…` : call.function.arguments;
				return `[called ${call.function.name} ${args}]`;
			});
			return ['Assistant:', message.content ?? '', ...calls].filter(Boolean).join(' ').trim();
		}
		case 'tool': {
			const content = message.content ?? '';
			const clipped = content.length > toolLimit ? `${content.slice(0, toolLimit)}\n[… ${content.length - toolLimit} more characters]` : content;
			return `Result of ${toolNames.get(message.tool_call_id ?? '') ?? 'tool'}: ${clipped}`;
		}
		default:
			return '';
	}
}

/**
 * The conversation as text that fits in `maxTokens`. Tool output is clipped harder and harder; if it still
 * does not fit, the oldest messages after the first are left out (the first holds the original request).
 */
export function conversationText(messages: readonly ChatMessage[], maxTokens: number): string {
	const maxChars = maxTokens * 3;
	let parts: string[] = [];
	for (const limit of [4000, 1200, 300, 80]) {
		const names = new Map<string, string>();
		parts = messages.map(m => renderMessage(m, names, limit)).filter(Boolean);
		if (parts.join('\n\n').length <= maxChars) {
			return parts.join('\n\n');
		}
	}
	const omitted = '[… earlier messages left out …]';
	let length = parts.join('\n\n').length + omitted.length;
	let drop = 1;
	while (drop < parts.length - 1 && length > maxChars) {
		length -= parts[drop].length + 2;
		drop++;
	}
	const text = [parts[0], omitted, ...parts.slice(drop)].join('\n\n');
	return text.length > maxChars ? text.slice(text.length - maxChars) : text;
}

/** The request that asks the model for a summary. */
export function compactionRequest(messages: readonly ChatMessage[], inputTokens: number, focus?: string): ChatMessage[] {
	const extra = focus?.trim() ? `\n\nThe developer asked the summary to focus on: ${focus.trim()}` : '';
	const system: ChatMessage = { role: 'system', content: instructions + extra };
	const room = inputTokens - estimateTokens([system]) - 64;
	return [
		system,
		{ role: 'user', content: `<conversation>\n${conversationText(messages, room)}\n</conversation>\n\nWrite the summary now.` },
	];
}

/** The model's reply without reasoning blocks or an echo of the wrapper. Empty when there is nothing usable. */
export function cleanSummary(reply: string): string {
	return reply
		.replace(/<think>[\s\S]*?(<\/think>|$)/gi, '')
		.replace(new RegExp(`</?${summaryTag}>`, 'g'), '')
		.trim();
}

/**
 * The history after compaction: the summary, then the messages kept verbatim. When the turn is in the middle
 * of its work (no new user message), the summary tells the model to carry on.
 */
export function compactedHistory(summary: string, kept: readonly ChatMessage[], midTurn: boolean): ChatMessage[] {
	const intro = 'This conversation was compacted because it grew too long for the context window. Summary of everything before this point:';
	const summaryMessage: ChatMessage = { role: 'user', content: `${intro}\n\n<${summaryTag}>\n${summary}\n</${summaryTag}>` };
	if (midTurn) {
		summaryMessage.content += '\n\nContinue the work from where it left off without asking the developer anything further: carry on with the current task.';
		return [summaryMessage];
	}
	return [
		summaryMessage,
		// Keeps user and assistant turns alternating, which some chat templates require.
		{ role: 'assistant', content: 'Understood. I have the summary of our earlier conversation and will continue from it.' },
		...kept,
	];
}
