import type { Block, ChatMessage, Completion, CompletionRequest, LlmConfig, Provider, Transport, Usage } from './types';
import { contextWindowOf, getJson, LlmError, postStream, withSignal } from './types';

export function openai(config: LlmConfig, transport: Transport): Provider {
	const base = (config.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
	const auth = { authorization: `Bearer ${config.apiKey}` };
	const canSkipThinking = /^https:\/\/api\.deepseek\.com(?:\/|$)/.test(base) && (!config.reasoning || ['minimal', 'low'].includes(config.reasoning));
	return {
		async listModels() {
			const data = await getJson(transport, `${base}/models`, auth);
			return (data.data ?? data.models ?? []).map((m: any) => modelOf(String(m.id ?? m.name), m.name, m));
		},
		async complete(req: CompletionRequest): Promise<Completion> {
			const url = `${base}/chat/completions`;
			const body = {
				model: config.model,
				...config.cacheKey && { prompt_cache_key: config.cacheKey },
				...req.think === false && canSkipThinking ? { thinking: { type: 'disabled' } } : config.reasoning && { reasoning_effort: config.reasoning },
				messages: [{ role: 'system', content: req.system }, ...req.messages.flatMap(toWire)],
				tools: req.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input } })),
				stream: true,
			};
			let streamedContent = '';
			let finishReason: string | undefined;
			let usage: any;
			const toolCalls = new Map<number, { id?: string; name: string; arguments: string }>();
			const data = await postStream(withSignal(transport, req.signal), url, auth, body, (event) => {
				if (event.usage)
					usage = event.usage;
				if (event.error)
					return;
				const choice = event.choices?.[0];
				if (!choice)
					return;
				if (choice.finish_reason)
					finishReason = choice.finish_reason;
				const delta = choice.delta ?? {};
				if (typeof delta.content === 'string' && delta.content) {
					streamedContent += delta.content;
					req.onDelta?.({ kind: 'text', text: delta.content });
				}
				for (const fragment of delta.tool_calls ?? []) {
					const index = Number(fragment.index ?? 0);
					const tool = toolCalls.get(index) ?? { name: '', arguments: '' };
					if (fragment.id && !tool.id)
						tool.id = fragment.id;
					tool.name += fragment.function?.name ?? '';
					tool.arguments += fragment.function?.arguments ?? '';
					toolCalls.set(index, tool);
					req.onToolInput?.(tool.name, tool.arguments);
				}
			}, event => !!event.error || event.choices?.some((choice: any) => choice.finish_reason !== undefined && choice.finish_reason !== null)
				|| (Array.isArray(event.choices) && event.choices.length === 0 && !!event.usage));
			if (data.error) {
				const type = String(data.error.type ?? data.error.code ?? '');
				const status = Number(data.error.status)
					|| (/rate.?limit/i.test(type) ? 429 : /content|policy|invalid.?request|authentication|permission/i.test(type) ? 400 : 503);
				throw new LlmError(data.error.message ?? String(data.error), status);
			}
			const choice = data.choices?.[0];
			const msg = choice?.message ?? {};
			const content: Block[] = [];
			const text = typeof msg.content === 'string' ? msg.content : streamedContent;
			if (text)
				content.push({ type: 'text', text });
			const calls = msg.tool_calls ?? [...toolCalls.values()]
				.filter(call => call.name)
				.map(call => ({ id: call.id, function: { name: call.name, arguments: call.arguments } }));
			for (const call of calls)
				content.push({ type: 'tool_use', id: call.id, name: call.function.name, input: parseArgs(call.function.arguments) });
			const stop = content.some(b => b.type === 'tool_use') ? 'tool_use' : (choice?.finish_reason ?? finishReason) === 'length' ? 'max_tokens' : 'end';
			return { content, stop, ...(data.usage ?? usage) && { usage: usageOf(data.usage ?? usage) } };
		},
	};
}

function toWire(m: ChatMessage): unknown[] {
	if (m.role === 'assistant') {
		const text = m.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
		const calls = m.content.filter(b => b.type === 'tool_use');
		return [{
			role: 'assistant',
			content: text || null,
			...calls.length && { tool_calls: calls.map(b => ({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input) } })) },
		}];
	}
	const out: unknown[] = [];
	const images: unknown[] = [];
	let afterTools = 0;
	for (const b of m.content) {
		if (b.type === 'tool_result') {
			afterTools = out.push({ role: 'tool', tool_call_id: b.id, content: b.content });
			for (const image of b.images ?? [])
				images.push({ type: 'image_url', image_url: { url: `data:${image.mediaType};base64,${image.data}` } });
		}
		else if (b.type === 'text') {
			out.push({ role: 'user', content: b.text });
		}
		else if (b.type === 'image') {
			out.push({ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:${b.mediaType};base64,${b.data}` } }] });
		}
	}
	if (images.length)
		out.splice(afterTools, 0, { role: 'user', content: [{ type: 'text', text: 'Image returned by the tool call above.' }, ...images] });
	return out;
}

function usageOf(u: any): Usage {
	const cached = u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0;
	return { input: u.prompt_tokens ?? 0, output: u.completion_tokens ?? 0, cached };
}

export function modelOf(id: string, name: unknown, raw: unknown) {
	const contextWindow = contextWindowOf(raw, id);
	return { id, ...typeof name === 'string' && name !== id && { name }, ...contextWindow && { contextWindow } };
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
