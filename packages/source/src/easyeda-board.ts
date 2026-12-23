import type { Board, BoardComponent, BoardPad, CopperLayer, DesignRules, Pour, Track, Via } from '@jlc-magpie/model';
import type { LogDoc, LogRecord } from './easyeda-log';
import { keyedId, readLog } from './easyeda-log';
import { mainBoard } from './easyeda-project';

/** PCB 文档里长度单位是 mil */
const MM = 0.0254;
const OUTLINE = 11;
const TOP = 1;
const BOTTOM = 2;
const MULTI = 12;
const BODY_LAYERS = new Set([3, 48]);
/** 内层 Inner1 起的层号 */
const INNER_BASE = 15;

export function parseBoardFromProject(text: string, name?: string): Board | undefined {
	const docs = readLog(text);
	const pcbs = docs.filter(d => d.head.docType === 'PCB');
	name ||= mainBoard(docs);
	const boardUuid = name && docs.find(d => d.head.docType === 'BOARD' && meta(d)?.title === name)?.head.uuid;
	const pcb = (name && pcbs.find(d => meta(d)?.title === name || (boardUuid && meta(d)?.board === boardUuid))) || pcbs[0];
	if (!pcb)
		return undefined;
	return buildBoard(pcb, docs.filter(d => d.head.docType === 'FOOTPRINT'));
}

export interface LiveParts {
	footprint: Record<string, string>;
	nets?: Record<string, Record<string, string>>;
	at?: Record<string, { x: number; y: number; angle: number }>;
	pads?: Record<string, LivePad[]>;
	lines?: Array<{ id: string; net?: string; layer: number; x1: number; y1: number; x2: number; y2: number; width: number }>;
}

export interface LivePad {
	number: string;
	x: number;
	y: number;
	rotation: number;
	shape?: unknown[];
}

export function parseBoardSource(pcbSource: string, footprints: Array<{ footprintUuid: string; documentSource: string }>, live?: LiveParts): Board | undefined {
	const pcb = readLog(pcbSource).find(d => d.head.docType === 'PCB');
	if (!pcb)
		return undefined;
	const fpDocs = footprints.flatMap(f => readLog(f.documentSource).map(d => ({ ...d, head: { ...d.head, uuid: f.footprintUuid || d.head.uuid } })));
	return buildBoard(pcb, fpDocs, live);
}

function meta(doc: LogDoc): Record<string, any> | undefined {
	return doc.records.find(r => r.type === 'META')?.data;
}

function buildBoard(pcb: LogDoc, footprintDocs: LogDoc[], live?: LiveParts): Board {
	const byType = new Map<string, LogRecord[]>();
	for (const r of pcb.records) {
		const list = byType.get(r.type);
		if (list)
			list.push(r);
		else byType.set(r.type, [r]);
	}
	const all = (type: string) => byType.get(type) ?? [];

	const { layerName, copperLayers, layerIds, copperThickness, thickness, dielectric } = stackup(all('LAYER'), all('LAYER_PHYS'));
	const footprints = new Map(footprintDocs.map(d => [d.head.uuid, d]));

	const attrs = new Map<string, Record<string, string>>();
	const labels = new Map<string, { size: number; angle: number }>();
	for (const a of all('ATTR')) {
		const parent = a.data.parentId;
		if (!parent || typeof a.data.key !== 'string')
			continue;
		const map = attrs.get(parent) ?? {};
		map[a.data.key] = a.data.value;
		attrs.set(parent, map);
		if (a.data.key === 'Designator' && a.data.valueVisible !== false && a.data.fontSize > 0)
			labels.set(parent, { size: a.data.fontSize, angle: a.data.angle ?? 0 });
	}
	const padNets = new Map<string, string>();
	for (const p of all('PAD_NET')) {
		const [, componentId, padNum, padId] = keyedId(p.id);
		if (p.data.padNet)
			padNets.set(`${componentId}\0${padId || `#${padNum}`}`, p.data.padNet);
	}

	const components: BoardComponent[] = [];
	for (const c of all('COMPONENT')) {
		const a = attrs.get(c.id) ?? {};
		const ref = a.Designator;
		if (!ref)
			continue;
		const side = c.data.layerId === BOTTOM ? 'bottom' : 'top';
		const fp = footprints.get(a.Footprint ?? live?.footprint[ref]);
		const nets = live?.nets?.[ref];
		const at = live?.at?.[ref];
		const placed = at ? { ...c, data: { ...c.data, x: at.x, y: at.y, angle: at.angle } } : c;
		let pads = (fp ? placePads(fp, placed, side, padNets, layerName) : []).map(p => p.net || !nets?.[p.number] ? p : { ...p, net: nets[p.number] });
		if (live?.pads?.[ref])
			pads = withLivePads(pads, live.pads[ref]);
		components.push({
			ref,
			uniqueId: c.data.attrs?.['Unique ID'] || undefined,
			x: placed.data.x * MM,
			y: placed.data.y * MM,
			angle: placed.data.angle ?? 0,
			side,
			pads,
			...fp && { body: bodyOf(fp, placed, side) },
			...fp && holesOf(fp, placed, side),
			...labels.has(c.id) && { label: { text: ref, size: labels.get(c.id)!.size * MM, angle: labels.get(c.id)!.angle } },
		});
	}

	const tracks: Track[] = [];
	for (const type of ['LINE', 'ARC']) {
		if (type === 'LINE' && live?.lines !== undefined)
			continue;
		for (const l of all(type)) {
			const layer = layerName.get(l.data.layerId);
			if (!layer || l.data.width === undefined)
				continue;
			tracks.push({
				...type === 'LINE' && l.id && { id: l.id },
				net: l.data.netName || undefined,
				layer,
				x1: l.data.startX * MM,
				y1: l.data.startY * MM,
				x2: l.data.endX * MM,
				y2: l.data.endY * MM,
				width: l.data.width * MM,
			});
		}
	}
	for (const line of live?.lines ?? []) {
		const layer = layerName.get(line.layer);
		if (!layer)
			continue;
		const { id, net, x1, y1, x2, y2, width } = line;
		tracks.push({ id, net, layer, x1: x1 * MM, y1: y1 * MM, x2: x2 * MM, y2: y2 * MM, width: width * MM });
	}

	const vias: Via[] = all('VIA').map(v => ({
		net: v.data.netName || undefined,
		x: v.data.centerX * MM,
		y: v.data.centerY * MM,
		drill: v.data.holeDiameter * MM,
		diameter: v.data.viaDiameter * MM,
	}));

	const poured = new Map<string, Record<string, any>>();
	for (const r of all('POURED')) {
		try {
			const [, owner] = JSON.parse(r.id) as [string, string];
			poured.set(owner, r.data);
		}
		catch {}
	}
	const pours: Pour[] = [];
	for (const p of [...all('POUR'), ...all('FILL')]) {
		const layer = layerName.get(p.data.layerId);
		const box = pathBox(p.data.path);
		if (layer && box)
			pours.push({ net: p.data.netName || undefined, layer, bbox: box.map(v => v * MM) as Pour['bbox'], ...p.type === 'POUR' && fillsOf(poured.get(p.id)) });
	}

	let outline: Board['outline'];
	const edges = [...all('POLY'), ...all('LINE'), ...all('ARC')].filter(r => r.data.layerId === OUTLINE);
	for (const r of edges) {
		const box = r.type === 'POLY' ? pathBox(r.data.path) : [r.data.startX, r.data.startY, r.data.endX, r.data.endY].every(Number.isFinite) ? boxOf([[r.data.startX, r.data.startY], [r.data.endX, r.data.endY]]) : undefined;
		if (box)
			outline = merge(outline, box.map(v => v * MM) as [number, number, number, number]);
	}
	const outlineShape = edges.length === 1 && edges[0]!.type === 'POLY' ? shapeOf(edges[0]!.data.path) : undefined;

	return {
		outline,
		...outlineShape && { outlineShape },
		copperLayers,
		layerIds,
		copperThickness,
		thickness,
		dielectric,
		ruleTemplate: all('RULE_TEMPLATE')[0]?.data.name,
		...rulesOf(all('RULE')),
		components,
		tracks,
		vias,
		pours,
	};
}

const FILL_MM = 0.254;

function fillsOf(data: Record<string, any> | undefined): Pick<Pour, 'fills' | 'spokes'> {
	const list = Array.isArray(data?.pourFill) ? data!.pourFill as Array<{ fill?: boolean; strokeWidth?: number; path?: unknown[][] }> : [];
	if (!list.length)
		return {};
	const fills: NonNullable<Pour['fills']> = [];
	const spokes: NonNullable<Pour['spokes']> = [];
	for (const f of list) {
		const rings = (f.path ?? []).filter(Array.isArray).map(c => pathPoints(c).map(([x, y]) => [x * FILL_MM, y * FILL_MM] as [number, number])).filter(r => r.length);
		if (f.fill !== false) {
			if (rings.length && rings[0]!.length >= 3)
				fills.push(rings);
		}
		else {
			for (const r of rings) {
				for (let i = 1; i < r.length; i++)
					spokes.push({ x1: r[i - 1]![0], y1: r[i - 1]![1], x2: r[i]![0], y2: r[i]![1], width: (f.strokeWidth ?? 0) * FILL_MM });
			}
		}
	}
	return { fills, ...spokes.length && { spokes } };
}

export function rulesOf(records: LogRecord[]): { rules?: DesignRules } {
	const rule = (kind: string) => records.filter(r => r.data.ruleState === 'DEFAULT' && parseId(r.id)?.[1] === kind).at(-1)?.data.ruleContext;
	const mil = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v * MM * 1e4) / 1e4 : undefined;
	const rules: DesignRules = {};
	const matrix = rule('SAFE')?.safeSpacing?.[0]?.content as unknown[][] | undefined;
	const values = (rows: unknown[][] | undefined) => (rows ?? []).flat().map(mil).filter((v): v is number => !!v);
	const clearance = Math.max(0, ...values(matrix?.slice(0, 7)));
	if (clearance)
		rules.clearance = clearance;
	const edge = Math.max(0, ...values(matrix?.slice(11, 12).map(row => row.slice(0, 7))));
	if (edge)
		rules.edge = edge;
	const hole = Math.max(0, ...values([matrix?.[8]?.slice(0, 1) ?? [], matrix?.[12]?.slice(0, 1) ?? []]));
	if (hole)
		rules.hole = hole;
	// 孔与孔（包括同网络的两个过孔）
	const holeToHole = mil(rule('OTHER')?.holeClearance);
	if (holeToHole)
		rules.holeToHole = holeToHole;
	const track = rule('TRACK')?.track?.content?.[0];
	if (mil(track?.stroMin) && mil(track?.stroDef))
		rules.track = { min: mil(track.stroMin)!, default: mil(track.stroDef)! };
	// 过孔规则给的是半径
	const via = rule('RADIUS');
	if (mil(via?.defRadius) && mil(via?.defInner))
		rules.via = { diameter: 2 * mil(via.defRadius)!, drill: 2 * mil(via.defInner)!, ...mil(via.minRadius) && { minDiameter: 2 * mil(via.minRadius)! }, ...mil(via.minInner) && { minDrill: 2 * mil(via.minInner)! } };
	const pair = rule('DIFFER_ENTAIL');
	const width = mil(pair?.stroWidth?.content?.[0]?.stroDef);
	const gap = mil(pair?.spacing?.content?.[0]?.spacDef);
	if (width && gap)
		rules.diffPair = { width, gap };
	return Object.keys(rules).length ? { rules } : {};
}

function parseId(id: string): unknown[] | undefined {
	try {
		const v = JSON.parse(id);
		return Array.isArray(v) ? v : undefined;
	}
	catch {
		return undefined;
	}
}

function stackup(layers: LogRecord[], phys: LogRecord[]) {
	const layerName = new Map<number, CopperLayer>();
	const used = layers.filter(l => l.data.use !== false);
	const idOf = (l: LogRecord) => Number(l.data.layerId ?? keyedId(l.id)[1]);
	const physOf = new Map(phys.map(p => [Number(keyedId(p.id)[1]), p.data]));
	const copper = used
		.map(idOf)
		.filter(id => id === TOP || id === BOTTOM || (id >= INNER_BASE && id < INNER_BASE + 32))
		.sort((a, b) => order(a) - order(b));
	function order(id: number): number {
		const z = physOf.get(id)?.zIndex;
		if (z !== undefined)
			return z;
		if (id === TOP)
			return -1;
		if (id === BOTTOM)
			return 1e9;
		return order(TOP) + id;
	}
	let inner = 0;
	for (const id of copper)
		layerName.set(id, id === TOP ? 'top' : id === BOTTOM ? 'bottom' : `inner${++inner}`);

	const copperThickness: Record<CopperLayer, number | undefined> = {};
	for (const id of copper) {
		const t = physOf.get(id)?.thickness;
		copperThickness[layerName.get(id)!] = t ? t * MM : undefined;
	}
	const top = order(TOP);
	const bottom = order(BOTTOM);
	let total = 0;
	for (const [, p] of physOf) {
		if (p.zIndex >= top && p.zIndex <= bottom && p.thickness > 0)
			total += p.thickness;
	}
	// 顶层铜和下一层铜之间的介质
	let dielectric: { height: number; permittivity?: number } | undefined;
	const next = copper[1];
	if (next !== undefined && physOf.has(next)) {
		let height = 0;
		let permittivity: number | undefined;
		for (const [id, p] of physOf) {
			if (id !== TOP && id !== next && p.zIndex > top && p.zIndex < order(next) && p.thickness > 0) {
				height += p.thickness;
				permittivity ??= p.permittivity || undefined;
			}
		}
		if (height > 0)
			dielectric = { height: height * MM, permittivity };
	}
	return { layerName, copperLayers: copper.map(id => layerName.get(id)!), layerIds: Object.fromEntries(copper.map(id => [layerName.get(id)!, id])), copperThickness, thickness: total > 0 ? total * MM : undefined, dielectric };
}

export function withLivePads(pads: BoardPad[], live: LivePad[]): BoardPad[] {
	const pool = new Map<string, LivePad[]>();
	for (const p of live)
		pool.set(p.number, [...pool.get(p.number) ?? [], p]);
	return pads.map((p) => {
		const lp = pool.get(p.number)?.shift();
		if (!lp || !Number.isFinite(lp.x) || !Number.isFinite(lp.y))
			return p;
		const x = lp.x * MM;
		const y = lp.y * MM;
		const dx = x - p.x;
		const dy = y - p.y;
		let { width, height } = p;
		let polygon = p.polygon?.map(([px, py]) => [px + dx, py + dy] as [number, number]);
		const [kind, w, h] = lp.shape ?? [];
		if (kind !== 'POLYGON' && typeof w === 'number' && typeof h === 'number' && w > 0 && h > 0) {
			const r = (lp.rotation * Math.PI) / 180;
			const c = Math.abs(Math.cos(r));
			const s = Math.abs(Math.sin(r));
			width = (w * c + h * s) * MM;
			height = (w * s + h * c) * MM;
			if (Math.min(c, s) > 0.01) {
				const [cos, sin] = [Math.cos(r), Math.sin(r)];
				polygon = [[-w, -h], [w, -h], [w, h], [-w, h]].map(([u, v]) => [x + (u! * cos - v! * sin) / 2 * MM, y + (u! * sin + v! * cos) / 2 * MM] as [number, number]);
			}
		}
		return { ...p, x, y, width, height, ...polygon && { polygon } };
	});
}

function placePads(fp: LogDoc, c: LogRecord, side: 'top' | 'bottom', padNets: Map<string, string>, layerName: Map<number, CopperLayer>): BoardPad[] {
	const angle = ((c.data.angle ?? 0) * Math.PI) / 180;
	const cos = Math.cos(angle);
	const sin = Math.sin(angle);
	const mirror = side === 'bottom' ? -1 : 1;
	const pads: BoardPad[] = [];
	for (const p of fp.records) {
		if (p.type !== 'PAD')
			continue;
		const lx = p.data.centerX ?? 0;
		const ly = (p.data.centerY ?? 0) * mirror;
		const x = c.data.x + lx * cos - ly * sin;
		const y = c.data.y + lx * sin + ly * cos;
		const shape = p.data.defaultPad ?? {};
		let w = shape.width ?? shape.height ?? 0;
		let h = shape.height ?? shape.width ?? 0;
		const total = ((c.data.angle ?? 0) + (p.data.padAngle ?? 0)) % 180;
		if (Math.abs(Math.abs(total) - 90) < 1)
			[w, h] = [h, w];
		let polygon: Array<[number, number]> | undefined;
		if (shape.padType === 'POLYGON' && Array.isArray(shape.path)) {
			const local = (Array.isArray(shape.path[0]) ? shape.path[0] : shape.path) as unknown[];
			const points = pathPoints(local);
			const bb = boxOf(points) ?? [0, 0, 0, 0];
			const cx = (bb[0] + bb[2]) / 2;
			const cy = (bb[1] + bb[3]) / 2;
			const px0 = p.data.centerX ?? 0;
			const py0 = p.data.centerY ?? 0;
			const absolute = Math.hypot(cx - px0, cy - py0) < Math.hypot(cx, cy);
			const pa = absolute ? 0 : ((p.data.padAngle ?? 0) * Math.PI) / 180;
			polygon = points.map(([px, py]) => {
				const rx = (absolute ? 0 : lx) + px * Math.cos(pa) - py * Math.sin(pa);
				const ry = (absolute ? 0 : ly) + (px * Math.sin(pa) + py * Math.cos(pa)) * mirror;
				return [(c.data.x + rx * cos - ry * sin) * MM, (c.data.y + rx * sin + ry * cos) * MM] as [number, number];
			});
			if (polygon.length < 3)
				polygon = undefined;
		}
		const hole = p.data.hole;
		const drill = hole && hole.height > 0 ? hole.height * MM : undefined;
		let layer: BoardPad['layer'];
		if (p.data.layerId === MULTI || drill) {
			layer = 'all';
		}
		else {
			const onBottom = (p.data.layerId === BOTTOM) !== (side === 'bottom');
			layer = layerName.get(onBottom ? BOTTOM : TOP) ?? (onBottom ? 'bottom' : 'top');
		}
		const box = polygon && boxOf(polygon);
		pads.push({
			number: String(p.data.num ?? ''),
			net: padNets.get(`${c.id}\0${p.id}`) ?? padNets.get(`${c.id}\0#${p.data.num}`),
			x: x * MM,
			y: y * MM,
			width: box ? box[2] - box[0] : w * MM,
			height: box ? box[3] - box[1] : h * MM,
			...polygon && { polygon },
			layer,
			drill,
		});
	}
	return pads;
}

type Box = [number, number, number, number];

function holesOf(fp: LogDoc, c: LogRecord, side: 'top' | 'bottom'): { holes?: Box[] } {
	const holes = fp.records
		.filter(r => r.type === 'FILL' && r.data.layerId === MULTI)
		.map(r => pathBox(r.data.path))
		.filter((b): b is Box => !!b)
		.map(b => place(b, c, side));
	return holes.length ? { holes } : {};
}

function place(local: Box, c: LogRecord, side: 'top' | 'bottom'): Box {
	const angle = ((c.data.angle ?? 0) * Math.PI) / 180;
	const mirror = side === 'bottom' ? -1 : 1;
	const corners = [[local[0], local[1]], [local[2], local[1]], [local[2], local[3]], [local[0], local[3]]].map(([lx, ly]) => {
		const y = ly! * mirror;
		return [(c.data.x + lx! * Math.cos(angle) - y * Math.sin(angle)) * MM, (c.data.y + lx! * Math.sin(angle) + y * Math.cos(angle)) * MM] as [number, number];
	});
	return boxOf(corners)!;
}

function bodyOf(fp: LogDoc, c: LogRecord, side: 'top' | 'bottom'): Box | undefined {
	let local: Box | undefined;
	for (const r of fp.records) {
		if ((r.type === 'POLY' || r.type === 'FILL') && BODY_LAYERS.has(r.data.layerId)) {
			local = merge(local, pathBox(r.data.path));
		}
		else if (r.type === 'PAD') {
			// 焊盘可能转过角度，按长边算
			const d = Math.max(r.data.defaultPad?.width ?? 0, r.data.defaultPad?.height ?? 0) / 2;
			const x = r.data.centerX ?? 0;
			const y = r.data.centerY ?? 0;
			local = merge(local, [x - d, y - d, x + d, y + d]);
		}
	}
	return local && place(local, c, side);
}

export function pathBox(path: unknown): Box | undefined {
	if (!Array.isArray(path) || !path.length)
		return undefined;
	if (Array.isArray(path[0]))
		return path.reduce<Box | undefined>((acc, sub) => merge(acc, pathBox(sub)), undefined);
	return boxOf(pathPoints(path));
}

function shapeOf(path: unknown): Array<[number, number]> | undefined {
	if (!Array.isArray(path) || Array.isArray(path[0]) || path.some(t => typeof t === 'string' && t !== 'L'))
		return undefined;
	const points = pathPoints(path).map(([x, y]): [number, number] => [x * MM, y * MM]);
	const first = points[0];
	const last = points.at(-1);
	if (first && last && points.length > 1 && Math.hypot(first[0] - last[0], first[1] - last[1]) < 1e-6)
		points.pop();
	return points.length >= 3 ? points : undefined;
}

export function pathPoints(path: unknown[]): Array<[number, number]> {
	const points: Array<[number, number]> = [];
	let i = 0;
	const num = () => Number(path[i++]);
	while (i < path.length) {
		const t = path[i];
		if (t === 'R') {
			i++;
			const x = num();
			const y = num();
			const w = num();
			const h = num();
			const r = (num() * Math.PI) / 180 || 0;
			i++;
			for (const [dx, dy] of [[0, 0], [w, 0], [w, -h], [0, -h]] as const)
				points.push([x + dx * Math.cos(r) - dy * Math.sin(r), y + dx * Math.sin(r) + dy * Math.cos(r)]);
		}
		else if (t === 'CIRCLE') {
			i++;
			const cx = num();
			const cy = num();
			const r = num();
			points.push([cx - r, cy - r], [cx + r, cy + r]);
		}
		else if (t === 'ARC' || t === 'CARC') {
			i += 2;
			points.push([num(), num()]);
		}
		else if (typeof t === 'string') {
			i++;
		}
		else {
			points.push([num(), num()]);
		}
	}
	return points.filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
}

function boxOf(points: Array<[number, number]>): Box | undefined {
	if (!points.length)
		return undefined;
	const xs = points.map(p => p[0]);
	const ys = points.map(p => p[1]);
	return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

function merge(a: Box | undefined, b: Box | undefined): Box | undefined {
	if (!a || !b)
		return a ?? b;
	return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}
