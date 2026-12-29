import type { Transport } from '@jlc-magpie/agent';
import type { ConfigServer } from '../src/config-server';
import type { UserConfig } from '../src/user-config';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { tools } from '@jlc-magpie/agent';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startConfigServer } from '../src/config-server';
import { buildTeam, chooseDesigner, formatTeam, vendorOf } from '../src/roles';
import { maskKey, ownPartsText, publicConfig, readUserConfig, resolveRole, restoreKeys, setRoleEffort, setRoleModel, validateConfig, writeUserConfig } from '../src/user-config';

const KEY = 'sk-test-1234567890abcdef';

function sample(): UserConfig {
	return {
		version: 1,
		channels: [
			{ id: 'ds', name: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com/v1', apiKey: KEY, models: [{ id: 'deepseek-chat', contextWindow: 64_000 }], enabled: ['deepseek-chat'] },
			{ id: 'cl', name: 'Claude', kind: 'anthropic', apiKey: 'sk-ant-abcdefghijklmnop', models: [{ id: 'claude-sonnet-5-5' }], enabled: ['claude-sonnet-5-5'] },
		],
		roles: { designer: { channel: 'cl', model: 'claude-sonnet-5-5' } },
	};
}

let dir: string;
let path: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'magpie-config-'));
	path = join(dir, '.magpie', 'config.json');
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe('配置文件', () => {
	it('没有文件就是空配置', () => {
		expect(readUserConfig(path)).toEqual({ version: 1, channels: [], roles: {} });
	});

	it('写进去再读出来一样，目录自动建、不留临时文件', () => {
		const config = { ...sample(), lceda: 'C:/lceda/lceda-pro.exe', lang: 'en' as const };
		writeUserConfig(config, path);
		expect(readUserConfig(path)).toEqual(config);
		expect(readdirSync(join(dir, '.magpie'))).toEqual(['config.json']);
		writeUserConfig({ ...config, lang: 'zh' }, path);
		expect(readUserConfig(path).lang).toBe('zh');
	});

	it('形状不对就抛错，写不进去也不动原文件', () => {
		writeUserConfig(sample(), path);
		const before = readFileSync(path, 'utf8');
		expect(() => writeUserConfig({ ...sample(), channels: [{ ...sample().channels[0]!, kind: 'gemini' as any }] }, path)).toThrow(/kind/);
		expect(readFileSync(path, 'utf8')).toBe(before);
		expect(() => validateConfig({ channels: [sample().channels[0], sample().channels[0]] })).toThrow(/重复/);
		expect(() => validateConfig({ roles: { designer: { channel: 1 } } })).toThrow(/designer/);
		expect(() => validateConfig({ lang: 'fr' })).toThrow(/lang/);
		expect(() => validateConfig([])).toThrow();
	});

	it('坏 JSON 报错带路径', () => {
		writeUserConfig(sample(), path);
		writeFileSync(path, '{oops');
		expect(() => readUserConfig(path)).toThrow(path);
	});

	it('不认识的角色和字段丢掉，没选全的卡当没配，vision 只留给主设计师', () => {
		const clean = validateConfig({ ...sample(), extra: 1, roles: { designer: { channel: 'cl', model: 'm', vision: false }, reader: { channel: 'ds', model: '' }, boss: { channel: 'cl', model: 'x' }, reviewer: { channel: 'ds', model: 'deepseek-chat', vision: false } } });
		expect(clean.roles).toEqual({ designer: { channel: 'cl', model: 'm', vision: false }, reviewer: { channel: 'ds', model: 'deepseek-chat' } });
		expect(clean).not.toHaveProperty('extra');
	});
});

describe('key 打码', () => {
	it('只露头尾，短 key 全藏', () => {
		expect(maskKey(KEY)).toBe('sk-…cdef');
		expect(maskKey('short')).toBe('…');
		expect(maskKey('')).toBe('');
		expect(publicConfig(sample()).channels.map(c => c.apiKey)).toEqual(['sk-…cdef', 'sk-…mnop']);
	});

	it('发回打码的样子就保留原 key，填了新值才替换', () => {
		const stored = sample().channels;
		const back = publicConfig(sample()).channels;
		expect(restoreKeys(back, stored).map(c => c.apiKey)).toEqual([KEY, 'sk-ant-abcdefghijklmnop']);
		back[0]!.apiKey = 'sk-new-key-000000000';
		expect(restoreKeys(back, stored)[0]!.apiKey).toBe('sk-new-key-000000000');
		// 新渠道没有旧 key 可还
		expect(restoreKeys([{ id: 'new', apiKey: 'sk-…cdef' }], stored)[0]!.apiKey).toBe('sk-…cdef');
	});
});

interface Reply {
	status: number;
	body: any;
	text: string;
}

function call(server: ConfigServer, method: string, path: string, options: { token?: string | null; host?: string; body?: unknown; type?: string } = {}): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const body = options.body === undefined ? undefined : JSON.stringify(options.body);
		const headers: Record<string, string> = { host: options.host ?? `127.0.0.1:${server.port}` };
		if (options.token !== null)
			headers['x-magpie-token'] = options.token ?? server.token;
		if (body !== undefined)
			headers['content-type'] = options.type ?? 'application/json';
		const req = request({ host: '127.0.0.1', port: server.port, method, path, headers }, (res) => {
			let text = '';
			res.setEncoding('utf8');
			res.on('data', (c: string) => text += c);
			res.on('end', () => {
				let parsed: any;
				try {
					parsed = JSON.parse(text);
				}
				catch {}
				resolve({ status: res.statusCode ?? 0, body: parsed, text });
			});
		});
		req.on('error', reject);
		req.end(body);
	});
}

describe('配置页服务', () => {
	let server: ConfigServer;
	let seen: Array<{ url: string; headers: Record<string, string>; body?: string }>;
	let saved: UserConfig[];
	let fail = false;
	let scans = 0;
	const transport: Transport = async (url, init) => {
		seen.push({ url, headers: init.headers, body: init.body });
		if (fail)
			return { status: 401, body: JSON.stringify({ error: { message: 'bad key' } }) };
		if (url.endsWith('/models'))
			return { status: 200, body: JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner', context_length: 128_000 }] }) };
		return { status: 200, body: JSON.stringify({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] }) };
	};

	beforeEach(async () => {
		seen = [];
		saved = [];
		fail = false;
		writeUserConfig(sample(), path);
		scans = 0;
		server = await startConfigServer({
			transport,
			path,
			onSave: c => saved.push(c),
			detect: async configured => ({ lceda: [{ path: configured ?? 'D:/lceda-pro/lceda-pro.exe', source: configured ? 'config' : 'dir', ok: true, version: String(++scans) }], sessions: [], projects: [], scannedAt: 0, ms: 1 }),
			verify: async p => ({ path: p, source: 'manual', ok: p.endsWith('lceda-pro.exe') }),
		});
	});
	afterEach(async () => {
		await server.close();
	});

	it('只听本机，地址里带令牌', () => {
		expect(server.url).toBe(`http://127.0.0.1:${server.port}/?t=${server.token}`);
		expect(server.token.length).toBeGreaterThanOrEqual(24);
	});

	it('没令牌、令牌错、Host 不对都拒绝', async () => {
		expect((await call(server, 'GET', '/api/config', { token: null })).status).toBe(403);
		expect((await call(server, 'GET', '/api/config', { token: 'nope' })).status).toBe(403);
		expect((await call(server, 'GET', '/api/config', { host: `evil.example:${server.port}` })).status).toBe(403);
		expect((await call(server, 'GET', '/api/config', { host: '127.0.0.1:1' })).status).toBe(403);
		expect((await call(server, 'GET', '/', { token: null })).status).toBe(403);
		expect((await call(server, 'GET', '/?t=wrong', { token: null })).status).toBe(403);
		const page = await call(server, 'GET', `/?t=${server.token}`, { token: null, host: `localhost:${server.port}` });
		expect(page.status).toBe(200);
		expect(page.text).toContain('<!doctype html>');
		expect(() => new Script(page.text.slice(page.text.indexOf('<script>') + 8, page.text.indexOf('</script>')))).not.toThrow();
		// 不引外部脚本和样式
		expect(page.text).not.toMatch(/<script[^>]+src=|<link[^>]+href=/);
	});

	it('给网页的配置 key 打码，带预设和角色卡', async () => {
		const r = await call(server, 'GET', '/api/config');
		expect(r.status).toBe(200);
		expect(r.text).not.toContain(KEY);
		expect(r.body.config.channels[0].apiKey).toBe('sk-…cdef');
		expect(r.body.roles.map((x: any) => x.id)).toEqual(['designer', 'reviewer', 'reader', 'vision']);
		expect(r.body.presets.some((p: any) => p.id === 'zhipu')).toBe(true);
	});

	it('保存：打码的 key 不变，新填的替换，不是 JSON 的拒绝', async () => {
		const { body } = await call(server, 'GET', '/api/config');
		const config = body.config;
		config.channels[1].apiKey = 'sk-ant-brand-new-key-1';
		config.roles.reviewer = { channel: 'ds', model: 'deepseek-chat' };
		const r = await call(server, 'POST', '/api/config', { body: { config } });
		expect(r.status).toBe(200);
		expect(r.text).not.toContain('brand-new');
		const disk = readUserConfig(path);
		expect(disk.channels.map(c => c.apiKey)).toEqual([KEY, 'sk-ant-brand-new-key-1']);
		expect(disk.roles.reviewer).toEqual({ channel: 'ds', model: 'deepseek-chat' });
		expect(saved).toHaveLength(1);
		expect((await call(server, 'POST', '/api/config', { body: { config }, type: 'text/plain' })).status).toBe(415);
		expect((await call(server, 'POST', '/api/config', { body: { config: { channels: 'x' } } })).status).toBe(400);
		expect(readUserConfig(path).channels).toHaveLength(2);
	});

	it('拉模型用存着的 key', async () => {
		const { body } = await call(server, 'GET', '/api/config');
		const r = await call(server, 'POST', '/api/models', { body: { channel: body.config.channels[0] } });
		expect(r.status).toBe(200);
		expect(r.body.models.map((m: any) => m.id)).toEqual(['deepseek-chat', 'deepseek-reasoner']);
		expect(seen[0]!.url).toBe('https://api.deepseek.com/v1/models');
		expect(seen[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
		fail = true;
		const bad = await call(server, 'POST', '/api/models', { body: { channel: body.config.channels[0] } });
		expect(bad.status).toBe(400);
		expect(bad.body.error).toContain('bad key');
	});

	it('测试按钮：发一句话，回延迟或错误', async () => {
		const { body } = await call(server, 'GET', '/api/config');
		const ok = await call(server, 'POST', '/api/test', { body: { channel: body.config.channels[0], model: 'deepseek-chat' } });
		expect(ok.body).toMatchObject({ ok: true, text: 'OK' });
		expect(typeof ok.body.latency).toBe('number');
		expect(JSON.parse(seen[0]!.body!).model).toBe('deepseek-chat');
		fail = true;
		const bad = await call(server, 'POST', '/api/test', { body: { channel: body.config.channels[0], model: 'deepseek-chat' } });
		expect(bad.body).toMatchObject({ ok: false, error: 'bad key' });
		expect((await call(server, 'POST', '/api/test', { body: { channel: body.config.channels[0] } })).status).toBe(400);
	});
});

describe('配置页服务：运行环境', () => {
	let server: ConfigServer;
	let scans = 0;
	beforeEach(async () => {
		scans = 0;
		writeUserConfig({ ...sample(), lceda: 'E:/x/lceda-pro.exe' }, path);
		server = await startConfigServer({
			transport: async () => ({ status: 500, body: '{}' }),
			path,
			detect: async configured => ({ lceda: [{ path: configured ?? '?', source: 'config', ok: true, version: String(++scans) }], sessions: [], projects: [], scannedAt: 0, ms: 1 }),
			verify: async p => ({ path: p, source: 'manual', ok: p.endsWith('lceda-pro.exe'), ...!p.endsWith('lceda-pro.exe') && { error: 'bad' } }),
			detectProxy: async () => ({ suggestions: [{ url: 'http://127.0.0.1:7897', client: 'Clash Verge' }] }),
		});
	});
	afterEach(async () => {
		await server.close();
	});

	it('扫一次缓存，重新扫描才再扫；带上配置里选的路径', async () => {
		const a = await call(server, 'GET', '/api/env');
		const b = await call(server, 'GET', '/api/env');
		expect(a.body.env.lceda[0]).toMatchObject({ path: 'E:/x/lceda-pro.exe', version: '1' });
		expect(a.body.env.proxy.suggestions[0].client).toBe('Clash Verge');
		expect(b.body.env.lceda[0].version).toBe('1');
		const c = await call(server, 'POST', '/api/env/scan', { body: {} });
		expect(c.body.env.lceda[0].version).toBe('2');
		expect((await call(server, 'GET', '/api/env', { token: 'x' })).status).toBe(403);
	});

	it('手动验证路径', async () => {
		expect((await call(server, 'POST', '/api/env/verify', { body: { path: 'C:/a/lceda-pro.exe' } })).body.candidate.ok).toBe(true);
		expect((await call(server, 'POST', '/api/env/verify', { body: { path: 'C:/a/notepad.exe' } })).body.candidate).toMatchObject({ ok: false, error: 'bad' });
		expect((await call(server, 'POST', '/api/env/verify', { body: {} })).status).toBe(400);
	});

	it('配置里带版本号', async () => {
		expect((await call(server, 'GET', '/api/config')).body.version).toMatch(/\d/);
	});
});

describe('/model 和 /effort', () => {
	it('按渠道名或 id 换模型，模型名里可以带斜杠，没勾选的顺手勾上', () => {
		const a = setRoleModel(sample(), 'reviewer', 'deepseek/deepseek-reasoner');
		expect(a.roles.reviewer).toEqual({ channel: 'ds', model: 'deepseek-reasoner' });
		expect(a.channels[0]!.enabled).toEqual(['deepseek-chat', 'deepseek-reasoner']);
		const b = setRoleModel(a, 'designer', 'ds/anthropic/claude-x');
		expect(b.roles.designer).toEqual({ channel: 'ds', model: 'anthropic/claude-x' });
		expect(setRoleModel(b, 'reviewer', 'none').roles.reviewer).toBeUndefined();
		expect(() => setRoleModel(b, 'designer', 'none')).toThrow(/主设计师/);
		expect(() => setRoleModel(b, 'reader', 'nobody/x')).toThrow(/没有叫/);
		expect(() => setRoleModel(b, 'reader', 'deepseek')).toThrow(/格式/);
		// 结果还能过校验、写得进去
		expect(validateConfig(b)).toEqual(b);
	});

	it('推理强度：写进角色，default 清掉，Anthropic 和没配的角色拒绝', () => {
		const config = { ...sample(), roles: { ...sample().roles, reviewer: { channel: 'ds', model: 'deepseek-chat' } } };
		const high = setRoleEffort(config, 'reviewer', 'high');
		expect(high.roles.reviewer).toEqual({ channel: 'ds', model: 'deepseek-chat', reasoning: 'high' });
		expect(resolveRole(high, 'reviewer')!.llm.reasoning).toBe('high');
		expect(setRoleEffort(high, 'reviewer', 'default').roles.reviewer).toEqual({ channel: 'ds', model: 'deepseek-chat' });
		expect(() => setRoleEffort(config, 'reviewer', 'huge')).toThrow(/只能是/);
		expect(() => setRoleEffort(config, 'designer', 'high')).toThrow(/Anthropic/);
		expect(() => setRoleEffort(config, 'reader', 'high')).toThrow(/还没配/);
		expect(() => validateConfig({ roles: { reviewer: { channel: 'ds', model: 'm', reasoning: 'huge' } } })).toThrow(/reasoning/);
	});

	it('--effort 只改主设计师，Anthropic 不带；/team 显示强度', () => {
		const config = { ...sample(), roles: { designer: { channel: 'ds', model: 'deepseek-chat', reasoning: 'low' as const }, reviewer: { channel: 'cl', model: 'claude-sonnet-5-5' } } };
		expect(chooseDesigner({}, {}, config).config.reasoning).toBe('low');
		expect(chooseDesigner({}, { effort: 'xhigh' }, config).config.reasoning).toBe('xhigh');
		expect(chooseDesigner({}, { effort: 'xhigh' }, sample()).config.reasoning).toBeUndefined();
		const setup = buildTeam(config, () => async () => ({ status: 200, body: '{}' }), tools);
		expect(formatTeam(chooseDesigner({}, {}, config), setup, 'zh').split('\n').slice(0, 2)).toEqual([
			'主设计师: DeepSeek / deepseek-chat · 推理强度 low',
			'审查员: Claude / claude-sonnet-5-5 · 推理强度不可调',
		]);
	});
});

describe('角色落地', () => {
	const env = (extra: Record<string, string> = {}) => ({ ANTHROPIC_API_KEY: 'sk-env', ...extra });

	it('优先级：--provider > MAGPIE_* > 配置 > ANTHROPIC/OPENAI 环境变量', () => {
		const config = sample();
		expect(chooseDesigner(env(), {}, config)).toMatchObject({ source: 'config', config: { provider: 'anthropic', apiKey: 'sk-ant-abcdefghijklmnop', model: 'claude-sonnet-5-5' } });
		expect(chooseDesigner(env({ MAGPIE_API_KEY: 'sk-magpie' }), {}, config)).toMatchObject({ source: 'env', config: { apiKey: 'sk-magpie' } });
		expect(chooseDesigner(env({ OPENAI_API_KEY: 'sk-o' }), { provider: 'openai', model: 'gpt-x' }, config)).toMatchObject({ source: 'flags', config: { provider: 'openai', model: 'gpt-x', apiKey: 'sk-o' } });
		expect(chooseDesigner(env(), {}, { ...config, roles: {} })).toMatchObject({ source: 'vendor-env', config: { apiKey: 'sk-env' } });
		expect(() => chooseDesigner({}, {}, { ...config, roles: {} })).toThrow(/没有配置模型/);
	});

	it('只给模型名就换配置渠道里的模型，上下文长度跟着模型走', () => {
		const config = { ...sample(), roles: { designer: { channel: 'ds', model: 'deepseek-chat', vision: false } } };
		const d = chooseDesigner(env(), {}, config);
		expect(d).toMatchObject({ source: 'config', contextWindow: 64_000, vision: false, config: { baseUrl: 'https://api.deepseek.com/v1' } });
		expect(chooseDesigner(env({ MAGPIE_MODEL: 'deepseek-reasoner' }), {}, config)).toMatchObject({ source: 'env', config: { model: 'deepseek-reasoner', apiKey: KEY } });
		expect(chooseDesigner(env(), { model: 'x' }, config)).toMatchObject({ source: 'flags', config: { model: 'x' } });
	});

	it('选的渠道删了就当没配', () => {
		const config = { ...sample(), roles: { designer: { channel: 'gone', model: 'm' } } };
		expect(resolveRole(config, 'designer')).toBeUndefined();
		expect(chooseDesigner(env(), {}, config).source).toBe('vendor-env');
	});

	it('配了审查员才有 ask_reviewer；资料员、看图员交给 team', () => {
		const none = buildTeam(sample(), () => async () => ({ status: 200, body: '{}' }), tools);
		expect(none.tools).toBe(tools);
		expect(none.team).toEqual({});
		expect(none.tools.some(t => t.name === 'ask_reviewer')).toBe(false);

		const config = { ...sample(), roles: { ...sample().roles, reviewer: { channel: 'ds', model: 'deepseek-chat' }, reader: { channel: 'ds', model: 'deepseek-chat' }, vision: { channel: 'cl', model: 'claude-sonnet-5-5' } } };
		const full = buildTeam(config, () => async () => ({ status: 200, body: '{}' }), tools);
		expect(full.tools.map(t => t.name).filter(n => n === 'ask_reviewer')).toHaveLength(1);
		expect(full.tools).toHaveLength(tools.length + 1);
		expect(Object.keys(full.team).sort()).toEqual(['reader', 'reviewer', 'vision']);
		expect(full.assigned).toEqual({ reviewer: 'DeepSeek / deepseek-chat', reader: 'DeepSeek / deepseek-chat', vision: 'Claude / claude-sonnet-5-5' });
		expect(full.signature).not.toBe(none.signature);

		const readerOnly = buildTeam({ ...sample(), roles: { reader: { channel: 'ds', model: 'deepseek-chat' } } }, () => async () => ({ status: 200, body: '{}' }), tools);
		expect(Object.keys(readerOnly.team)).toEqual(['reader']);
		expect(readerOnly.tools).toBe(tools);
	});

	it('/team 列出角色卡，没配的写退回方式', () => {
		const setup = buildTeam({ ...sample(), roles: { reviewer: { channel: 'ds', model: 'deepseek-chat' } } }, () => async () => ({ status: 200, body: '{}' }), tools);
		const text = formatTeam(chooseDesigner(env(), {}, sample()), setup, 'zh');
		expect(text.split('\n')).toEqual([
			'主设计师: Claude / claude-sonnet-5-5 · 推理强度不可调',
			'审查员: DeepSeek / deepseek-chat · 推理强度 默认',
			'资料员: — 跟随主设计师',
			'看图员: — 主设计师看不了图时只给字符图',
		]);
	});

	it('同一家厂商按主机名认', () => {
		expect(vendorOf({ kind: 'openai', baseUrl: 'https://api.deepseek.com/v1' })).toBe(vendorOf({ kind: 'openai', baseUrl: 'https://deepseek.com/beta' }));
		expect(vendorOf({ kind: 'anthropic' })).not.toBe(vendorOf({ kind: 'openai' }));
	});
});

describe('我的料', () => {
	it('校验并规整：编号大写、去重、数量是整数；乱填的编号报错', () => {
		const config = validateConfig({ parts: { items: [{ lcsc: 'c8734', mpn: 'STM32F103C8T6', qty: '10', note: ' 有一卷 ' }, { lcsc: 'C8734' }], notes: '阻容优先 0603' } });
		expect(config.parts).toEqual({ items: [{ lcsc: 'C8734', mpn: 'STM32F103C8T6', qty: 10, note: '有一卷' }], notes: '阻容优先 0603' });
		expect(() => validateConfig({ parts: { items: [{ lcsc: 'TP4056' }] } })).toThrow('立创编号');
		expect(() => validateConfig({ parts: { items: [{ lcsc: 'C1', qty: -1 }] } })).toThrow('整数');
		expect(validateConfig({ parts: { items: [] } }).parts).toBeUndefined();
	});

	it('给 AI 的清单一行一颗，带数量、备注和选型偏好', () => {
		expect(ownPartsText({ items: [{ lcsc: 'C16581', mpn: 'TP4056', package: 'ESOP-8', qty: 20, note: '优先用' }], notes: 'LED 用 0805' }))
			.toBe('- C16581 TP4056 (ESOP-8) · 手上 20 个 · 优先用\n\n选型偏好：\nLED 用 0805');
	});

	it('配置页按型号搜嘉立创，立创编号走精确查找；只发关键词', async () => {
		const asked: string[] = [];
		const part = { lcsc: 'C16581', mpn: 'TP4056', manufacturer: 'TOPPOWER', partClass: 'extended' as const, stock: 1200, package: 'ESOP-8', attrs: {} };
		const server = await startConfigServer({
			path,
			transport: async () => ({ status: 200, body: '{}' }),
			catalog: () => ({
				source: 'fake',
				hasStock: true,
				lookup: async (codes) => {
					asked.push(`lookup ${codes.join(',')}`);
					return new Map(codes.includes('C16581') ? [['C16581', part]] : []);
				},
				search: async (keyword) => {
					asked.push(`search ${keyword}`);
					return [part];
				},
				searchBasic: async () => [],
			}),
		});
		try {
			const byName = await call(server, 'POST', '/api/parts/search', { body: { keyword: 'TP4056' } });
			expect(byName.status).toBe(200);
			expect(byName.body).toEqual({ source: 'fake', hasStock: true, parts: [{ lcsc: 'C16581', mpn: 'TP4056', manufacturer: 'TOPPOWER', package: 'ESOP-8', partClass: 'extended', stock: 1200 }] });
			expect((await call(server, 'POST', '/api/parts/search', { body: { keyword: 'c16581' } })).body.parts).toHaveLength(1);
			expect((await call(server, 'POST', '/api/parts/search', { body: { codes: ['c16581', 'C999', 'x'] } })).body.parts).toHaveLength(1);
			expect(asked).toEqual(['search TP4056', 'lookup C16581', 'lookup C16581,C999']);
			expect((await call(server, 'POST', '/api/parts/search', { body: { codes: Array.from({ length: 101 }, (_, i) => `C${i}`) } })).status).toBe(400);
			expect((await call(server, 'POST', '/api/parts/search', { body: { keyword: ' ' } })).status).toBe(400);
		}
		finally {
			await server.close();
		}
	});

	it('配置页脚本能解析，带「我的料」一节', async () => {
		const server = await startConfigServer({ path, transport: async () => ({ status: 200, body: '{}' }) });
		try {
			const page = await call(server, 'GET', `/?t=${server.token}`, { token: null });
			const script = page.text.match(/<script>([\s\S]*)<\/script>/)![1]!;
			expect(() => new Script(script)).not.toThrow();
			expect(page.text).toContain('/api/parts/search');
			expect(page.text).toContain('navParts');
		}
		finally {
			await server.close();
		}
	});
});
