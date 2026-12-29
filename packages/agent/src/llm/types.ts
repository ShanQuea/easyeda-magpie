import type { ObjectSchema } from '../tools';

export type Block
	= | { type: 'text'; text: string }
		| { type: 'image'; mediaType: Image['mediaType']; data: string }
		| { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
		| { type: 'tool_result'; id: string; content: string; isError?: boolean; images?: Image[] }
		| { type: 'reasoning'; data: unknown };

export interface Image {
	mediaType: 'image/png' | 'image/jpeg';
	data: string;
}

export class WithImages {
	constructor(readonly result: unknown, readonly images: Image[]) {}
}

export interface ChatMessage {
	role: 'user' | 'assistant';
	content: Block[];
}

export interface ToolSpec {
	name: string;
	description: string;
	input: ObjectSchema;
}

export interface CompletionRequest {
	system: string;
	messages: ChatMessage[];
	tools: ToolSpec[];
	/** 流式时边生成边给：回复正文、推理摘要 */
	onDelta?: (delta: { kind: 'text' | 'reasoning'; text: string }) => void;
	onToolInput?: (tool: string, json: string) => void;
	think?: false;
	/** 用户停下时断开请求 */
	signal?: AbortSignal;
}

export interface Completion {
	content: Block[];
	stop: 'tool_use' | 'end' | 'max_tokens';
	usage?: Usage;
}

/** 一次请求的用量，各家字段换算成同一种 */
export interface Usage {
	input: number;
	output: number;
	/** 输入里命中缓存的部分 */
	cached: number;
	cacheWrite?: number;
}

export interface ModelInfo {
	id: string;
	name?: string;
	contextWindow?: number;
	customContext?: boolean;
}

export type Transport = (url: string, init: { method?: 'GET' | 'POST'; headers: Record<string, string>; body?: string; onChunk?: (text: string) => void; signal?: AbortSignal }) => Promise<{ status: number; body: string }>;

export function withSignal(transport: Transport, signal: AbortSignal | undefined): Transport {
	return signal ? (url, init) => transport(url, { ...init, signal }) : transport;
}

export type ProviderKind = 'anthropic' | 'openai' | 'responses';

/** 推理强度，不设就用接口默认的 */
export type ReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

export interface LlmConfig {
	provider: ProviderKind;
	baseUrl?: string;
	apiKey: string;
	model: string;
	cacheKey?: string;
	reasoning?: ReasoningEffort;
}

export interface Provider {
	complete: (req: CompletionRequest) => Promise<Completion>;
	/** 上游的模型列表 */
	listModels: () => Promise<ModelInfo[]>;
}

export class LlmError extends Error {
	override name = 'LlmError';
	constructor(message: string, readonly status?: number) {
		super(message);
	}
}

export function postJson(transport: Transport, url: string, headers: Record<string, string>, body: unknown): Promise<any> {
	return request(transport, url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}

export function getJson(transport: Transport, url: string, headers: Record<string, string>): Promise<any> {
	return request(transport, url, { method: 'GET', headers });
}

const KNOWN_CONTEXT: Array<[RegExp, number]> = [
	[/(?:^|\/)gpt-/i, 258_000],
];

export function contextWindowOf(m: any, id?: string): number | undefined {
	const v = m?.context_length ?? m?.context_window ?? m?.max_context_length ?? m?.max_input_tokens ?? m?.top_provider?.context_length;
	if (typeof v === 'number' && v > 0)
		return v;
	return id ? KNOWN_CONTEXT.find(([re]) => re.test(id))?.[1] : undefined;
}

export async function postStream(transport: Transport, url: string, headers: Record<string, string>, body: unknown, onEvent: (data: any) => void, final: (data: any) => boolean): Promise<any> {
	let pending = '';
	let last: any;
	const take = (block: string) => {
		const data = block.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n');
		if (!data || data === '[DONE]')
			return;
		try {
			const parsed = JSON.parse(data);
			onEvent(parsed);
			if (final(parsed))
				last = parsed;
		}
		catch {}
	};
	const feed = (text: string) => {
		pending += text.replace(/\r\n/g, '\n');
		let cut = pending.indexOf('\n\n');
		while (cut >= 0) {
			take(pending.slice(0, cut));
			pending = pending.slice(cut + 2);
			cut = pending.indexOf('\n\n');
		}
	};
	let streamed = false;
	const res = await transport(url, { method: 'POST', headers: { 'content-type': 'application/json', 'accept': 'text/event-stream', ...headers }, body: JSON.stringify(body), onChunk: (t) => {
		streamed = true;
		feed(t);
	} });
	if (res.status >= 400 || res.body.trimStart().startsWith('{')) {
		let data: any;
		try {
			data = JSON.parse(res.body);
		}
		catch {
			throw new LlmError(unreadable(res), res.status);
		}
		if (res.status >= 400)
			throw new LlmError(data?.error?.message ?? data?.message ?? `HTTP ${res.status}`, res.status);
		return data;
	}
	if (!streamed)
		feed(res.body);
	feed('\n\n');
	if (!last)
		throw new LlmError(`Stream ended without a final result: ${res.body.slice(-200)}`, res.status);
	return last;
}

function unreadable(res: { status: number; body: string }): string {
	return /^\s*<(?:!doctype|html)/i.test(res.body) ? `HTTP ${res.status}` : `HTTP ${res.status}: ${res.body.slice(0, 200)}`;
}

async function request(transport: Transport, url: string, init: Parameters<Transport>[1]): Promise<any> {
	const res = await transport(url, init);
	let data: any;
	try {
		data = JSON.parse(res.body);
	}
	catch {
		throw new LlmError(unreadable(res), res.status);
	}
	if (res.status >= 400)
		throw new LlmError(data?.error?.message ?? data?.message ?? `HTTP ${res.status}`, res.status);
	return data;
}
