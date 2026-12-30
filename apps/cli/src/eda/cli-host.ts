import type { BlockDraft, BridgeMethod, CopperLayerCount, DesignHost, DrcResult, PartMove, PartQuery, RouteOptions, RoutingDraft } from '@jlc-magpie/agent';
import type { MagpieConfig } from '@jlc-magpie/core';
import type { RouteTask } from '@jlc-magpie/router';
import type { DatasheetReader } from '../datasheet';
import type { GuidanceStore } from '../guidance-store';
import type { Runtime } from './runtime';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { cpus, freemem } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import process from 'node:process';
import { readProofs, readUserBricks, saveProof, saveUserBrick } from '@jlc-magpie/bricks/node';
import { anyCommunity } from '../community';
import { SharedGuidance } from './guidance-sync';
import { EditorLink, LinkTimeout } from './link';
import { openWhenReady } from './open-ready';
import { route } from './route';
import { RUNTIME_GLOBAL } from './runtime';
import { burn, burners, compileProgram, installBuildTools, playTest, saveSimulation, shareSimulation, simRuntime } from './sim-page';
import { tidyPages } from './tidy-pages';

export const CALLER = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

export interface ExecResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

export type Exec = (args: string[], input: string | undefined, timeout: number) => Promise<ExecResult>;

export class EdaCliError extends Error {
	override name = 'EdaCliError';
	constructor(message: string, readonly code?: string) {
		super(message);
	}
}

export interface CliBoard {
	board: string;
	pcb?: string;
	schematic?: string;
}

export interface CliHostOptions {
	runtime: Runtime;
	confirm: DesignHost['confirm'];
	ask?: DesignHost['ask'];
	executable?: string;
	exec?: Exec;
	link?: boolean;
	log?: (line: string) => void;
	config?: MagpieConfig;
	datasheets?: DatasheetReader;
	guidance?: GuidanceStore;
	note?: (line: string) => void;
}

const TIMEOUT: Partial<Record<string, number>> = { 'readRules': 60_000, 'writeRules': 60_000, 'replacePart': 60_000, 'renameNet': 60_000, 'connectPin': 60_000, 'placePart': 60_000, 'moveParts': 60_000, 'drawRouting': 5 * 60_000, 'updatePcb': 3 * 60_000, 'drawOutline': 60_000, 'runDrc': 6 * 60_000, 'runSchematicDrc': 3 * 60_000, 'deleteParts': 3 * 60_000, 'addKeepout': 2 * 60_000, 'deleteCopper': 2 * 60_000, 'export3d': 4 * 60_000, 'pourNet': 3 * 60_000, 'pourRegion': 3 * 60_000, 'patchTrack': 3 * 60_000, 'deleteTracks': 3 * 60_000, 'renamePage': 60_000, 'moveLabels': 2 * 60_000, 'partPins': 30_000, 'drawBlock': 5 * 60_000, 'cli.drawLive': 6 * 60_000, 'disconnectPin': 60_000, 'movePart': 2 * 60_000, 'renamePart': 60_000, 'setSheetSize': 60_000, 'readProject': 2 * 60_000, 'readNetlist': 60_000, 'cli.openBoard': 2 * 60_000, 'cli.save': 2 * 60_000, 'cli.boards': 60_000, 'cli.createBoard': 60_000, 'cli.sheets': 2 * 60_000, 'manufacturingFiles': 5 * 60_000, 'readBoardNetlist': 2 * 60_000, 'listBoards': 60_000 };
/** 连着这么多次没回话，就当编辑器卡死了 */
const SILENT_LIMIT = 2;
const SPAWN_GRACE = 20_000;
const BATCH = new Set(['searchParts', 'partPins']);
const BATCH_MAX = 20;
/** 命令行这边处理、不发给编辑器的方法 */
const LOCAL = new Set<keyof DesignHost>(['supports', 'route', 'rasterize', 'confirm', 'ask', 'extractDatasheet', 'readGuidanceMemory', 'writeGuidanceMemory', 'saveFiles', 'readImage', 'simRuntime', 'playTest', 'showSimulation', 'sharePage', 'compileProgram', 'installBuildTools', 'burners', 'burn', 'userBricks', 'saveBrick', 'brickProofs', 'saveProof', 'community']);

function loadRasterizer(): DesignHost['rasterize'] {
	try {
		const { Resvg } = createRequire(import.meta.url)('@resvg/resvg-js') as typeof import('@resvg/resvg-js');
		return async svg => new Resvg(svg).render().asPng().toString('base64');
	}
	catch {
		return undefined;
	}
}

const rasterize = loadRasterizer();

export function spawnExec(executable: string): Exec {
	return (args, input, timeout) => new Promise((resolve, reject) => {
		const child = spawn(executable, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		const timer = setTimeout(() => child.kill(), timeout);
		child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
		child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
		child.on('error', (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on('close', (status) => {
			clearTimeout(timer);
			resolve({ status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
		});
		child.stdin.on('error', () => {});
		child.stdin.end(input ?? '');
	});
}

interface Envelope<T> {
	ok: boolean;
	value?: T;
	error?: { code?: string; message?: string } | string;
}

export function parseEnvelope<T>(stdout: string): Envelope<T> | undefined {
	const line = stdout.split(/\r?\n/).map(l => l.trim()).filter(l => l.startsWith('{')).pop();
	if (!line)
		return undefined;
	try {
		return JSON.parse(line) as Envelope<T>;
	}
	catch {
		return undefined;
	}
}

function errorText(error: Envelope<unknown>['error']): { message: string; code?: string } {
	if (typeof error === 'string')
		return { message: error };
	return { message: error?.message ?? JSON.stringify(error ?? 'unknown error'), code: error?.code };
}

interface Waiting {
	method: string;
	params: unknown[];
	resolve: (value: any) => void;
	reject: (error: unknown) => void;
}

interface Reply {
	install?: boolean;
	result?: unknown;
	chunked?: { key: string; count: number };
	error?: string;
	logs?: string[];
}

export class CliHost implements DesignHost {
	rasterize = rasterize;
	confirm: DesignHost['confirm'];
	ask?: DesignHost['ask'];
	/** 编辑器里有的方法，连上时问一次 */
	private methods?: Set<string>;
	private queue: Promise<unknown> = Promise.resolve();
	private installed = false;
	/** 排在队尾、还没发出去的一批查询 */
	private batch?: Waiting[];
	private closed = false;
	private silent = 0;
	private reviving = false;
	/** 正在干活的板子，重开以后要切回来 */
	private board?: string;
	private link?: EditorLink | false;
	private readonly exec: Exec;
	extractDatasheet?: DesignHost['extractDatasheet'];
	readGuidanceMemory?: DesignHost['readGuidanceMemory'];
	writeGuidanceMemory?: DesignHost['writeGuidanceMemory'];
	readonly guidance?: SharedGuidance;
	folder?: string;
	/** 自己打开的那个工程文件 */
	private project?: string;

	private constructor(public session: string, readonly owned: boolean, private options: CliHostOptions) {
		this.confirm = options.confirm;
		this.ask = options.ask;
		this.exec = options.exec ?? spawnExec(options.executable ?? 'lceda-pro');
		this.extractDatasheet = options.datasheets;
		if (options.guidance) {
			const guidance = new SharedGuidance(options.guidance, (api, args) => this.call('cli.guidance', [api, ...args], 60_000), options.note);
			this.guidance = guidance;
			this.readGuidanceMemory = key => guidance.read(key);
			this.writeGuidanceMemory = (key, summary) => guidance.write(key, summary);
		}
	}

	/** 无界面打开工程，退出时关掉这个会话 */
	static async open(project: string, options: CliHostOptions): Promise<CliHost> {
		const exec = options.exec ?? spawnExec(options.executable ?? 'lceda-pro');
		tidyPages(project);
		const opened = await run<{ sessionId: string }>(exec, ['open', '--path', project, '--headless'], undefined, 3 * 60_000);
		if (!opened?.sessionId)
			throw new EdaCliError('EasyEDA did not return a session ID');
		const host = new CliHost(opened.sessionId, true, { ...options, exec, link: options.link ?? !options.exec });
		host.folder = dirname(resolve(project));
		host.project = project;
		return host;
	}

	static attach(session: string, options: CliHostOptions): CliHost {
		return new CliHost(session, false, options);
	}

	static sessions(options: Pick<CliHostOptions, 'exec' | 'executable'> = {}): Promise<Array<{ sessionId: string; origin?: string; path?: string; title?: string }>> {
		const exec = options.exec ?? spawnExec(options.executable ?? 'lceda-pro');
		return run(exec, ['session', 'list'], undefined, 30_000);
	}

	async close(): Promise<void> {
		if (this.closed)
			return;
		this.closed = true;
		if (this.link)
			this.link.close();
		if (!this.owned)
			return;
		await this.queue.catch(() => {});
		await run(this.exec, ['session', 'close', '--session', this.session, '--destroy'], undefined, 60_000);
		if (this.project)
			tidyPages(this.project);
	}

	call<T>(method: string, params: unknown[], timeout?: number): Promise<T> {
		if (BATCH.has(method) && timeout === undefined)
			return this.enqueue<T>(method, params);
		this.batch = undefined;
		const next = this.queue.then(() => this.invoke<T>(method, params, timeout ?? TIMEOUT[method] ?? 30_000));
		this.queue = next.catch(() => {});
		return next;
	}

	private enqueue<T>(method: string, params: unknown[]): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			const item = { method, params, resolve, reject };
			if (this.batch && this.batch.length < BATCH_MAX) {
				this.batch.push(item);
				return;
			}
			const items: Waiting[] = this.batch = [item];
			this.queue = this.queue.then(async () => {
				if (this.batch === items)
					this.batch = undefined;
				await this.flush(items);
			});
		});
	}

	private async flush(items: Waiting[]): Promise<void> {
		const [first] = items;
		try {
			if (items.length === 1) {
				first!.resolve(await this.invoke(first!.method, first!.params, TIMEOUT[first!.method] ?? 30_000));
				return;
			}
			const replies = await this.invoke<Array<{ result?: unknown; error?: string }>>('cli.batch', [items.map(i => ({ method: i.method, params: i.params }))], Math.min(5 * 60_000, items.length * 30_000));
			for (const [i, item] of items.entries()) {
				const reply = replies[i];
				if (!reply || reply.error !== undefined)
					item.reject(new EdaCliError(reply?.error ?? `EasyEDA did not answer ${item.method}`));
				else
					item.resolve(reply.result);
			}
		}
		catch (error) {
			for (const item of items)
				item.reject(error);
		}
	}

	private async invoke<T>(method: string, params: unknown[], timeout: number): Promise<T> {
		if (this.closed)
			throw new EdaCliError('The EasyEDA session is closed');
		try {
			const out = await this.send<T>(method, params, timeout);
			this.silent = 0;
			return out;
		}
		catch (error) {
			if ((error as EdaCliError).code !== 'REQUEST_TIMEOUT') {
				this.silent = 0;
				throw error;
			}
			if (this.reviving || !this.owned || !this.project || ++this.silent < SILENT_LIMIT)
				throw error;
			const back = await this.revive().then(() => true, (e: Error) => {
				this.options.log?.(`reopen: ${e.message}`);
				return false;
			});
			throw back
				? new EdaCliError(`${(error as Error).message}. 编辑器没反应了，已经从上次存盘的地方重新打开；最后几步改动可能没存上，先重新读一遍图再接着做 / The editor had stopped responding and was reopened from its last save. The latest edits may be missing: read the design again before going on, then redo what is missing`, 'REOPENED')
				: error;
		}
	}

	private async revive(): Promise<void> {
		this.reviving = true;
		try {
			if (this.link)
				this.link.close();
			this.link = undefined;
			this.installed = false;
			await run(this.exec, ['session', 'close', '--session', this.session, '--destroy'], undefined, 60_000).catch(() => {});
			tidyPages(this.project!);
			const opened = await run<{ sessionId: string }>(this.exec, ['open', '--path', this.project!, '--headless'], undefined, 3 * 60_000);
			if (!opened?.sessionId)
				throw new EdaCliError('EasyEDA did not return a session ID');
			this.session = opened.sessionId;
			this.silent = 0;
			await openWhenReady(() => this.invoke('cli.openBoard', [this.board], TIMEOUT['cli.openBoard']!));
		}
		finally {
			this.reviving = false;
		}
	}

	private async send<T>(method: string, params: unknown[], timeout: number): Promise<T> {
		const direct = await this.direct(method, params, timeout);
		if (direct)
			return this.unpack<T>(direct);
		const { code, id } = this.options.runtime;
		const request = JSON.stringify({ method, params });
		const callSource = (install: boolean) => [
			install ? `${code}\nglobalThis.__jlcMagpieCli = { id: ${JSON.stringify(id)}, call: ${RUNTIME_GLOBAL}.call };` : '',
			`globalThis.__jlcMagpieExternal = typeof external === 'undefined' ? undefined : external;`,
			`const request = ${request};`,
			`const runtime = globalThis.__jlcMagpieCli;`,
			`if (!runtime || runtime.id !== ${JSON.stringify(id)}) return { install: true };`,
			`return await runtime.call(request.method, request.params, ${JSON.stringify(CALLER)});`,
		].join('\n');
		let reply = await run<Reply>(this.exec, this.invokeArgs(timeout), callSource(!this.installed), timeout + SPAWN_GRACE, method);
		if (reply?.install) {
			reply = await run<Reply>(this.exec, this.invokeArgs(timeout), callSource(true), timeout + SPAWN_GRACE, method);
			if (reply?.install)
				throw new EdaCliError('The Magpie runtime could not be installed in the EasyEDA session');
		}
		this.installed = true;
		return this.unpack<T>(reply);
	}

	private async direct(method: string, params: unknown[], timeout: number): Promise<Reply | undefined> {
		if (this.link === undefined && this.installed && (this.options.link ?? !this.options.exec))
			await this.connect();
		if (!this.link || !this.link.ready)
			return undefined;
		try {
			return await this.link.call<Reply>(method, params, timeout);
		}
		catch (error) {
			if (error instanceof LinkTimeout)
				throw new EdaCliError(`嘉立创EDA 没有按时完成 ${method}（编辑器里可能还在跑） / EasyEDA did not finish ${method} in time`, 'REQUEST_TIMEOUT');
			throw new EdaCliError(`和嘉立创EDA 的连接断了，${method} 可能没做完 / The connection to EasyEDA closed during ${method}`, 'CONNECTION_CLOSED');
		}
	}

	private async connect(): Promise<void> {
		this.link = false;
		let link: EditorLink | undefined;
		try {
			link = await EditorLink.listen();
			const { id } = this.options.runtime;
			const source = `const runtime = globalThis.__jlcMagpieCli; if (!runtime || runtime.id !== ${JSON.stringify(id)}) return { result: false }; return await runtime.call('cli.link', ${JSON.stringify([link.url, CALLER])}, ${JSON.stringify(CALLER)});`;
			const reply = await run<Reply>(this.exec, this.invokeArgs(10_000), source, 10_000 + SPAWN_GRACE, 'cli.link');
			if (reply?.result === true && await link.connected()) {
				this.link = link;
				return;
			}
			this.options.log?.('EasyEDA did not open the local link; using one command per call');
		}
		catch (error) {
			this.options.log?.(`local link: ${error instanceof Error ? error.message : String(error)}`);
		}
		link?.close();
	}

	private async unpack<T>(reply: Reply | undefined): Promise<T> {
		for (const line of reply?.logs ?? [])
			this.options.log?.(line);
		if (reply?.error !== undefined)
			throw new EdaCliError(reply.error);
		if (reply?.chunked) {
			// 已经在队列里了，分段直接取，不再排队
			let text = '';
			for (let i = 0; i < reply.chunked.count; i++)
				text += await this.invoke<string>('cli.chunk', [reply.chunked.key, i], 60_000);
			return JSON.parse(text) as T;
		}
		return reply?.result as T;
	}

	private invokeArgs(timeout: number): string[] {
		return ['invoke', '--session', this.session, '--timeout', String(timeout), '--code-file', '-'];
	}

	/** 嘉立创导出的原理图，一页一张 SVG */
	sheets(name?: string): Promise<Array<{ name: string; svg: string }>> {
		return this.call('cli.sheets', name ? [name] : []);
	}

	/** 工程里的板子 */
	boards = () => this.call<CliBoard[]>('cli.boards', []);
	currentBoard = () => this.call<CliBoard | undefined>('cli.currentBoard', [], 60_000);
	openBoard = async (name?: string) => {
		const board = await this.call<CliBoard>('cli.openBoard', [name]);
		this.board = board?.pcb ?? board?.board ?? name;
		this.methods ??= new Set(await this.call<string[]>('cli.supports', []));
		void this.guidance?.connect();
		return board;
	};

	createBoard = () => this.call<CliBoard>('cli.createBoard', []);

	/** 把这块板的原理图和 PCB 存盘 */
	save = (board?: string) => this.call<{ schematic?: boolean; pcb?: boolean }>('cli.save', [board]);

	readNetlist = async () => {
		const netlist = await this.call<Awaited<ReturnType<DesignHost['readNetlist']>>>('readNetlist', []);
		return this.options.config ? { ...netlist, config: this.options.config } : netlist;
	};

	readProject = (whole?: boolean) => this.call<Awaited<ReturnType<NonNullable<DesignHost['readProject']>>>>('readProject', whole ? [true] : []);
	locate = (target: { refs: string[]; nets: string[] }) => this.call<boolean>('locate', [target]);
	searchParts = (query: PartQuery) => this.call<Awaited<ReturnType<DesignHost['searchParts']>>>('searchParts', [query]);
	replacePart = (ref: string, lcsc: string) => this.call<void>('replacePart', [ref, lcsc]);
	renameNet = (from: string, to: string) => this.call<void>('renameNet', [from, to]);
	connectPin = (ref: string, pin: string, net: string) => this.call<void>('connectPin', [ref, pin, net]);
	disconnectPin = (ref: string, pin: string) => this.call<void>('disconnectPin', [ref, pin]);
	movePart = (ref: string, near: string) => this.call<void>('movePart', [ref, near]);
	renamePart = (ref: string, to: string) => this.call<void>('renamePart', [ref, to]);
	setSheetSize = (size: string, at?: { ref?: string; page?: string }) => this.call<string>('setSheetSize', [size, at]);
	renamePage = (to: string, from?: string) => this.call<string>('renamePage', [to, from]);
	placePart = (lcsc: string, near: string, nets: Record<string, string>) => this.call<string>('placePart', [lcsc, near, nets]);
	moveParts = (moves: PartMove[]) => this.call<{ missing: string[] }>('moveParts', [moves]);
	drawRouting = (draft: RoutingDraft) => this.call<{ tracks: number; vias: number; pours?: number }>('drawRouting', [draft]);
	patchTrack: NonNullable<DesignHost['patchTrack']> = (id, original, points) => this.call('patchTrack', [id, original, points]);
	deleteTracks: NonNullable<DesignHost['deleteTracks']> = items => this.call('deleteTracks', [items]);
	setCopperLayerCount = (layers: CopperLayerCount) => this.call<{ before: number; after: number }>('setCopperLayerCount', [layers]);
	pourNet: NonNullable<DesignHost['pourNet']> = (net, layers, box, polygon) => this.call('pourNet', [net, layers, box, polygon]);
	pourRegion: NonNullable<DesignHost['pourRegion']> = (net, layers, box, replace, polygon) => this.call('pourRegion', [net, layers, box, replace, polygon]);
	moveLabels = (moves: Array<{ ref: string; x: number; y: number; rotation: number }>) => this.call<{ missing: string[] }>('moveLabels', [moves]);
	runDrc = (reloadOnConnectionError = false) => this.call<DrcResult>('runDrc', [reloadOnConnectionError], reloadOnConnectionError ? 18 * 60_000 : undefined);
	runSchematicDrc = () => this.call<DrcResult>('runSchematicDrc', []);
	deleteParts = (refs: string[]) => this.call<{ deleted: string[]; missing: string[] }>('deleteParts', [refs]);
	addKeepout: NonNullable<DesignHost['addKeepout']> = (box, layer, rules, polygon) => this.call('addKeepout', [box, layer, rules, polygon]);
	deleteCopper = (filter: { nets?: string[]; box?: [number, number, number, number]; tracks: boolean; vias: boolean; keepouts?: boolean; pours?: boolean }) => this.call<{ tracks: number; vias: number; keepouts?: number }>('deleteCopper', [filter]);
	export3d = () => this.call<{ obj: string; mtl?: string }>('export3d', []);
	updatePcb = () => this.call<{ parts: number }>('updatePcb', []);
	drawOutline: NonNullable<DesignHost['drawOutline']> = (width, height, polygon) => this.call('drawOutline', [width, height, polygon]);
	partPins = (lcsc: string) => this.call<Array<{ number: string; name: string }>>('partPins', [lcsc]);
	onSheets?: (pages: Array<{ name: string; svg: string }>) => void;
	drawBlock = async (block: BlockDraft) => {
		interface Drawn { refs: string[]; outside?: boolean; page?: string; sheet?: string }
		if (!this.onSheets)
			return this.call<Drawn>('drawBlock', [block]);
		const { drawn, pages } = await this.call<{ drawn: Drawn; pages?: Array<{ name: string; svg: string }> }>('cli.drawLive', [block]);
		if (pages)
			this.onSheets(pages);
		return drawn;
	};

	readRules = () => this.call<{ name?: string; config: unknown }>('readRules', []);
	writeRules = (config: unknown) => this.call<boolean>('writeRules', [config]);
	probe = (step: string, n?: number) => this.call<unknown>('probe', [step, n]);
	manufacturingFiles: NonNullable<DesignHost['manufacturingFiles']> = kinds => this.call('manufacturingFiles', [kinds]);
	listBoards: NonNullable<DesignHost['listBoards']> = () => this.call('listBoards', []);
	readBoardNetlist: NonNullable<DesignHost['readBoardNetlist']> = board => this.call('readBoardNetlist', [board]);
	saveFiles: NonNullable<DesignHost['saveFiles']> = async (files, folder) => saveLocal(files, folder ?? this.folder ?? process.cwd());
	deleteImages: NonNullable<DesignHost['deleteImages']> = ids => this.call('deleteImages', [ids]);
	listImages: NonNullable<DesignHost['listImages']> = () => this.call('listImages', []);
	placeImage: NonNullable<DesignHost['placeImage']> = (image, at) => this.call('placeImage', [image, at]);
	readImage: NonNullable<DesignHost['readImage']> = async (path) => {
		if (!path)
			throw new Error('Give the picture\'s file path (PNG or JPEG) / 请给出图片文件路径');
		return readImageFile(resolve(this.folder ?? process.cwd(), path));
	};

	simRuntime = simRuntime;
	compileProgram = compileProgram;
	installBuildTools = installBuildTools;
	burners = burners;
	burn = burn;
	playTest = playTest;
	userBricks: NonNullable<DesignHost['userBricks']> = () => readUserBricks();
	saveBrick: NonNullable<DesignHost['saveBrick']> = (id, json) => saveUserBrick(id, json);
	brickProofs: NonNullable<DesignHost['brickProofs']> = id => readProofs(id);
	saveProof: NonNullable<DesignHost['saveProof']> = (id, proof) => saveProof(id, proof);
	community: NonNullable<DesignHost['community']> = anyCommunity;
	showSimulation: NonNullable<DesignHost['showSimulation']> = async (html, title) => saveSimulation(html, title, this.folder ?? process.cwd());
	sharePage: NonNullable<DesignHost['sharePage']> = async (html, title) => shareSimulation(html, title, this.folder ?? process.cwd());

	/** 布线在本机后台线程跑 */
	route = (task: RouteTask, options: RouteOptions = {}) => route(task, options, line => this.options.log?.(line));
	routesAtOnce = () => Math.max(1, Math.min(3, cpus().length - 2, Math.floor((freemem() - 500e6) / 300e6)));
	supports = (method: keyof DesignHost) => LOCAL.has(method) || (method === 'rasterize' ? !!rasterize : !this.methods || this.methods.has(method as BridgeMethod));
}

const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };

export function readImageFile(path: string): { name: string; mediaType: string; data: string } {
	const mediaType = IMAGE_TYPES[extname(path).toLowerCase()];
	if (!mediaType)
		throw new Error(`${basename(path)}: only PNG and JPEG pictures are supported`);
	return { name: basename(path), mediaType, data: readFileSync(path).toString('base64') };
}

async function run<T>(exec: Exec, args: string[], input: string | undefined, timeout: number, label = args[0]): Promise<T> {
	let result: ExecResult;
	try {
		result = await exec(args, input, timeout);
	}
	catch (error) {
		const e = error as NodeJS.ErrnoException;
		throw new EdaCliError(e.code === 'ENOENT'
			? `找不到嘉立创EDA 命令行（lceda-pro），用 --lceda 或 MAGPIE_LCEDA 指定路径 / EasyEDA Pro CLI not found`
			: `lceda-pro ${label}: ${e.message}`, e.code);
	}
	const envelope = parseEnvelope<T>(result.stdout);
	if (!envelope) {
		const detail = result.stderr.trim() || result.stdout.trim() || (result.status === null ? 'killed after timeout' : `exit ${result.status}`);
		throw new EdaCliError(`lceda-pro ${label} failed: ${detail.slice(0, 500)}`);
	}
	if (!envelope.ok) {
		const { message, code } = errorText(envelope.error);
		throw new EdaCliError(code === 'REQUEST_TIMEOUT'
			? `嘉立创EDA 没有按时完成 ${label}（编辑器里可能还在跑） / EasyEDA did not finish ${label} in time`
			: `lceda-pro ${label}: ${message}`, code);
	}
	return envelope.value as T;
}

export function saveLocal(files: Array<{ name: string; data: string }>, folder: string): Array<{ name: string; size: number; path: string }> {
	const dir = resolve(folder);
	mkdirSync(dir, { recursive: true });
	return files.map((f) => {
		const bytes = Buffer.from(f.data, 'base64');
		const path = join(dir, f.name.replace(/^.*[/\\]/, ''));
		writeFileSync(path, bytes);
		return { name: f.name, size: bytes.length, path };
	});
}
