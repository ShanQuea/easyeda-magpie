import type { Channel, RoleId } from '@jlc-magpie/agent';
import type { UserConfig } from '@jlc-magpie/cli/src/user-config';
import { PRESETS, ROLES } from '@jlc-magpie/agent';
import { vendorOf } from '@jlc-magpie/cli/src/roles';
import { maskKey } from '@jlc-magpie/cli/src/user-config';

export interface ChannelView {
	id: string;
	name: string;
	kind: Channel['kind'];
	baseUrl: string;
	host: string;
	/** 打码的密钥，没填就是空 */
	key: string;
	/** 勾上的模型，加上角色正在用的 */
	enabled: string[];
	/** 上次问到的全部模型 */
	models: string[];
	proxy: string;
	usedBy: Array<{ id: RoleId; name: string; model: string }>;
}

export function channelViews(c: UserConfig): ChannelView[] {
	return c.channels.map((x) => {
		const usedBy = ROLES.flatMap(r => c.roles[r.id]?.channel === x.id ? [{ id: r.id, name: r.zh, model: c.roles[r.id]!.model }] : []);
		return { id: x.id, name: x.name || x.id, kind: x.kind, baseUrl: x.baseUrl ?? '', host: vendorOf(x), key: maskKey(x.apiKey), enabled: [...new Set([...x.enabled, ...usedBy.map(u => u.model)])], models: x.models.map(m => m.id), proxy: x.proxy ?? '', usedBy };
	});
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function draftChannel(c: UserConfig, b: any): Channel {
	const old = c.channels.find(x => x.id === b?.id);
	if (b?.id && !old)
		throw new Error('这一家已经不在了');
	const preset = old ? undefined : PRESETS.find(p => p.id === b?.preset);
	const name = str(b?.name, 60) || old?.name || preset?.name;
	if (!name)
		throw new Error('给它起个名字');
	const kind = (['anthropic', 'openai', 'responses'] as const).find(k => k === b?.kind) ?? old?.kind ?? preset?.kind ?? 'openai';
	const baseUrl = typeof b?.baseUrl === 'string' ? str(b.baseUrl, 500) : old?.baseUrl ?? preset?.baseUrl ?? '';
	if (baseUrl && !/^https?:\/\/[^\s/]+/i.test(baseUrl))
		throw new Error('地址要以 http:// 或 https:// 开头');
	if (!baseUrl && kind !== 'anthropic')
		throw new Error('还没填地址');
	const apiKey = str(b?.apiKey, 500) || old?.apiKey || '';
	// 自己电脑上跑的模型不要密钥
	if (!apiKey && !/^https?:\/\/(?:localhost|127\.|192\.168\.|10\.)/i.test(baseUrl))
		throw new Error('还没填密钥');
	const ids = (v: unknown) => (Array.isArray(v) ? [...new Set(v.map(m => str(m, 200)).filter(Boolean))].slice(0, 2000) : undefined);
	const known = new Map((old?.models ?? []).map(m => [m.id, m]));
	let id = old?.id;
	for (let n = 1; !id; n++) {
		const next = `desktop-${preset?.id ?? 'custom'}${n > 1 ? `-${n}` : ''}`;
		if (!c.channels.some(x => x.id === next))
			id = next;
	}
	const { baseUrl: _, proxy: __, ...rest } = old ?? { cacheKey: preset?.cacheKey };
	const proxy = typeof b?.proxy === 'string' ? str(b.proxy, 300) : old?.proxy;
	return { ...rest, id, name, kind, ...baseUrl && { baseUrl }, apiKey, models: ids(b?.models)?.map(m => known.get(m) ?? { id: m }) ?? old?.models ?? [], enabled: ids(b?.enabled) ?? old?.enabled ?? [], ...proxy && { proxy } };
}

/** 存一家。还没有主设计师时顺手让它上岗 */
export function putChannel(c: UserConfig, b: any): UserConfig {
	const channel = draftChannel(c, b);
	if (!channel.enabled.length)
		throw new Error('至少勾一个模型');
	const at = c.channels.findIndex(x => x.id === channel.id);
	const channels = at < 0 ? [...c.channels, channel] : c.channels.map((x, i) => (i === at ? channel : x));
	const lead = c.roles.designer && channels.some(x => x.id === c.roles.designer!.channel);
	return { ...c, channels, roles: lead ? c.roles : { ...c.roles, designer: { channel: channel.id, model: channel.enabled[0]! } } };
}

/** 删一家，用着它的角色一起空出来 */
export function dropChannel(c: UserConfig, id: string): UserConfig {
	return { ...c, channels: c.channels.filter(x => x.id !== id), roles: Object.fromEntries(Object.entries(c.roles).filter(([, r]) => r.channel !== id)) };
}
