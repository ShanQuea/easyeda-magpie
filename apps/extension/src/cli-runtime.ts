import { dispatch } from '@jlc-magpie/agent';
import JSZip from 'jszip';
import { Parking } from './cli-park';
import { createEdaHost } from './eda/host';
import { log, setLogSink, timed } from './eda/log';

const host = createEdaHost(async () => true, async () => undefined);
delete host.extractDatasheet;
delete host.readGuidanceMemory;
delete host.writeGuidanceMemory;
delete host.simRuntime;
delete host.showSimulation;

export interface CliBoard {
	board: string;
	pcb?: string;
	schematic?: string;
}

export interface CliReply {
	result?: unknown;
	chunked?: { key: string; count: number };
	error?: string;
	logs: string[];
}

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function boards(ready: (all: IDMT_BoardItem[]) => boolean = () => true): Promise<IDMT_BoardItem[]> {
	let all: IDMT_BoardItem[] = [];
	let half = 0;
	const end = Date.now() + 40_000;
	while (Date.now() < end) {
		all = await timed('boards', eda.dmt_Board.getAllBoardsInfo(), 8_000).catch(() => undefined) ?? [];
		if (all.length && all.every(b => b.pcb || b.schematic) && ready(all)) {
			if (all.every(b => b.pcb && b.schematic))
				return all;
			half ||= Date.now();
			if (Date.now() - half > 10_000)
				return all;
		}
		await pause(250);
	}
	return all;
}

async function listBoards(): Promise<CliBoard[]> {
	return (await boards()).map(b => ({ board: b.name, pcb: b.pcb?.name, schematic: b.schematic?.name }));
}

async function activeUuid(): Promise<string | undefined> {
	return (await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => undefined))?.uuid;
}

async function openAndWait(uuid: string): Promise<void> {
	await eda.dmt_EditorControl.openDocument(uuid);
	for (let i = 0; i < 120 && await activeUuid() !== uuid; i++)
		await pause(250);
	if (await activeUuid() !== uuid)
		throw new Error(`EasyEDA did not open document ${uuid}`);
}

function named(all: IDMT_BoardItem[], name: string): IDMT_BoardItem[] {
	return all.filter(b => b.name === name || b.pcb?.name === name || b.schematic?.name === name);
}

async function findBoard(name?: string): Promise<IDMT_BoardItem> {
	const all = await boards(name ? list => named(list, name).length > 0 : undefined);
	if (!all.length)
		throw new Error('The project did not finish opening or has no boards');
	const matches = name ? named(all, name) : all;
	if (matches.length !== 1) {
		const names = all.map(b => b.pcb?.name ?? b.name).join(', ');
		throw new Error(name ? `No single board named ${name} (boards: ${names})` : `The project has several boards, choose one with --pcb (${names})`);
	}
	return matches[0]!;
}

async function openBoard(name?: string): Promise<CliBoard> {
	const board = await findBoard(name);
	const target = board.pcb?.uuid ?? board.schematic?.page[0]?.uuid;
	if (!target)
		throw new Error(`Board ${board.name} has neither a PCB nor a schematic page`);
	if (await activeUuid() !== target)
		await openAndWait(target);
	return { board: board.name, pcb: board.pcb?.name, schematic: board.schematic?.name };
}

async function currentBoard(): Promise<CliBoard | undefined> {
	const uuid = await activeUuid();
	if (!uuid)
		return undefined;
	const board = (await boards()).find(b => b.pcb?.uuid === uuid || b.schematic?.uuid === uuid || b.schematic?.page.some(p => p.uuid === uuid));
	return board && { board: board.name, pcb: board.pcb?.name, schematic: board.schematic?.name };
}

async function save(name?: string): Promise<{ schematic?: boolean; pcb?: boolean }> {
	const board = await findBoard(name);
	const back = await activeUuid();
	const saved: { schematic?: boolean; pcb?: boolean } = {};
	const page = board.schematic?.page[0]?.uuid;
	if (page) {
		await openAndWait(page);
		saved.schematic = await eda.sch_Document.save();
	}
	if (board.pcb) {
		await openAndWait(board.pcb.uuid);
		saved.pcb = await eda.pcb_Document.save();
	}
	if (back && back !== await activeUuid())
		await openAndWait(back).catch(() => undefined);
	return saved;
}

async function sheets(name?: string, wait = 90_000): Promise<Array<{ name: string; svg: string }>> {
	const board = await findBoard(name);
	const pages = board.schematic?.page ?? [];
	if (!pages.length)
		throw new Error('This board has no schematic');
	const back = await activeUuid();
	await openAndWait(pages[0]!.uuid);
	try {
		const file = await timed('getSvgFile', eda.sch_ManufactureData.getSvgFile('magpie'), wait);
		if (!file)
			throw new Error('EasyEDA did not export the schematic');
		const bytes = new Uint8Array(await file.arrayBuffer());
		log(`schematic ${file.name} ${bytes.length} bytes`);
		// 一页是 SVG，多页是压缩包
		if (bytes[0] !== 0x50 || bytes[1] !== 0x4B)
			return [{ name: pages[0]!.name, svg: new TextDecoder().decode(bytes) }];
		const zip = await JSZip.loadAsync(bytes);
		const names = Object.keys(zip.files).filter(n => /\.svg$/i.test(n));
		return await Promise.all(names.map(async (n, i) => ({ name: pages.length === names.length ? pages[i]!.name : n.replace(/\.svg$/i, ''), svg: await zip.file(n)!.async('string') })));
	}
	finally {
		if (back && back !== await activeUuid())
			await openAndWait(back).catch(() => undefined);
	}
}

const CHUNK_CHARS = 1_000_000;
const parking = new Parking();

const GUIDANCE_APIS = new Set(['guidanceInfo', 'guidanceFind', 'guidanceWrite', 'guidanceImport', 'guidanceList']);

async function guidance(api: string, ...args: unknown[]): Promise<unknown> {
	if (!GUIDANCE_APIS.has(api))
		throw new Error(`Unknown guidance API ${api}`);
	const external = (globalThis as unknown as { __jlcMagpieExternal?: Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>> }).__jlcMagpieExternal;
	if (!external)
		throw new Error('This EasyEDA build has no external API');
	return await external.magpie![api]!(...args) ?? null;
}

async function createBoard(): Promise<CliBoard> {
	const list = async () => await timed('boards', eda.dmt_Board.getAllBoardsInfo(), 8_000).catch(() => undefined) ?? [];
	const ready = (all: IDMT_BoardItem[]) => all.find(b => b.pcb && b.schematic);
	const wait = async (ok: (all: IDMT_BoardItem[]) => boolean, tries: number) => {
		let all = await list();
		for (let i = 0; i < tries && !ok(all); i++) {
			await pause(500);
			all = await list();
		}
		return all;
	};
	let all = await list();
	if (!ready(all)) {
		if (!all.some(b => b.schematic))
			await timed('createSchematic', eda.dmt_Schematic.createSchematic(), 20_000).catch(() => undefined);
		all = await wait(l => !!ready(l), 24);
		const half = all.find(b => b.schematic && !b.pcb);
		if (!ready(all) && half) {
			await timed('createPcb', eda.dmt_Pcb.createPcb(half.name), 15_000).catch(() => undefined);
			all = await wait(l => !!ready(l), 24);
		}
	}
	const made = ready(all);
	if (!made)
		throw new Error('EasyEDA did not create the schematic and PCB');
	return { board: made.name, pcb: made.pcb?.name, schematic: made.schematic?.name };
}

async function batch(calls: Array<{ method: string; params: unknown[] }>): Promise<Array<{ result?: unknown; error?: string }>> {
	const one = async ({ method, params }: { method: string; params: unknown[] }) => {
		try {
			return { result: await dispatch(host, method, params) };
		}
		catch (error) {
			return { error: error instanceof Error ? error.message : String(error) };
		}
	};
	const searches = calls.map(c => c.method === 'searchParts' ? one(c) : undefined);
	const out: Array<{ result?: unknown; error?: string }> = [];
	for (const [i, c] of calls.entries())
		out.push(await (searches[i] ?? one(c)));
	return out;
}

async function drawLive(block: unknown): Promise<{ drawn: unknown; pages?: Array<{ name: string; svg: string }> }> {
	const drawn = await dispatch(host, 'drawBlock', [block]);
	try {
		await timed('save', eda.sch_Document.save(), 10_000);
		return { drawn, pages: await sheets(undefined, 15_000) };
	}
	catch (error) {
		log(`live sheet: ${error instanceof Error ? error.message : String(error)}`);
		return { drawn };
	}
}

const LINK_ID = 'jlc-magpie-cli-link';

async function link(url: string, caller: string): Promise<boolean> {
	if (!/^ws:\/\/127\.0\.0\.1:\d+\/[\da-f]{48}$/.test(url))
		throw new Error('The link only goes to this computer');
	const id = `${LINK_ID}-${url.slice(-8)}`;
	return await new Promise<boolean>((resolve) => {
		setTimeout(resolve, 5_000, false);
		try {
			eda.sys_WebSocket.register(id, url, async (event) => {
				const { n, method, params } = JSON.parse(String(event.data)) as { n: number; method: string; params: unknown[] };
				const reply = await call(method, params, caller);
				eda.sys_WebSocket.send(id, JSON.stringify({ n, reply }));
			}, () => resolve(true));
		}
		catch (error) {
			log(`link: ${error instanceof Error ? error.message : String(error)}`);
			resolve(false);
		}
	});
}

const EXTRA: Record<string, (...args: any[]) => Promise<unknown>> = {
	'cli.batch': batch,
	'cli.link': link,
	'cli.drawLive': drawLive,
	'cli.boards': listBoards,
	'cli.openBoard': openBoard,
	'cli.currentBoard': currentBoard,
	'cli.save': save,
	'cli.createBoard': createBoard,
	'cli.sheets': sheets,
	'cli.supports': async () => Object.keys(host).filter(key => typeof (host as unknown as Record<string, unknown>)[key] === 'function'),
	'cli.chunk': async (key: string, index: number) => parking.take(key, index, CHUNK_CHARS),
	'cli.guidance': guidance,
};

export async function call(method: string, params: unknown[], caller = ''): Promise<CliReply> {
	const logs: string[] = [];
	setLogSink(line => logs.push(line));
	try {
		const extra = EXTRA[method];
		const result = extra ? await extra(...params) : await dispatch(host, method, params);
		const text = method === 'cli.chunk' || result === undefined ? undefined : JSON.stringify(result);
		if (text && text.length > CHUNK_CHARS) {
			const key = parking.park(caller, method, text);
			return { chunked: { key, count: Math.ceil(text.length / CHUNK_CHARS) }, logs };
		}
		return { result, logs };
	}
	catch (error) {
		return { error: error instanceof Error ? error.message : String(error), logs };
	}
	finally {
		setLogSink(undefined);
	}
}
