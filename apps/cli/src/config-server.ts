import type { Channel, Transport } from '@jlc-magpie/agent';
import type { Catalog, CatalogPart } from '@jlc-magpie/catalog';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { EnvReport, LcedaCandidate } from './detect';
import type { Network, ProxyReport, ProxySettings } from './proxy';
import type { UserConfig } from './user-config';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import process from 'node:process';
import { channelConfig, createProvider, PRESETS, ROLES } from '@jlc-magpie/agent';
import { defaultCatalog } from '@jlc-magpie/catalog';
import { VERSION } from '@jlc-magpie/core';
import { CONFIG_PAGE } from './config-page';
import { detectEnvironment, nodeDeps, verifyLceda } from './detect';
import { knownProjects, MEMORY_MAX_CHARS, projectKey, readProjectMemory, readTeamRules, registerProject, writeProjectMemory, writeTeamRules } from './memory';
import { describeRoute, detectProxy, loadNetwork, normalizeProxyUrl, routedFetch } from './proxy';
import { endpointOf } from './roles';
import { configPath, publicConfig, readUserConfig, restoreKeys, validateConfig, writeUserConfig } from './user-config';

export interface ConfigServer {
	url: string;
	port: number;
	token: string;
	close: () => Promise<void>;
}

export interface ConfigServerOptions {
	transport?: Transport;
	network?: (proxy: ProxySettings | undefined) => Promise<Network>;
	proxyTestUrl?: string;
	detectProxy?: () => Promise<ProxyReport>;
	currentProject?: () => string | undefined;
	home?: string;
	path?: string;
	/** 每次保存成功后 */
	onSave?: (config: UserConfig) => void;
	timeout?: number;
	/** 扫描运行环境，测试里换成假的 */
	detect?: (configured?: string) => Promise<EnvReport>;
	verify?: (path: string) => Promise<LcedaCandidate>;
	catalog?: (transport: Transport) => Catalog;
}

const MAX_BODY = 1 << 20;

class HttpError extends Error {
	constructor(readonly status: number, message: string) {
		super(message);
	}
}

function readBody(req: IncomingMessage): Promise<any> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on('data', (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_BODY) {
				reject(new HttpError(413, 'body too large'));
				req.destroy();
				return;
			}
			chunks.push(chunk);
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

function sameToken(given: string | null | undefined, token: string): boolean {
	if (!given)
		return false;
	const a = Buffer.from(given);
	const b = Buffer.from(token);
	return a.length === b.length && timingSafeEqual(a, b);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${Math.round(ms / 1000)} 秒没有回应`)), ms);
		promise.then(resolve, reject).finally(() => clearTimeout(timer));
	});
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export async function startConfigServer(options: ConfigServerOptions): Promise<ConfigServer> {
	const path = options.path ?? configPath();
	const token = randomBytes(24).toString('base64url');
	let port = 0;

	const channelFrom = (raw: unknown): Channel => {
		const [channel] = validateConfig({ channels: [raw] }).channels;
		return restoreKeys([channel!], readUserConfig(path).channels)[0]!;
	};

	const networkFor = async (proxy: ProxySettings | undefined): Promise<Network> => {
		if (options.network)
			return options.network(proxy);
		if (options.transport) {
			const transport = options.transport;
			return { route: () => ({ kind: 'direct', reason: 'none' }), transport: () => transport };
		}
		return loadNetwork(proxy, undefined, nodeDeps().run);
	};
	const proxyFrom = (raw: unknown): ProxySettings | undefined => {
		if (raw !== undefined && raw !== null)
			return validateConfig({ proxy: raw }).proxy;
		try {
			return readUserConfig(path).proxy;
		}
		catch {
			return undefined;
		}
	};
	const memoryProjects = () => {
		const current = options.currentProject?.();
		if (current)
			registerProject(current, options.home);
		const list = knownProjects(options.home);
		const key = current && projectKey(current);
		return key ? [...list.filter(p => p.key === key), ...list.filter(p => p.key !== key)] : list;
	};
	const memoryView = () => {
		const current = options.currentProject?.();
		return {
			limit: MEMORY_MAX_CHARS,
			team: readTeamRules(options.home),
			...current && { current: projectKey(current) },
			projects: memoryProjects().map(p => ({ key: p.key, path: p.path, name: p.name, memory: readProjectMemory(p.path, options.home).personal, ...p.shared && { shared: p.shared } })),
		};
	};
	const findProxy = options.detectProxy ?? (() => detectProxy(nodeDeps().run));
	let proxyScan: Promise<ProxyReport> | undefined;

	const detect = options.detect ?? (configured => detectEnvironment({ configured }));
	const verify = options.verify ?? (target => verifyLceda(target, 'manual', nodeDeps()));
	let scanning: Promise<EnvReport> | undefined;
	const scan = (again: boolean) => {
		if (!scanning || again) {
			const configured = (() => {
				try {
					return readUserConfig(path).lceda;
				}
				catch {
					return undefined;
				}
			})();
			scanning = detect(configured);
			scanning.catch(() => scanning = undefined);
			proxyScan = findProxy();
			proxyScan.catch(() => proxyScan = undefined);
		}
		return Promise.all([scanning, proxyScan ?? findProxy()]).then(([env, proxy]) => ({ ...env, proxy }));
	};

	const api = async (req: IncomingMessage, route: string): Promise<unknown> => {
		if (req.method === 'GET' && route === '/api/config')
			return { config: publicConfig(readUserConfig(path)), presets: PRESETS, roles: ROLES, path, version: VERSION };
		if (req.method === 'GET' && route === '/api/memory')
			return memoryView();
		if (req.method === 'GET' && route === '/api/env')
			return { env: await scan(false) };
		if (req.method !== 'POST')
			throw new HttpError(405, 'method not allowed');
		if (!/^application\/json\b/i.test(req.headers['content-type'] ?? ''))
			throw new HttpError(415, '要用 application/json');
		const body = await readBody(req);
		if (route === '/api/config') {
			const incoming = validateConfig(body?.config);
			const saved = writeUserConfig({ ...incoming, channels: restoreKeys(incoming.channels, readUserConfig(path).channels) }, path);
			options.onSave?.(saved);
			return { config: publicConfig(saved) };
		}
		if (route === '/api/memory') {
			if (typeof body?.team === 'string')
				writeTeamRules(body.team, options.home);
			const known = new Map(memoryProjects().map(p => [p.key, p.path]));
			for (const p of Array.isArray(body?.projects) ? body.projects : []) {
				const path = known.get(String(p?.key));
				if (path && typeof p.memory === 'string')
					writeProjectMemory(path, p.memory, options.home);
			}
			return memoryView();
		}
		if (route === '/api/parts/search') {
			const codes: string[] = Array.isArray(body?.codes) ? body.codes.filter((c: unknown) => typeof c === 'string' && /^C\d{1,12}$/i.test(c)).map((c: string) => c.toUpperCase()) : [];
			if (codes.length > 100)
				throw new HttpError(400, '一次最多查 100 种');
			const keyword = typeof body?.keyword === 'string' ? body.keyword.trim() : '';
			if (!keyword && !codes.length)
				throw new HttpError(400, '先输入型号或立创编号');
			if (keyword.length > 80)
				throw new HttpError(400, '关键词太长');
			const transport = (await networkFor(proxyFrom(body?.proxy))).transport();
			const catalog = (options.catalog ?? defaultCatalog)((url, init) => transport(url, { method: 'POST', ...init }));
			try {
				if (!codes.length && /^C\d+$/i.test(keyword))
					codes.push(keyword.toUpperCase());
				const found: CatalogPart[] = codes.length
					? [...(await withTimeout(catalog.lookup(codes), options.timeout ?? 20_000)).values()]
					: await withTimeout(catalog.search?.(keyword) ?? Promise.resolve([]), options.timeout ?? 20_000);
				return {
					source: catalog.source,
					hasStock: catalog.hasStock,
					parts: found.slice(0, Math.max(25, codes.length)).map(p => ({ lcsc: p.lcsc, mpn: p.mpn, manufacturer: p.manufacturer, package: p.package, partClass: p.partClass, stock: p.stock, price: p.price })),
				};
			}
			catch (error) {
				throw new HttpError(502, `查不到嘉立创：${message(error)}`);
			}
		}
		if (route === '/api/env/scan')
			return { env: await scan(true) };
		if (route === '/api/env/verify') {
			const target = typeof body?.path === 'string' ? body.path.trim() : '';
			if (!target)
				throw new HttpError(400, '先填路径');
			return { candidate: await verify(target) };
		}
		if (route === '/api/proxy/check') {
			try {
				return { url: normalizeProxyUrl(String(body?.url ?? '')) };
			}
			catch (error) {
				throw new HttpError(400, message(error));
			}
		}
		if (route === '/api/proxy/test') {
			const channel = body?.channel ? channelFrom(body.channel) : undefined;
			const net = await networkFor(proxyFrom(body?.proxy));
			const target = channel ? endpointOf(channelConfig(channel)) : options.proxyTestUrl ?? 'https://www.gstatic.com/generate_204';
			const way = net.route(target, channel?.proxy);
			const started = Date.now();
			try {
				const res = await withTimeout(routedFetch(way)(target, { method: channel ? 'HEAD' : 'GET' }), options.timeout ?? 15_000);
				await res.arrayBuffer().catch(() => {});
				return { ok: true, status: res.status, latency: Date.now() - started, route: describeRoute(way), target };
			}
			catch (error) {
				const cause = error instanceof Error && error.cause instanceof Error ? `（${error.cause.message}）` : '';
				return { ok: false, latency: Date.now() - started, route: describeRoute(way), target, error: `${message(error)}${cause}` };
			}
		}
		if (route === '/api/models') {
			const channel = channelFrom(body?.channel);
			const net = await networkFor(proxyFrom(body?.proxy));
			const way = describeRoute(net.route(endpointOf(channelConfig(channel)), channel.proxy));
			try {
				const models = await withTimeout(createProvider(channelConfig(channel), net.transport(channel.proxy)).listModels(), options.timeout ?? 60_000);
				return { models, route: way };
			}
			catch (error) {
				throw new HttpError(400, `${message(error)}（${way}）`);
			}
		}
		if (route === '/api/test') {
			const channel = channelFrom(body?.channel);
			const model = typeof body?.model === 'string' ? body.model : '';
			if (!model)
				throw new HttpError(400, '先选一个模型');
			const net = await networkFor(proxyFrom(body?.proxy));
			const way = describeRoute(net.route(endpointOf(channelConfig(channel)), channel.proxy));
			const started = Date.now();
			try {
				const completion = await withTimeout(createProvider(channelConfig(channel, model), net.transport(channel.proxy)).complete({
					system: 'You are a connectivity check.',
					messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with OK.' }] }],
					tools: [],
				}), options.timeout ?? 60_000);
				const text = completion.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('').trim();
				return { ok: true, latency: Date.now() - started, text: text.slice(0, 200), route: way };
			}
			catch (error) {
				return { ok: false, latency: Date.now() - started, error: message(error), route: way };
			}
		}
		throw new HttpError(404, 'not found');
	};

	const handle = async (req: IncomingMessage, res: ServerResponse) => {
		const send = (status: number, type: string, body: string) => {
			res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
			res.end(body);
		};
		const json = (status: number, data: unknown) => send(status, 'application/json; charset=utf-8', JSON.stringify(data));
		try {
			const host = req.headers.host ?? '';
			if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)
				throw new HttpError(403, 'bad host');
			const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
			const given = url.pathname.startsWith('/api/') ? req.headers['x-magpie-token'] as string | undefined : url.searchParams.get('t');
			if (!sameToken(given, token))
				throw new HttpError(403, 'bad token');
			if (url.pathname === '/' && req.method === 'GET') {
				res.setHeader('content-security-policy', `default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
				send(200, 'text/html; charset=utf-8', CONFIG_PAGE);
				return;
			}
			if (!url.pathname.startsWith('/api/'))
				throw new HttpError(404, 'not found');
			json(200, await api(req, url.pathname));
		}
		catch (error) {
			json(error instanceof HttpError ? error.status : 400, { error: message(error) });
		}
	};

	const server: Server = createServer((req, res) => {
		void handle(req, res);
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			server.off('error', reject);
			resolve();
		});
	});
	port = (server.address() as AddressInfo).port;
	return {
		url: `http://127.0.0.1:${port}/?t=${token}`,
		port,
		token,
		close: () => new Promise<void>((resolve) => {
			server.closeAllConnections();
			server.close(() => resolve());
		}),
	};
}

export function openBrowser(url: string): void {
	try {
		const child = process.platform === 'win32'
			? spawn('cmd', ['/c', 'start', '""', url], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true })
			: spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' });
		child.on('error', () => {});
		child.unref();
	}
	catch {}
}
