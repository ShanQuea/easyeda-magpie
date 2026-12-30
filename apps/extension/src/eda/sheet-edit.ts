import type { NetlistJson } from './netlist';
import { drawings, findPin, missing, netFlags, netLabels, obstacles, partsByRef, placePart, polylines, verify } from './draw';
import { forgetPages, openPageOf } from './locate';
import { modifyComponent } from './modify';
import { netlistText, partIn, refreshEmptyPage } from './netlist';
import { removeConfirmed } from './remove';
import { resizeSheet, sheetBox, shiftSheet } from './sheet';
import { insideFrame, pinnedFit, planFit, sizeOf } from './sheet-fit';

type Point = [number, number];
type Segment = [Point, Point];

export async function disconnectPin(ref: string, number: string): Promise<void> {
	const before = JSON.parse(await netlistText() || '{}') as NetlistJson;
	const net = partIn(before, ref)?.pinInfoMap?.[number]?.net;
	if (!net)
		throw new Error(`${ref} ${number} 脚没接网络`);
	const pin = await findPin(ref, number);
	const at: Point = [pin.getState_X(), pin.getState_Y()];
	const others = (await pinPoints()).filter(p => p[0] !== at[0] || p[1] !== at[1]);
	const wires = await eda.sch_PrimitiveWire.getAll();
	const flags = await netFlags();
	const flagAt = (segments: Segment[]) => flags.filter(f => segments.some(s => onSegment([f.getState_X(), f.getState_Y()], s)));

	// 从这只脚出发连在一起的整串线
	const group = new Set(wires.filter(w => segmentsOf(w).some(s => onSegment(at, s))));
	for (let grew = true; grew;) {
		grew = false;
		for (const w of wires) {
			if (!group.has(w) && [...group].some(g => joined(g, w))) {
				group.add(w);
				grew = true;
			}
		}
	}
	const onPin = flags.filter(f => f.getState_X() === at[0] && f.getState_Y() === at[1]);
	if (!group.size && !onPin.length)
		throw new Error(`${ref} ${number} 脚上没有线也没有标识，可能是直接和别的脚碰在一起，请在画布上手动断开`);

	const shared = [...group].some(w => others.some(p => segmentsOf(w).some(s => onSegment(p, s))));
	const doomed = shared ? [...group].filter(w => segmentsOf(w).some(s => onSegment(at, s))) : [...group];
	if (shared && doomed.some(w => others.some(p => segmentsOf(w).some(s => onSegment(p, s)))))
		throw new Error(`${ref} ${number} 脚上的线直接连到了别的脚，删了会把别的脚一起断开，请在画布上手动处理`);
	const segments = doomed.flatMap(segmentsOf);
	const doomedFlags = [...onPin, ...shared ? [] : flagAt(segments)];
	const privateSegments = shared ? [] : segments;
	const labels = (await netLabels()).filter((label) => {
		const x = label.getState_X();
		const y = label.getState_Y();
		return x != null && y != null && ((x === at[0] && y === at[1]) || privateSegments.some(s => onSegment([x, y], s)));
	});
	if (labels.length)
		throw new Error(`${ref}.${number} 的支路有独立网络标签。请在画布移除该标签后再断开，或用 rename_net 改整网名称`);
	if (doomed.length)
		await eda.sch_PrimitiveWire.delete(doomed);
	if (doomedFlags.length)
		await eda.sch_PrimitiveComponent.delete(doomedFlags);

	// 原网络上别的脚都还在才算对
	const stay = Object.values(before.components ?? {}).flatMap(c => Object.entries(c.pinInfoMap ?? {})
		.filter(([n, p]) => p.net === net && !(c.props.Designator === ref && n === number))
		.map(([n]) => [c.props.Designator!, n] as const));
	await verify((n) => {
		const kept = stay.map(([r, p]) => partIn(n, r)?.pinInfoMap?.[p]?.net);
		const now = net.startsWith('$') ? kept[0] : net;
		return partIn(n, ref)?.pinInfoMap?.[number]?.net !== (now ?? net)
			&& kept.every(k => !!k && k === now);
	}, `${ref} ${number} 脚从 ${net} 断开`);
}

export async function movePart(ref: string, near: string): Promise<void> {
	const before = JSON.parse(await netlistText() || '{}') as NetlistJson;
	const part = partIn(before, ref);
	if (!part)
		throw new Error(await missing(ref));
	const lcsc = part.props['Supplier Part'];
	if (!lcsc)
		throw new Error(`${ref} 没有立创编号，放不了新的，请手动剪切粘贴`);
	const nets = Object.fromEntries(Object.entries(part.pinInfoMap ?? {}).filter(([, p]) => p.net).map(([n, p]) => [n, p.net]));
	const auto = Object.entries(nets).filter(([, net]) => net.startsWith('$'));
	if (auto.length)
		throw new Error(`${ref} 的 ${auto.map(([n, net]) => `${n} 脚（${net}）`).join('、')} 在没起名的网络上，跨页会断开，先给这些网络起名`);
	const old = await partsByRef(ref);
	if (old.length > 1)
		throw new Error(`${ref} 是多部件器件，请手动挪`);
	const uniqueId = old[0]!.getState_UniqueId();

	const temp = await placePart(lcsc, near, nets);
	for (const number of Object.keys(nets))
		await disconnectPin(ref, number);
	const left = await partsByRef(ref);
	await eda.sch_PrimitiveComponent.delete(left);
	const placed = await partsByRef(temp);
	if (!placed.length)
		throw new Error(`新放的 ${temp} 找不到了，${ref} 已经删掉，请 Ctrl+Z 撤回`);
	for (const p of placed)
		await modifyComponent(p.getState_PrimitiveId(), { designator: ref, ...uniqueId && { uniqueId } });
	forgetPages();
	await verify(n => !partIn(n, temp) && Object.entries(nets).every(([number, net]) => partIn(n, ref)?.pinInfoMap?.[number]?.net === net), `${ref} 挪到 ${near} 旁边`);
}

export async function renamePart(ref: string, to: string): Promise<void> {
	const parts = await partsByRef(ref);
	if (!parts.length)
		throw new Error(await missing(ref));
	for (const part of parts)
		await modifyComponent(part.getState_PrimitiveId(), { designator: to }, `改位号为 ${to}`);
	forgetPages();
	await verify(n => !!partIn(n, to) && !partIn(n, ref), `${ref} 改成 ${to}`);
}

export async function renamePage(to: string, from?: string): Promise<string> {
	const pages = await eda.dmt_Schematic.getCurrentSchematicAllSchematicPagesInfo();
	const page = from ? pages.find(p => p.name === from) : await eda.dmt_Schematic.getCurrentSchematicPageInfo();
	if (!page)
		throw new Error(from ? `没有叫「${from}」的图页，有：${pages.map(p => p.name).join('、')}` : '当前打开的不是原理图页');
	if (pages.some(p => p.name === to && p.uuid !== page.uuid))
		throw new Error(`已经有叫「${to}」的图页了`);
	if (!await eda.dmt_Schematic.modifySchematicPageName(page.uuid, to))
		throw new Error(`嘉立创没改成「${page.name}」的页名`);
	for (let i = 0; i < 20; i++) {
		const now = (await eda.dmt_Schematic.getCurrentSchematicAllSchematicPagesInfo()).find(p => p.uuid === page.uuid);
		if (now?.name === to)
			return `${page.name} → ${to}`;
		await new Promise(resolve => setTimeout(resolve, 250));
	}
	throw new Error(`改名后回读「${page.name}」还是旧名，请在工程树里看一眼`);
}

export async function setSheetSize(size: string, at: { ref?: string; page?: string } = {}): Promise<string> {
	if (at.page) {
		const pages = await eda.dmt_Schematic.getCurrentSchematicAllSchematicPagesInfo();
		const page = pages.find(p => p.name === at.page);
		if (!page)
			throw new Error(`没有叫「${at.page}」的图页，有：${pages.map(p => p.name).join('、')}`);
		if ((await eda.dmt_Schematic.getCurrentSchematicPageInfo())?.uuid !== page.uuid)
			await eda.dmt_EditorControl.openDocument(page.uuid);
	}
	else if (at.ref && !await openPageOf(at.ref)) {
		throw new Error(await missing(at.ref));
	}
	const info = await eda.dmt_Schematic.getCurrentSchematicPageInfo();
	if (!info)
		throw new Error('当前打开的不是原理图页');
	const manual = (want: string) => `请用户手动改：在画布上点选图纸框，右边属性面板里把尺寸改成 ${want}`;
	if (size !== 'auto') {
		if (!await resizeSheet(size))
			throw new Error(`接口改不动「${info.name}」的图纸框大小（试过明细表和图纸属性）。不要再试了，${manual(size)}`);
		return `${info.name}：${size}`;
	}
	return `${info.name}：${await fitSheet(manual)}`;
}

async function fitSheet(manual: (size: string) => string): Promise<string> {
	const box = await sheetBox();
	if (!box)
		throw new Error('这页没有图纸框');
	const content = [...await obstacles('', 0), ...await drawings(0)];
	// 图纸框多半挪不动，先看只改大小够不够
	const pinned = content.length ? pinnedFit(content, box) : undefined;
	if (pinned && await resizeSheet(pinned)) {
		const resized = await sheetBox();
		if (resized && insideFrame(content, resized))
			return pinned;
	}
	const plan = planFit(content, box);
	if (!plan)
		throw new Error(`这页的东西比 A0 还大，放不进一张图纸，拆到别的页去（move_part）`);
	if (!await resizeSheet(plan.size))
		throw new Error(`应该改成 ${plan.size}，但接口改不动图纸框大小。${manual(plan.size)}，再调一次 set_sheet_size auto 把框挪到位`);
	const now = await sheetBox();
	if (!now)
		throw new Error('改完尺寸后读不到图纸框，无法判断内容位置');
	if (insideFrame(content, now))
		return plan.size;
	await shiftSheet(plan.box[0] - now[0], plan.box[3] - now[3]);
	const actual = await sheetBox();
	if (!actual)
		throw new Error('移动后读不到图纸框，无法判断内容位置');
	if (!insideFrame(content, actual)) {
		const before = sizeOf(box);
		if (before)
			await resizeSheet(before);
		throw new Error('图纸框挪不动，改大小也罩不住框外的东西，尺寸已改回原样。把框外那几块的器件删掉，用 draw_block 重画，会自己落到框里');
	}
	return `${plan.size}，图纸框已挪到罩住所有内容`;
}

async function pinPoints(): Promise<Point[]> {
	const points: Point[] = [];
	for (const part of await eda.sch_PrimitiveComponent.getAll('part' as ESCH_PrimitiveComponentType, false)) {
		for (const p of await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(part.getState_PrimitiveId()) ?? [])
			points.push([p.getState_X(), p.getState_Y()]);
	}
	return points;
}

function segmentsOf(wire: ISCH_PrimitiveWire): Segment[] {
	return polylines(wire).flatMap((line) => {
		const out: Segment[] = [];
		for (let i = 0; i + 3 < line.length; i += 2)
			out.push([[line[i]!, line[i + 1]!], [line[i + 2]!, line[i + 3]!]]);
		return out;
	});
}

function joined(a: ISCH_PrimitiveWire, b: ISCH_PrimitiveWire): boolean {
	const sa = segmentsOf(a);
	const sb = segmentsOf(b);
	return sa.some(s => s.some(p => sb.some(t => onSegment(p, t)))) || sb.some(t => t.some(p => sa.some(s => onSegment(p, s))));
}

function onSegment([x, y]: Point, [[x1, y1], [x2, y2]]: Segment): boolean {
	const cross = (x2 - x1) * (y - y1) - (y2 - y1) * (x - x1);
	return Math.abs(cross) < 1e-6
		&& x >= Math.min(x1, x2) - 1e-6 && x <= Math.max(x1, x2) + 1e-6
		&& y >= Math.min(y1, y2) - 1e-6 && y <= Math.max(y1, y2) + 1e-6;
}

export async function deleteParts(refs: string[]): Promise<{ deleted: string[]; missing: string[] }> {
	const lost: string[] = [];
	const going = new Set(refs);
	const pages = new Map<string, { ids: Map<string, string[]>; dead: Remains; shared: Set<string> }>();
	for (const ref of going) {
		const parts = await openPageOf(ref) ? await partsByRef(ref) : [];
		if (!parts.length) {
			lost.push(ref);
			continue;
		}
		const page = (await eda.dmt_Schematic.getCurrentSchematicPageInfo().catch(() => undefined))?.uuid ?? '';
		const at = pages.get(page) ?? { ids: new Map<string, string[]>(), dead: { pins: [], boxes: [] }, shared: await sharedPins(going) };
		pages.set(page, at);
		at.ids.set(ref, parts.map(p => p.getState_PrimitiveId()));
		const pins: string[] = [];
		for (const part of parts) {
			for (const pin of await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(part.getState_PrimitiveId()) ?? []) {
				const point: Point = [pin.getState_X(), pin.getState_Y()];
				at.dead.pins.push(point);
				if (at.shared.has(String(point)))
					pins.push(pin.getState_PinNumber());
			}
			const box = await boxOf(part.getState_PrimitiveId());
			if (box)
				at.dead.boxes.push(box);
		}
		for (const number of pins) {
			try {
				await disconnectPin(ref, number);
			}
			catch {
				// 叠放、直连别的脚的清不了，删件就行
			}
		}
	}
	const deleted: string[] = [];
	/** 嘉立创删不掉的（重试过） */
	const failed: string[] = [];
	for (const [page, { ids, dead }] of pages) {
		if (page && (await eda.dmt_Schematic.getCurrentSchematicPageInfo().catch(() => undefined))?.uuid !== page)
			await eda.dmt_EditorControl.openDocument(page);
		const left = new Set(await removeConfirmed(eda.sch_PrimitiveComponent, [...ids.values()].flat(), () => eda.sch_PrimitiveComponent.getAllPrimitiveId(undefined, false), '器件'));
		for (const [ref, own] of ids)
			(own.some(id => left.has(id)) ? failed : deleted).push(ref);
		await sweep(dead);
		await refreshEmptyPage();
	}
	forgetPages();
	if (deleted.length)
		await verify(n => deleted.every(r => !partIn(n, r)), `删掉 ${deleted.join('、')}`);
	if (failed.length)
		throw new Error(`${failed.join('、')} 删不掉（重试过）${deleted.length ? `；${deleted.join('、')} 已删掉` : ''}`);
	return { deleted, missing: lost };
}

async function sharedPins(going: Set<string>): Promise<Set<string>> {
	const dead: Point[] = [];
	const live: Point[] = [];
	for (const part of await eda.sch_PrimitiveComponent.getAll('part' as ESCH_PrimitiveComponentType, false)) {
		const side = going.has(part.getState_Designator() ?? '') ? dead : live;
		for (const p of await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(part.getState_PrimitiveId()) ?? [])
			side.push([p.getState_X(), p.getState_Y()]);
	}
	const out = new Set<string>();
	for (const group of wireGroups(await eda.sch_PrimitiveWire.getAll())) {
		const segs = group.flatMap(segmentsOf);
		const on = (p: Point) => segs.some(s => onSegment(p, s));
		if (live.some(on))
			dead.filter(on).forEach(p => out.add(String(p)));
	}
	return out;
}

/** 线按连通分串 */
function wireGroups(wires: ISCH_PrimitiveWire[]): ISCH_PrimitiveWire[][] {
	const groups: ISCH_PrimitiveWire[][] = [];
	const seen = new Set<ISCH_PrimitiveWire>();
	for (const w of wires) {
		if (seen.has(w))
			continue;
		const group = [w];
		seen.add(w);
		for (let i = 0; i < group.length; i++) {
			for (const v of wires) {
				if (!seen.has(v) && joined(group[i]!, v)) {
					seen.add(v);
					group.push(v);
				}
			}
		}
		groups.push(group);
	}
	return groups;
}

type Box = [number, number, number, number];
export interface Remains { pins: Point[]; boxes: Box[] }

const within = ([x, y]: Point, b: Box, pad = 0) => x >= b[0] - pad && x <= b[2] + pad && y >= b[1] - pad && y <= b[3] + pad;
const center = (b: Box): Point => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];

async function boxOf(id: string): Promise<Box | undefined> {
	const box = await eda.sch_Primitive.getPrimitivesBBox([id]).catch(() => undefined);
	return box ? [box.minX, box.minY, box.maxX, box.maxY] : undefined;
}

export async function sweep(dead: Remains): Promise<void> {
	const live = await pinPoints();
	const wires = await eda.sch_PrimitiveWire.getAll();
	const flags = await netFlags();
	const touchesLive = (segs: Segment[]) => live.some(p => segs.some(s => onSegment(p, s)));
	const touchesDead = (segs: Segment[]) => dead.pins.some(p => segs.some(s => onSegment(p, s)))
		|| segs.some(s => s.some(p => dead.boxes.some(b => within(p, b))));

	// 1. 线按连通分串
	const groups = wireGroups(wires);
	const doomedWires = new Set<ISCH_PrimitiveWire>();
	for (const group of groups) {
		const segs = group.flatMap(segmentsOf);
		if (!touchesLive(segs) && touchesDead(segs))
			group.forEach(w => doomedWires.add(w));
	}

	const liveBoxes: Box[] = [];
	for (const part of await eda.sch_PrimitiveComponent.getAll('part' as ESCH_PrimitiveComponentType, false)) {
		const box = await boxOf(part.getState_PrimitiveId());
		if (box)
			liveBoxes.push(box);
	}
	const emptyFrames: Array<{ api: 'polygon' | 'rectangle'; id: string; box: Box }> = [];
	for (const [api, ids] of [
		['polygon', await eda.sch_PrimitivePolygon.getAllPrimitiveId().catch(() => [])],
		['rectangle', await eda.sch_PrimitiveRectangle.getAllPrimitiveId().catch(() => [])],
	] as const) {
		for (const id of ids) {
			const box = await boxOf(id);
			if (box && dead.boxes.some(b => within(center(b), box)) && !liveBoxes.some(b => within(center(b), box)))
				emptyFrames.push({ api, id, box });
		}
	}
	const inFrame = (p: Point) => emptyFrames.some(f => within(p, f.box));
	for (const group of groups) {
		const segs = group.flatMap(segmentsOf);
		if (!touchesLive(segs) && segs.every(s => s.every(inFrame)))
			group.forEach(w => doomedWires.add(w));
	}
	const texts: string[] = [];
	for (const id of emptyFrames.length ? await eda.sch_PrimitiveText.getAllPrimitiveId().catch(() => []) : []) {
		const box = await boxOf(id);
		if (box && inFrame(center(box)))
			texts.push(id);
	}

	const doomedSegs = [...doomedWires].flatMap(segmentsOf);
	const doomedFlags = flags.filter((f) => {
		const at: Point = [f.getState_X(), f.getState_Y()];
		const wired = wires.some(w => !doomedWires.has(w) && segmentsOf(w).some(s => onSegment(at, s)));
		const onLive = live.some(p => p[0] === at[0] && p[1] === at[1]);
		return !onLive && !wired && (doomedSegs.some(s => onSegment(at, s)) || dead.pins.some(p => p[0] === at[0] && p[1] === at[1]) || inFrame(at));
	});

	const left = [
		...await removeConfirmed(eda.sch_PrimitiveWire, [...doomedWires].map(w => w.getState_PrimitiveId()), () => eda.sch_PrimitiveWire.getAllPrimitiveId(), '残线'),
		...await removeConfirmed(eda.sch_PrimitiveComponent, doomedFlags.map(f => f.getState_PrimitiveId()), () => eda.sch_PrimitiveComponent.getAllPrimitiveId(undefined, false), '残留符号'),
		...await removeConfirmed(eda.sch_PrimitiveText, texts, () => eda.sch_PrimitiveText.getAllPrimitiveId(), '块名'),
		...await removeConfirmed(eda.sch_PrimitivePolygon, emptyFrames.filter(f => f.api === 'polygon').map(f => f.id), () => eda.sch_PrimitivePolygon.getAllPrimitiveId(), '块框'),
		...await removeConfirmed(eda.sch_PrimitiveRectangle, emptyFrames.filter(f => f.api === 'rectangle').map(f => f.id), () => eda.sch_PrimitiveRectangle.getAllPrimitiveId(), '块框'),
	];
	if (left.length)
		throw new Error(`器件删掉了，但还有 ${left.length} 处残线、符号或空框删不掉，请在画布上手动清理`);
}
