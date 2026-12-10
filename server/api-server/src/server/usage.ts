/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Nexora. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** Counting the tokens of model responses as they stream through, for the plans' limits. */

export interface Counted {
	/** undefined when the response did not say. */
	promptTokens: number | undefined;
	outputTokens: number;
}

export interface UsageCounter {
	write(chunk: Uint8Array): void;
	result(): Counted;
}

/** Tokens read and written by one request, from a response chunk's usage or llama.cpp timings. */
export function usageOf(chunk: any): { promptTokens: number; outputTokens: number } | undefined { // eslint-disable-line @typescript-eslint/no-explicit-any
	const promptTokens = chunk?.usage?.prompt_tokens ?? (chunk?.timings ? (chunk.timings.prompt_n ?? 0) + (chunk.timings.cache_n ?? 0) : undefined);
	const outputTokens = chunk?.usage?.completion_tokens ?? chunk?.timings?.predicted_n ?? (chunk?.usage ? 0 : undefined);
	return typeof promptTokens === 'number' && typeof outputTokens === 'number' ? { promptTokens, outputTokens } : undefined;
}

/**
 * Watches a response go by and counts its tokens. Uses the usage the AI server reports; when the client stops a
 * stream before that arrives, counts the streamed pieces instead (llama.cpp streams one token per piece).
 */
export function usageCounter(streaming: boolean): UsageCounter {
	const decoder = new TextDecoder();
	let buffer = '';
	let pieces = 0;
	let reported: Counted | undefined;
	let tooBig = false;
	const read = (data: string) => {
		try {
			const chunk = JSON.parse(data);
			const delta = chunk?.choices?.[0]?.delta;
			if (delta && (delta.content || delta.reasoning_content || delta.reasoning || delta.tool_calls)) {
				pieces++;
			}
			reported = usageOf(chunk) ?? reported;
		} catch {
			// Not JSON: nothing to count.
		}
	};
	return {
		write(chunk) {
			if (!streaming) {
				if (!tooBig) {
					buffer += decoder.decode(chunk, { stream: true });
					tooBig = buffer.length > 8 * 1024 * 1024;
				}
				return;
			}
			buffer += decoder.decode(chunk, { stream: true });
			let newline;
			while ((newline = buffer.indexOf('\n')) !== -1) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (line.startsWith('data:') && line.slice(5).trim() !== '[DONE]') {
					read(line.slice(5).trim());
				}
			}
		},
		result() {
			if (!streaming && buffer && !tooBig) {
				read(buffer);
			}
			return reported ?? { promptTokens: undefined, outputTokens: pieces };
		},
	};
}
