/** Parsing of OpenAI-style streaming chat completions. No VS Code dependencies, so it is unit tested. */

export interface ToolCall {
	id: string;
	name: string;
	/** JSON text, as streamed by the model. */
	arguments: string;
}

export interface StreamDelta {
	content?: string;
	reasoning?: string;
	toolCalls?: { index: number; id?: string; name?: string; arguments?: string }[];
	finishReason?: string;
	tokensPerSecond?: number;
	/** Tokens read and written by this request, from the final chunk. */
	promptTokens?: number;
	outputTokens?: number;
}

/** Yields the JSON payload of each `data:` event in a server-sent-events stream, until `[DONE]`. */
export async function* readServerSentEvents(chunks: AsyncIterable<Uint8Array | string>): AsyncGenerator<unknown> {
	const decoder = new TextDecoder();
	let buffer = '';
	for await (const chunk of chunks) {
		buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
		let boundary: number;
		while ((boundary = buffer.search(/\r?\n\r?\n/)) !== -1) {
			const event = buffer.slice(0, boundary);
			buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, '');
			const data = event
				.split(/\r?\n/)
				.filter(line => line.startsWith('data:'))
				.map(line => line.slice(5).trimStart())
				.join('\n');
			if (!data) {
				continue;
			}
			if (data === '[DONE]') {
				return;
			}
			yield JSON.parse(data);
		}
	}
}

/** Maps one streamed chunk to the parts Nexora uses. */
export function toDelta(chunk: any): StreamDelta {
	const choice = chunk?.choices?.[0];
	const delta = choice?.delta ?? {};
	const result: StreamDelta = {};
	if (typeof delta.content === 'string' && delta.content) {
		result.content = delta.content;
	}
	const reasoning = delta.reasoning_content ?? delta.reasoning;
	if (typeof reasoning === 'string' && reasoning) {
		result.reasoning = reasoning;
	}
	if (Array.isArray(delta.tool_calls)) {
		result.toolCalls = delta.tool_calls.map((call: any, i: number) => ({
			index: typeof call.index === 'number' ? call.index : i,
			id: call.id,
			name: call.function?.name,
			arguments: call.function?.arguments,
		}));
	}
	if (choice?.finish_reason) {
		result.finishReason = choice.finish_reason;
	}
	if (typeof chunk?.timings?.predicted_per_second === 'number') {
		result.tokensPerSecond = chunk.timings.predicted_per_second;
	}
	const promptTokens = chunk?.usage?.prompt_tokens ?? (chunk?.timings ? (chunk.timings.prompt_n ?? 0) + (chunk.timings.cache_n ?? 0) : undefined);
	const outputTokens = chunk?.usage?.completion_tokens ?? chunk?.timings?.predicted_n;
	if (typeof promptTokens === 'number' && typeof outputTokens === 'number') {
		result.promptTokens = promptTokens;
		result.outputTokens = outputTokens;
	}
	return result;
}

/** Joins tool call fragments, which arrive spread over many chunks, into whole calls. */
export class ToolCallAccumulator {
	private readonly calls = new Map<number, ToolCall>();

	add(fragments: NonNullable<StreamDelta['toolCalls']>): void {
		for (const fragment of fragments) {
			let call = this.calls.get(fragment.index);
			if (!call) {
				call = { id: '', name: '', arguments: '' };
				this.calls.set(fragment.index, call);
			}
			if (fragment.id) {
				call.id = fragment.id;
			}
			if (fragment.name) {
				call.name += fragment.name;
			}
			if (fragment.arguments) {
				call.arguments += fragment.arguments;
			}
		}
	}

	result(): ToolCall[] {
		return [...this.calls.entries()]
			.sort(([a], [b]) => a - b)
			.map(([index, call]) => ({ ...call, id: call.id || `call_${index}_${Date.now()}` }))
			.filter(call => call.name);
	}
}
