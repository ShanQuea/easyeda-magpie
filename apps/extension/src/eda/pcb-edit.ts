import type { CopperLayerCount, PartMove, RoutingDraft } from '@jlc-magpie/agent';
import type { NetlistJson } from './netlist';
import JSZip from 'jszip';
import { log, timed } from './log';
import { numberedNetlist, openSchematic } from './netlist';
import { forgetProject } from './project';
import { removeConfirmed } from './remove';

export async function moveParts(moves: PartMove[]): Promise<{ missing: string[] }> {
	return editCopper(async () => {
		const ids = new Map<string, string>();
		for (const c of await eda.pcb_PrimitiveComponent.getAll()) {
			const ref = c.getState_Designator();
			if (ref)
				ids.set(ref, c.getState_PrimitiveId());
		}
		const missing: string[] = [];
		for (const m of moves) {
			const id = ids.get(m.ref);
			if (!id) {
				missing.push(m.ref);
				continue;
			}
			const layer = m.side === 'top' ? 1 : m.side === 'bottom' ? 2 : undefined;
			const part = await timed(`move ${m.ref}`, eda.pcb_PrimitiveComponent.modify(id, { x: m.x, y: m.y, rotation: m.rotation, ...layer !== undefined && { layer } }), 30_000);
			if (!part || (layer !== undefined && part.getState_Layer() !== layer))
				missing.push(m.ref);
		}
		log(`moved ${moves.length - missing.length} parts`);
		return { missing };
	});
}

export async function drawRouting(draft: RoutingDraft): Promise<{ tracks: number; vias: number; pours?: number }> {
	return editCopper(async () => {
		for (const net of draft.remove) {
			const left = [
				...await removeConfirmed(eda.pcb_PrimitiveLine, await eda.pcb_PrimitiveLine.getAllPrimitiveId(net), () => eda.pcb_PrimitiveLine.getAllPrimitiveId(net), `${net} 的走线`),
				...await removeConfirmed(eda.pcb_PrimitiveVia, await eda.pcb_PrimitiveVia.getAllPrimitiveId(net), () => eda.pcb_PrimitiveVia.getAllPrimitiveId(net), `${net} 的过孔`),
			];
			if (left.length)
				throw new Error(`${net} 原来的 ${left.length} 段走线/过孔删不掉，没有重画`);
		}
		let tracks = 0;
		let vias = 0;
		for (const t of draft.tracks) {
			if (await eda.pcb_PrimitiveLine.create(t.net, t.layer as never, t.x1, t.y1, t.x2, t.y2, t.width, false))
				tracks++;
		}
		for (const v of draft.vias) {
			if (await eda.pcb_PrimitiveVia.create(v.net, v.x, v.y, v.drill, v.diameter))
				vias++;
		}
		log(`drew ${tracks} tracks, ${vias} vias${draft.remove.length ? `, removed old copper of ${draft.remove.length} nets` : ''}`);
		const all = await eda.pcb_PrimitivePour.getAll().catch(() => []);
		const pours = all.length && await rebuild(all) ? all.length : 0;
		return { tracks, vias, ...pours && { pours } };
	});
}

export async function patchTrack(id: string, original: RoutingDraft['tracks'][number], points: Array<[number, number]>): Promise<{ ids: string[]; rebuilt: boolean }> {
	if (typeof id !== 'string' || !id || id.length > 128 || !original || !Array.isArray(points)
		|| points.length < 1 || points.length > 32
		|| points.some(point => !Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite))) {
		throw new Error('Invalid PCB track patch');
	}
	return editCopper(async () => {
		const api = eda.pcb_PrimitiveLine;
		const live = await api.get(id);
		const close = (a: number, b: number) => Math.abs(a - b) < 0.002;
		if (!live || live.getState_PrimitiveLock() || live.getState_Net() !== original.net || live.getState_Layer() !== original.layer
			|| !close(live.getState_LineWidth(), original.width)
			|| !close(live.getState_StartX(), original.x1) || !close(live.getState_StartY(), original.y1)
			|| !close(live.getState_EndX(), original.x2) || !close(live.getState_EndY(), original.y2)) {
			throw new Error(`Track ${id} changed or is locked. Refresh the PCB before patching.`);
		}
		const start: [number, number] = [live.getState_StartX(), live.getState_StartY()];
		const end: [number, number] = [live.getState_EndX(), live.getState_EndY()];
		const maxReach = Math.hypot(end[0] - start[0], end[1] - start[1]) + 1000;
		const path = [start, ...points, end];
		if (points.some(([x, y]) => Math.hypot(x - start[0], y - start[1]) > maxReach)
			|| path.slice(1).some(([x, y], i) => Math.hypot(x - path[i]![0], y - path[i]![1]) < 0.002)) {
			throw new Error('Track patch must consist of nonzero local segments');
		}
		const [net, layer, width] = [live.getState_Net(), live.getState_Layer(), live.getState_LineWidth()];
		if (!await api.delete(id))
			throw new Error(`EasyEDA did not confirm removal of track ${id}`);
		const ids: string[] = [];
		try {
			for (let i = 1; i < path.length; i++) {
				const [x1, y1] = path[i - 1]!;
				const [x2, y2] = path[i]!;
				const line = await api.create(net, layer, x1, y1, x2, y2, width, false);
				if (!line || line.getState_PrimitiveId() === id || ids.includes(line.getState_PrimitiveId()))
					throw new Error('EasyEDA did not create a distinct replacement segment');
				ids.push(line.getState_PrimitiveId());
			}
		}
		catch (error) {
			const cleared = !ids.length || await api.delete(ids).catch(() => false);
			const restored = await api.create(net, layer, start[0], start[1], end[0], end[1], width, false).catch(() => undefined);
			if (!cleared || !restored)
				throw new Error(`${String(error)}. Check the live PCB before changing these tracks again.`);
			throw error;
		}
		const pours = await eda.pcb_PrimitivePour.getAll();
		const rebuilt = !pours.length || await rebuild(pours);
		return { ids, rebuilt };
	});
}

export async function setCopperLayerCount(layers: CopperLayerCount): Promise<{ before: number; after: number }> {
	if (!Number.isInteger(layers) || layers < 2 || layers > 32 || layers % 2 !== 0)
		throw new Error('Copper layer count must be an even number from 2 to 32, as supported by EasyEDA Pro');
	return onBoardPcb(async () => {
		const before = await timed('read copper layer count', eda.pcb_Layer.getTheNumberOfCopperLayers(), 15_000);
		const countActive = (items: Awaited<ReturnType<typeof eda.pcb_Layer.getAllLayers>>) => items.filter(layer =>
			(layer.type === 'SIGNAL' || layer.type === 'PLANE') && layer.layerStatus !== 0,
		).length;
		if (before === layers) {
			const activeCopper = countActive(await timed('verify active copper layers', eda.pcb_Layer.getAllLayers(), 15_000));
			if (activeCopper !== layers)
				throw new Error(`EasyEDA reports ${before} copper layers but ${activeCopper} are active in the layer list`);
			return { before, after: before };
		}
		const ok = await timed('set copper layer count', eda.pcb_Layer.setTheNumberOfCopperLayers(layers as never), 30_000);
		const after = await timed('verify copper layer count', eda.pcb_Layer.getTheNumberOfCopperLayers(), 15_000);
		const layerList = await timed('verify active copper layers', eda.pcb_Layer.getAllLayers(), 15_000);
		const activeCopper = countActive(layerList);
		if (!ok || after !== layers || activeCopper !== layers)
			throw new Error(`EasyEDA did not apply the requested ${layers}-layer stackup (count ${after}, active copper layers ${activeCopper}); existing inner-layer objects may prevent reducing the count`);
		await wakeUp();
		log(`copper layers ${before} -> ${after}`);
		return { before, after };
	});
}

async function rebuild(pours: Array<{ getState_PrimitiveId: () => string; rebuildCopperRegion?: () => Promise<unknown> }>): Promise<boolean> {
	const all = (eda.pcb_PrimitivePour as Partial<typeof eda.pcb_PrimitivePour>).rebuildCopperRegions;
	if (all) {
		const rebuilt = await timed('rebuild pours', all.call(eda.pcb_PrimitivePour, pours.map(p => p.getState_PrimitiveId())), 120_000);
		if (rebuilt?.length === pours.length)
			return true;
	}
	if (!pours.every(p => p.rebuildCopperRegion))
		return false;
	let complete = true;
	for (const pour of pours)
		complete = !!(await timed('rebuild pour', pour.rebuildCopperRegion!(), 120_000)) && complete;
	return complete;
}

async function editCopper<T>(run: () => Promise<T>): Promise<T> {
	return onBoardPcb(async () => {
		await wakeUp(false);
		try {
			return await run();
		}
		finally {
			await wakeUp();
		}
	});
}

export async function wakeUp(refresh = true, recalculateRatlines = false): Promise<void> {
	const doc = eda.pcb_Document as Partial<typeof eda.pcb_Document>;
	const drc = eda.pcb_Drc as Partial<typeof eda.pcb_Drc>;
	const calculate = async (name: string, run: () => Promise<unknown>) => {
		try {
			return await timed(name, run(), 10_000);
		}
		catch (error) {
			log(`${name}: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}
	};
	const ensure = async (name: string, status: (() => Promise<unknown>) | undefined, inactive: string | boolean, start: (() => Promise<boolean>) | undefined) => {
		if (!status || !start)
			return;
		if (await calculate(`${name} status`, status) === inactive && !await calculate(`start ${name}`, start))
			log(`${name} could not be started`);
	};
	await ensure('canvas update', doc?.getCanvasUpdateCalculationStatus?.bind(doc), 'inactive', doc?.startCanvasUpdateCalculation?.bind(doc));
	if (recalculateRatlines && doc?.stopCalculatingRatline && doc.startCalculatingRatline) {
		const status = doc.getCalculatingRatlineStatus && await calculate('ratline status', () => doc.getCalculatingRatlineStatus!());
		if (status === 'active')
			await calculate('stop ratline before recalculating', () => doc.stopCalculatingRatline!());
		if (!await calculate('restart ratline and recalculate', () => doc.startCalculatingRatline!()))
			log('PCB ratline recalculation was not confirmed');
	}
	else {
		await ensure('ratline', doc?.getCalculatingRatlineStatus?.bind(doc), 'inactive', doc?.startCalculatingRatline?.bind(doc));
	}
	await ensure('realtime drc', drc?.getRealTimeDrcStatus?.bind(drc), false, drc?.startRealTimeDrc?.bind(drc));
	if (refresh && doc?.triggerCanvasUpdateCalculation)
		await calculate('refresh PCB canvas', () => doc.triggerCanvasUpdateCalculation!());
}

export async function updatePcb(): Promise<{ parts: number }> {
	const target = await boardPcb();
	if (!target)
		throw new Error('找不到关联的 PCB / Cannot identify the linked PCB');
	await openSchematic();
	const schematic = await eda.dmt_Schematic.getCurrentSchematicInfo();
	if (!schematic?.uuid || await boardPcb() !== target)
		throw new Error('无法确认要同步的原理图 / Cannot identify the source schematic');
	const text = await timed('read schematic before PCB import', numberedNetlist(), 60_000);
	const netlist = text ? JSON.parse(text.replace(/^\uFEFF/, '')) as NetlistJson : undefined;
	if (!netlist?.components)
		throw new Error('无法读取要同步的原理图网表 / Cannot read the source schematic netlist');
	const expected = Object.values(netlist.components).filter(({ props }) => {
		const convert = props['Convert to PCB']?.toLowerCase();
		return props.Designator && convert !== 'no'
			&& (Object.hasOwn(props, 'Footprint') ? !!props.Footprint : convert === 'yes');
	});
	/** PCB 上的件和原理图还差哪些 */
	const compare = async (): Promise<{ count: number; differences: string[]; extra: boolean }> => {
		await assertActivePcb(target);
		const parts = await timed('verify imported PCB components', eda.pcb_PrimitiveComponent.getAll(), 30_000);
		await assertActivePcb(target);
		const byRef = new Map(parts.map(part => [part.getState_Designator(), part]));
		const differences: string[] = [];
		for (const { props, pinInfoMap } of expected) {
			const ref = props.Designator!;
			const part = byRef.get(ref);
			if (!part || (props.Footprint && part.getState_Footprint()?.uuid !== props.Footprint)) {
				differences.push(`${ref}: ${part ? 'footprint differs' : 'missing on PCB'}`);
				continue;
			}
			const pads = part.getState_Pads();
			for (const [number, { net }] of Object.entries(pinInfoMap ?? {})) {
				const matching = pads?.filter(pad => pad.padNumber === number);
				if ((net && !matching?.length) || matching?.some(pad => (pad.net || '') !== (net || '')))
					differences.push(`${ref}.${number}: ${matching?.map(pad => pad.net || '(none)').join(', ') || '(no pad)'} → ${net || '(none)'}`);
			}
		}
		const wanted = new Set(expected.map(({ props }) => props.Designator));
		return { count: parts.length, differences, extra: [...byRef.keys()].some(ref => ref && !wanted.has(ref)) };
	};
	return onBoardPcb(async () => {
		await assertActivePcb(target);
		const importChanges = eda.pcb_Document.importChanges as (uuid?: string, force?: boolean) => Promise<boolean>;
		let waiting = true;
		const landed = async (): Promise<boolean> => {
			for (let same = 0; ;) {
				await new Promise(resolve => setTimeout(resolve, 3000));
				if (!waiting)
					return false;
				same = await compare().then(now => !now.differences.length && !now.extra, () => false) ? same + 1 : 0;
				if (same >= 2) {
					log('updatePcb: everything arrived, not waiting for importChanges');
					return true;
				}
			}
		};
		try {
			if (!await Promise.race([timed('importChanges', importChanges.call(eda.pcb_Document, schematic.uuid, true), 120_000), landed()]))
				throw new Error('从原理图导入变更失败，请在 PCB 里手动点「设计 → 从原理图更新 PCB」看看报什么');
		}
		finally {
			waiting = false;
		}
		await assertActivePcb(target);
		await wakeUp();
		let differences: string[] = [];
		for (let attempt = 0; attempt < 20; attempt++) {
			const now = await compare();
			differences = now.differences;
			if (!differences.length) {
				log(`updatePcb: verified ${expected.length} schematic parts (${now.count} on PCB)`);
				return { parts: now.count };
			}
			if (attempt < 19)
				await new Promise(resolve => setTimeout(resolve, 250));
		}
		throw new Error(`PCB 导入后的回读仍与原理图不一致 / PCB readback still differs from the schematic (${differences.length}): ${differences.slice(0, 10).join('; ')}`);
	});
}

export async function assertActivePcb(uuid: string): Promise<void> {
	if ((await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid !== uuid)
		throw new Error('PCB 页面已切换 / The active PCB changed during the operation');
}

export async function moveLabels(moves: Array<{ ref: string; x: number; y: number; rotation: number }>): Promise<{ missing: string[] }> {
	return onBoardPcb(async () => {
		const parts = new Map((await eda.pcb_PrimitiveComponent.getAll()).map(c => [c.getState_Designator(), c]));
		const missing: string[] = [];
		for (const m of moves) {
			const part = parts.get(m.ref);
			const parent = part?.getState_PrimitiveId();
			const layer = part?.getState_Layer() === 2 ? 4 : 3;
			const belongs = (a: IPCB_PrimitiveAttribute) => a.getState_ParentPrimitiveId() === parent
				&& a.getState_Key() === 'Designator' && a.getState_Value() === m.ref
				&& a.getState_Layer() === layer && a.getState_ValueVisible();
			const attrs = parent ? (await eda.pcb_PrimitiveAttribute.getAll(parent).catch(() => [])).filter(belongs) : [];
			if (attrs.length !== 1) {
				missing.push(m.ref);
				continue;
			}
			const id = attrs[0]!.getState_PrimitiveId();
			const written = await timed(`label ${m.ref}`, eda.pcb_PrimitiveAttribute.modify(id, { x: m.x, y: m.y, rotation: m.rotation, alignMode: 5 }), 30_000).catch(() => undefined);
			const actual = written && await eda.pcb_PrimitiveAttribute.get(id).catch(() => undefined);
			const x = actual?.getState_X();
			const y = actual?.getState_Y();
			const rotation = actual && ((actual.getState_Rotation() - m.rotation) % 180 + 180) % 180;
			if (!actual || !belongs(actual) || x == null || y == null || Math.hypot(x - m.x, y - m.y) > 0.25
				|| actual.getState_AlignMode() !== 5 || rotation !== 0) {
				missing.push(m.ref);
			}
		}
		log(`moved ${moves.length - missing.length} labels`);
		return { missing };
	});
}

const LOG_CHUNK = 3000;

/** 当前 PCB 的设计规则配置 */
export async function readRules(): Promise<{ name?: string; config: unknown }> {
	return onPcb(async () => {
		const name = await eda.pcb_Drc.getCurrentRuleConfigurationName().catch(() => undefined);
		const config = await timed('rules', eda.pcb_Drc.getCurrentRuleConfiguration(), 30_000);
		const text = JSON.stringify(config);
		for (let i = 0; i < text.length; i += LOG_CHUNK)
			log(`rules ${name} [${i / LOG_CHUNK + 1}/${Math.ceil(text.length / LOG_CHUNK)}]: ${text.slice(i, i + LOG_CHUNK)}`);
		return { name, config };
	});
}

export async function writeRules(config: unknown): Promise<boolean> {
	return onPcb(async () => {
		const write = eda.pcb_Drc.overwriteCurrentRuleConfiguration as unknown as (c: unknown) => Promise<boolean>;
		const ok = await timed('write rules', write.call(eda.pcb_Drc, config), 30_000);
		log(`write rules: ${ok}`);
		return !!ok;
	});
}

async function onPcb<T>(run: () => Promise<T>): Promise<T> {
	const pcb = await boardPcb();
	if (!pcb)
		throw new Error('这个工程没有 PCB / No PCB in this project');
	if ((await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => undefined))?.uuid !== pcb)
		await timed('open pcb', eda.dmt_EditorControl.openDocument(pcb), 30_000);
	return run();
}

function closedPolygonSource(box: [number, number, number, number], vertices?: Array<[number, number]>): Array<number | 'L'> {
	if (vertices && vertices.length >= 3) {
		const [firstX, firstY] = vertices[0]!;
		const rest = vertices.slice(1);
		const last = vertices.at(-1)!;
		const closeLoop = Math.hypot(last[0] - firstX, last[1] - firstY) > 1e-4 ? [firstX, firstY] : [];
		return [firstX, firstY, 'L', ...rest.flatMap(([x, y]) => [x, y]), ...closeLoop];
	}
	const [x1, y1, x2, y2] = box;
	return [x1, y1, 'L', x2, y1, x2, y2, x1, y2, x1, y1];
}

const POUR_LINE = 6;

export async function pourNet(net: string, layers: number[], box: [number, number, number, number], replace = true, polygonPoints?: Array<[number, number]>): Promise<{ pours: number; rebuilt: boolean }> {
	return editCopper(async () => {
		const selected = new Set(layers);
		const existing = await eda.pcb_PrimitivePour.getAll();
		const old = replace ? existing.filter(p => p.getState_Net() === net && selected.has(p.getState_Layer())) : [];
		const made: IPCB_PrimitivePour[] = [];
		const polySource = closedPolygonSource(box, polygonPoints);
		try {
			for (const layer of selected) {
				const polygon = eda.pcb_MathPolygon.createPolygon(polySource);
				const pour = polygon && await timed(`pour ${net}@${layer}`, eda.pcb_PrimitivePour.create(net, layer as never, polygon, 'solid' as never, false, undefined, undefined, POUR_LINE), 60_000);
				if (!pour)
					throw new Error(`${net} 在第 ${layer} 层的铺铜没铺上`);
				made.push(pour);
			}
		}
		catch (error) {
			if (made.length && !await eda.pcb_PrimitivePour.delete(made).catch(() => false))
				throw new Error(`${String(error)}。部分新铺铜区域未能撤回，请检查 PCB`);
			throw error;
		}
		if (old.length && !await eda.pcb_PrimitivePour.delete(old).catch(() => false))
			throw new Error('新区域已建立，但部分旧铺铜未能删除，请检查 PCB 后重建铺铜');
		const removed = new Set(old.map(p => p.getState_PrimitiveId()));
		const rebuilt = await rebuild([...existing.filter(p => !removed.has(p.getState_PrimitiveId())), ...made]);
		log(`pourNet: ${net} on ${layers.join(',')}${rebuilt ? '' : ' (not rebuilt: no API on this version)'}`);
		return { pours: made.length, rebuilt };
	});
}

export async function addKeepout(box: [number, number, number, number], layer: number, rules: number[], polygonPoints?: Array<[number, number]>): Promise<{ rebuilt: boolean }> {
	return editCopper(async () => {
		const polygon = eda.pcb_MathPolygon.createPolygon(closedPolygonSource(box, polygonPoints));
		const region = polygon && await eda.pcb_PrimitiveRegion.create(layer as never, polygon, rules as never);
		if (!region)
			throw new Error('禁止区没画上');
		const pours = await eda.pcb_PrimitivePour.getAll().catch(() => []);
		const rebuilt = pours.length ? await rebuild(pours as never) : true;
		log(`keepout ${box.join(',')} layer ${layer} rules ${rules.join(',')}${rebuilt ? '' : ' (pours not rebuilt)'}`);
		return { rebuilt };
	});
}

export async function deleteTracks(items: Array<{ id: string; net?: string }>): Promise<{ deleted: string[]; skipped: string[] }> {
	if (!Array.isArray(items) || items.length > 2000 || items.some(item => typeof item?.id !== 'string' || !item.id || item.id.length > 128))
		throw new Error('Invalid track list');
	return editCopper(async () => {
		const deleted: string[] = [];
		const skipped: string[] = [];
		for (const item of items) {
			const live = await eda.pcb_PrimitiveLine.get(item.id).catch(() => undefined);
			if (!live || live.getState_PrimitiveLock() || (item.net !== undefined && live.getState_Net() !== item.net))
				skipped.push(item.id);
			else deleted.push(item.id);
		}
		if (deleted.length && !await eda.pcb_PrimitiveLine.delete(deleted))
			throw new Error('EasyEDA did not confirm removal of the old tracks');
		const pours = await eda.pcb_PrimitivePour.getAll().catch(() => []);
		if (pours.length)
			await rebuild(pours as never);
		log(`deleted tracks ${deleted.length}, skipped ${skipped.length}`);
		return { deleted, skipped };
	});
}

export async function deleteCopper(filter: { nets?: string[]; box?: [number, number, number, number]; tracks: boolean; vias: boolean; keepouts?: boolean; pours?: boolean }): Promise<{ tracks: number; vias: number; keepouts?: number }> {
	return editCopper(async () => {
		const inBox = (x: number, y: number) => !filter.box || (x >= filter.box[0] && x <= filter.box[2] && y >= filter.box[1] && y <= filter.box[3]);
		const crosses = (x1: number, y1: number, x2: number, y2: number) => {
			if (!filter.box || inBox(x1, y1) || inBox(x2, y2))
				return true;
			// 两头都在框外也可能穿过去：沿线取点看
			for (let k = 1; k < 16; k++) {
				if (inBox(x1 + (x2 - x1) * k / 16, y1 + (y2 - y1) * k / 16))
					return true;
			}
			return false;
		};
		const ofNet = (net: string | undefined) => !filter.nets?.length || (!!net && filter.nets.includes(net));
		const lines = filter.tracks ? (await eda.pcb_PrimitiveLine.getAll()).filter(l => ofNet(l.getState_Net()) && crosses(l.getState_StartX(), l.getState_StartY(), l.getState_EndX(), l.getState_EndY())) : [];
		const vias = filter.vias ? (await eda.pcb_PrimitiveVia.getAll()).filter(v => ofNet(v.getState_Net()) && inBox(v.getState_X(), v.getState_Y())) : [];
		const regions: string[] = [];
		for (const id of filter.keepouts && filter.box ? await eda.pcb_PrimitiveRegion.getAllPrimitiveId() : []) {
			const at = await eda.pcb_Primitive.getPrimitivesBBox([id]);
			if (at && at.minX < filter.box![2] && at.maxX > filter.box![0] && at.minY < filter.box![3] && at.maxY > filter.box![1])
				regions.push(id);
		}
		const left = [
			...await removeConfirmed(eda.pcb_PrimitiveRegion, regions, () => eda.pcb_PrimitiveRegion.getAllPrimitiveId(), '禁止区'),
			...await removeConfirmed(eda.pcb_PrimitiveLine, lines.map(l => l.getState_PrimitiveId()), () => eda.pcb_PrimitiveLine.getAllPrimitiveId(), '走线'),
			...await removeConfirmed(eda.pcb_PrimitiveVia, vias.map(v => v.getState_PrimitiveId()), () => eda.pcb_PrimitiveVia.getAllPrimitiveId(), '过孔'),
		];
		if (left.length)
			throw new Error(`${left.length}/${lines.length + vias.length + regions.length} 个走线/过孔/禁止区删不掉（重试过）`);
		const sheets = await eda.pcb_PrimitivePour.getAll().catch(() => []);
		const gone = filter.pours && filter.nets?.length ? sheets.filter(p => ofNet(p.getState_Net())) : [];
		if (gone.length && !await eda.pcb_PrimitivePour.delete(gone).catch(() => false))
			throw new Error('铺的铜删不掉');
		const pours = sheets.filter(p => !gone.includes(p));
		if (pours.length)
			await rebuild(pours as never);
		log(`deleted ${lines.length} tracks, ${vias.length} vias, ${regions.length} keepouts`);
		return { tracks: lines.length, vias: vias.length, ...filter.keepouts && { keepouts: regions.length } };
	});
}

export async function export3d(): Promise<{ obj: string; mtl?: string }> {
	return onBoardPcb(async () => {
		const file = await timed('export3d', eda.pcb_ManufactureData.get3DFile('magpie', 'obj', ['Component Model', 'Silkscreen'], 'Outfit', true), 3 * 60_000);
		if (!file)
			throw new Error('嘉立创没导出 3D 模型');
		const bytes = new Uint8Array(await file.arrayBuffer());
		if (bytes[0] !== 0x50 || bytes[1] !== 0x4B) {
			log(`3d model ${file.name} ${bytes.length} bytes`);
			return { obj: new TextDecoder().decode(bytes) };
		}
		const zip = await JSZip.loadAsync(bytes);
		const names = Object.keys(zip.files);
		log(`3d model ${file.name} zip: ${names.join(', ')}`);
		const obj = names.find(n => /\.obj$/i.test(n));
		if (!obj)
			throw new Error(`3D 模型压缩包里没有 OBJ：${names.join(', ')}`);
		const mtl = names.find(n => /\.mtl$/i.test(n));
		return { obj: await zip.file(obj)!.async('string'), ...mtl && { mtl: await zip.file(mtl)!.async('string') } };
	});
}

export async function drawOutline(width: number, height: number, relativePolygon?: Array<[number, number]>): Promise<{ box: [number, number, number, number] }> {
	return onBoardPcb(async () => {
		const outline = 11 as never;
		const polylines = await eda.pcb_PrimitivePolyline.getAll(undefined, outline);
		const lines = await eda.pcb_PrimitiveLine.getAll(undefined, outline);
		if (polylines.length)
			await eda.pcb_PrimitivePolyline.delete(polylines);
		if (lines.length)
			await eda.pcb_PrimitiveLine.delete(lines);
		const old = [...polylines, ...lines];
		const parts = await eda.pcb_PrimitiveComponent.getAll();
		const xs = parts.map(p => p.getState_X());
		const ys = parts.map(p => p.getState_Y());
		const cx = xs.length ? (Math.min(...xs) + Math.max(...xs)) / 2 : 0;
		const cy = ys.length ? (Math.min(...ys) + Math.max(...ys)) / 2 : 0;
		const box: [number, number, number, number] = [cx - width / 2, cy - height / 2, cx + width / 2, cy + height / 2];
		const shifted = relativePolygon?.map(([x, y]): [number, number] => [box[0] + x, box[1] + y]);
		const polygon = eda.pcb_MathPolygon.createPolygon(closedPolygonSource(box, shifted));
		if (!polygon || !await timed('create outline', eda.pcb_PrimitivePolyline.create('', outline, polygon, 10), 30_000))
			throw new Error('板框没画上，请在 PCB 的板框层手动画一个');
		log(`drawOutline: ${width}×${height} mil at ${cx},${cy}${old.length ? `, replaced ${old.length} old outline primitives` : ''}`);
		return { box };
	});
}

async function onBoardPcb<T>(run: () => Promise<T>): Promise<T> {
	const pcb = await boardPcb();
	if (!pcb)
		throw new Error('这个工程没有 PCB / No PCB in this project');
	const current = (await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => undefined))?.uuid;
	if (current !== pcb)
		await timed('open pcb', eda.dmt_EditorControl.openDocument(pcb), 30_000);
	const before = await timed('getDocumentSource', eda.sys_FileManager.getDocumentSource(), 30_000).catch(() => undefined);
	try {
		return await run();
	}
	finally {
		forgetProject();
		for (let i = 0; i < 20; i++) {
			if (await timed('getDocumentSource', eda.sys_FileManager.getDocumentSource(), 30_000).catch(() => before) !== before)
				break;
			await new Promise(resolve => setTimeout(resolve, 250));
		}
	}
}

export async function boardPcb(): Promise<string | undefined> {
	const current = await eda.dmt_Pcb.getCurrentPcbInfo().catch(() => undefined);
	if (current)
		return current.uuid;
	const schematic = await eda.dmt_Schematic.getCurrentSchematicInfo().catch(() => undefined);
	const boards = await eda.dmt_Board.getAllBoardsInfo().catch(() => []);
	const board = boards.find(b => b.name === schematic?.parentBoardName) ?? (boards.length === 1 ? boards[0] : undefined);
	return board?.pcb?.uuid;
}
