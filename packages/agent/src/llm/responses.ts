import type { Block, ChatMessage, Completion, CompletionRequest, LlmConfig, Provider, Transport, Usage } from './types';
import { modelOf } from './openai';
import { getJson, LlmError, postStream, withSignal } from './types';

export function responses(config: LlmConfig, transport: Transport): Provider {
	const endpoint = (name: 'models' | 'responses') => {
		const url = new URL(config.baseUrl?.trim() || 'https://api.openai.com/v1');
		const base = url.pathname.replace(/\/+$/, '').replace(/\/responses$/, '');
		url.pathname = `${base}/${name}`;
		url.hash = '';
		return url.href;
	};
	const auth = { authorization: `Bearer ${config.apiKey}` };
	return {
		async listModels() {
			const data = await getJson(transport, endpoint('models'), auth);
			return (data.data ?? data.models ?? []).map((m: any) => modelOf(String(m.id ?? m.name), m.name, m));
		},
		async complete(req: CompletionRequest): Promise<Completion> {
			const writing = new Map<string, { name: string; json: string }>();
			const event = await postStream(withSignal(transport, req.signal), endpoint('responses'), auth, {
				model: config.model,
				stream: true,
				instructions: req.system,
				input: req.messages.flatMap(toInput),
				tools: req.tools.map(t => ({ type: 'function', name: t.name, description: t.description, parameters: t.input })),
				store: false,
				include: ['reasoning.encrypted_content'],
				...config.reasoning && { reasoning: { effort: config.reasoning, summary: 'auto' } },
				...config.cacheKey && { prompt_cache_key: config.cacheKey },
			}, (e) => {
				if (e.type === 'response.output_text.delta' && typeof e.delta === 'string') {
					req.onDelta?.({ kind: 'text', text: e.delta });
				}
				else if (e.type === 'response.reasoning_summary_text.delta' && typeof e.delta === 'string') {
					req.onDelta?.({ kind: 'reasoning', text: e.delta });
				}
				else if (e.type === 'response.output_item.added' && e.item?.type === 'function_call') {
					writing.set(e.item.id, { name: e.item.name, json: '' });
				}
				else if (e.type === 'response.function_call_arguments.delta' && typeof e.delta === 'string') {
					const call = writing.get(e.item_id);
					if (call)
						req.onToolInput?.(call.name, call.json += e.delta);
				}
			}, e => ['response.completed', 'response.incomplete', 'response.failed'].includes(e.type) || (!e.type && Array.isArray(e.output)));
			if (event.type === 'response.failed')
				throw new LlmError(event.response?.error?.message ?? 'The model failed to answer', 500);
			const data = event.response ?? event;
			const content: Block[] = [];
			for (const item of data.output ?? []) {
				if (item.type === 'reasoning')
					content.push({ type: 'reasoning', data: item });
				else if (item.type === 'message')
					content.push(...(item.content ?? []).filter((c: any) => c.type === 'output_text' && c.text).map((c: any) => ({ type: 'text' as const, text: c.text })));
				else if (item.type === 'function_call')
					content.push({ type: 'tool_use', id: item.call_id, name: item.name, input: parseArgs(item.arguments) });
			}
			if (!content.some(b => b.type === 'text' || b.type === 'tool_use') && typeof data.output_text === 'string' && data.output_text)
				content.push({ type: 'text', text: data.output_text });
			const stop = content.some(b => b.type === 'tool_use') ? 'tool_use' : data.status === 'incomplete' && data.incomplete_details?.reason === 'max_output_tokens' ? 'max_tokens' : 'end';
			return { content, stop, ...data.usage && { usage: usageOf(data.usage) } };
		},
	};
}

function toInput(m: ChatMessage): unknown[] {
	const out: unknown[] = [];
	if (m.role === 'assistant') {
		for (const b of m.content) {
			if (b.type === 'reasoning')
				out.push(b.data);
			else if (b.type === 'text' && b.text)
				out.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: b.text }] });
			else if (b.type === 'tool_use')
				out.push({ type: 'function_call', call_id: b.id, name: b.name, arguments: JSON.stringify(b.input) });
		}
		return out;
	}
	const images: unknown[] = [];
	for (const b of m.content) {
		if (b.type === 'tool_result') {
			out.push({ type: 'function_call_output', call_id: b.id, output: b.content });
			for (const image of b.images ?? [])
				images.push({ type: 'input_image', image_url: `data:${image.mediaType};base64,${image.data}` });
		}
		else if (b.type === 'text') {
			out.push({ role: 'user', content: [{ type: 'input_text', text: b.text }] });
		}
		else if (b.type === 'image') {
			out.push({ role: 'user', content: [{ type: 'input_image', image_url: `data:${b.mediaType};base64,${b.data}` }] });
		}
	}
	if (images.length)
		out.push({ role: 'user', content: [{ type: 'input_text', text: 'Image returned by the tool call above.' }, ...images] });
	return out;
}

function usageOf(u: any): Usage {
	return { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cached: u.input_tokens_details?.cached_tokens ?? 0 };
}

function parseArgs(raw: unknown): Record<string, unknown> {
	if (typeof raw !== 'string')
		return (raw ?? {}) as Record<string, unknown>;
	try {
		return JSON.parse(raw || '{}');
	}
	catch {
		return {};
	}
}
