import type { Copper } from '@jlc-magpie/core';
import type { Board, CopperLayer } from '@jlc-magpie/model';
import { copperOf, gap } from '@jlc-magpie/core';
import { withLoosePads } from './check';
import { segmentInShape } from './outline';
import { inPad, inRings, pourConnectivity, realPad } from './pours';

export interface GroundPath {
	pads: string[];
	tracks: Board['tracks'];
	vias: Board['vias'];
	length: number;
}

export interface GroundPathOptions {
	width: number;
	minWidth: number;
	clearance: number;
	via: { diameter: number; drill: number };
}

/** 网格步长和往外找多远，mm */
const STEP = 0.05;
const REACH = 6;
/** 一个过孔相当于绕这么远 */
const VIA_COST = 1.5;
const INSIDE = 0.15;

export function groundPaths(board: Board, net: string, options: GroundPathOptions): GroundPath[] {
	const check = pourConnectivity(board, net, true);
	if (!check?.cut.length || !check.mainFills?.length)
		return [];
	const out: GroundPath[] = [];
	let current = board;
	for (const group of check.cut) {
		const widths = [...new Set([options.width, Math.min(options.width, Math.max(options.minWidth, board.rules?.track?.min ?? 0))])];
		for (const width of widths) {
			const found = search(current, net, group.pads, check.mainFills, width, options);
			if (!found)
				continue;
			const trial = { ...current, tracks: [...current.tracks, ...found.tracks], vias: [...current.vias, ...found.vias] };
			const after = pourConnectivity(trial, net);
			// 几何上真接上了才算数
			if (!after || after.cut.some(g => g.pads.some(p => group.pads.includes(p))))
				continue;
			current = trial;
			out.push({ pads: group.pads, ...found });
			break;
		}
	}
	return out;
}

function search(board: Board, net: string, ids: string[], mainFills: Array<{ layer: CopperLayer; rings: Array<Array<[number, number]>> }>, width: number, options: GroundPathOptions): Omit<GroundPath, 'pads'> | undefined {
	const layers = board.copperLayers;
	const pads = board.components.flatMap(c => c.pads.filter(p => ids.includes(`${c.ref}.${p.number}`)).map(p => ({ ...p, real: realPad(p, c.angle) })));
	if (!pads.length)
		return undefined;
	const x0 = Math.min(...pads.map(p => p.x - p.width / 2)) - REACH;
	const y0 = Math.min(...pads.map(p => p.y - p.height / 2)) - REACH;
	const nx = Math.ceil((Math.max(...pads.map(p => p.x + p.width / 2)) + REACH - x0) / STEP) + 1;
	const ny = Math.ceil((Math.max(...pads.map(p => p.y + p.height / 2)) + REACH - y0) / STEP) + 1;
	const n = nx * ny;
	if (n * layers.length > 2_000_000)
		return undefined;
	const at = (cell: number): [number, number] => [x0 + (cell % nx) * STEP, y0 + Math.floor(cell / nx) * STEP];

	/** 每层哪些格子放不下线、哪些放不下过孔 */
	const noTrack = layers.map(() => new Uint8Array(n));
	const noVia = new Uint8Array(n);
	const r = width / 2;
	const vr = options.via.diameter / 2;
	const hr = options.via.drill / 2;
	const block = (box: readonly [number, number, number, number], shape: Copper['shape'], keep: number, mask: Uint8Array) => {
		const [i0, i1] = [Math.max(0, Math.ceil((box[0] - keep - x0) / STEP)), Math.min(nx - 1, Math.floor((box[2] + keep - x0) / STEP))];
		const [j0, j1] = [Math.max(0, Math.ceil((box[1] - keep - y0) / STEP)), Math.min(ny - 1, Math.floor((box[3] + keep - y0) / STEP))];
		for (let j = j0; j <= j1; j++) {
			for (let i = i0; i <= i1; i++) {
				const cell = j * nx + i;
				if (mask[cell])
					continue;
				const [x, y] = [x0 + i * STEP, y0 + j * STEP];
				if (gap({ kind: 'capsule', x1: x, y1: y, x2: x, y2: y, r: 0 }, shape).d < keep)
					mask[cell] = 1;
			}
		}
	};
	const slack = 0.004;
	for (const c of copperOf(withLoosePads(board))) {
		if (c.net === net)
			continue;
		layers.forEach((layer, l) => {
			if (c.layers !== 'all' && !c.layers.includes(layer))
				return;
			block(c.box, c.shape, r + options.clearance + slack, noTrack[l]!);
			block(c.box, c.shape, vr + options.clearance + slack, noVia);
		});
	}
	const hole = board.rules?.hole ?? options.clearance;
	for (const component of board.components) {
		for (const [ax, ay, bx, by] of component.holes ?? []) {
			const shape = { kind: 'rect' as const, x: (ax + bx) / 2, y: (ay + by) / 2, w: bx - ax, h: by - ay };
			for (const mask of noTrack)
				block([ax, ay, bx, by], shape, r + hole + slack, mask);
			block([ax, ay, bx, by], shape, Math.max(vr + hole, hr + (board.rules?.holeToHole ?? hole)) + slack, noVia);
		}
	}
	for (const v of board.vias)
		block([v.x, v.y, v.x, v.y], { kind: 'capsule', x1: v.x, y1: v.y, x2: v.x, y2: v.y, r: v.drill / 2 }, hr + v.drill / 2 + (board.rules?.holeToHole ?? hole) + slack, noVia);
	// 焊盘上不打孔：锡会从孔里漏走
	for (const component of board.components) {
		for (const p of component.pads)
			block([p.x - p.width / 2, p.y - p.height / 2, p.x + p.width / 2, p.y + p.height / 2], { kind: 'rect', x: p.x, y: p.y, w: p.width, h: p.height }, vr, noVia);
	}

	const outline = board.outlineShape;
	const edge = board.rules?.edge ?? options.clearance;
	const inBoard = (x: number, y: number, radius: number) => outline
		? segmentInShape([x, y], [x, y], outline, radius + edge)
		: !board.outline || (x - radius - edge >= board.outline[0] && y - radius - edge >= board.outline[1] && x + radius + edge <= board.outline[2] && y + radius + edge <= board.outline[3]);

	const fills = layers.map(layer => mainFills.filter(f => f.layer === layer));
	const box = fills.map(list => list.map(f => f.rings[0]!.reduce<[number, number, number, number]>((b, [x, y]) => [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)], [Infinity, Infinity, -Infinity, -Infinity])));
	const landed = (l: number, x: number, y: number) => fills[l]!.some((f, k) => {
		const b = box[l]![k]!;
		return x > b[0] && x < b[2] && y > b[1] && y < b[3]
			&& [[0, 0], [INSIDE, 0], [-INSIDE, 0], [0, INSIDE], [0, -INSIDE]].every(([dx, dy]) => inRings(f.rings, x + dx!, y + dy!));
	});

	const total = n * layers.length;
	const cost = new Float64Array(total).fill(Infinity);
	const from = new Int32Array(total).fill(-1);
	const heap = new Heap();
	const start = (l: number, x: number, y: number) => {
		const cell = Math.round((y - y0) / STEP) * nx + Math.round((x - x0) / STEP);
		if (cell < 0 || cell >= n || noTrack[l]![cell] || cost[l * n + cell] === 0)
			return;
		cost[l * n + cell] = 0;
		heap.push(0, l * n + cell);
	};
	// 从这块地自己的焊盘、过孔出发
	for (const p of pads) {
		layers.forEach((layer, l) => {
			if (p.layer !== 'all' && p.layer !== layer)
				return;
			for (let x = p.x - p.width / 2 + STEP; x <= p.x + p.width / 2 - STEP; x += STEP) {
				for (let y = p.y - p.height / 2 + STEP; y <= p.y + p.height / 2 - STEP; y += STEP) {
					if (inPad(p.real, x, y, -STEP))
						start(l, x, y);
				}
			}
		});
	}
	for (const v of ownVias(board, net, pads))
		layers.forEach((_, l) => start(l, v.x, v.y));

	let goal = -1;
	while (heap.size) {
		const [c, state] = heap.pop();
		if (c > cost[state]!)
			continue;
		const l = Math.floor(state / n);
		const cell = state % n;
		const [x, y] = at(cell);
		if (c > 0 && landed(l, x, y)) {
			goal = state;
			break;
		}
		const i = cell % nx;
		const j = Math.floor(cell / nx);
		for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
			if (i + di < 0 || i + di >= nx || j + dj < 0 || j + dj >= ny)
				continue;
			const next = cell + dj * nx + di;
			const to = l * n + next;
			// 拐弯加一点点代价，路更直
			const previous = from[state]!;
			const turned = previous >= 0 && Math.floor(previous / n) === l && cell - previous % n !== dj * nx + di;
			const cc = c + STEP * Math.hypot(di, dj) + (turned ? STEP : 0);
			if (noTrack[l]![next] || cc >= cost[to]! || !inBoard(x + di * STEP, y + dj * STEP, r))
				continue;
			cost[to] = cc;
			from[to] = state;
			heap.push(cc, to);
		}
		if (!noVia[cell] && inBoard(x, y, vr)) {
			for (let k = 0; k < layers.length; k++) {
				const to = k * n + cell;
				if (k !== l && !noTrack[k]![cell] && c + VIA_COST < cost[to]!) {
					cost[to] = c + VIA_COST;
					from[to] = state;
					heap.push(c + VIA_COST, to);
				}
			}
		}
	}
	if (goal < 0)
		return undefined;

	const path: number[] = [];
	for (let s = goal; s >= 0; s = from[s]!)
		path.push(s);
	path.reverse();
	const tracks: Board['tracks'] = [];
	const vias: Board['vias'] = [];
	let length = 0;
	for (let a = 0; a < path.length - 1;) {
		const l = Math.floor(path[a]! / n);
		const [x1, y1] = at(path[a]! % n);
		if (Math.floor(path[a + 1]! / n) !== l) {
			vias.push({ net, x: x1, y: y1, diameter: options.via.diameter, drill: options.via.drill });
			a++;
			continue;
		}
		const step = path[a + 1]! - path[a]!;
		let b = a + 1;
		while (b + 1 < path.length && path[b + 1]! - path[b]! === step)
			b++;
		const [x2, y2] = at(path[b]! % n);
		tracks.push({ net, layer: layers[l]!, x1, y1, x2, y2, width });
		length += Math.hypot(x2 - x1, y2 - y1);
		a = b;
	}
	return { tracks, vias, length };
}

/** 从焊盘顺着同网络的线能走到的过孔 */
function ownVias(board: Board, net: string, pads: Array<{ x: number; y: number; width: number; height: number; layer: string }>): Board['vias'] {
	const tracks = board.tracks.filter(t => t.net === net);
	const reached: Array<{ x: number; y: number; layer: string; rx: number; ry: number }> = pads.map(p => ({ x: p.x, y: p.y, layer: p.layer, rx: p.width / 2, ry: p.height / 2 }));
	const used = new Set<number>();
	for (let k = 0; k < reached.length; k++) {
		const from = reached[k]!;
		const near = (x: number, y: number) => Math.abs(x - from.x) <= from.rx + 0.02 && Math.abs(y - from.y) <= from.ry + 0.02;
		tracks.forEach((t, i) => {
			if (used.has(i) || (from.layer !== 'all' && from.layer !== t.layer) || !(near(t.x1, t.y1) || near(t.x2, t.y2)))
				return;
			used.add(i);
			for (const [x, y] of [[t.x1, t.y1], [t.x2, t.y2]] as const)
				reached.push({ x, y, layer: t.layer, rx: t.width / 2, ry: t.width / 2 });
		});
	}
	return board.vias.filter(v => v.net === net && reached.some(p => Math.abs(v.x - p.x) <= Math.max(p.rx, v.diameter / 2) && Math.abs(v.y - p.y) <= Math.max(p.ry, v.diameter / 2)));
}

/** 小顶堆：[代价, 状态] */
class Heap {
	private items: Array<[number, number]> = [];

	get size(): number {
		return this.items.length;
	}

	push(cost: number, state: number): void {
		const a = this.items;
		a.push([cost, state]);
		for (let i = a.length - 1; i > 0;) {
			const p = (i - 1) >> 1;
			if (a[p]![0] <= a[i]![0])
				break;
			[a[p], a[i]] = [a[i]!, a[p]!];
			i = p;
		}
	}

	pop(): [number, number] {
		const a = this.items;
		const top = a[0]!;
		const last = a.pop()!;
		if (a.length) {
			a[0] = last;
			for (let i = 0; ;) {
				const l = 2 * i + 1;
				if (l >= a.length)
					break;
				const m = l + 1 < a.length && a[l + 1]![0] < a[l]![0] ? l + 1 : l;
				if (a[i]![0] <= a[m]![0])
					break;
				[a[m], a[i]] = [a[i]!, a[m]!];
				i = m;
			}
		}
		return top;
	}
}
