import type { Piece } from '../src/layout-polish';
import { describe, expect, it } from 'vitest';
import { polish } from '../src/layout-polish';

/** 两脚小件，转 90° 就竖过来 */
function two(ref: string, a: string, b: string, x: number, y: number, more: Partial<Piece> = {}): Piece {
	return {
		ref,
		x,
		y,
		angle: 0,
		gap: 0.5,
		group: ref,
		...more,
		shape: (angle) => {
			const turn = angle % 180 !== 0;
			const flip = angle >= 180 ? -1 : 1;
			const at = (s: number) => (turn ? { x: 0, y: s * flip, w: 0.8, h: 0.6 } : { x: s * flip, y: 0, w: 0.6, h: 0.8 });
			return { extent: turn ? [-0.5, -1, 0.5, 1] : [-1, -0.5, 1, 0.5], pads: [{ ...at(-0.7), net: a }, { ...at(0.7), net: b }] };
		},
	};
}
function box(p: Piece) {
	const e = p.shape(p.angle).extent;
	return [e[0] + p.x, e[1] + p.y, e[2] + p.x, e[3] + p.y] as const;
}
const rules = { open: (b: readonly number[]) => b[0]! >= 0 && b[1]! >= 0 && b[2]! <= 30 && b[3]! <= 30, quiet: [], heavy: [], steps: 8000 };

describe('摆完再磨一遍', () => {
	// 一串该挨着的件，故意东一个西一个
	const spots = [[3, 3], [27, 27], [3, 27], [27, 3], [15, 27], [15, 3], [27, 15], [3, 15]] as const;
	const start = spots.map(([x, y], i) => two(`R${i}`, `N${i}`, `N${i + 1}`, x, y, i === 0 ? { fixed: true } : {}));

	it('线明显变短，不重叠、不出板子，固定的一动不动', () => {
		const { pieces, before, after } = polish(start, rules);
		expect(after.total).toBeLessThan(before.total * 0.4);
		expect([pieces[0]!.x, pieces[0]!.y, pieces[0]!.angle]).toEqual([3, 3, 0]);
		for (const [i, a] of pieces.entries()) {
			expect(rules.open(box(a))).toBe(true);
			for (const b of pieces.slice(i + 1)) {
				const [p, q] = [box(a), box(b)];
				expect(p[0] - 0.5 < q[2] && p[2] + 0.5 > q[0] && p[1] - 0.5 < q[3] && p[3] + 0.5 > q[1], `${a.ref} ${b.ref}`).toBe(false);
			}
		}
	});

	it('同一块板每次磨出来都一样，也不改传进来的', () => {
		expect(polish(start, rules).pieces.map(p => [p.x, p.y, p.angle])).toEqual(polish(start, rules).pieces.map(p => [p.x, p.y, p.angle]));
		expect(start[1]!.x).toBe(27);
	});

	it('信号脚正前方的过道不许挪进去，哪怕线更短', () => {
		const lane = [1, -2, 4, 2] as [number, number, number, number];
		const parts = [two('A', 'X', 'Y', 10, 15, { fixed: true, lanes: () => [lane] }), two('B', 'Y', 'Z', 25, 25), two('C', 'Y', 'W', 25, 5)];
		const inLane = (list: Piece[]) => list.slice(1).filter((p) => {
			const [x1, y1, x2, y2] = box(p);
			return x1 < 14 && x2 > 11 && y1 < 17 && y2 > 13;
		}).map(p => p.ref);
		expect(inLane(polish(parts.map(({ lanes, ...p }) => p), rules).pieces)).not.toEqual([]);
		const { pieces, before, after } = polish(parts, rules);
		expect(inLane(pieces)).toEqual([]);
		expect(after.total).toBeLessThan(before.total);
	});

	it('走大电流的件不进磁传感器旁边', () => {
		const quiet = [{ box: [10, 10, 20, 20] as [number, number, number, number], nets: [] }];
		const { pieces } = polish([two('A', 'VM', 'X', 5, 15, { fixed: true }), two('B', 'X', 'Y', 25, 15, { fixed: true }), two('C', 'VM', 'Y', 15, 27)], { ...rules, quiet, heavy: ['VM'] });
		const [x1, y1, x2, y2] = box(pieces[2]!);
		expect(x1 < 20 && x2 > 10 && y1 < 20 && y2 > 10).toBe(false);
	});
});
