import type { Board, BoardPad, CopperLayer } from '@jlc-magpie/model';

export type Shape
	= | { kind: 'capsule'; x1: number; y1: number; x2: number; y2: number; r: number }
		| { kind: 'rect'; x: number; y: number; w: number; h: number }
		| { kind: 'poly'; points: Array<[number, number]> };

export interface Copper {
	what: 'track' | 'via' | 'pad';
	net: string;
	trackId?: string;
	/** 焊盘所属器件 */
	ref?: string;
	pad?: string;
	layers: CopperLayer[] | 'all';
	shape: Shape;
	box: [number, number, number, number];
}

export function copperOf(board: Board): Copper[] {
	const out: Copper[] = [];
	for (const t of board.tracks) {
		if (t.net)
			out.push({ ...make('track', t.net, [t.layer], { kind: 'capsule', x1: t.x1, y1: t.y1, x2: t.x2, y2: t.y2, r: t.width / 2 }), ...t.id && { trackId: t.id } });
	}
	for (const v of board.vias) {
		if (v.net)
			out.push(make('via', v.net, 'all', { kind: 'capsule', x1: v.x, y1: v.y, x2: v.x, y2: v.y, r: v.diameter / 2 }));
	}
	for (const c of board.components) {
		for (const p of c.pads) {
			if (!p.net)
				continue;
			const shape: Shape = p.polygon && p.polygon.length >= 3 ? { kind: 'poly', points: p.polygon } : { kind: 'rect', x: p.x, y: p.y, w: p.width, h: p.height };
			out.push({ ...make('pad', p.net, p.layer === 'all' ? 'all' : [p.layer], shape), ref: c.ref, pad: p.number });
		}
	}
	return out;
}

export function padShapes(p: BoardPad): Array<Extract<Shape, { kind: 'rect' }>> {
	const poly = p.polygon;
	if (!poly)
		return [{ kind: 'rect', x: p.x, y: p.y, w: p.width, h: p.height }];
	const ys = poly.map(q => q[1]);
	const [y0, y1] = [Math.min(...ys), Math.max(...ys)];
	const strips = Math.max(1, Math.min(16, Math.ceil((y1 - y0) / 0.25)));
	const step = (y1 - y0) / strips;
	const out: Array<Extract<Shape, { kind: 'rect' }>> = [];
	for (let i = 0; i < strips; i++) {
		const lo = y0 + i * step;
		const cuts = [...new Set([lo, ...ys.filter(y => y > lo && y < lo + step), lo + step])].sort((u, v) => u - v);
		const spans = cuts.slice(1).flatMap((hi, k) => {
			const below = crossings(poly, cuts[k]! + 1e-9);
			const above = crossings(poly, hi - 1e-9);
			return below.length === above.length
				? below.map(([a, b], j) => [Math.min(a, above[j]![0]), Math.max(b, above[j]![1])] as [number, number])
				: [...below, ...above];
		});
		for (const [a, b] of union(spans))
			out.push({ kind: 'rect', x: (a + b) / 2, y: lo + step / 2, w: b - a, h: step });
	}
	return out.length ? out : [{ kind: 'rect', x: p.x, y: p.y, w: p.width, h: p.height }];
}

function crossings(poly: Array<[number, number]>, y: number): Array<[number, number]> {
	const xs: number[] = [];
	for (let i = 0; i < poly.length; i++) {
		const [ax, ay] = poly[i]!;
		const [bx, by] = poly[(i + 1) % poly.length]!;
		if ((ay <= y) !== (by <= y))
			xs.push(ax + (y - ay) / (by - ay) * (bx - ax));
	}
	xs.sort((a, b) => a - b);
	const out: Array<[number, number]> = [];
	for (let i = 0; i + 1 < xs.length; i += 2)
		out.push([xs[i]!, xs[i + 1]!]);
	return out;
}

function union(spans: Array<[number, number]>): Array<[number, number]> {
	const sorted = [...spans].sort((a, b) => a[0] - b[0]);
	const out: Array<[number, number]> = [];
	for (const [a, b] of sorted) {
		const last = out.at(-1);
		if (last && a <= last[1])
			last[1] = Math.max(last[1], b);
		else
			out.push([a, b]);
	}
	return out;
}

function make(what: Copper['what'], net: string, layers: Copper['layers'], shape: Shape): Copper {
	const box: Copper['box'] = shape.kind === 'capsule'
		? [Math.min(shape.x1, shape.x2) - shape.r, Math.min(shape.y1, shape.y2) - shape.r, Math.max(shape.x1, shape.x2) + shape.r, Math.max(shape.y1, shape.y2) + shape.r]
		: shape.kind === 'poly'
			? [Math.min(...shape.points.map(p => p[0])), Math.min(...shape.points.map(p => p[1])), Math.max(...shape.points.map(p => p[0])), Math.max(...shape.points.map(p => p[1]))]
			: [shape.x - shape.w / 2, shape.y - shape.h / 2, shape.x + shape.w / 2, shape.y + shape.h / 2];
	return { what, net, layers, shape, box };
}

/** 两块铜在 layer 上是否都有 */
export function sharedLayers(a: Copper, b: Copper, all: CopperLayer[]): CopperLayer[] {
	const la = a.layers === 'all' ? all : a.layers;
	const lb = b.layers === 'all' ? all : b.layers;
	return la.filter(l => lb.includes(l));
}

/** 外框之间的距离，粗筛用 */
export function boxGap(a: Copper['box'], b: Copper['box']): number {
	const dx = Math.max(0, a[0] - b[2], b[0] - a[2]);
	const dy = Math.max(0, a[1] - b[3], b[1] - a[3]);
	return Math.hypot(dx, dy);
}

export function gap(a: Shape, b: Shape): { d: number; x: number; y: number } {
	if (a.kind === 'rect' && b.kind === 'rect') {
		const dx = Math.max(0, Math.abs(a.x - b.x) - (a.w + b.w) / 2);
		const dy = Math.max(0, Math.abs(a.y - b.y) - (a.h + b.h) / 2);
		return { d: Math.hypot(dx, dy), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
	}
	if (a.kind === 'poly' || b.kind === 'poly')
		return outlineGap(a, b);
	if (a.kind === 'rect')
		return gap(b, a);
	const s1: Seg = [a.x1, a.y1, a.x2, a.y2];
	if (b.kind === 'capsule') {
		const m = segSeg(s1, [b.x1, b.y1, b.x2, b.y2]);
		return { d: Math.max(0, m.d - a.r - b.r), x: m.x, y: m.y };
	}
	const x0 = b.x - b.w / 2;
	const x1 = b.x + b.w / 2;
	const y0 = b.y - b.h / 2;
	const y1 = b.y + b.h / 2;
	if (inside(a.x1, a.y1) || inside(a.x2, a.y2))
		return { d: 0, x: a.x1, y: a.y1 };
	let best = { d: Infinity, x: b.x, y: b.y };
	for (const edge of [[x0, y0, x1, y0], [x1, y0, x1, y1], [x1, y1, x0, y1], [x0, y1, x0, y0]] as Seg[]) {
		const m = segSeg(s1, edge);
		if (m.d < best.d)
			best = m;
	}
	return { d: Math.max(0, best.d - a.r), x: best.x, y: best.y };

	function inside(x: number, y: number) {
		return x >= x0 && x <= x1 && y >= y0 && y <= y1;
	}
}

type Seg = [number, number, number, number];

function outlineGap(a: Shape, b: Shape): { d: number; x: number; y: number } {
	const [ea, eb] = [edges(a), edges(b)];
	for (const [s, o] of [[ea, b], [eb, a]] as const) {
		const [x, y] = s[0]!;
		if (o.kind !== 'capsule' && holds(edges(o), x, y))
			return { d: 0, x, y };
	}
	let best = { d: Infinity, x: 0, y: 0 };
	for (const p of ea) {
		for (const q of eb) {
			const m = segSeg(p, q);
			if (m.d < best.d)
				best = m;
		}
	}
	const r = (s: Shape) => s.kind === 'capsule' ? s.r : 0;
	return { d: Math.max(0, best.d - r(a) - r(b)), x: best.x, y: best.y };
}

function edges(s: Shape): Seg[] {
	if (s.kind === 'capsule')
		return [[s.x1, s.y1, s.x2, s.y2]];
	const pts: Array<[number, number]> = s.kind === 'poly'
		? s.points
		: [[s.x - s.w / 2, s.y - s.h / 2], [s.x + s.w / 2, s.y - s.h / 2], [s.x + s.w / 2, s.y + s.h / 2], [s.x - s.w / 2, s.y + s.h / 2]];
	return pts.map(([x, y], i) => [x, y, ...pts[(i + 1) % pts.length]!]);
}

/** 点在不在轮廓里（奇偶规则） */
function holds(outline: Seg[], x: number, y: number): boolean {
	return outline.filter(([x1, y1, x2, y2]) => (y1 > y) !== (y2 > y) && x < x1 + (y - y1) / (y2 - y1) * (x2 - x1)).length % 2 === 1;
}

function segSeg(p: Seg, q: Seg): { d: number; x: number; y: number } {
	if (cross(p, q))
		return { d: 0, x: p[0], y: p[1] };
	let best = { d: Infinity, x: 0, y: 0 };
	for (const [x, y, s] of [[p[0], p[1], q], [p[2], p[3], q], [q[0], q[1], p], [q[2], q[3], p]] as [number, number, Seg][]) {
		const c = closest(x, y, s);
		const d = Math.hypot(x - c[0], y - c[1]);
		if (d < best.d)
			best = { d, x: (x + c[0]) / 2, y: (y + c[1]) / 2 };
	}
	return best;
}

function closest(x: number, y: number, [x1, y1, x2, y2]: Seg): [number, number] {
	const dx = x2 - x1;
	const dy = y2 - y1;
	const len = dx * dx + dy * dy;
	const t = len ? Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / len)) : 0;
	return [x1 + t * dx, y1 + t * dy];
}

function cross(p: Seg, q: Seg): boolean {
	const o = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) => Math.sign((bx - ax) * (cy - ay) - (by - ay) * (cx - ax));
	const d1 = o(q[0], q[1], q[2], q[3], p[0], p[1]);
	const d2 = o(q[0], q[1], q[2], q[3], p[2], p[3]);
	const d3 = o(p[0], p[1], p[2], p[3], q[0], q[1]);
	const d4 = o(p[0], p[1], p[2], p[3], q[2], q[3]);
	return d1 * d2 < 0 && d3 * d4 < 0;
}
