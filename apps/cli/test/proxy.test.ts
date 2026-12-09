import type { AddressInfo, Socket } from 'node:net';
import type { ConfigServer } from '../src/config-server';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, ProxyAgent, Socks5ProxyAgent } from 'undici';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startConfigServer } from '../src/config-server';
import { bypassed, concreteProxyUrl, createNetwork, describeRoute, detectProxy, dispatcherFor, envProxy, normalizeProxyUrl, parseWinProxyRegistry, resolveRoute, systemFromWin } from '../src/proxy';
import { validateConfig, writeUserConfig } from '../src/user-config';

describe('代理地址规整', () => {
	it.each([
		['localhost:7897', 'http://localhost:7897'],
		['127.0.0.1:7897', 'http://127.0.0.1:7897'],
		['http://localhost:7897', 'http://localhost:7897'],
		['http://localhost:7897/', 'http://localhost:7897'],
		['socks5://localhost:7897', 'socks5://localhost:7897'],
		['socks://127.0.0.1:1080', 'socks5://127.0.0.1:1080'],
		['https://proxy.corp:8443', 'https://proxy.corp:8443'],
		['[::1]:7897', 'http://[::1]:7897'],
		['  http://user:pa%40ss@10.0.0.2:3128  ', 'http://user:pa%40ss@10.0.0.2:3128'],
		['http://proxy:80', 'http://proxy:80'],
	])('%s → %s', (input, out) => {
		expect(normalizeProxyUrl(input)).toBe(out);
	});

	it.each([
		['7897', /只有端口.*127\.0\.0\.1:7897/],
		['localhost:', /缺端口/],
		['localhost', /缺端口/],
		['ftp://x:21', /不支持 ftp/],
		['http://x:99999', /1–65535/],
		['', /空/],
	])('拒绝 %s', (input, message) => {
		expect(() => normalizeProxyUrl(input)).toThrow(message);
	});

	it('配置里的代理按同样规则规整和校验', () => {
		const config = validateConfig({ proxy: { mode: 'manual', url: 'localhost:7897' }, channels: [{ id: 'a', kind: 'openai', apiKey: 'k', proxy: '127.0.0.1:7890' }, { id: 'b', kind: 'openai', apiKey: 'k', proxy: 'inherit' }, { id: 'c', kind: 'openai', apiKey: 'k', proxy: 'off' }] });
		expect(config.proxy).toEqual({ mode: 'manual', url: 'http://localhost:7897' });
		expect(config.channels.map(c => c.proxy)).toEqual(['http://127.0.0.1:7890', undefined, 'off']);
		expect(() => validateConfig({ proxy: { mode: 'manual' } })).toThrow(/要填地址/);
		expect(() => validateConfig({ proxy: { mode: 'pac' } })).toThrow(/mode/);
		expect(() => validateConfig({ channels: [{ id: 'a', kind: 'openai', apiKey: 'k', proxy: '7897' }] })).toThrow(/channels\[0\]\.proxy/);
	});
});

describe('不走代理的主机', () => {
	it('nO_PROXY 和 ProxyOverride 的写法', () => {
		expect(bypassed('api.deepseek.com', ['.deepseek.com'])).toBe(true);
		expect(bypassed('deepseek.com', ['deepseek.com'])).toBe(true);
		expect(bypassed('notdeepseek.com', ['deepseek.com'])).toBe(false);
		expect(bypassed('192.168.1.5', ['192.168.*'])).toBe(true);
		expect(bypassed('intranet', ['<local>'])).toBe(true);
		expect(bypassed('api.openai.com', ['<local>', 'localhost'])).toBe(false);
		expect(bypassed('anything', ['*'])).toBe(true);
		expect(bypassed('a.b.cn', ['*.cn'])).toBe(true);
		expect(bypassed('x.com', ['x.com:443'])).toBe(true);
	});
});

describe('windows 系统代理', () => {
	const SIMPLE = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    DisableCachingOfSSLPages    REG_DWORD    0x0
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7897
    ProxyOverride    REG_SZ    localhost;127.*;192.168.*;<local>
`;
	const PER_PROTOCOL = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892
`;
	const SOCKS_ONLY = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    socks=127.0.0.1:1080
`;
	const DISABLED = `
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:7897
`;

	it('读出开关、地址和例外', () => {
		expect(parseWinProxyRegistry(SIMPLE)).toEqual({ enabled: true, server: '127.0.0.1:7897', override: 'localhost;127.*;192.168.*;<local>' });
		expect(systemFromWin(parseWinProxyRegistry(SIMPLE))).toEqual({ source: 'registry', http: 'http://127.0.0.1:7897', https: 'http://127.0.0.1:7897', bypass: ['localhost', '127.*', '192.168.*', '<local>'] });
	});

	it('按协议分开写的', () => {
		expect(systemFromWin(parseWinProxyRegistry(PER_PROTOCOL))).toMatchObject({ http: 'http://127.0.0.1:7890', https: 'http://127.0.0.1:7891' });
		expect(systemFromWin(parseWinProxyRegistry(SOCKS_ONLY))).toMatchObject({ http: 'socks5://127.0.0.1:1080', https: 'socks5://127.0.0.1:1080' });
	});

	it('关着就当没有', () => {
		expect(systemFromWin(parseWinProxyRegistry(DISABLED))).toBeUndefined();
		expect(systemFromWin(parseWinProxyRegistry(''))).toBeUndefined();
	});

	it('探测只读注册表、连本机端口，不联网', async () => {
		const calls: string[][] = [];
		const probed: string[] = [];
		const report = await detectProxy(async (file, args) => {
			calls.push([file, ...args]);
			return { stdout: SIMPLE };
		}, { HTTPS_PROXY: 'localhost:7897', NO_PROXY: 'example.com' }, async (host, port) => {
			probed.push(`${host}:${port}`);
			return port === 7897;
		});
		if (process.platform === 'win32') {
			expect(calls).toEqual([['reg', 'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings']]);
			expect(report.system?.https).toBe('http://127.0.0.1:7897');
		}
		expect(report.env).toEqual({ source: 'env', https: 'http://localhost:7897', bypass: ['example.com'] });
		expect(probed.every(p => p.startsWith('127.0.0.1:'))).toBe(true);
		expect(report.suggestions).toEqual([{ url: 'http://127.0.0.1:7897', client: 'Clash Verge' }]);
	});
});

describe('走哪条路', () => {
	const system = { source: 'registry' as const, http: 'http://127.0.0.1:7890', https: 'http://127.0.0.1:7890', bypass: ['*.deepseek.com', 'deepseek.com'] };
	const env = envProxy({ HTTPS_PROXY: 'http://10.0.0.1:3128', NO_PROXY: '.aliyuncs.com' });
	const all = { system, env, global: { mode: 'manual' as const, url: 'http://127.0.0.1:7897' } };
	const claude = 'https://api.anthropic.com/v1/messages';

	it('优先级：flag > 渠道 > 全局手动 > 系统 > 环境变量', () => {
		expect(resolveRoute(claude, { ...all, flag: 'socks5://127.0.0.1:1080', channel: 'off' })).toEqual({ kind: 'proxy', url: 'socks5://127.0.0.1:1080', source: 'flag' });
		expect(resolveRoute(claude, { ...all, flag: 'off' })).toEqual({ kind: 'direct', reason: 'flag' });
		expect(resolveRoute(claude, { ...all, channel: 'localhost:7891' })).toEqual({ kind: 'proxy', url: 'http://localhost:7891', source: 'channel' });
		expect(resolveRoute(claude, { ...all, channel: 'off' })).toEqual({ kind: 'direct', reason: 'channel' });
		expect(resolveRoute(claude, { ...all, channel: 'inherit' })).toEqual({ kind: 'proxy', url: 'http://127.0.0.1:7897', source: 'manual' });
		expect(resolveRoute(claude, { system, env })).toEqual({ kind: 'proxy', url: 'http://127.0.0.1:7890', source: 'system' });
		expect(resolveRoute(claude, { env })).toEqual({ kind: 'proxy', url: 'http://10.0.0.1:3128', source: 'env' });
		expect(resolveRoute(claude, {})).toEqual({ kind: 'direct', reason: 'none' });
		expect(resolveRoute(claude, { ...all, global: { mode: 'off' } })).toEqual({ kind: 'direct', reason: 'global' });
	});

	it('--proxy system 跳过渠道和全局设置', () => {
		expect(resolveRoute(claude, { ...all, flag: 'system', channel: 'off' })).toMatchObject({ source: 'system' });
	});

	it('系统和环境变量的例外直连；本机永远直连', () => {
		expect(resolveRoute('https://api.deepseek.com/v1', { system, env })).toEqual({ kind: 'direct', reason: 'bypass' });
		expect(resolveRoute('https://dashscope.aliyuncs.com/v1', { env })).toEqual({ kind: 'direct', reason: 'bypass' });
		for (const local of ['http://127.0.0.1:3579/x', 'http://localhost:9000', 'http://[::1]:80/'])
			expect(resolveRoute(local, { ...all, flag: 'http://p:1', channel: 'http://p:2' })).toEqual({ kind: 'direct', reason: 'local' });
	});

	it('环境变量：http 目标用 HTTP_PROXY，ALL_PROXY 兜底，小写也认', () => {
		const e = envProxy({ http_proxy: 'localhost:8080', ALL_PROXY: 'socks5://127.0.0.1:1080' });
		expect(resolveRoute('http://example.com', { env: e })).toMatchObject({ url: 'http://localhost:8080' });
		expect(resolveRoute('https://example.com', { env: e })).toMatchObject({ url: 'socks5://127.0.0.1:1080' });
		expect(envProxy({ HTTPS_PROXY: 'garbage' })).toBeUndefined();
	});

	it('描述', () => {
		expect(describeRoute({ kind: 'direct', reason: 'none' })).toBe('直连');
		expect(describeRoute({ kind: 'proxy', url: 'http://u:secret@127.0.0.1:7890', source: 'manual' })).toBe('代理 http://u:***@127.0.0.1:7890');
	});
});

describe('dispatcher', () => {
	it('localhost 先试 127.0.0.1，不通再试 ::1', async () => {
		expect(await concreteProxyUrl('http://localhost:7897', async host => host === '127.0.0.1')).toBe('http://127.0.0.1:7897');
		expect(await concreteProxyUrl('http://localhost:7897', async host => host === '::1')).toBe('http://[::1]:7897');
		expect(await concreteProxyUrl('socks5://localhost:1080', async () => true)).toBe('socks5://127.0.0.1:1080');
		expect(await concreteProxyUrl('http://10.0.0.1:3128', async () => false)).toBe('http://10.0.0.1:3128');
	});

	it('按路选：直连 Agent、http 代理 ProxyAgent、socks5 Socks5ProxyAgent，同一地址复用', async () => {
		expect(await dispatcherFor({ kind: 'direct', reason: 'none' })).toBeInstanceOf(Agent);
		const a = await dispatcherFor({ kind: 'proxy', url: 'http://10.255.0.1:3128', source: 'manual' });
		expect(a).toBeInstanceOf(ProxyAgent);
		expect(await dispatcherFor({ kind: 'proxy', url: 'http://10.255.0.1:3128', source: 'manual' })).toBe(a);
		expect(await dispatcherFor({ kind: 'proxy', url: 'socks5://10.255.0.1:1080', source: 'manual' })).toBeInstanceOf(Socks5ProxyAgent);
	});
});

describe('测试代理：本机 CONNECT 代理，地址写 localhost:端口', () => {
	let target: ReturnType<typeof createServer>;
	let proxy: ReturnType<typeof createServer>;
	let server: ConfigServer;
	let dir: string;
	const tunnels: string[] = [];
	const sockets = new Set<Socket>();

	beforeAll(async () => {
		// 目标：只回 204 的本机服务
		target = createServer((req, res) => {
			res.writeHead(req.url === '/generate_204' ? 204 : 404);
			res.end();
		});
		await new Promise<void>(r => target.listen(0, '127.0.0.1', r));
		const targetPort = (target.address() as AddressInfo).port;
		proxy = createServer((_req, res) => {
			res.writeHead(405);
			res.end();
		});
		proxy.on('connect', (req, client: Socket, head) => {
			tunnels.push(req.url ?? '');
			const upstream = connect(targetPort, '127.0.0.1', () => {
				client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
				upstream.write(head);
				upstream.pipe(client);
				client.pipe(upstream);
			});
			for (const s of [client, upstream]) {
				sockets.add(s);
				s.on('error', () => {});
				s.on('close', () => sockets.delete(s));
			}
		});
		await new Promise<void>(r => proxy.listen(0, '127.0.0.1', r));
		const proxyPort = (proxy.address() as AddressInfo).port;
		dir = mkdtempSync(join(tmpdir(), 'magpie-proxy-'));
		const path = join(dir, 'config.json');
		writeUserConfig(validateConfig({ proxy: { mode: 'manual', url: `localhost:${proxyPort}` } }), path);
		server = await startConfigServer({
			path,
			proxyTestUrl: 'http://magpie.test/generate_204',
			network: async p => createNetwork({ global: p }),
			detectProxy: async () => ({ suggestions: [] }),
		});
	});

	afterAll(async () => {
		await server.close();
		for (const s of sockets)
			s.destroy();
		await new Promise(r => proxy.close(r));
		await new Promise(r => target.close(r));
		rmSync(dir, { recursive: true, force: true });
	});

	it('经代理连上，报延迟和路线', async () => {
		const reply = await new Promise<any>((resolve, reject) => {
			const req = request({ host: '127.0.0.1', port: server.port, method: 'POST', path: '/api/proxy/test', headers: { 'host': `127.0.0.1:${server.port}`, 'x-magpie-token': server.token, 'content-type': 'application/json' } }, (res) => {
				let text = '';
				res.on('data', (c: string | Uint8Array) => text += String(c));
				res.on('end', () => resolve(JSON.parse(text)));
			});
			req.on('error', reject);
			req.end('{}');
		});
		expect(reply).toMatchObject({ ok: true, status: 204, target: 'http://magpie.test/generate_204' });
		expect(reply.route).toMatch(/^代理 http:\/\/localhost:\d+$/);
		expect(typeof reply.latency).toBe('number');
		expect(tunnels).toEqual(['magpie.test:80']);
	});
});
