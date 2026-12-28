import type { ProjectSource } from '@jlc-magpie/agent';
import type { LiveParts } from '@jlc-magpie/source';
import { parseBoardSource } from '@jlc-magpie/source';
import JSZip from 'jszip';
import { log, timed } from './log';

let cache: { at: number; value: ProjectSource | undefined } | undefined;

export async function readProject(whole = false): Promise<ProjectSource | undefined> {
	if (whole)
		return read();
	const live = await currentPcb();
	if (live)
		return live;
	if (cache && Date.now() - cache.at < 30_000)
		return cache.value;
	const value = await read();
	cache = { at: Date.now(), value };
	return value;
}

/** 改过 PCB 之后调，下次重新导出 */
export function forgetProject(): void {
	cache = undefined;
}

async function read(): Promise<ProjectSource | undefined> {
	const schematic = await eda.dmt_Schematic.getCurrentSchematicInfo().catch(() => undefined);
	const board = schematic?.parentBoardName || undefined;
	try {
		const file = await timed('getProjectFile', eda.sys_FileManager.getProjectFile(undefined, undefined, 'epro2'), 60_000);
		if (file) {
			const zip = await JSZip.loadAsync(await file.arrayBuffer());
			const texts = await Promise.all(Object.values(zip.files)
				.filter(f => !f.dir && !/\.(?:png|jpe?g|webp|svg|step|stl|obj|pdf)$/i.test(f.name))
				.map(f => f.async('string')));
			const text = texts.filter(t => t.includes('"DOCHEAD"')).join('\n');
			if (text)
				return { text, board };
		}
	}
	catch (error) {
		log(`getProjectFile: ${error instanceof Error ? error.message : String(error)}`);
	}
	return undefined;
}

const footprintCache = new Map<string, string>();

export async function currentPcb(): Promise<ProjectSource | undefined> {
	if (!await eda.dmt_Pcb.getCurrentPcbInfo().catch(() => undefined))
		return undefined;
	const pcb = await timed('getDocumentSource', eda.sys_FileManager.getDocumentSource(), 30_000).catch(() => undefined);
	if (!pcb?.includes('"docType":"PCB"'))
		return undefined;
	const live: LiveParts = { footprint: {}, nets: {}, at: {}, pads: {} };
	const lines = await timed('pcb lines', eda.pcb_PrimitiveLine.getAll(), 30_000).catch(() => undefined);
	live.lines = lines?.map(line => ({
		id: line.getState_PrimitiveId(),
		net: line.getState_Net() || undefined,
		layer: line.getState_Layer(),
		x1: line.getState_StartX(),
		y1: line.getState_StartY(),
		x2: line.getState_EndX(),
		y2: line.getState_EndY(),
		width: line.getState_LineWidth(),
	}));
	const wanted = new Map<string, string | undefined>();
	for (const c of await timed('pcb components', eda.pcb_PrimitiveComponent.getAll(), 30_000)) {
		const ref = c.getState_Designator();
		const fp = c.getState_Footprint();
		if (!ref || !fp?.uuid)
			continue;
		live.footprint[ref] = fp.uuid;
		live.nets![ref] = Object.fromEntries((c.getState_Pads() ?? []).filter(p => p.net).map(p => [p.padNumber, p.net]));
		live.at![ref] = { x: c.getState_X(), y: c.getState_Y(), angle: c.getState_Rotation() };
		const pins = await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(c.getState_PrimitiveId()).catch(() => undefined);
		if (pins?.length)
			live.pads![ref] = pins.map(p => ({ number: p.getState_PadNumber(), x: p.getState_X(), y: p.getState_Y(), rotation: p.getState_Rotation(), shape: p.getState_Pad() as unknown[] | undefined }));
		wanted.set(fp.uuid, fp.libraryUuid);
	}
	let failed = 0;
	for (const [uuid, library] of wanted) {
		if (footprintCache.has(uuid))
			continue;
		const source = await timed(`footprint ${uuid}`, eda.lib_Footprint.getDocumentSource(uuid, library), 30_000).catch(() => undefined)
			?? await eda.lib_Footprint.getDocumentSource(uuid).catch(() => undefined);
		if (source)
			footprintCache.set(uuid, source);
		else failed++;
	}
	log(`pcb: ${Object.keys(live.footprint).length} parts, ${wanted.size} footprints${failed ? `, ${failed} unreadable` : ''}`);
	const footprints = [...wanted.keys()].filter(id => footprintCache.has(id)).map(id => ({ footprintUuid: id, documentSource: footprintCache.get(id)! }));
	logDrift(pcb, footprints, live);
	return { pcb, footprints, live };
}

function logDrift(pcb: string, footprints: Array<{ footprintUuid: string; documentSource: string }>, live: LiveParts): void {
	try {
		const guessed = parseBoardSource(pcb, footprints, { ...live, pads: {} });
		const flat = (guessed?.components ?? []).filter(c => c.pads.length).map((c) => {
			const xs = c.pads.flatMap(p => [p.x - p.width / 2, p.x + p.width / 2]);
			const ys = c.pads.flatMap(p => [p.y - p.height / 2, p.y + p.height / 2]);
			const b = c.body;
			const grow = b ? Math.max(Math.min(...xs) - b[0], b[2] - Math.max(...xs), Math.min(...ys) - b[1], b[3] - Math.max(...ys)) : -1;
			return `${c.ref}:${grow.toFixed(2)}`;
		});
		log(`body beyond pads (mm, -1 no body): ${flat.join(' ')}`);
		const silk = footprints.map(f => `${f.footprintUuid.slice(0, 6)}:${(f.documentSource.match(/"layerId":3[,}]/g) ?? []).length}`);
		log(`silk records per footprint: ${silk.join(' ')}`);
		let worst = { d: 0, at: '' };
		for (const c of guessed?.components ?? []) {
			const real = [...live.pads?.[c.ref] ?? []];
			for (const p of c.pads) {
				const i = real.findIndex(r => r.number === p.number);
				if (i < 0)
					continue;
				const r = real.splice(i, 1)[0]!;
				const d = Math.hypot(r.x * 0.0254 - p.x, r.y * 0.0254 - p.y);
				if (d > worst.d)
					worst = { d, at: `${c.ref}.${p.number} angle ${c.angle}` };
			}
		}
		log(`pad drift: worst ${worst.d.toFixed(3)}mm at ${worst.at || '-'}`);
	}
	catch (error) {
		log(`pad drift: ${error instanceof Error ? error.message : String(error)}`);
	}
}
