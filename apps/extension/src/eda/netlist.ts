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
		: onPcb ? await onSchematic(schematic, netlistText) : await netlistText();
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
