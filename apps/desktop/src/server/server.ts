import type { RoleId } from '@jlc-magpie/agent';
import type { ConfigServer } from '@jlc-magpie/cli/src/config-server';
import type { UserConfig } from '@jlc-magpie/cli/src/user-config';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Opener } from './hosts';
import type { WorkShelf } from './works';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { ROLES } from '@jlc-magpie/agent';
import { builtinLibrary } from '@jlc-magpie/bricks';
import { COMMUNITY_REPO } from '@jlc-magpie/bricks/github';
import { bricksFolder } from '@jlc-magpie/bricks/node';
import { startConfigServer } from '@jlc-magpie/cli/src/config-server';
import { detectEnvironment } from '@jlc-magpie/cli/src/detect';
import { vendorOf } from '@jlc-magpie/cli/src/roles';
import { EFFORTS, readUserConfig, resolveRole, setRoleModel, writeUserConfig } from '@jlc-magpie/cli/src/user-config';
import { STEPS } from '../shared/types';
import { brickFailed, brickShelf, communityShelf, editBrick, importBrick, installBrick, publishBrick, removeBrick, setCommunity } from './bricks';
import { channelViews, draftChannel, dropChannel, putChannel } from './channels';
import { edaOpener, lcedaPath } from './hosts';
import { proxyView, saveProxy } from './proxy';
import { tightSheet } from './sheet-svg';
import { Studio } from './studio';

const MAX_BODY = 12 << 20;

export interface DesktopServerOptions {
	/** 界面文件：路径 → 内容 */
	assets: Record<string, { type: string; body: string | Buffer }>;
	shelf?: WorkShelf;
	open?: Opener;
	/** 测试里不去扫电脑 */
	detect?: boolean;
	online?: boolean;
}

export interface DesktopServer {
	url: string;
	port: number;
	token: string;
	studio: Studio;
	close: () => Promise<void>;
}

function brickSheet(id: string): string {
	const file = [join(import.meta.dirname, 'schematics'), join(import.meta.dirname, '../../schematics')].map(d => join(d, `${id}.svg`)).find(f => existsSync(f));
	if (!builtinLibrary().get(id) || !file)
		throw new HttpError(404, '这块积木还没有原理图');
	return readFileSync(file, 'utf8');
}

class HttpError extends Error {
	constructor(readonly status: number, message: string) {
		super(message);
	}
}

function same(given: string | null | undefined, token: string): boolean {
	const a = Buffer.from(given ?? '');
	const b = Buffer.from(token);
	return a.length === b.length && timingSafeEqual(a, b);
}

function body(req: IncomingMessage): Promise<any> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on('data', (c: Buffer) => {
			size += c.length;
			if (size > MAX_BODY) {
				reject(new HttpError(413, '东西太大了'));
				req.destroy();
				return;
			}
			chunks.push(c);
		});
		req.on('end', () => {
			try {
				resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
			}
			catch {
				reject(new HttpError(400, '请求不是 JSON'));
			}
		});
		req.on('error', reject);
	});
}

function openOutside(target: string): void {
	const [command, args] = process.platform === 'win32' ? ['explorer.exe', [target]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [target]];
	const child = spawn(command!, args as string[], { detached: true, stdio: 'ignore' });
	child.on('error', () => {});
	child.unref();
}

const SITES: Record<string, string> = {
	jlc: 'https://www.jlc.com/',
	eda: 'https://pro.lceda.cn/download',
	community: `https://github.com/${COMMUNITY_REPO}/tree/main/community`,
	order: 'https://www.jlc.com/newOrder/#/pcb/pcbPlaceOrder',
};

export async function startDesktopServer(options: DesktopServerOptions): Promise<DesktopServer> {
	const token = randomBytes(24).toString('base64url');
	const clients = new Set<ServerResponse>();
	const sent = new Map<string, string>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let port = 0;
	let config: ConfigServer | undefined;
	let projects: Array<{ path: string; name: string; modified: number }> = [];

	let studio: Studio;

	const write = (res: ServerResponse, event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
	const slices = (): Record<string, unknown> => {
		const s = studio.state();
		// 板子数据大，单独一片，没变就不重发
		const { board, ...work } = s.work ?? {} as NonNullable<typeof s.work>;
		return { env: s.env, works: s.works, work: s.work ? work : null, board: board ?? null, chat: s.chat };
	};
	const push = () => {
		timer ??= setTimeout(() => {
			timer = undefined;
			if (!clients.size)
				return;
			const patch: Record<string, unknown> = {};
			for (const [key, value] of Object.entries(slices())) {
				const text = JSON.stringify(value);
				if (sent.get(key) !== text) {
					sent.set(key, text);
					patch[key] = value;
				}
			}
			if (Object.keys(patch).length) {
				for (const res of clients)
					write(res, 'state', patch);
			}
		}, 60);
	};

	studio = new Studio({
		open: options.open ?? edaOpener(() => lcedaPath(readUserConfig())),
		onChange: push,
		...options.shelf && { shelf: options.shelf },
		...options.online !== undefined && { online: options.online },
	});
	studio.onPoint = (refs) => {
		for (const res of clients)
			write(res, 'point', refs);
	};

	const scan = async () => {
		studio.setEnv({ eda: 'checking' });
		const env = await detectEnvironment({ configured: readUserConfig().lceda }).catch(() => undefined);
		const found = env?.lceda.find(c => c.path === env.chosen) ?? env?.lceda.find(c => c.ok);
		projects = env?.projects.filter(p => existsSync(p.path)).map(p => ({ path: p.path, name: p.name, modified: p.modified })) ?? [];
		studio.setEnv(found?.ok ? { eda: 'ok', edaPath: found.path, ...found.version && { edaVersion: found.version } } : { eda: 'missing' });
	};

	const configServer = async () => config ??= await startConfigServer({ onSave: () => studio.refreshAi(), currentProject: () => studio.state().work?.project });
	const askConfig = async (route: string, data: unknown): Promise<any> => {
		const c = await configServer();
		const res = await fetch(`http://127.0.0.1:${c.port}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-magpie-token': c.token }, body: JSON.stringify(data) });
		const out = await res.json() as any;
		if (!res.ok)
			throw new HttpError(400, out.error ?? '没成功');
		return out;
	};

	const text = (v: unknown, name: string, max = 4000): string => {
		if (typeof v !== 'string' || !v.trim() || v.length > max)
			throw new HttpError(400, `${name}不对`);
		return v;
	};
	const later = (p: Promise<unknown>) => void p.catch(error => studio.brain.store.note(error instanceof Error ? error.message : String(error), 'error'));

	/** 填得不对是用户能改的事，原话还给界面 */
	const checked = <T>(run: () => T): T => {
		try {
			return run();
		}
		catch (error) {
			throw new HttpError(400, error instanceof Error ? error.message : String(error));
		}
	};
	const told = async <T>(run: Promise<T>): Promise<T> => run.catch((error: unknown) => {
		throw new HttpError(400, error instanceof Error ? error.message : String(error));
	});
	const draft = (b: any) => checked(() => draftChannel(readUserConfig(), b));
	const change = (run: (c: UserConfig) => UserConfig) => {
		checked(() => writeUserConfig(run(readUserConfig())));
		studio.refreshAi();
	};

	const actions: Record<string, (b: any) => unknown> = {
		home: () => studio.home(),
		start: b => studio.startGift(text(b.template, '样子', 40), b.change ?? {}),
		words: b => studio.startFromWords(text(b.text, '这句话')),
		sheet: (b) => {
			const svg = studio.sheet(Number(b.index) || 0);
			return { svg: b.tight ? tightSheet(svg) : svg };
		},
		cover: b => studio.shelf.cover(text(b.id, '作品', 60)),
		brickSheet: b => ({ svg: brickSheet(text(b.id, '积木', 60)) }),
		brickShelf: () => brickShelf(),
		communityShelf: () => communityShelf(),
		brickImport: b => told(importBrick(text(b.json, '积木文件', 512 << 10))),
		brickEdit: b => told(editBrick(text(b.id, '积木', 80), { name: text(b.name, '名字', 80), summary: text(b.summary, '一句话说明', 320), notes: (Array.isArray(b.notes) ? b.notes : []).filter((n: unknown): n is string => typeof n === 'string' && !!n.trim()).map((n: string) => n.trim()) })),
		brickRemove: b => told(removeBrick(text(b.id, '积木', 80))),
		brickMake: b => studio.makeBrick(text(b.text, '这句话', 2000), typeof b.from === 'string' ? b.from : undefined),
		brickCheck: b => studio.finishBrick(text(b.id, '积木', 80), text(b.name, '名字', 80)),
		brickFolder: () => {
			mkdirSync(bricksFolder(), { recursive: true });
			openOutside(bricksFolder());
		},
		brickPublish: b => told(publishBrick(text(b.id, '积木', 80), b.consent === true)),
		brickPage: async b => openOutside((await told(publishBrick(text(b.id, '积木', 80), true)) as { url: string }).url),
		brickInstall: b => told(installBrick(text(b.id, '积木', 80))),
		brickFailed: async (b) => {
			const page = await told(brickFailed(text(b.id, '积木', 80), text(b.note, '哪里不行', 300)));
			if (page)
				openOutside(page);
		},
		proxy: () => proxyView(),
		// 存完马上试一下，通不通当场知道
		proxySave: b => askConfig('/api/proxy/test', { proxy: checked(() => saveProxy(b.mode, b.url)) }),
		community: b => told(setCommunity(typeof b.url === 'string' ? b.url.slice(0, 300) : '')),
		open: b => studio.openWork(text(b.id, '作品', 60)),
		openProject: b => later(studio.openProject(text(b.path, '路径', 1000))),
		projects: () => projects,
		rename: b => studio.rename(text(b.name, '名字', 80)),
		hide: b => studio.hide(text(b.id, '作品', 60)),
		go: b => STEPS.includes(b.step) && studio.go(b.step),
		change: b => studio.change(b.change ?? {}),
		undo: () => studio.undo(),
		picture: b => studio.setPicture(String(b.name ?? ''), text(b.data, '图片', MAX_BODY)),
		build: () => later(studio.build()),
		check: () => later(studio.check()),
		keepParts: (b) => {
			const codes = Array.isArray(b.codes) ? b.codes.filter((c: unknown): c is string => typeof c === 'string' && /^C\d{1,12}$/.test(c)) : [];
			if (!codes.length)
				throw new HttpError(400, '哪颗零件不对');
			studio.keepParts(codes);
		},
		order: () => later(studio.order()),
		stop: () => studio.stop(),
		say: b => later(studio.say(text(b.text, '这句话', 8000))),
		answer: b => studio.brain.answer(Number(b.id), typeof b.value === 'string' ? b.value : undefined),
		auto: b => studio.setAuto(!!b.auto),
		share: () => studio.sharePlay(),
		unshare: () => studio.hideShare(),
		burnLook: () => told(studio.burning.look()),
		burn: b => void studio.burning.start(text(b.label, '哪块板子', 200)),
		tools: () => studio.tools.view(),
		toolsInstall: b => void studio.tools.install(text(b.core, '哪一家', 20)).catch(() => {}),
		toolsRemove: b => void studio.tools.uninstall(text(b.core, '哪一家', 20)).catch(() => {}),
		playBuild: () => told(studio.buildPlay()),
		burnClear: () => studio.burning.clear(),
		versions: () => studio.versions(),
		restore: b => later(studio.restore(Number(b.n))),
		scan: () => later(scan()),
		folder: () => {
			const w = studio.state().work;
			const target = w?.order?.folder ?? (w?.project ? dirname(w.project) : studio.shelf.folder);
			mkdirSync(studio.shelf.folder, { recursive: true });
			if (existsSync(target))
				openOutside(target);
		},
		site: b => SITES[b.name] ? openOutside(SITES[b.name]!) : undefined,
		editor: async () => {
			const project = studio.state().work?.project;
			if (!project)
				throw new HttpError(400, '还没有画成真板子');
			if (studio.state().work?.working || studio.brain.busy)
				throw new HttpError(400, '正在干活，做完再打开');
			const exe = await lcedaPath(readUserConfig());
			if (!exe)
				throw new HttpError(400, '没找到嘉立创EDA 专业版');
			await studio.closeBoard();
			const child = spawn(exe, ['open', '--path', project], { detached: true, stdio: 'ignore', windowsHide: true });
			child.on('error', () => {});
			child.unref();
		},
		team: () => {
			const c = readUserConfig();
			const vendor = (id: RoleId) => {
				const channel = c.channels.find(x => x.id === c.roles[id]?.channel);
				return channel && vendorOf(channel);
			};
			return {
				roles: ROLES.map(r => ({ id: r.id, name: r.zh, duty: r.duty.zh, fallback: r.fallback.zh, ...resolveRole(c, r.id) && { now: c.roles[r.id] } })),
				channels: channelViews(c),
				efforts: EFFORTS,
				sameVendor: !!c.roles.reviewer && vendor('reviewer') === vendor('designer'),
			};
		},
		presets: async () => (await import('@jlc-magpie/agent')).PRESETS,
		channelModels: b => askConfig('/api/models', { channel: draft(b) }),
		channelTest: b => askConfig('/api/test', { channel: draft(b), model: text(b.model, '模型', 200) }),
		channelSave: b => change(c => putChannel(c, b)),
		channelDrop: b => change(c => dropChannel(c, text(b.id, '哪一家', 200))),
		role: (b) => {
			const c = readUserConfig();
			const id = ROLES.find(r => r.id === b.id)?.id;
			if (!id)
				throw new HttpError(400, '没有这个角色');
			if (!b.model) {
				writeUserConfig(setRoleModel(c, id, 'none'));
			}
			else {
				if (!c.channels.some(x => x.id === b.channel))
					throw new HttpError(400, '没有这一家');
				const { reasoning: _, vision: __, ...old } = c.roles[id] ?? {};
				writeUserConfig({ ...c, roles: { ...c.roles, [id]: { ...old, channel: b.channel, model: text(b.model, '模型', 200), ...b.effort && { reasoning: b.effort }, ...b.vision === false && { vision: false } } } });
			}
			studio.refreshAi();
		},
		// 我的料：和命令行用同一份
		parts: () => readUserConfig().parts ?? { items: [] },
		partsSave: b => change(c => ({ ...c, parts: { items: b.items ?? [], notes: b.notes } })),
		partsFind: b => askConfig('/api/parts/search', { ...Array.isArray(b.codes) ? { codes: b.codes } : { keyword: b.keyword }, proxy: readUserConfig().proxy }),
		sign: b => studio.sign(typeof b.name === 'string' ? b.name : '', b.stamp !== false),
		config: async () => openOutside((await configServer()).url),
	};

	const handle = async (req: IncomingMessage, res: ServerResponse) => {
		const send = (status: number, type: string, data: string | Buffer) => {
			res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
			res.end(data);
		};
		const json = (status: number, data: unknown) => send(status, 'application/json; charset=utf-8', JSON.stringify(data ?? {}));
		try {
			// 只认本机地址，防 DNS 重绑定
			if (req.headers.host !== `127.0.0.1:${port}`)
				throw new HttpError(403, 'bad host');
			const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
			const path = url.pathname;
			if (req.method === 'GET' && path.startsWith('/play/')) {
				const html = studio.page(path.slice(6));
				if (!html)
					throw new HttpError(404, '这一页已经换新的了');
				res.setHeader('content-security-policy', 'sandbox allow-scripts allow-modals');
				return send(200, 'text/html; charset=utf-8', html);
			}
			if (req.method === 'GET' && path !== '/' && options.assets[path])
				return send(200, options.assets[path].type, options.assets[path].body);
			const given = path.startsWith('/api/') ? req.headers['x-magpie-token'] as string | undefined : url.searchParams.get('t');
			if (!same(given, token))
				throw new HttpError(403, 'bad token');
			if (req.method === 'GET' && path === '/') {
				res.setHeader('content-security-policy', `default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; img-src 'self' data: blob:; font-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
				return send(200, options.assets['/']!.type, options.assets['/']!.body);
			}
			if (req.method === 'GET' && path === '/events') {
				res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'connection': 'keep-alive' });
				clients.add(res);
				req.on('close', () => clients.delete(res));
				const all = slices();
				for (const [key, value] of Object.entries(all))
					sent.set(key, JSON.stringify(value));
				write(res, 'state', all);
				return;
			}
			const action = req.method === 'POST' && path.startsWith('/api/') && Object.hasOwn(actions, path.slice(5)) ? actions[path.slice(5)] : undefined;
			if (!action)
				throw new HttpError(404, 'not found');
			if (!/^application\/json\b/i.test(req.headers['content-type'] ?? ''))
				throw new HttpError(415, '要用 application/json');
			json(200, await action(await body(req)));
		}
		catch (error) {
			if (res.headersSent)
				res.end();
			else
				json(error instanceof HttpError ? error.status : 400, { error: error instanceof Error ? error.message : String(error) });
		}
	};

	const server = createServer((req, res) => void handle(req, res));
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	port = (server.address() as AddressInfo).port;
	if (options.detect !== false)
		void scan();
	return {
		url: `http://127.0.0.1:${port}/?t=${token}`,
		port,
		token,
		studio,
		close: async () => {
			clearTimeout(timer);
			await studio.shutdown();
			await config?.close();
			server.closeAllConnections();
			await new Promise<void>(resolve => server.close(() => resolve()));
		},
	};
}
