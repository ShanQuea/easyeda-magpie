import type { Transport } from '@jlc-magpie/agent';
import type { Dispatcher } from 'undici';
import { connect } from 'node:net';
import process from 'node:process';
import { Agent, ProxyAgent, Socks5ProxyAgent, fetch as undiciFetch } from 'undici';

export type ProxyMode = 'off' | 'system' | 'manual';

export interface ProxySettings {
	mode: ProxyMode;
	/** 手动模式的地址，存规整后的形式 */
	url?: string;
}

export interface SystemProxy {
	source: 'registry' | 'env';
	http?: string;
	https?: string;
	bypass: string[];
}

export type Route
	= | { kind: 'direct'; reason: 'local' | 'flag' | 'channel' | 'global' | 'bypass' | 'none' }
		| { kind: 'proxy'; url: string; source: 'flag' | 'channel' | 'manual' | 'system' | 'env' };

export interface RouteInputs {
	flag?: string;
	channel?: string;
	global?: ProxySettings;
	/** Windows 系统代理，开着才有 */
	system?: SystemProxy;
	/** 环境变量里的代理 */
	env?: SystemProxy;
}

const SCHEMES = new Set(['http:', 'https:', 'socks5:', 'socks:']);

export function normalizeProxyUrl(input: string): string {
	const raw = input.trim();
	if (!raw)
		throw new Error('代理地址是空的');
	if (/^\d+$/.test(raw))
		throw new Error(`「${raw}」只有端口，要写成 127.0.0.1:${raw} 或 localhost:${raw}`);
	const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw);
	const text = scheme ? raw : `http://${raw}`;
	if (scheme && !SCHEMES.has(`${scheme[1]!.toLowerCase()}:`))
		throw new Error(`不支持 ${scheme[1]}:// 代理，只支持 http://、https://、socks5://`);
	const authority = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/)[0]!;
	const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
	const port = /:(\d{1,5})$/.exec(hostPort)?.[1];
	if (!port)
		throw new Error(`「${raw}」缺端口，例如 localhost:7897 或 http://127.0.0.1:7890`);
	if (Number(port) < 1 || Number(port) > 65535)
		throw new Error(`端口 ${port} 不对，要在 1–65535 之间`);
	let url: URL;
	try {
		url = new URL(text);
	}
	catch {
		throw new Error(`「${raw}」不是合法的代理地址`);
	}
	if (!url.hostname)
		throw new Error(`「${raw}」缺主机名`);
	const protocol = url.protocol === 'socks:' ? 'socks5:' : url.protocol;
	const auth = url.username ? `${url.username}${url.password ? `:${url.password}` : ''}@` : '';
	return `${protocol}//${auth}${url.hostname}:${port}`;
}

/** 显示用：藏掉密码 */
export function displayProxy(url: string): string {
	return url.replace(/\/\/([^:@/]+):[^@/]+@/, '//$1:***@');
}

/** 本机地址永远直连 */
export function isLocalHost(host: string): boolean {
	const h = host.toLowerCase().replace(/^\[|\]$/g, '');
	return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\./.test(h) || h === '0.0.0.0';
}

export function bypassed(host: string, list: string[]): boolean {
	const h = host.toLowerCase().replace(/^\[|\]$/g, '');
	for (const raw of list) {
		const entry = raw.trim().toLowerCase();
		if (!entry)
			continue;
		if (entry === '*')
			return true;
		if (entry === '<local>') {
			if (!h.includes('.') && !h.includes(':'))
				return true;
			continue;
		}
		const name = entry.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
		if (name.includes('*')) {
			const re = new RegExp(`^${name.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
			if (re.test(h))
				return true;
			continue;
		}
		const bare = name.replace(/^\./, '');
		if (h === bare || h.endsWith(`.${bare}`))
			return true;
	}
	return false;
}

function pickSystem(proxy: SystemProxy | undefined, target: URL): string | undefined {
	if (!proxy || bypassed(target.hostname, proxy.bypass))
		return undefined;
	return target.protocol === 'https:' ? proxy.https ?? proxy.http : proxy.http;
}

/** 这次请求走哪条路，纯函数 */
export function resolveRoute(target: string, inputs: RouteInputs): Route {
	const url = new URL(target);
	if (isLocalHost(url.hostname))
		return { kind: 'direct', reason: 'local' };
	const flag = inputs.flag?.trim();
	if (flag === 'off')
		return { kind: 'direct', reason: 'flag' };
	if (flag && flag !== 'system')
		return { kind: 'proxy', url: normalizeProxyUrl(flag), source: 'flag' };
	if (flag !== 'system') {
		const channel = inputs.channel?.trim();
		if (channel === 'off')
			return { kind: 'direct', reason: 'channel' };
		if (channel && channel !== 'inherit')
			return { kind: 'proxy', url: normalizeProxyUrl(channel), source: 'channel' };
		if (inputs.global?.mode === 'off')
			return { kind: 'direct', reason: 'global' };
		if (inputs.global?.mode === 'manual' && inputs.global.url)
			return { kind: 'proxy', url: normalizeProxyUrl(inputs.global.url), source: 'manual' };
	}
	for (const [proxy, source] of [[inputs.system, 'system'], [inputs.env, 'env']] as const) {
		if (!proxy)
			continue;
		if (bypassed(url.hostname, proxy.bypass))
			return { kind: 'direct', reason: 'bypass' };
		const picked = pickSystem(proxy, url);
		if (picked)
			return { kind: 'proxy', url: picked, source };
	}
	return { kind: 'direct', reason: 'none' };
}

export function describeRoute(route: Route): string {
	return route.kind === 'direct' ? '直连' : `代理 ${displayProxy(route.url)}`;
}

/** 环境变量里的代理；值不合法就忽略 */
export function envProxy(env: Record<string, string | undefined>): SystemProxy | undefined {
	const get = (...names: string[]) => names.map(n => env[n] ?? env[n.toLowerCase()]).find(v => v && v.trim());
	const tidy = (v: string | undefined) => {
		try {
			return v ? normalizeProxyUrl(v) : undefined;
		}
		catch {
			return undefined;
		}
	};
	const all = tidy(get('ALL_PROXY'));
	const https = tidy(get('HTTPS_PROXY')) ?? all;
	const http = tidy(get('HTTP_PROXY')) ?? all;
	if (!https && !http)
		return undefined;
	return { source: 'env', ...http && { http }, ...https && { https }, bypass: (get('NO_PROXY') ?? '').split(/[,\s]+/).filter(Boolean) };
}

export interface WinProxy {
	enabled: boolean;
	server?: string;
	override?: string;
}

export function parseWinProxyRegistry(stdout: string): WinProxy {
	const value = (name: string) => new RegExp(`^\\s+${name}\\s+REG_\\w+\\s+(\\S.*)$`, 'im').exec(stdout)?.[1]?.trim();
	const enable = value('ProxyEnable');
	return {
		enabled: !!enable && Number(enable) !== 0,
		...value('ProxyServer') && { server: value('ProxyServer') },
		...value('ProxyOverride') && { override: value('ProxyOverride') },
	};
}

export function systemFromWin(win: WinProxy): SystemProxy | undefined {
	if (!win.enabled || !win.server)
		return undefined;
	const tidy = (v: string | undefined, scheme = 'http') => {
		if (!v)
			return undefined;
		try {
			return normalizeProxyUrl(/:\/\//.test(v) ? v : `${scheme}://${v}`);
		}
		catch {
			return undefined;
		}
	};
	let http: string | undefined;
	let https: string | undefined;
	if (win.server.includes('=')) {
		const parts = Object.fromEntries(win.server.split(';').map((p) => {
			const [k = '', ...v] = p.split('=');
			return [k.trim().toLowerCase(), v.join('=').trim()];
		}));
		http = tidy(parts.http);
		https = tidy(parts.https) ?? http;
		const socks = tidy(parts.socks, 'socks5');
		http ??= socks;
		https ??= socks;
	}
	else {
		http = https = tidy(win.server);
	}
	if (!http && !https)
		return undefined;
	return { source: 'registry', ...http && { http }, ...https && { https }, bypass: (win.override ?? '').split(';').filter(Boolean) };
}

export const COMMON_PORTS: Array<{ port: number; client: string }> = [
	{ port: 7890, client: 'Clash' },
	{ port: 7897, client: 'Clash Verge' },
	{ port: 10809, client: 'v2rayN' },
];

export function probePort(host: string, port: number, timeout = 300): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect({ host, port });
		const done = (ok: boolean) => {
			socket.destroy();
			resolve(ok);
		};
		socket.setTimeout(timeout, () => done(false));
		socket.once('connect', () => done(true));
		socket.once('error', () => done(false));
	});
}

export async function concreteProxyUrl(url: string, probe = probePort): Promise<string> {
	const u = new URL(url);
	if (u.hostname !== 'localhost')
		return url;
	const port = Number(u.port || (u.protocol === 'https:' ? 443 : u.protocol === 'http:' ? 80 : 1080));
	u.hostname = await probe('127.0.0.1', port) ? '127.0.0.1' : await probe('::1', port) ? '[::1]' : '127.0.0.1';
	return u.toString().replace(/\/$/, '');
}

const direct = new Agent();
const dispatchers = new Map<string, Promise<Dispatcher>>();

/** 每个代理地址一个连接池，留着复用 */
export function dispatcherFor(route: Route): Promise<Dispatcher> {
	if (route.kind === 'direct')
		return Promise.resolve(direct);
	let pending = dispatchers.get(route.url);
	if (!pending) {
		pending = concreteProxyUrl(route.url).then(url => /^socks/i.test(url) ? new Socks5ProxyAgent(url) : new ProxyAgent(url));
		pending.catch(() => dispatchers.delete(route.url));
		dispatchers.set(route.url, pending);
	}
	return pending;
}

export interface Network {
	route: (target: string, channelProxy?: string) => Route;
	transport: (channelProxy?: string) => Transport;
}

export function routedFetch(route: Route): typeof undiciFetch {
	return (async (url, init) => undiciFetch(url, { ...init, dispatcher: await dispatcherFor(route) })) as typeof undiciFetch;
}

export function createNetwork(inputs: Omit<RouteInputs, 'channel'>): Network {
	const route = (target: string, channelProxy?: string) => resolveRoute(target, { ...inputs, channel: channelProxy });
	return {
		route,
		transport: channelProxy => async (url, { method = 'POST', headers, body, onChunk, signal }) => {
			const res = await routedFetch(route(url, channelProxy))(url, { method, headers, body, signal });
			if (!onChunk || !res.ok || !res.body)
				return { status: res.status, body: await res.text() };
			const reader = res.body.getReader();
			const decoder = new TextDecoder();
			let all = '';
			for (;;) {
				const { done, value } = await reader.read();
				const text = done ? decoder.decode() : decoder.decode(value, { stream: true });
				if (text) {
					all += text;
					onChunk(text);
				}
				if (done)
					return { status: res.status, body: all };
			}
		},
	};
}

export async function readSystemProxy(run: (file: string, args: string[], timeout: number) => Promise<{ stdout: string } | undefined>, platform = process.platform): Promise<SystemProxy | undefined> {
	if (platform !== 'win32')
		return undefined;
	const reply = await run('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], 5_000);
	return reply ? systemFromWin(parseWinProxyRegistry(reply.stdout)) : undefined;
}

export interface ProxyReport {
	env?: SystemProxy;
	system?: SystemProxy;
	/** 本机开着的常见代理端口 */
	suggestions: Array<{ url: string; client: string }>;
}

export async function detectProxy(run: Parameters<typeof readSystemProxy>[0], env: Record<string, string | undefined> = process.env, probe = probePort): Promise<ProxyReport> {
	const [system, open] = await Promise.all([
		readSystemProxy(run),
		Promise.all(COMMON_PORTS.map(async p => await probe('127.0.0.1', p.port) ? p : undefined)),
	]);
	const e = envProxy(env);
	return {
		...e && { env: e },
		...system && { system },
		suggestions: open.flatMap(p => p ? [{ url: `http://127.0.0.1:${p.port}`, client: p.client }] : []),
	};
}

export async function loadNetwork(global: ProxySettings | undefined, flag: string | undefined, run: Parameters<typeof readSystemProxy>[0], env: Record<string, string | undefined> = process.env): Promise<Network> {
	const wantsSystem = flag === 'system' || (!flag && (global?.mode ?? 'system') === 'system');
	const system = wantsSystem ? await readSystemProxy(run).catch(() => undefined) : undefined;
	return createNetwork({ flag, global, system, env: wantsSystem ? envProxy(env) : undefined });
}
