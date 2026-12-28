import type { Copper } from '@jlc-magpie/core';
import type { Board, BoardPad, CopperLayer } from '@jlc-magpie/model';
import { boxGap, copperOf, gap, sharedLayers } from '@jlc-magpie/core';
import { GAP_SPARE, withLoosePads } from './check';

type Pt = [number, number];
type Rings = Pt[][];

const EPS = 0.02;

export interface StitchPad {
	net: string;
	x: number;
	y: number;
	layer: CopperLayer;
	landing?: Rings[];
}

export interface PourGroup {
	/** 这一块里的焊盘，位号.脚号 */
	pads: string[];
	/** 打缝合孔用的贴片焊盘（一块挑一个） */
	stitch?: StitchPad;
}

export interface PourCheck {
	net: string;
	/** 铜皮块数（各层加起来） */
	islands: number;
	/** 没连到主铜皮的几块，各自的焊盘 */
	cut: PourGroup[];
	mainFills?: Array<{ layer: CopperLayer; rings: Rings }>;
}

export interface SameLayerGroundBridge {
	track: Board['tracks'][number];
	length: number;
	pads: string[];
}

export function pourConnectivity(board: Board, net: string, includeMainFills = false): PourCheck | undefined {
	const pours = board.pours.filter(p => p.net === net && p.fills?.length);
	if (!pours.length)
		return undefined;
	const nodes: Array<{ kind: 'fill'; layer: CopperLayer; rings: Rings; area: number }
		| { kind: 'spoke'; layer: CopperLayer; s: { x1: number; y1: number; x2: number; y2: number; width: number } }
		| { kind: 'pad'; pad: BoardPad; id: string; real: RealPad }
		| { kind: 'via'; x: number; y: number; r: number }
		| { kind: 'track'; layer: CopperLayer; t: Board['tracks'][number] }> = [];
	for (const p of pours) {
		for (const rings of p.fills!)
			nodes.push({ kind: 'fill', layer: p.layer, rings, area: Math.abs(area(rings[0]!)) - rings.slice(1).reduce((s, h) => s + Math.abs(area(h)), 0) });
		for (const s of p.spokes ?? [])
			nodes.push({ kind: 'spoke', layer: p.layer, s });
	}
	for (const c of board.components) {
		for (const pad of c.pads) {
			if (pad.net === net)
				nodes.push({ kind: 'pad', pad, id: `${c.ref}.${pad.number}`, real: realPad(pad, c.angle) });
		}
	}
	for (const v of board.vias.filter(v => v.net === net))
		nodes.push({ kind: 'via', x: v.x, y: v.y, r: v.diameter / 2 });
	for (const t of board.tracks.filter(t => t.net === net))
		nodes.push({ kind: 'track', layer: t.layer, t });

	const parent = nodes.map((_, i) => i);
	const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
	const layerOf = (n: typeof nodes[number]): CopperLayer | 'all' => n.kind === 'pad' ? n.pad.layer as CopperLayer | 'all' : n.kind === 'via' ? 'all' : n.layer;
	const points = (n: typeof nodes[number]): Array<[number, number, number]> => {
		if (n.kind === 'track')
			return [[n.t.x1, n.t.y1, n.t.width / 2], [n.t.x2, n.t.y2, n.t.width / 2]];
		if (n.kind === 'spoke')
			return [[n.s.x1, n.s.y1, n.s.width / 2], [n.s.x2, n.s.y2, n.s.width / 2]];
		if (n.kind === 'via')
			return [[n.x, n.y, n.r]];
		if (n.kind === 'pad') {
			const { x, y, w, h, cos, sin } = n.real;
			return [[x, y, 0], ...[[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) => {
				const [a, b] = [sx! * (w / 2 - EPS), sy! * (h / 2 - EPS)];
				return [x + a * cos - b * sin, y + a * sin + b * cos, 0] as [number, number, number];
			})];
		}
		return [];
	};
	const touches = (a: typeof nodes[number], b: typeof nodes[number]): boolean => {
		const la = layerOf(a);
		const lb = layerOf(b);
		if (la !== 'all' && lb !== 'all' && la !== lb)
			return false;
		if (a.kind === 'fill' && b.kind === 'fill')
			return false;
		if (a.kind === 'fill' || b.kind === 'fill') {
			const [f, o] = (a.kind === 'fill' ? [a, b] : [b, a]) as [Extract<typeof nodes[number], { kind: 'fill' }>, typeof nodes[number]];
			if (o.kind === 'pad' && f.rings[0]!.some(([x, y]) => inPad(o.real, x, y, EPS)))
				return true;
			return points(o).some(([x, y, r]) => inRings(f.rings, x, y) || nearRings(f.rings, x, y, r + EPS));
		}
		if (a.kind === 'pad' || b.kind === 'pad') {
			const [p, o] = (a.kind === 'pad' ? [a, b] : [b, a]) as [Extract<typeof nodes[number], { kind: 'pad' }>, typeof nodes[number]];
			if (o.kind === 'pad')
				return false;
			return points(o).some(([x, y, r]) => inPad(p.real, x, y, r + EPS)) || (o.kind === 'track' && segDist(p.pad.x, p.pad.y, o.t) <= o.t.width / 2);
		}
		return points(a).some(([x, y, r]) => points(b).some(([u, v, s]) => Math.hypot(x - u, y - v) <= r + s + EPS))
			|| (b.kind === 'track' && points(a).some(([x, y, r]) => segDist(x, y, b.t) <= r + b.t.width / 2 + EPS))
			|| (a.kind === 'track' && points(b).some(([x, y, r]) => segDist(x, y, a.t) <= r + a.t.width / 2 + EPS));
	};
	const boxes = nodes.map(n => n.kind === 'fill' ? ringBox(n.rings[0]!) : grow(boxOfPoints(points(n)), n.kind === 'pad' ? Math.max(n.pad.width, n.pad.height) / 2 : 0));
	for (let i = 0; i < nodes.length; i++) {
		for (let j = i + 1; j < nodes.length; j++) {
			if (find(i) !== find(j) && overlap(boxes[i]!, boxes[j]!) && touches(nodes[i]!, nodes[j]!))
				parent[find(i)] = find(j);
		}
	}
	// 主铜皮：铜皮面积加起来最大的那一块
	const areaOf = new Map<number, number>();
	nodes.forEach((n, i) => n.kind === 'fill' && areaOf.set(find(i), (areaOf.get(find(i)) ?? 0) + n.area));
	const main = [...areaOf].sort((a, b) => b[1] - a[1])[0]?.[0];
	const mainFill = nodes.flatMap((node, index) => node.kind === 'fill' && find(index) === main ? [node] : []);
	const groups = new Map<number, PourGroup>();
	nodes.forEach((n, i) => {
		if (n.kind !== 'pad' || find(i) === main)
			return;
		const g = groups.get(find(i)) ?? { pads: [] };
		g.pads.push(n.id);
		if (n.pad.layer !== 'all') {
			const landing = mainFill.filter(fill => fill.layer !== n.pad.layer).map(fill => fill.rings);
			const direct = landing.some(rings => inRings(rings, n.pad.x, n.pad.y));
			const existing = g.stitch;
			if (landing.length && (!existing || (direct && !existing.landing?.some(rings => inRings(rings, existing.x, existing.y)))))
				g.stitch = { net, x: n.pad.x, y: n.pad.y, layer: n.pad.layer, landing };
		}
		groups.set(find(i), g);
	});
	return {
		net,
		islands: nodes.filter(n => n.kind === 'fill').length,
		cut: [...groups.values()],
		...includeMainFills && { mainFills: mainFill.map(fill => ({ layer: fill.layer, rings: fill.rings })) },
	};
}

export function sameLayerGroundBridges(board: Board, net: string, width: number, clearance: number): SameLayerGroundBridge[] {
	const check = pourConnectivity(board, net, true);
	if (!check?.cut.length || !check.mainFills?.length)
		return [];
	const pads = new Map<string, { pad: BoardPad; ref: string }>();
	for (const component of board.components) {
		for (const pad of component.pads) {
			if (pad.net === net)
				pads.set(`${component.ref}.${pad.number}`, { pad, ref: component.ref });
		}
	}
	// 没接网络的空脚也是铜，不能压过去
	const existingCopper = copperOf(withLoosePads(board));
	const bridges: SameLayerGroundBridge[] = [];
	const before = check.cut.reduce((sum, group) => sum + group.pads.length, 0);
	for (const group of check.cut) {
		let best: SameLayerGroundBridge | undefined;
		for (const id of group.pads) {
			const source = pads.get(id);
			if (!source || source.pad.layer === 'all')
				continue;
			for (const fill of check.mainFills) {
				if (fill.layer !== source.pad.layer)
					continue;
				for (const [targetX, targetY] of closestRingPoints(fill.rings, source.pad.x, source.pad.y)) {
					const length = Math.hypot(targetX - source.pad.x, targetY - source.pad.y);
					if (length < 0.05 || (best && length >= best.length))
						continue;
					const track: Board['tracks'][number] = {
						net,
						layer: source.pad.layer,
						x1: source.pad.x,
						y1: source.pad.y,
						x2: targetX,
						y2: targetY,
						width,
					};
					if (!sameLayerBridgeClear(board, track, existingCopper, clearance))
						continue;
					const trial = pourConnectivity({ ...board, tracks: [...board.tracks, track] }, net);
					const remaining = trial?.cut.reduce((sum, candidate) => sum + candidate.pads.length, 0) ?? before;
					if (remaining >= before)
						continue;
					best = { track, length, pads: group.pads };
				}
			}
		}
		if (best)
			bridges.push(best);
	}
	return bridges.sort((a, b) => a.length - b.length);
}

function closestRingPoints(rings: Rings, x: number, y: number): Pt[] {
	const out: Pt[] = [];
	for (const ring of rings) {
		for (let i = 0; i < ring.length; i++) {
			const a = ring[i]!;
			const b = ring[(i + 1) % ring.length]!;
			const dx = b[0] - a[0];
			const dy = b[1] - a[1];
			const length2 = dx * dx + dy * dy;
			const t = length2 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / length2)) : 0;
			out.push([a[0] + t * dx, a[1] + t * dy]);
		}
	}
	return out;
}

function sameLayerBridgeClear(board: Board, track: Board['tracks'][number], copper: Copper[], rule: number): boolean {
	const clearance = rule + 2 * GAP_SPARE;
	const shape = { kind: 'capsule' as const, x1: track.x1, y1: track.y1, x2: track.x2, y2: track.y2, r: track.width / 2 };
	const box: Copper['box'] = [
		Math.min(track.x1, track.x2) - shape.r,
		Math.min(track.y1, track.y2) - shape.r,
		Math.max(track.x1, track.x2) + shape.r,
		Math.max(track.y1, track.y2) + shape.r,
	];
	const candidate: Copper = { what: 'track', net: track.net!, layers: [track.layer], shape, box };
	for (const obstacle of copper) {
		if (obstacle.net === track.net || boxGap(box, obstacle.box) > clearance || !sharedLayers(candidate, obstacle, board.copperLayers).includes(track.layer))
			continue;
		if (gap(shape, obstacle.shape).d < clearance - 1e-6)
			return false;
	}
	for (const pour of board.pours) {
		if (!pour.net || pour.net === track.net || pour.layer !== track.layer)
			continue;
		for (const rings of pour.fills ?? []) {
			if (segmentGapToRings(track.x1, track.y1, track.x2, track.y2, rings) < track.width / 2 + clearance - 1e-6)
				return false;
		}
	}
	for (const component of board.components) {
		for (const [x1, y1, x2, y2] of component.holes ?? []) {
			const hole = { kind: 'rect' as const, x: (x1 + x2) / 2, y: (y1 + y2) / 2, w: x2 - x1, h: y2 - y1 };
			if (gap(shape, hole).d < (board.rules?.hole ?? clearance) - 1e-6)
				return false;
		}
	}
	if (board.outline) {
		const edge = board.rules?.edge ?? clearance;
		if (Math.min(track.x1, track.x2) - shape.r < board.outline[0] + edge
			|| Math.min(track.y1, track.y2) - shape.r < board.outline[1] + edge
			|| Math.max(track.x1, track.x2) + shape.r > board.outline[2] - edge
			|| Math.max(track.y1, track.y2) + shape.r > board.outline[3] - edge) {
			return false;
		}
	}
	return true;
}

function segmentGapToRings(x1: number, y1: number, x2: number, y2: number, rings: Rings): number {
	if (inRings(rings, x1, y1) || inRings(rings, x2, y2))
		return 0;
	let best = Infinity;
	for (const ring of rings) {
		for (let i = 0; i < ring.length; i++) {
			const a = ring[i]!;
			const b = ring[(i + 1) % ring.length]!;
			best = Math.min(best, segmentDistance(x1, y1, x2, y2, a[0], a[1], b[0], b[1]));
		}
	}
	return best;
}

function segmentDistance(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): number {
	const orient = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) => (qx - px) * (ry - py) - (qy - py) * (rx - px);
	const o1 = orient(ax, ay, bx, by, cx, cy);
	const o2 = orient(ax, ay, bx, by, dx, dy);
	const o3 = orient(cx, cy, dx, dy, ax, ay);
	const o4 = orient(cx, cy, dx, dy, bx, by);
	const onSegment = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
		rx >= Math.min(px, qx) - 1e-9 && rx <= Math.max(px, qx) + 1e-9
		&& ry >= Math.min(py, qy) - 1e-9 && ry <= Math.max(py, qy) + 1e-9;
	const crosses = ((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0));
	if (crosses
		|| (Math.abs(o1) < 1e-9 && onSegment(ax, ay, bx, by, cx, cy))
		|| (Math.abs(o2) < 1e-9 && onSegment(ax, ay, bx, by, dx, dy))
		|| (Math.abs(o3) < 1e-9 && onSegment(cx, cy, dx, dy, ax, ay))
		|| (Math.abs(o4) < 1e-9 && onSegment(cx, cy, dx, dy, bx, by))) {
		return 0;
	}
	return Math.min(
		pointSegmentDistance(ax, ay, cx, cy, dx, dy),
		pointSegmentDistance(bx, by, cx, cy, dx, dy),
		pointSegmentDistance(cx, cy, ax, ay, bx, by),
		pointSegmentDistance(dx, dy, ax, ay, bx, by),
	);
}

function pointSegmentDistance(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
	const dx = x2 - x1;
	const dy = y2 - y1;
	const length2 = dx * dx + dy * dy;
	const t = length2 ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / length2)) : 0;
	return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function area(r: Pt[]): number {
	let s = 0;
	for (let i = 0; i < r.length; i++) {
		const [x1, y1] = r[i]!;
		const [x2, y2] = r[(i + 1) % r.length]!;
		s += x1 * y2 - x2 * y1;
	}
	return s / 2;
}

function inRing(r: Pt[], x: number, y: number): boolean {
	let inside = false;
	for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
		const [xi, yi] = r[i]!;
		const [xj, yj] = r[j]!;
		if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)
			inside = !inside;
	}
	return inside;
}

/** 在外轮廓里、不在任何洞里 */
export function inRings(rings: Rings, x: number, y: number): boolean {
	return inRing(rings[0]!, x, y) && !rings.slice(1).some(h => inRing(h, x, y));
}

function nearRings(rings: Rings, x: number, y: number, d: number): boolean {
	for (const r of rings) {
		for (let i = 0; i < r.length; i++) {
			const [x1, y1] = r[i]!;
			const [x2, y2] = r[(i + 1) % r.length]!;
			if (segDist(x, y, { x1, y1, x2, y2 }) <= d)
				return true;
		}
	}
	return false;
}

/** 焊盘真实的长宽和朝向 */
export interface RealPad {
	x: number;
	y: number;
	w: number;
	h: number;
	cos: number;
	sin: number;
}

export function realPad(pad: BoardPad, angle: number): RealPad {
	const turn = ((angle % 90) + 90) % 90;
	if (turn < 0.5 || turn > 89.5)
		return { x: pad.x, y: pad.y, w: pad.width, h: pad.height, cos: 1, sin: 0 };
	if (pad.polygon?.length === 4) {
		const [a, b, c] = pad.polygon as [Pt, Pt, Pt];
		const [w, h] = [Math.hypot(b[0] - a[0], b[1] - a[1]), Math.hypot(c[0] - b[0], c[1] - b[1])];
		if (w > 0 && h > 0 && Math.abs((b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1])) < 1e-3 * w * h)
			return { x: pad.x, y: pad.y, w, h, cos: (b[0] - a[0]) / w, sin: (b[1] - a[1]) / w };
	}
	const cos = Math.cos(turn * Math.PI / 180);
	const sin = Math.sin(turn * Math.PI / 180);
	const det = cos * cos - sin * sin;
	const w = (pad.width * cos - pad.height * sin) / det;
	const h = (pad.height * cos - pad.width * sin) / det;
	const square = Math.min(pad.width, pad.height) / (cos + sin);
	const solved = Math.abs(det) > 0.2 && w > 0 && h > 0;
	return { x: pad.x, y: pad.y, w: solved ? w : square, h: solved ? h : square, cos, sin };
}

export function inPad(p: RealPad, x: number, y: number, grow: number): boolean {
	const [dx, dy] = [x - p.x, y - p.y];
	return Math.abs(dx * p.cos + dy * p.sin) <= p.w / 2 + grow && Math.abs(dy * p.cos - dx * p.sin) <= p.h / 2 + grow;
}

function segDist(px: number, py: number, t: { x1: number; y1: number; x2: number; y2: number }): number {
	const dx = t.x2 - t.x1;
	const dy = t.y2 - t.y1;
	const l = dx * dx + dy * dy;
	const u = l ? Math.max(0, Math.min(1, ((px - t.x1) * dx + (py - t.y1) * dy) / l)) : 0;
	return Math.hypot(px - t.x1 - u * dx, py - t.y1 - u * dy);
}

type Box = [number, number, number, number];

function ringBox(r: Pt[]): Box {
	return r.reduce<Box>((b, [x, y]) => [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)], [Infinity, Infinity, -Infinity, -Infinity]);
}

function boxOfPoints(ps: Array<[number, number, number]>): Box {
	return ps.reduce<Box>((b, [x, y, r]) => [Math.min(b[0], x - r), Math.min(b[1], y - r), Math.max(b[2], x + r), Math.max(b[3], y + r)], [Infinity, Infinity, -Infinity, -Infinity]);
}

function grow(b: Box, d: number): Box {
	return [b[0] - d - EPS, b[1] - d - EPS, b[2] + d + EPS, b[3] + d + EPS];
}

function overlap(a: Box, b: Box): boolean {
	return a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
}
