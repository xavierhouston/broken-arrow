/** Guesses the user's next message after a turn, shown as ghost text in the empty input box. */

import type { NexoraClient } from './client.ts';
import type { ChatMessage } from './history.ts';
import type { TranscriptItem } from './protocol.ts';

/** How much of the conversation the guess is based on. */
const maxItems = 8;
const maxCharsPerItem = 1500;
const maxSuggestionChars = 160;

const instructions = `You predict what a developer will type next to their AI coding assistant.
You get the end of their conversation. Reply with ONLY the developer's most likely next message: one short line, \
written as they would write it (first person, imperative or question, their language and tone), at most 15 words.
Good examples: "run the tests", "commit this", "now add the same check to the login form", "why did that fail?"
Suggest a natural next step that follows from what the assistant just did or offered. \
If no next step is clear, reply with exactly NONE.`;

/** The conversation as a short plain-text excerpt: user messages and assistant replies, without tool output. */
export function conversationExcerpt(transcript: readonly TranscriptItem[]): string {
	const parts: string[] = [];
	for (const item of transcript) {
		if (item.kind === 'user' || item.kind === 'assistant') {
			const text = item.text.trim();
			if (text) {
				const clipped = text.length > maxCharsPerItem ? `…${text.slice(-maxCharsPerItem)}` : text;
				parts.push(`${item.kind === 'user' ? 'Developer' : 'Assistant'}: ${clipped}`);
			}
		}
	}
	return parts.slice(-maxItems).join('\n\n');
}

/** Turns the model's reply into a suggestion, or undefined when it has none worth showing. */
export function cleanSuggestion(reply: string): string | undefined {
	let text = reply
		.replace(/<think>[\s\S]*?(<\/think>|$)/gi, '')
		.trim()
		.split('\n')
		.map(line => line.trim())
		.find(Boolean) ?? '';
	text = text
		.replace(/^(developer|user|you|next message|suggestion)\s*:\s*/i, '')
		.replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '')
		.trim();
	if (!text || /^none\.?$/i.test(text) || text.length > maxSuggestionChars) {
		return undefined;
	}
	return text;
}

/** Asks the model for the user's likely next message. Undefined when it has none or the request fails. */
export async function suggestNextPrompt(
	client: NexoraClient,
	model: string,
	transcript: readonly TranscriptItem[],
	signal: AbortSignal,
): Promise<string | undefined> {
	const excerpt = conversationExcerpt(transcript);
	if (!excerpt) {
		return undefined;
	}
	const messages: ChatMessage[] = [
		{ role: 'system', content: instructions },
		{ role: 'user', content: `<conversation>\n${excerpt}\n</conversation>\n\nThe developer's next message:` },
	];
	let reply = '';
	try {
		for await (const delta of client.chat({ model, messages, temperature: 0.3, maxTokens: 400 }, signal)) {
			reply += delta.content ?? '';
		}
	} catch {
		return undefined;
	}
	return signal.aborted ? undefined : cleanSuggestion(reply);
}
