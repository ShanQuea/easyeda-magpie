import { log } from './log';

export interface ProjectNetlist {
	/** 嘉立创网表 JSON 原文 */
	text: string;
	board: string;
	/** 按工程存配置用 */
	projectKey: string;
}

/** 最近一次读到的网表原文 */
let lastNetlist: { schematic: string; text: string } | undefined;

export class HostError extends Error {
	override name = 'HostError';
}

export async function readNetlist(): Promise<ProjectNetlist> {
	const project = await eda.dmt_Project.getCurrentProjectInfo().catch(() => undefined);
	const schematic = await eda.dmt_Schematic.getCurrentSchematicInfo().catch(() => undefined) ?? await boardSchematic();
	if (!schematic)
		throw new HostError('no-schematic');
	const onPcb = !!await eda.dmt_Pcb.getCurrentPcbInfo().catch(() => undefined);
	const text = onPcb && lastNetlist?.schematic === schematic.uuid
		? lastNetlist.text
		: onPcb ? await onSchematic(schematic, netlistText) : await settledNetlist();
	if (!text)
		throw new HostError('empty-netlist');
	return {
		text,
		board: schematic.parentBoardName || schematic.name || project?.friendlyName || '',
		projectKey: project?.uuid ?? schematic.uuid,
	};
}

export async function openSchematic(): Promise<void> {
	if (await eda.dmt_Schematic.getCurrentSchematicPageInfo().catch(() => undefined))
		return;
	const page = (await boardSchematic())?.page[0]?.uuid;
	if (!page)
		throw new Error('这块板没有原理图，改不了图 / This board has no schematic to edit');
	await eda.dmt_EditorControl.openDocument(page);
}

export async function boardSchematic(): Promise<IDMT_SchematicItem | undefined> {
	const pcb = await eda.dmt_Pcb.getCurrentPcbInfo().catch(() => undefined);
	if (!pcb)
		return undefined;
	const boards = await eda.dmt_Board?.getAllBoardsInfo().catch(() => []) ?? [];
	return (boards.find(b => b.name === pcb.parentBoardName) ?? (boards.length === 1 ? boards[0] : undefined))?.schematic;
}

async function onSchematic<T>(schematic: IDMT_SchematicItem, run: () => Promise<T>): Promise<T> {
	const back = (await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => undefined))?.uuid;
	const page = schematic.page[0]?.uuid;
	if (!page || page === back)
		return run();
	await eda.dmt_EditorControl.openDocument(page);
	try {
		return await run();
	}
	finally {
		if (back)
			await eda.dmt_EditorControl.openDocument(back).catch(() => undefined);
	}
}

export async function netlistText(): Promise<string> {
	const text = await eda.sch_Netlist.getNetlist('JLCEDA' as ESYS_NetlistType).catch(() => '') ?? '';
	if (text) {
		const schematic = await eda.dmt_Schematic?.getCurrentSchematicInfo?.().catch(() => undefined);
		if (schematic)
			lastNetlist = { schematic: schematic.uuid, text };
	}
	return text;
}

/** 刚画的那一块在网表里该是什么样 */
let drawn: { ready: (netlist: NetlistJson) => boolean | Promise<boolean>; until: number } | undefined;
const SETTLE_MS = 12_000;

export function expectDrawn(ready: NonNullable<typeof drawn>['ready']): void {
	drawn = { ready, until: Date.now() + SETTLE_MS };
}

const numbered = (n: NetlistJson) => Object.values(n.components ?? {}).every(c => !c.props.Designator?.includes('?'));

async function settledNetlist(): Promise<string> {
	const now = drawn;
	if (!now || Date.now() > now.until) {
		drawn = undefined;
		return netlistText();
	}
	let good: NetlistJson | undefined;
	if (await waitForNetlist(async n => numbered(n) && await now.ready(n) && !!(good = n)))
		return JSON.stringify(good);
	// 等不到就是图又改过了，别每次都等
	drawn = undefined;
	log('netlist did not settle after drawing a block');
	return netlistText();
}

async function touchPage(): Promise<void> {
	const wire = await Promise.resolve(eda.sch_PrimitiveWire.create([-5000, -5000, -4950, -5000])).catch(() => undefined);
	if (wire)
		await eda.sch_PrimitiveWire.delete([wire.getState_PrimitiveId()]).catch(() => false);
}

export async function refreshEmptyPage(): Promise<void> {
	if (!(await eda.sch_PrimitiveComponent.getAll('part' as ESCH_PrimitiveComponentType, false).catch(() => [undefined])).length)
		await touchPage();
}

export async function numberedNetlist(): Promise<string> {
	if (!await waitForNetlist(numbered)) {
		const back = (await eda.dmt_Schematic.getCurrentSchematicPageInfo().catch(() => undefined))?.uuid;
		for (const page of await eda.dmt_Schematic.getCurrentSchematicAllSchematicPagesInfo().catch(() => [])) {
			await eda.dmt_EditorControl.openDocument(page.uuid);
			await touchPage();
		}
		if (back)
			await eda.dmt_EditorControl.openDocument(back);
		log(`netlist had parts without numbers; touched every page${await waitForNetlist(numbered) ? '' : ', still not numbered'}`);
	}
	return netlistText();
}

export async function waitForNetlist(ready: (netlist: NetlistJson) => boolean | Promise<boolean>): Promise<boolean> {
	for (let i = 0; i < 20; i++) {
		const text = await netlistText();
		if (text && await ready(JSON.parse(text) as NetlistJson))
			return true;
		await new Promise(resolve => setTimeout(resolve, 250));
	}
	return false;
}

export interface NetlistJson {
	components?: Record<string, { props: Record<string, string>; pinInfoMap?: Record<string, { net: string }> }>;
}

export function partIn(netlist: NetlistJson, ref: string) {
	return Object.values(netlist.components ?? {}).find(c => c.props.Designator === ref);
}

export function netExists(netlist: NetlistJson, net: string): boolean {
	return Object.values(netlist.components ?? {}).some(c => Object.values(c.pinInfoMap ?? {}).some(p => p.net === net));
}
