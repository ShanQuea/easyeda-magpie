import type { BlockDraft, BridgeMethod, CopperLayerCount, DesignHost, DrcResult, PartMove, PartQuery, RoutingDraft } from '@jlc-magpie/agent';
import type { MagpieConfig } from '@jlc-magpie/core';
import type { RouteTask } from '@jlc-magpie/router';
import type { DatasheetReader } from '../datasheet';
import type { GuidanceStore } from '../guidance-store';
import type { Runtime } from './runtime';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { SharedGuidance } from './guidance-sync';
import { route } from './route';
import { RUNTIME_GLOBAL } from './runtime';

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
	log?: (line: string) => void;
	config?: MagpieConfig;
	datasheets?: DatasheetReader;
	guidance?: GuidanceStore;
	note?: (line: string) => void;
}

const TIMEOUT: Partial<Record<string, number>> = { 'readRules': 60_000, 'writeRules': 60_000, 'replacePart': 60_000, 'renameNet': 60_000, 'connectPin': 60_000, 'placePart': 60_000, 'moveParts': 60_000, 'drawRouting': 5 * 60_000, 'updatePcb': 3 * 60_000, 'drawOutline': 60_000, 'runDrc': 6 * 60_000, 'runSchematicDrc': 3 * 60_000, 'deleteParts': 3 * 60_000, 'addKeepout': 2 * 60_000, 'deleteCopper': 2 * 60_000, 'export3d': 4 * 60_000, 'pourNet': 3 * 60_000, 'pourRegion': 3 * 60_000, 'patchTrack': 3 * 60_000, 'deleteTracks': 3 * 60_000, 'renamePage': 60_000, 'moveLabels': 2 * 60_000, 'partPins': 30_000, 'drawBlock': 5 * 60_000, 'disconnectPin': 60_000, 'movePart': 2 * 60_000, 'renamePart': 60_000, 'setSheetSize': 60_000, 'readProject': 2 * 60_000, 'readNetlist': 60_000, 'cli.openBoard': 2 * 60_000, 'cli.save': 2 * 60_000, 'cli.boards': 60_000, 'manufacturingFiles': 5 * 60_000, 'readBoardNetlist': 2 * 60_000, 'listBoards': 60_000 };
const SPAWN_GRACE = 20_000;
/** 命令行这边处理、不发给编辑器的方法 */
const LOCAL = new Set<keyof DesignHost>(['supports', 'route', 'rasterize', 'confirm', 'ask', 'extractDatasheet', 'readGuidanceMemory', 'writeGuidanceMemory', 'saveFiles']);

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
	private closed = false;
	private readonly exec: Exec;
	extractDatasheet?: DesignHost['extractDatasheet'];
	readGuidanceMemory?: DesignHost['readGuidanceMemory'];
	writeGuidanceMemory?: DesignHost['writeGuidanceMemory'];
	readonly guidance?: SharedGuidance;
	folder?: string;

	private constructor(readonly session: string, readonly owned: boolean, private options: CliHostOptions) {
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
		const opened = await run<{ sessionId: string }>(exec, ['open', '--path', project, '--headless'], undefined, 3 * 60_000);
		if (!opened?.sessionId)
			throw new EdaCliError('EasyEDA did not return a session ID');
		const host = new CliHost(opened.sessionId, true, { ...options, exec });
		host.folder = dirname(resolve(project));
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
		if (!this.owned)
			return;
		await this.queue.catch(() => {});
		await run(this.exec, ['session', 'close', '--session', this.session, '--destroy'], undefined, 60_000);
	}

	call<T>(method: string, params: unknown[], timeout?: number): Promise<T> {
		const next = this.queue.then(() => this.invoke<T>(method, params, timeout ?? TIMEOUT[method] ?? 30_000));
		this.queue = next.catch(() => {});
		return next;
	}

	private async invoke<T>(method: string, params: unknown[], timeout: number): Promise<T> {
		if (this.closed)
			throw new EdaCliError('The EasyEDA session is closed');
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

	/** 工程里的板子 */
	boards = () => this.call<CliBoard[]>('cli.boards', []);
	currentBoard = () => this.call<CliBoard | undefined>('cli.currentBoard', [], 60_000);
	openBoard = async (name?: string) => {
		const board = await this.call<CliBoard>('cli.openBoard', [name]);
		this.methods ??= new Set(await this.call<string[]>('cli.supports', []));
		void this.guidance?.connect();
		return board;
	};

	/** 把这块板的原理图和 PCB 存盘 */
	save = (board?: string) => this.call<{ schematic?: boolean; pcb?: boolean }>('cli.save', [board]);

	readNetlist = async () => {
		const netlist = await this.call<Awaited<ReturnType<DesignHost['readNetlist']>>>('readNetlist', []);
		return this.options.config ? { ...netlist, config: this.options.config } : netlist;
	};

	readProject = () => this.call<Awaited<ReturnType<NonNullable<DesignHost['readProject']>>>>('readProject', []);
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
	deleteCopper = (filter: { nets?: string[]; box?: [number, number, number, number]; tracks: boolean; vias: boolean }) => this.call<{ tracks: number; vias: number }>('deleteCopper', [filter]);
	export3d = () => this.call<{ obj: string; mtl?: string }>('export3d', []);
	updatePcb = () => this.call<{ parts: number }>('updatePcb', []);
	drawOutline: NonNullable<DesignHost['drawOutline']> = (width, height, polygon) => this.call('drawOutline', [width, height, polygon]);
	partPins = (lcsc: string) => this.call<Array<{ number: string; name: string }>>('partPins', [lcsc]);
	drawBlock = (block: BlockDraft) => this.call<{ refs: string[]; outside?: boolean; page?: string; sheet?: string }>('drawBlock', [block]);
	readRules = () => this.call<{ name?: string; config: unknown }>('readRules', []);
	writeRules = (config: unknown) => this.call<boolean>('writeRules', [config]);
	probe = (step: string, n?: number) => this.call<unknown>('probe', [step, n]);
	manufacturingFiles: NonNullable<DesignHost['manufacturingFiles']> = kinds => this.call('manufacturingFiles', [kinds]);
	listBoards: NonNullable<DesignHost['listBoards']> = () => this.call('listBoards', []);
	readBoardNetlist: NonNullable<DesignHost['readBoardNetlist']> = board => this.call('readBoardNetlist', [board]);
	saveFiles: NonNullable<DesignHost['saveFiles']> = async (files, folder) => saveLocal(files, folder ?? this.folder ?? process.cwd());
	/** 布线在本机后台线程跑 */
	route = (task: RouteTask, options: { timeout?: number } = {}) => route(task, options, line => this.options.log?.(line));
	supports = (method: keyof DesignHost) => LOCAL.has(method) || (method === 'rasterize' ? !!rasterize : !this.methods || this.methods.has(method as BridgeMethod));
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
