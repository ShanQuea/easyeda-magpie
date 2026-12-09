import type { LlmConfig, ReasoningEffort, RoleId, Team, Tool, Transport } from '@jlc-magpie/agent';
import type { Locale } from '@jlc-magpie/model';
import type { LlmChoice } from './llm';
import type { UserConfig } from './user-config';
import { createProvider, reviewerTool, ROLES } from '@jlc-magpie/agent';
import { llmFromEnv } from './llm';
import { resolveRole } from './user-config';

export interface Designer extends LlmChoice {
	source: 'flags' | 'env' | 'config' | 'vendor-env';
	/** 配置里主设计师标了看不了图 */
	vision?: boolean;
	/** 配置里这个渠道的代理设置 */
	channelProxy?: string;
	label: string;
}

function explicitEnv(env: Record<string, string | undefined>): boolean {
	return !!(env.MAGPIE_PROVIDER || env.MAGPIE_API_KEY || env.MAGPIE_BASE_URL);
}

export function chooseDesigner(env: Record<string, string | undefined>, overrides: { provider?: string; model?: string; effort?: ReasoningEffort }, config: UserConfig, session?: string): Designer {
	const effort = (llm: LlmConfig): LlmConfig => overrides.effort && llm.provider !== 'anthropic' ? { ...llm, reasoning: overrides.effort } : llm;
	if (overrides.provider || explicitEnv(env)) {
		const llm = llmFromEnv(env, overrides);
		return { ...llm, config: effort(llm.config), source: overrides.provider ? 'flags' : 'env', label: `${llm.config.provider} / ${llm.config.model}` };
	}
	const role = resolveRole(config, 'designer', session);
	if (role) {
		const model = overrides.model ?? env.MAGPIE_MODEL;
		const contextWindow = Number(env.MAGPIE_CONTEXT) || (model ? role.channel.models.find(m => m.id === model)?.contextWindow : role.contextWindow);
		return {
			config: effort({ ...role.llm, ...model && { model } }),
			...contextWindow && { contextWindow },
			source: overrides.model ? 'flags' : model ? 'env' : 'config',
			...role.vision !== undefined && { vision: role.vision },
			...role.channel.proxy && { channelProxy: role.channel.proxy },
			label: `${role.channel.name || role.channel.kind} / ${model ?? role.model}`,
		};
	}
	const llm = llmFromEnv(env, overrides);
	return { ...llm, config: effort(llm.config), source: overrides.model ? 'flags' : 'vendor-env', label: `${llm.config.provider} / ${llm.config.model}` };
}

export interface TeamSetup {
	team: Team;
	tools: Tool[];
	assigned: Partial<Record<RoleId, string>>;
	configs: Partial<Record<RoleId, LlmConfig>>;
	proxies: Partial<Record<RoleId, string | undefined>>;
	/** 用来判断两次读配置之间团队变没变 */
	signature: string;
}

export function buildTeam(config: UserConfig, transportFor: (channelProxy?: string) => Transport, base: Tool[], session?: string): TeamSetup {
	const team: Team = {};
	const assigned: TeamSetup['assigned'] = {};
	const configs: TeamSetup['configs'] = {};
	const proxies: TeamSetup['proxies'] = {};
	const parts: unknown[] = [];
	for (const id of ['reviewer', 'reader', 'vision'] as const) {
		const role = resolveRole(config, id, session);
		if (!role)
			continue;
		team[id] = createProvider(role.llm, transportFor(role.channel.proxy));
		assigned[id] = `${role.channel.name || role.channel.kind} / ${role.model}`;
		configs[id] = role.llm;
		proxies[id] = role.channel.proxy;
		parts.push([id, role.llm, role.channel.proxy]);
	}
	const tools = team.reviewer ? [...base, reviewerTool(team.reviewer, base)] : base;
	return { team, tools, assigned, configs, proxies, signature: JSON.stringify(parts) };
}

export function lightReader(designer: LlmConfig): LlmConfig | undefined {
	return designer.provider !== 'anthropic' && designer.reasoning && !['minimal', 'low'].includes(designer.reasoning)
		? { ...designer, reasoning: 'low' }
		: undefined;
}

export function vendorOf(channel: { kind: string; baseUrl?: string }): string {
	if (channel.baseUrl) {
		try {
			return new URL(channel.baseUrl).hostname.replace(/^api\./, '');
		}
		catch {}
	}
	return channel.kind === 'anthropic' ? 'anthropic.com' : 'openai.com';
}

export function effortText(llm: LlmConfig, locale: Locale): string {
	if (llm.provider === 'anthropic')
		return locale === 'zh' ? '推理强度不可调' : 'effort n/a';
	return `${locale === 'zh' ? '推理强度' : 'effort'} ${llm.reasoning ?? (locale === 'zh' ? '默认' : 'default')}`;
}

/** /team 的输出 */
export function formatTeam(designer: Designer | undefined, setup: TeamSetup, locale: Locale): string {
	const lines: string[] = [];
	for (const card of ROLES) {
		const title = locale === 'zh' ? card.zh : card.en;
		const llm = card.id === 'designer' ? designer?.config : setup.configs[card.id];
		const label = card.id === 'designer'
			? designer && `${designer.label}${designer.vision === false ? (locale === 'zh' ? '（看不了图）' : ' (text only)') : ''}`
			: setup.assigned[card.id];
		const light = card.id === 'reader' && !label && designer ? lightReader(designer.config) : undefined;
		const fallback = light ? `— ${card.fallback[locale]} · ${effortText(light, locale)}` : `— ${card.fallback[locale]}`;
		lines.push(`${title}: ${label && llm ? `${label} · ${effortText(llm, locale)}` : fallback}`);
	}
	return lines.join('\n');
}

/** 接口的实际地址：没填就是官方的 */
export function endpointOf(llm: LlmConfig): string {
	return llm.baseUrl || (llm.provider === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1');
}
