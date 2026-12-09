import type { LlmConfig, ProviderKind, ReasoningEffort } from '@jlc-magpie/agent';

export interface LlmChoice {
	config: LlmConfig;
	/** 已知的上下文长度，用来提前压缩 */
	contextWindow?: number;
}

const KINDS: ProviderKind[] = ['anthropic', 'openai', 'responses'];
const EFFORTS: ReasoningEffort[] = ['minimal', 'low', 'medium', 'high', 'xhigh'];
const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-5-5';

export const LLM_ENV_HELP = `模型配置（环境变量）:
  ANTHROPIC_API_KEY / OPENAI_API_KEY   有哪个用哪个，两个都有先用 Anthropic
  MAGPIE_PROVIDER     anthropic | openai（Chat Completions 兼容）| responses（OpenAI Responses）
  MAGPIE_API_KEY      覆盖上面的 key
  MAGPIE_BASE_URL     接口地址；也认 ANTHROPIC_BASE_URL / OPENAI_BASE_URL
  MAGPIE_MODEL        模型名；Anthropic 默认 ${DEFAULT_ANTHROPIC_MODEL}，其他接口必填
  MAGPIE_REASONING    推理强度 minimal | low | medium | high | xhigh（非 Anthropic）
  MAGPIE_CONTEXT      模型上下文长度（token），给了就按它提前压缩历史`;

export function llmFromEnv(env: Record<string, string | undefined>, overrides: { provider?: string; model?: string } = {}): LlmChoice {
	const named = overrides.provider ?? env.MAGPIE_PROVIDER;
	if (named && !KINDS.includes(named as ProviderKind))
		throw new Error(`MAGPIE_PROVIDER 只能是 ${KINDS.join(' / ')}`);
	const provider = (named as ProviderKind | undefined)
		?? (env.ANTHROPIC_API_KEY ? 'anthropic' : env.OPENAI_API_KEY ? 'openai' : undefined);
	if (!provider)
		throw new Error(`没有配置模型：设置 ANTHROPIC_API_KEY 或 OPENAI_API_KEY\n\n${LLM_ENV_HELP}`);
	const anthropic = provider === 'anthropic';
	const apiKey = env.MAGPIE_API_KEY ?? (anthropic ? env.ANTHROPIC_API_KEY : env.OPENAI_API_KEY);
	if (!apiKey)
		throw new Error(`${provider} 接口缺少 key：设置 MAGPIE_API_KEY 或 ${anthropic ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'}`);
	const model = overrides.model ?? env.MAGPIE_MODEL ?? (anthropic ? DEFAULT_ANTHROPIC_MODEL : undefined);
	if (!model)
		throw new Error(`${provider} 接口要指定模型：设置 MAGPIE_MODEL 或用 --model`);
	const baseUrl = env.MAGPIE_BASE_URL ?? (anthropic ? env.ANTHROPIC_BASE_URL : env.OPENAI_BASE_URL);
	const reasoning = env.MAGPIE_REASONING as ReasoningEffort | undefined;
	if (reasoning && !EFFORTS.includes(reasoning))
		throw new Error(`MAGPIE_REASONING 只能是 ${EFFORTS.join(' / ')}`);
	const contextWindow = Number(env.MAGPIE_CONTEXT) || undefined;
	return {
		config: { provider, apiKey, model, ...baseUrl && { baseUrl }, ...reasoning && !anthropic && { reasoning } },
		...contextWindow && { contextWindow },
	};
}
