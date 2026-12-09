import type { LlmConfig, ModelInfo, ProviderKind, ReasoningEffort } from './types';

export interface Channel {
	id: string;
	name: string;
	kind: ProviderKind;
	baseUrl?: string;
	apiKey: string;
	/** 上游拉到的全部模型 */
	models: ModelInfo[];
	/** 勾选出现在模型选择里的 */
	enabled: string[];
	cacheKey?: boolean;
	/** 推理强度，不设用接口默认 */
	reasoning?: ReasoningEffort;
	proxy?: string;
}

export interface Preset {
	id: string;
	name: string;
	kind: ProviderKind;
	baseUrl: string;
	/** 拉不到列表时先给一个能用的 */
	model: string;
	cacheKey?: boolean;
}

export const PRESETS: Preset[] = [
	{ id: 'deepseek', name: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
	{ id: 'anthropic', name: 'Claude', kind: 'anthropic', baseUrl: '', model: 'claude-sonnet-5-5' },
	{ id: 'qwen', name: '通义千问', kind: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
	{ id: 'zhipu', name: '智谱 GLM', kind: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: '' },
	{ id: 'moonshot', name: 'Kimi', kind: 'openai', baseUrl: 'https://api.moonshot.cn/v1', model: '' },
	{ id: 'doubao', name: '豆包（火山方舟）', kind: 'openai', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: '' },
	{ id: 'gemini', name: 'Gemini', kind: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: '' },
	{ id: 'openrouter', name: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model: '', cacheKey: true },
	{ id: 'openai', name: 'OpenAI', kind: 'responses', baseUrl: 'https://api.openai.com/v1', model: '', cacheKey: true },
	{ id: 'custom', name: '', kind: 'openai', baseUrl: '', model: '', cacheKey: true },
];

export function channelConfig(channel: Pick<Channel, 'kind' | 'baseUrl' | 'apiKey' | 'cacheKey' | 'reasoning'>, model = '', session?: string): LlmConfig {
	const cacheKey = channel.kind !== 'anthropic' && channel.cacheKey && session ? `jlc-magpie-${session}` : undefined;
	const reasoning = channel.kind !== 'anthropic' ? channel.reasoning : undefined;
	return { provider: channel.kind, baseUrl: channel.baseUrl, apiKey: channel.apiKey, model, cacheKey, ...reasoning && { reasoning } };
}
