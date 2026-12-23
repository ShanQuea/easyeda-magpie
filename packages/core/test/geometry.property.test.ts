import type { Shape } from '../src';
import type { Rand } from './random';
import { describe, expect, it } from 'vitest';
import { boxGap, gap, padShapes } from '../src';
import { forAll } from './random';

type Rect = Extract<Shape, { kind: 'rect' }>;
type Capsule = Extract<Shape, { kind: 'capsule' }>;
type Poly = Extract<Shape, { kind: 'poly' }>;

function rect(r: Rand): Rect {
	return { kind: 'rect', x: r.snap(-5, 5, 0.05), y: r.snap(-5, 5, 0.05), w: r.snap(0.1, 4, 0.05), h: r.snap(0.1, 4, 0.05) };
}

function capsule(r: Rand): Capsule {
	const x1 = r.snap(-5, 5, 0.05);
	const y1 = r.snap(-5, 5, 0.05);
	const kind = r.int(0, 3);
	const x2 = kind === 0 ? x1 : kind === 1 ? r.snap(-5, 5, 0.05) : kind === 2 ? x1 : r.snap(-5, 5, 0.05);
	const y2 = kind === 0 ? y1 : kind === 1 ? y1 : r.snap(-5, 5, 0.05);
	return { kind: 'capsule', x1, y1, x2, y2, r: r.snap(0.05, 1, 0.05) };
}

/** 凸多边形焊盘：斜着放的 3–8 边形 */
function poly(r: Rand): Poly {
	const [x, y, radius, turn] = [r.snap(-5, 5, 0.05), r.snap(-5, 5, 0.05), r.snap(0.1, 2, 0.05), r.snap(0, 6, 0.1)];
	const n = r.int(3, 8);
	return { kind: 'poly', points: Array.from({ length: n }, (_, i): [number, number] => [x + radius * Math.cos(turn + i * 2 * Math.PI / n), y + radius * Math.sin(turn + i * 2 * Math.PI / n)]) };
}

const shape = (r: Rand): Shape => [rect, capsule, poly][r.int(0, 2)]!(r);

function boxOf(s: Shape): [number, number, number, number] {
	if (s.kind === 'poly') {
		const [xs, ys] = [s.points.map(p => p[0]), s.points.map(p => p[1])];
		return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
	}
	return s.kind === 'capsule'
		? [Math.min(s.x1, s.x2) - s.r, Math.min(s.y1, s.y2) - s.r, Math.max(s.x1, s.x2) + s.r, Math.max(s.y1, s.y2) + s.r]
		: [s.x - s.w / 2, s.y - s.h / 2, s.x + s.w / 2, s.y + s.h / 2];
}

function samples(s: Shape, n = 12): Array<[number, number]> {
	const out: Array<[number, number]> = [];
	if (s.kind === 'rect') {
		for (let i = 0; i <= n; i++) {
			for (let j = 0; j <= n; j++)
				out.push([s.x - s.w / 2 + s.w * i / n, s.y - s.h / 2 + s.h * j / n]);
		}
		return out;
	}
	if (s.kind === 'poly') {
		const mid = [0, 1].map(k => s.points.reduce((sum, p) => sum + p[k]!, 0) / s.points.length) as [number, number];
		s.points.forEach((a, i) => {
			const b = s.points[(i + 1) % s.points.length]!;
			for (let t = 0; t <= n; t++) {
				const e = [a[0] + (b[0] - a[0]) * t / n, a[1] + (b[1] - a[1]) * t / n] as const;
				for (const k of [0, 0.5, 1])
					out.push([mid[0] + (e[0] - mid[0]) * k, mid[1] + (e[1] - mid[1]) * k]);
			}
		});
		return out;
	}
	for (let i = 0; i <= n; i++) {
		const cx = s.x1 + (s.x2 - s.x1) * i / n;
		const cy = s.y1 + (s.y2 - s.y1) * i / n;
		for (let k = 0; k < 16; k++)
			out.push([cx + s.r * Math.cos(k * Math.PI / 8), cy + s.r * Math.sin(k * Math.PI / 8)]);
	}
	return out;
}

function move(s: Shape, dx: number, dy: number): Shape {
	if (s.kind === 'poly')
		return { ...s, points: s.points.map(([x, y]): [number, number] => [x + dx, y + dy]) };
	return s.kind === 'rect'
		? { ...s, x: s.x + dx, y: s.y + dy }
		: { ...s, x1: s.x1 + dx, y1: s.y1 + dy, x2: s.x2 + dx, y2: s.y2 + dy };
}

describe('性质：铜皮间距', () => {
	it('gap 对称、不为负、平移不变', () => {
		forAll(r => ({ a: shape(r), b: shape(r), dx: r.snap(-20, 20, 0.5), dy: r.snap(-20, 20, 0.5) }), ({ a, b, dx, dy }) => {
			const ab = gap(a, b).d;
			expect(ab).toBeGreaterThanOrEqual(0);
			expect(gap(b, a).d).toBeCloseTo(ab, 9);
			expect(gap(move(a, dx, dy), move(b, dx, dy)).d).toBeCloseTo(ab, 6);
		}, { cases: 400, seed: 11 });
	});

	it('外框距离是 gap 的下界：check.ts 和布线器靠 boxGap > 间距 跳过远处的铜', () => {
		forAll(r => ({ a: shape(r), b: shape(r) }), ({ a, b }) => {
			expect(boxGap(boxOf(a), boxOf(b))).toBeLessThanOrEqual(gap(a, b).d + 1e-9);
		}, { cases: 400, seed: 12 });
	});

	it('gap 不比两块铜上任意两点的距离大（不会把贴着的铜报成离得远）', () => {
		forAll(r => ({ a: shape(r), b: shape(r) }), ({ a, b }) => {
			const sa = samples(a);
			const sb = samples(b);
			let best = Infinity;
			for (const [x, y] of sa) {
				for (const [u, v] of sb)
					best = Math.min(best, Math.hypot(x - u, y - v));
			}
			expect(gap(a, b).d).toBeLessThanOrEqual(best + 1e-6);
		}, { cases: 120, seed: 13 });
	});

	it('胶囊端点或中线穿进矩形就是 0', () => {
		forAll((r) => {
			const b = rect(r);
			// 中线一定经过矩形中心
			const ang = r.float(0, Math.PI);
			const len = r.snap(0, 12, 0.1);
			const t = r.float(0, 1);
			return { b, c: { kind: 'capsule', x1: b.x - Math.cos(ang) * len * t, y1: b.y - Math.sin(ang) * len * t, x2: b.x + Math.cos(ang) * len * (1 - t), y2: b.y + Math.sin(ang) * len * (1 - t), r: 0.1 } as Capsule };
		}, ({ b, c }) => {
			expect(gap(c, b).d).toBe(0);
		}, { cases: 300, seed: 14 });
	});
});

function polygon(r: Rand, size: number): Array<[number, number]> {
	const n = 3 + r.int(0, Math.min(9, size));
	const cx = r.snap(-3, 3, 0.1);
	const cy = r.snap(-3, 3, 0.1);
	const angles = Array.from({ length: n }, () => r.float(0, 2 * Math.PI)).sort((a, b) => a - b);
	return angles.map(a => [cx + Math.cos(a) * r.snap(0.3, 3, 0.05), cy + Math.sin(a) * r.snap(0.3, 3, 0.05)] as [number, number]);
}

function insidePoly(poly: Array<[number, number]>, x: number, y: number): boolean {
	let odd = false;
	for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
		const [ax, ay] = poly[i]!;
		const [bx, by] = poly[j]!;
		if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax)
			odd = !odd;
	}
	return odd;
}

describe('性质：多边形焊盘切条', () => {
	const pad = (polygon: Array<[number, number]>) => ({ number: '1', x: 0, y: 0, width: 1, height: 1, layer: 'top' as const, polygon });

	it('切出来的条都在多边形外框里，条与条在 y 上不重叠、首尾相接铺满外框高度', () => {
		forAll((r, size) => polygon(r, size), (poly) => {
			const strips = padShapes(pad(poly));
			const xs = poly.map(p => p[0]);
			const ys = poly.map(p => p[1]);
			const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
			for (const s of strips) {
				expect(s.x - s.w / 2).toBeGreaterThanOrEqual(x0 - 1e-9);
				expect(s.x + s.w / 2).toBeLessThanOrEqual(x1 + 1e-9);
				expect(s.y - s.h / 2).toBeGreaterThanOrEqual(y0 - 1e-9);
				expect(s.y + s.h / 2).toBeLessThanOrEqual(y1 + 1e-9);
				expect(s.w).toBeGreaterThanOrEqual(0);
				expect(s.h).toBeGreaterThan(0);
			}
			const rows = [...new Set(strips.map(s => `${(s.y - s.h / 2).toFixed(9)}:${(s.y + s.h / 2).toFixed(9)}`))].map(k => k.split(':').map(Number) as [number, number]).sort((a, b) => a[0] - b[0]);
			expect(rows[0]![0]).toBeCloseTo(y0, 9);
			expect(rows.at(-1)![1]).toBeCloseTo(y1, 9);
		}, { cases: 200, seed: 21 });
	});

	it('多边形里的点都被某条盖住（只会比实际大，不会漏铜）', () => {
		forAll((r, size) => ({ poly: polygon(r, size), probes: Array.from({ length: 60 }, () => [r.float(-6, 6), r.float(-6, 6)] as [number, number]) }), ({ poly, probes }) => {
			const strips = padShapes(pad(poly));
			for (const [x, y] of probes) {
				if (!insidePoly(poly, x, y))
					continue;
				const covered = strips.some(s => Math.abs(x - s.x) <= s.w / 2 + 1e-9 && Math.abs(y - s.y) <= s.h / 2 + 1e-9);
				expect(covered, `(${x}, ${y})`).toBe(true);
			}
		}, { cases: 200, seed: 22, show: v => v.poly });
	});

	it('顶点附近的点都被盖住（反例：尖角夹在采样线之间时漏掉）', () => {
		forAll((r, size) => ({ poly: polygon(r, size) }), ({ poly }) => {
			const strips = padShapes(pad(poly));
			for (const [x, y] of poly) {
				const xs = poly.map(p => p[0]);
				const ys = poly.map(p => p[1]);
				const [kx, ky] = [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
				const [px, py] = [x + (kx - x) * 0.01, y + (ky - y) * 0.01];
				if (!insidePoly(poly, px, py))
					continue;
				const covered = strips.some(s => Math.abs(px - s.x) <= s.w / 2 + 1e-9 && Math.abs(py - s.y) <= s.h / 2 + 1e-9);
				expect(covered, `(${px}, ${py})`).toBe(true);
			}
		}, { cases: 200, seed: 23, show: v => v.poly });
	});

	it('最小反例：细尖角 (4, 0.0625) 在多边形里却不在任何条里', () => {
		const poly: Array<[number, number]> = [[0, 0], [1, 0], [1, 0.05], [5, 0.0625], [1, 0.075], [1, 1], [0, 1]];
		const strips = padShapes(pad(poly));
		expect(insidePoly(poly, 4, 0.0625)).toBe(true);
		expect(strips.some(s => Math.abs(4 - s.x) <= s.w / 2 && Math.abs(0.0625 - s.y) <= s.h / 2)).toBe(true);
	});
});
