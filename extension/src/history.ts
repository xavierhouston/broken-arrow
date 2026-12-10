/** Chat history and keeping it inside the model's context window. No VS Code dependencies. */

export interface ChatMessage {
	role: 'system' | 'user' | 'assistant' | 'tool';
	content: string | null;
	tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
	tool_call_id?: string;
}

/** Rough token count. Local tokenizers average 3–4 characters per token for code; 3 errs on the safe side. */
export function estimateTokens(messages: readonly ChatMessage[]): number {
	let chars = 0;
	for (const message of messages) {
		chars += (message.content?.length ?? 0) + 8;
		for (const call of message.tool_calls ?? []) {
			chars += call.function.name.length + call.function.arguments.length + 8;
		}
	}
	return Math.ceil(chars / 3);
}

const truncatedNote = '[older output removed to fit the context window]';

/**
 * Returns a copy of `messages` that fits in `budget` tokens. First shortens old tool outputs, oldest first,
 * then drops the oldest whole turns. The system message and the latest user turn are always kept.
 */
export function fitToBudget(messages: readonly ChatMessage[], budget: number): ChatMessage[] {
	const result = messages.map(m => ({ ...m }));
	if (estimateTokens(result) <= budget) {
		return result;
	}

	const lastUser = result.findLastIndex(m => m.role === 'user');
	for (let i = 0; i < lastUser && estimateTokens(result) > budget; i++) {
		const message = result[i];
		if (message.role === 'tool' && (message.content?.length ?? 0) > 200) {
			message.content = `${message.content!.slice(0, 200)}\n${truncatedNote}`;
		}
	}

	// Drop whole turns: a turn starts at a user message and runs until the next one.
	while (estimateTokens(result) > budget) {
		const firstUser = result.findIndex((m, i) => i > 0 && m.role === 'user');
		const nextUser = result.findIndex((m, i) => i > firstUser && m.role === 'user');
		if (firstUser === -1 || nextUser === -1) {
			break; // Only the latest turn is left.
		}
		result.splice(firstUser, nextUser - firstUser);
	}
	return result;
}
