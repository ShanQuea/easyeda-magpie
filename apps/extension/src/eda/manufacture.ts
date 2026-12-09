import type { DesignHost, ManufacturingFile, ManufacturingKind } from '@jlc-magpie/agent';
import JSZip from 'jszip';
import { netlistText } from './netlist';

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function activeUuid(): Promise<string | undefined> {
	return (await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => undefined))?.uuid;
}

async function openAndWait(uuid: string): Promise<void> {
	if (await activeUuid() === uuid)
		return;
	await eda.dmt_EditorControl.openDocument(uuid);
	for (let i = 0; i < 120 && await activeUuid() !== uuid; i++)
		await pause(250);
	if (await activeUuid() !== uuid)
		throw new Error(`EasyEDA did not open document ${uuid}`);
}

async function onDocument<T>(uuid: string, run: () => Promise<T>): Promise<T> {
	const back = await activeUuid();
	await openAndWait(uuid);
	try {
		return await run();
	}
	finally {
		if (back && back !== uuid)
			await openAndWait(back).catch(() => undefined);
	}
}

async function currentBoard(): Promise<IDMT_BoardItem | undefined> {
	const uuid = await activeUuid();
	const boards = await eda.dmt_Board.getAllBoardsInfo().catch(() => undefined) ?? [];
	return boards.find(b => b.pcb?.uuid === uuid || b.schematic?.uuid === uuid || b.schematic?.page.some(p => p.uuid === uuid))
		?? (boards.length === 1 ? boards[0] : undefined);
}

async function base64(file: Blob): Promise<string> {
	const bytes = new Uint8Array(await file.arrayBuffer());
	let bin = '';
	for (let i = 0; i < bytes.length; i += 0x8000)
		bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(bin);
}

export const manufacturingFiles: NonNullable<DesignHost['manufacturingFiles']> = async (kinds: ManufacturingKind[]) => {
	const board = await currentBoard();
	if (!board?.pcb)
		throw new Error('This board has no PCB / 这块板没有 PCB');
	const name = board.pcb.name || board.name;
	return onDocument(board.pcb.uuid, async () => {
		const out: ManufacturingFile[] = [];
		for (const kind of [...new Set(kinds)]) {
			const file = kind === 'gerber'
				? await eda.pcb_ManufactureData.getGerberFile(`Gerber_${name}`)
				: kind === 'bom'
					? await eda.pcb_ManufactureData.getBomFile(`BOM_${name}`, 'csv')
					: await eda.pcb_ManufactureData.getPickAndPlaceFile(`PickAndPlace_${name}`, 'csv', 'mm' as ESYS_Unit.MILLIMETER);
			if (!file)
				throw new Error(`EasyEDA returned no ${kind} file`);
			const ext = kind === 'gerber' ? 'zip' : 'csv';
			out.push({ kind, name: `${kind === 'gerber' ? 'Gerber' : kind === 'bom' ? 'BOM' : 'PickAndPlace'}_${name}.${ext}`, data: await base64(file) });
		}
		return out;
	});
};

export const saveFiles: NonNullable<DesignHost['saveFiles']> = async (files) => {
	const zip = new JSZip();
	for (const f of files)
		zip.file(f.name, f.data, { base64: true });
	const blob = await zip.generateAsync({ type: 'blob' });
	const name = `${(await currentBoard())?.name ?? 'board'}_JLC.zip`;
	await eda.sys_FileSystem.saveFile(blob, name);
	return [{ name, size: blob.size }];
};

export const listBoards: NonNullable<DesignHost['listBoards']> = async () =>
	(await eda.dmt_Board.getAllBoardsInfo().catch(() => undefined) ?? []).map(b => ({ board: b.name, pcb: b.pcb?.name, schematic: b.schematic?.name }));

export const readBoardNetlist: NonNullable<DesignHost['readBoardNetlist']> = async (name) => {
	const boards = await eda.dmt_Board.getAllBoardsInfo();
	const board = boards.find(b => b.name === name || b.pcb?.name === name || b.schematic?.name === name);
	const page = board?.schematic?.page[0]?.uuid;
	if (!board || !page)
		throw new Error(`No board ${name} with a schematic (boards: ${boards.map(b => b.name).join(', ')})`);
	const text = await onDocument(page, netlistText);
	if (!text)
		throw new Error(`Empty netlist for ${name}`);
	return { text, board: board.name };
};
