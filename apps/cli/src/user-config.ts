import type { Channel, LlmConfig, ModelInfo, OwnPart, ProviderKind, ReasoningEffort, RoleId } from '@jlc-magpie/agent';
import type { ProxySettings } from './proxy';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { channelConfig, ROLES } from '@jlc-magpie/agent';
import { normalizeProxyUrl } from './proxy';

export interface RoleChoice {
	channel: string;
	model: string;
	vision?: boolean;
	reasoning?: ReasoningEffort;
}

export interface UserConfig {
	version: 1;
	channels: Channel[];
	roles: Partial<Record<RoleId, RoleChoice>>;
	/** lceda-pro 可执行文件 */
	lceda?: string;
	lang?: 'zh' | 'en';
	community?: string;
	/** 全局代理，不设就是跟随系统 */
	proxy?: ProxySettings;
	checkpoints?: 'auto' | 'off';
	parts?: { items: OwnPart[]; notes?: string };
}

const KINDS: ProviderKind[] = ['anthropic', 'openai', 'responses'];
export const EFFORTS: ReasoningEffort[] = ['minimal', 'low', 'medium', 'high', 'xhigh'];

export function configPath(): string {
	return join(homedir(), '.magpie', 'config.json');
}

export function emptyConfig(): UserConfig {
	return { version: 1, channels: [], roles: {} };
}

const isObject = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);
function optString(v: unknown, what: string): string | undefined {
	if (v === undefined || v === null || v === '')
		return undefined;
	if (typeof v !== 'string')
		throw new Error(`${what} 必须是字符串`);
	return v;
}

const MAX_PARTS = 500;
const MAX_PART_TEXT = 200;
export const MAX_PART_NOTES = 4000;

function ownParts(raw: unknown): UserConfig['parts'] {
	if (raw === undefined || raw === null)
		return undefined;
	if (!isObject(raw))
		throw new Error('parts 必须是对象');
	if (raw.items !== undefined && !Array.isArray(raw.items))
		throw new Error('parts.items 必须是数组');
	const text = (v: unknown, at: string) => {
		const s = optString(v, at)?.trim();
		return s ? s.slice(0, MAX_PART_TEXT) : undefined;
	};
	const seen = new Set<string>();
	const items: OwnPart[] = [];
	for (const [i, item] of (raw.items ?? []).entries()) {
		const at = `parts.items[${i}]`;
		if (!isObject(item) || typeof item.lcsc !== 'string' || !/^C\d+$/i.test(item.lcsc.trim()))
			throw new Error(`${at}.lcsc 要是立创编号，例如 C8734`);
		const lcsc = item.lcsc.trim().toUpperCase();
		if (seen.has(lcsc))
			continue;
		seen.add(lcsc);
		if (item.qty !== undefined && item.qty !== null && item.qty !== '' && (!Number.isInteger(Number(item.qty)) || Number(item.qty) < 0))
			throw new Error(`${at}.qty 要是不小于 0 的整数`);
		const mpn = text(item.mpn, `${at}.mpn`);
		const pkg = text(item.package, `${at}.package`);
		const description = text(item.description, `${at}.description`);
		const note = text(item.note, `${at}.note`);
		items.push({ lcsc, ...mpn && { mpn }, ...pkg && { package: pkg }, ...description && { description }, ...item.qty !== undefined && item.qty !== null && item.qty !== '' && { qty: Number(item.qty) }, ...note && { note } });
	}
	if (items.length > MAX_PARTS)
		throw new Error(`我的料最多 ${MAX_PARTS} 条`);
	const notes = optString(raw.notes, 'parts.notes')?.trim();
	if (notes && notes.length > MAX_PART_NOTES)
		throw new Error(`选型偏好最多 ${MAX_PART_NOTES} 字`);
	return items.length || notes ? { items, ...notes && { notes } } : undefined;
}

export function ownPartsText(parts: UserConfig['parts']): string {
	if (!parts)
		return '';
	const lines = parts.items.map(p => `- ${[p.lcsc, p.mpn, p.package && `(${p.package})`].filter(Boolean).join(' ')}${p.description ? ` ${p.description}` : ''}${p.qty !== undefined ? ` · 手上 ${p.qty} 个` : ''}${p.note ? ` · ${p.note}` : ''}`);
	return [lines.length ? lines.join('\n') : '', parts.notes ? `选型偏好：\n${parts.notes}` : ''].filter(Boolean).join('\n\n');
}

function validateChannel(raw: unknown, i: number): Channel {
	const at = `channels[${i}]`;
	if (!isObject(raw))
		throw new Error(`${at} 必须是对象`);
	if (typeof raw.id !== 'string' || !raw.id)
		throw new Error(`${at}.id 不能为空`);
	if (!KINDS.includes(raw.kind))
		throw new Error(`${at}.kind 只能是 ${KINDS.join(' / ')}`);
	if (raw.reasoning !== undefined && !EFFORTS.includes(raw.reasoning))
		throw new Error(`${at}.reasoning 只能是 ${EFFORTS.join(' / ')}`);
	const models: ModelInfo[] = (Array.isArray(raw.models) ? raw.models : []).flatMap((m: unknown) => {
		if (!isObject(m) || typeof m.id !== 'string' || !m.id)
			return [];
		return [{ id: m.id, ...typeof m.name === 'string' && { name: m.name }, ...typeof m.contextWindow === 'number' && m.contextWindow > 0 && { contextWindow: m.contextWindow }, ...m.customContext === true && { customContext: true } }];
	});
	const enabled = (Array.isArray(raw.enabled) ? raw.enabled : []).filter((m: unknown): m is string => typeof m === 'string' && !!m);
	const baseUrl = optString(raw.baseUrl, `${at}.baseUrl`);
	return {
		id: raw.id,
		name: optString(raw.name, `${at}.name`) ?? '',
		kind: raw.kind,
		...baseUrl && { baseUrl },
		apiKey: optString(raw.apiKey, `${at}.apiKey`) ?? '',
		models,
		enabled: [...new Set(enabled)],
		...raw.cacheKey === true && { cacheKey: true },
		...raw.reasoning && { reasoning: raw.reasoning },
		...channelProxy(raw.proxy, at),
	};
}

function channelProxy(raw: unknown, at: string): { proxy?: string } {
	if (raw === undefined || raw === null || raw === '' || raw === 'inherit')
		return {};
	if (typeof raw !== 'string')
		throw new Error(`${at}.proxy 必须是字符串`);
	if (raw === 'off')
		return { proxy: 'off' };
	try {
		return { proxy: normalizeProxyUrl(raw) };
	}
	catch (error) {
		throw new Error(`${at}.proxy：${error instanceof Error ? error.message : String(error)}`);
	}
}

function globalProxy(raw: unknown): ProxySettings | undefined {
	if (raw === undefined || raw === null)
		return undefined;
	if (!isObject(raw) || !['off', 'system', 'manual'].includes(raw.mode))
		throw new Error('proxy.mode 只能是 off / system / manual');
	let url: string | undefined;
	if (raw.url !== undefined && raw.url !== null && raw.url !== '') {
		if (typeof raw.url !== 'string')
			throw new Error('proxy.url 必须是字符串');
		try {
			url = normalizeProxyUrl(raw.url);
		}
		catch (error) {
			throw new Error(`proxy.url：${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (raw.mode === 'manual' && !url)
		throw new Error('手动代理要填地址，例如 localhost:7897');
	return { mode: raw.mode, ...url && { url } };
}

export function validateConfig(data: unknown): UserConfig {
	if (!isObject(data))
		throw new Error('配置顶层必须是对象');
	if (data.version !== undefined && data.version !== 1)
		throw new Error(`不认识的配置版本 ${String(data.version)}`);
	if (data.channels !== undefined && !Array.isArray(data.channels))
		throw new Error('channels 必须是数组');
	const channels = (data.channels ?? []).map(validateChannel);
	const ids = new Set<string>();
	for (const c of channels) {
		if (ids.has(c.id))
			throw new Error(`渠道 id 重复：${c.id}`);
		ids.add(c.id);
	}
	if (data.roles !== undefined && !isObject(data.roles))
		throw new Error('roles 必须是对象');
	const roles: UserConfig['roles'] = {};
	for (const { id } of ROLES) {
		const raw = data.roles?.[id];
		if (raw === undefined || raw === null)
			continue;
		if (!isObject(raw) || typeof raw.channel !== 'string' || typeof raw.model !== 'string')
			throw new Error(`roles.${id} 要有 channel 和 model`);
		// 没选全的卡当作没配
		if (!raw.channel || !raw.model)
			continue;
		if (raw.reasoning !== undefined && raw.reasoning !== null && raw.reasoning !== '' && !EFFORTS.includes(raw.reasoning))
			throw new Error(`roles.${id}.reasoning 只能是 ${EFFORTS.join(' / ')}`);
		roles[id] = {
			channel: raw.channel,
			model: raw.model,
			...id === 'designer' && typeof raw.vision === 'boolean' && { vision: raw.vision },
			...EFFORTS.includes(raw.reasoning) && { reasoning: raw.reasoning },
		};
	}
	if (data.lang !== undefined && data.lang !== null && data.lang !== '' && data.lang !== 'zh' && data.lang !== 'en')
		throw new Error('lang 只能是 zh 或 en');
	const lceda = optString(data.lceda, 'lceda');
	const community = optString(data.community, 'community');
	const proxy = globalProxy(data.proxy);
	const parts = ownParts(data.parts);
	if (data.checkpoints !== undefined && data.checkpoints !== null && data.checkpoints !== 'auto' && data.checkpoints !== 'off')
		throw new Error('checkpoints 只能是 auto 或 off');
	return { version: 1, channels, roles, ...lceda && { lceda }, ...community && { community }, ...(data.lang === 'zh' || data.lang === 'en') && { lang: data.lang }, ...proxy && { proxy }, ...(data.checkpoints === 'auto' || data.checkpoints === 'off') && { checkpoints: data.checkpoints }, ...parts && { parts } };
}

export function readUserConfig(path = configPath()): UserConfig {
	if (!existsSync(path))
		return emptyConfig();
	try {
		return validateConfig(JSON.parse(readFileSync(path, 'utf8')));
	}
	catch (error) {
		throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export function writeUserConfig(config: UserConfig, path = configPath()): UserConfig {
	const clean = validateConfig(config);
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	try {
		writeFileSync(tmp, `${JSON.stringify(clean, null, '\t')}\n`, { encoding: 'utf8', mode: 0o600 });
		renameSync(tmp, path);
	}
	catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
	return clean;
}

/** 给网页看的 key：只露头尾 */
export function maskKey(key: string): string {
	if (!key)
		return '';
	return key.length > 12 ? `${key.slice(0, 3)}…${key.slice(-4)}` : '…';
}

/** 网页拿到的配置：key 打码 */
export function publicConfig(config: UserConfig): UserConfig {
	return { ...config, channels: config.channels.map(c => ({ ...c, apiKey: maskKey(c.apiKey) })) };
}

export function restoreKeys<T extends Pick<Channel, 'id' | 'apiKey'>>(channels: T[], stored: Channel[]): T[] {
	return channels.map((c) => {
		const old = stored.find(s => s.id === c.id);
		return old && c.apiKey === maskKey(old.apiKey) ? { ...c, apiKey: old.apiKey } : c;
	});
}

export interface ResolvedRole {
	channel: Channel;
	model: string;
	llm: LlmConfig;
	contextWindow?: number;
	vision?: boolean;
}

export function resolveRole(config: UserConfig, role: RoleId, session?: string): ResolvedRole | undefined {
	const choice = config.roles[role];
	const channel = choice && config.channels.find(c => c.id === choice.channel);
	if (!choice || !channel || (!channel.apiKey && !channel.baseUrl))
		return undefined;
	const contextWindow = channel.models.find(m => m.id === choice.model)?.contextWindow;
	return {
		channel,
		model: choice.model,
		llm: channelConfig({ ...channel, reasoning: choice.reasoning ?? channel.reasoning }, choice.model, session),
		...contextWindow && { contextWindow },
		...choice.vision !== undefined && { vision: choice.vision },
	};
}

/** 找渠道：id 或名称（不分大小写） */
export function findChannel(config: UserConfig, name: string): Channel | undefined {
	const q = name.trim().toLowerCase();
	return config.channels.find(c => c.id === name) ?? config.channels.find(c => c.name.trim().toLowerCase() === q);
}

export function setRoleEffort(config: UserConfig, role: RoleId, level: string): UserConfig {
	const choice = config.roles[role];
	if (!choice)
		throw new Error(`${role} 还没配模型，先用 /model ${role} <渠道>/<模型> 或配置页`);
	const channel = config.channels.find(c => c.id === choice.channel);
	if (channel?.kind === 'anthropic')
		throw new Error('Anthropic 接口目前不支持调推理强度');
	const clear = level === 'default' || level === 'auto';
	if (!clear && !EFFORTS.includes(level as ReasoningEffort))
		throw new Error(`推理强度只能是 ${EFFORTS.join(' / ')} 或 default`);
	const { reasoning: _, ...rest } = choice;
	return { ...config, roles: { ...config.roles, [role]: clear ? rest : { ...rest, reasoning: level as ReasoningEffort } } };
}

export function setRoleModel(config: UserConfig, role: RoleId, spec: string): UserConfig {
	if (spec === 'none' || spec === '-') {
		if (role === 'designer')
			throw new Error('主设计师必须配');
		const { [role]: _, ...roles } = config.roles;
		return { ...config, roles };
	}
	const cut = spec.indexOf('/');
	if (cut <= 0 || cut === spec.length - 1)
		throw new Error('格式是 <渠道>/<模型>，例如 DeepSeek/deepseek-chat');
	const channel = findChannel(config, spec.slice(0, cut));
	if (!channel)
		throw new Error(`没有叫「${spec.slice(0, cut)}」的渠道；有：${config.channels.map(c => c.name || c.id).join('、') || '（还没有渠道）'}`);
	const model = spec.slice(cut + 1).trim();
	const channels = config.channels.map(c => c !== channel
		? c
		: { ...c, models: c.models.some(m => m.id === model) ? c.models : [...c.models, { id: model }], enabled: c.enabled.includes(model) ? c.enabled : [...c.enabled, model] });
	const old = config.roles[role];
	return { ...config, channels, roles: { ...config.roles, [role]: { ...old, channel: channel.id, model } } };
}
