// The web chat's conversations, kept in this browser's localStorage per account (never on the server). Used by the
// chat page (/chat) and by the account dashboard's recent chats.

export interface Message {
	role: 'user' | 'assistant';
	content: string;
	/** The model's reasoning before its answer, when it shows one. */
	thinking?: string;
	/** Why the answer stopped early: the server's error, or that the user stopped it. */
	error?: string;
}

export interface Conversation {
	id: string;
	title: string;
	messages: Message[];
	updatedAt: number;
}

/** Conversations kept per browser: the oldest beyond this are dropped. */
const maxConversations = 100;

// --- Storage -----------------------------------------------------------------------------------------

export const storageKey = (userId: number) => `arrow.chat.v1.${userId}`;

export function loadConversations(userId: number): Conversation[] {
	try {
		const list = JSON.parse(localStorage.getItem(storageKey(userId)) ?? '[]');
		return Array.isArray(list) ? list.filter(c => c && typeof c.id === 'string' && Array.isArray(c.messages)) : [];
	} catch {
		return [];
	}
}

export function saveConversations(userId: number, list: Conversation[]) {
	const kept = list.filter(c => c.messages.length).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, maxConversations);
	try {
		localStorage.setItem(storageKey(userId), JSON.stringify(kept));
	} catch {
		// Storage full or turned off: the chat still works for this page load.
	}
}

export function titleFrom(text: string): string {
	const line = text.replace(/\s+/g, ' ').trim();
	return line.length > 60 ? `${line.slice(0, 57)}…` : line || 'New chat';
}

