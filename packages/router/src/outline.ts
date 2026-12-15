import type { SrjObstacle } from './task';

type Point = [number, number];

export function spansAt(shape: Point[], y: number): Array<[number, number]> {
	const xs: number[] = [];
	for (let i = 0, j = shape.length - 1; i < shape.length; j = i++) {
		const [xi, yi] = shape[i]!;
		const [xj, yj] = shape[j]!;
		if ((yi > y) !== (yj > y))
			xs.push(xi + (y - yi) * (xj - xi) / (yj - yi));
	}
	xs.sort((a, b) => a - b);
	const spans: Array<[number, number]> = [];
	for (let k = 0; k + 1 < xs.length; k += 2)
		spans.push([xs[k]!, xs[k + 1]!]);
	return spans;
}

function intersect(a: Array<[number, number]>, b: Array<[number, number]>): Array<[number, number]> {
	const out: Array<[number, number]> = [];
	for (const [a0, a1] of a) {
		for (const [b0, b1] of b) {
			const lo = Math.max(a0, b0);
			const hi = Math.min(a1, b1);
			if (hi > lo)
				out.push([lo, hi]);
		}
	}
	return out.sort((p, q) => p[0] - q[0]);
}

export function outsideObstacles(shape: Point[], box: [number, number, number, number], layers: string[], grow: number, step = 0.5): SrjObstacle[] {
	const [x0, y0, x1, y1] = box;
	const out: SrjObstacle[] = [];
	const rect = (a: number, b: number, lo: number, hi: number) => {
		if (b - a > 1e-6)
			out.push({ type: 'rect', layers, center: { x: (a + b) / 2, y: (lo + hi) / 2 }, width: b - a, height: hi - lo, connectedTo: [] });
	};
	for (let lo = y0; lo < y1 - 1e-9; lo += step) {
		const hi = Math.min(y1, lo + step);
		const ys = [lo - grow, (lo + hi) / 2, hi + grow, ...shape.map(p => p[1]).filter(y => y > lo - grow && y < hi + grow)];
		let free = ys.map(y => spansAt(shape, y)).reduce(intersect);
		free = free.map(([a, b]) => [a + grow, b - grow] as [number, number]).filter(([a, b]) => b > a);
		let at = x0;
		for (const [a, b] of free) {
			rect(at, Math.max(at, Math.min(a, x1)), lo, hi);
			at = Math.max(at, Math.min(b, x1));
		}
		rect(at, x1, lo, hi);
	}
	return mergeColumns(out);
}

function mergeColumns(rects: SrjObstacle[]): SrjObstacle[] {
	const key = (o: SrjObstacle) => `${(o.center.x - o.width / 2).toFixed(4)}:${(o.center.x + o.width / 2).toFixed(4)}`;
	const open = new Map<string, SrjObstacle>();
	const out: SrjObstacle[] = [];
	for (const o of rects) {
		const k = key(o);
		const prev = open.get(k);
		if (prev && Math.abs(prev.center.y + prev.height / 2 - (o.center.y - o.height / 2)) < 1e-6) {
			const bottom = prev.center.y - prev.height / 2;
			const top = o.center.y + o.height / 2;
			prev.center = { x: prev.center.x, y: (bottom + top) / 2 };
			prev.height = top - bottom;
			continue;
		}
		const merged = { ...o, center: { ...o.center } };
		open.set(k, merged);
		out.push(merged);
	}
	return out;
}

export function pointInShape(p: Point, shape: Point[]): boolean {
	return spansAt(shape, p[1]).some(([a, b]) => p[0] >= a && p[0] <= b);
}

function pointSegment(p: Point, a: Point, b: Point): number {
	const dx = b[0] - a[0];
	const dy = b[1] - a[1];
	const len = dx * dx + dy * dy;
	const t = len ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len)) : 0;
	return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}

function cross(a: Point, b: Point, c: Point, d: Point): boolean {
	const o = (p: Point, q: Point, r: Point) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
	return o(a, b, c) * o(a, b, d) < 0 && o(c, d, a) * o(c, d, b) < 0;
}

export function segmentInShape(a: Point, b: Point, shape: Point[], margin: number): boolean {
	if (!pointInShape(a, shape) || !pointInShape(b, shape))
		return false;
	for (let i = 0, j = shape.length - 1; i < shape.length; j = i++) {
		const c = shape[j]!;
		const d = shape[i]!;
		if (cross(a, b, c, d))
			return false;
		if (Math.min(pointSegment(a, c, d), pointSegment(b, c, d), pointSegment(c, a, b), pointSegment(d, a, b)) < margin)
			return false;
	}
	return true;
}
