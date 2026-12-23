import type { Block, ChatMessage, Completion, CompletionRequest, LlmConfig, Provider, Transport } from './types';
import { modelOf } from './openai';
import { getJson, LlmError, postStream, withSignal } from './types';

const EPHEMERAL = { type: 'ephemeral' };

export function anthropic(config: LlmConfig, transport: Transport): Provider {
	const base = (config.baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '');
	const headers = {
		'x-api-key': config.apiKey,
		'anthropic-version': '2023-06-01',
		'anthropic-dangerous-direct-browser-access': 'true',
	};
	return {
		async listModels() {
			const data = await getJson(transport, `${base}/v1/models?limit=100`, headers);
			return (data.data ?? []).map((m: any) => modelOf(String(m.id), m.display_name, m));
		},
		async complete(req: CompletionRequest): Promise<Completion> {
			const tools = req.tools.map(t => ({ name: t.name, description: t.description, input_schema: t.input }));
			const blocks = new Map<number, { type: string; text?: string; id?: string; name?: string; inputJson?: string; input?: unknown }>();
			let inputTokens = 0;
			let outputTokens = 0;
			let cached = 0;
			let cacheWrite = 0;
			let stopReason: string | undefined;
			let sawStreamEvent = false;
			const data = await postStream(withSignal(transport, req.signal), `${base}/v1/messages`, headers, {
				model: config.model,
				max_tokens: 4096,
				stream: true,
				system: [{ type: 'text', text: req.system, cache_control: EPHEMERAL }],
				messages: req.messages.map((m, i) => ({ role: m.role, content: wireContent(m, i === req.messages.length - 1) })),
				tools: tools.map((t, i) => i === tools.length - 1 ? { ...t, cache_control: EPHEMERAL } : t),
			}, (event) => {
				sawStreamEvent = true;
				if (event.type === 'error')
					return;
				if (event.type === 'message_start') {
					inputTokens = event.message?.usage?.input_tokens ?? inputTokens;
					cached = event.message?.usage?.cache_read_input_tokens ?? cached;
					cacheWrite = event.message?.usage?.cache_creation_input_tokens ?? cacheWrite;
				}
				else if (event.type === 'content_block_start') {
					const block = event.content_block ?? {};
					blocks.set(event.index, { ...block, ...(block.type === 'text' && { text: block.text ?? '' }) });
				}
				else if (event.type === 'content_block_delta') {
					const block = blocks.get(event.index);
					const delta = event.delta ?? {};
					if (delta.type === 'text_delta' && typeof delta.text === 'string') {
						if (block)
							block.text = (block.text ?? '') + delta.text;
						req.onDelta?.({ kind: 'text', text: delta.text });
					}
					else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string' && block) {
						block.inputJson = (block.inputJson ?? '') + delta.partial_json;
						req.onToolInput?.(String(block.name ?? ''), block.inputJson);
					}
				}
				else if (event.type === 'message_delta') {
					stopReason = event.delta?.stop_reason ?? stopReason;
					outputTokens = event.usage?.output_tokens ?? outputTokens;
				}
			}, event => event.type === 'message_stop' || event.type === 'error');
			if (data.type === 'error') {
				const type = String(data.error?.type ?? '');
				const status = type === 'overloaded_error' ? 529 : /rate_limit/i.test(type) ? 429 : type === 'api_error' ? 500 : 400;
				throw new LlmError(data.error?.message ?? 'Anthropic streaming request failed', status);
			}
			const content: Block[] = [];
			const responseBlocks = Array.isArray(data.content)
				? data.content
				: sawStreamEvent ? [...blocks.values()] : [];
			for (const b of responseBlocks) {
				if (b.type === 'text') {
					content.push({ type: 'text', text: b.text });
				}
				else if (b.type === 'tool_use') {
					let input = b.input ?? {};
					if (b.inputJson) {
						try {
							input = JSON.parse(b.inputJson);
						}
						catch {}
					}
					content.push({ type: 'tool_use', id: b.id, name: b.name, input: input as Record<string, unknown> });
				}
			}
			const u = data.usage ?? {};
			inputTokens = u.input_tokens ?? inputTokens;
			outputTokens = u.output_tokens ?? outputTokens;
			cached = u.cache_read_input_tokens ?? cached;
			cacheWrite = u.cache_creation_input_tokens ?? cacheWrite;
			return {
				content,
				stop: (data.stop_reason ?? stopReason) === 'tool_use' ? 'tool_use' : (data.stop_reason ?? stopReason) === 'max_tokens' ? 'max_tokens' : 'end',
				...(data.usage || sawStreamEvent) && { usage: { input: inputTokens + cached + cacheWrite, output: outputTokens, cached, cacheWrite } },
			};
		},
	};
}

function wireContent(m: ChatMessage, last: boolean) {
	const blocks: object[] = m.content.filter(b => b.type !== 'reasoning').map(toWire);
	return last && blocks.length ? [...blocks.slice(0, -1), { ...blocks.at(-1)!, cache_control: EPHEMERAL }] : blocks;
}

function toWire(b: Block) {
	if (b.type === 'image')
		return { type: 'image', source: { type: 'base64', media_type: b.mediaType, data: b.data } };
	if (b.type === 'tool_result') {
		return {
			type: 'tool_result',
			tool_use_id: b.id,
			content: b.images?.length ? [{ type: 'text', text: b.content }, ...b.images.map(i => ({ type: 'image', source: { type: 'base64', media_type: i.mediaType, data: i.data } }))] : b.content,
			...b.isError && { is_error: true },
		};
	}
	return b;
}
