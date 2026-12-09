import { dispatch } from '@jlc-magpie/agent';
import { Parking } from './cli-park';
import { createEdaHost } from './eda/host';
import { setLogSink } from './eda/log';

const host = createEdaHost(async () => true, async () => undefined);
delete host.extractDatasheet;
delete host.readGuidanceMemory;
delete host.writeGuidanceMemory;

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
	for (let i = 0; i < 120; i++) {
		all = await eda.dmt_Board.getAllBoardsInfo().catch(() => undefined) ?? [];
		if (all.length && all.every(b => b.pcb || b.schematic) && ready(all))
			return all;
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

const EXTRA: Record<string, (...args: any[]) => Promise<unknown>> = {
	'cli.boards': listBoards,
	'cli.openBoard': openBoard,
	'cli.currentBoard': currentBoard,
	'cli.save': save,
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
