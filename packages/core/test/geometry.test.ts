import { describe, expect, it } from 'vitest';
import { copperOf, gap, padShapes } from '../src';

describe('多边形焊盘', () => {
	const pad = { number: '1', x: 0, y: 0, width: 4, height: 4, layer: 'top' as const, polygon: [[0, 0], [4, 0], [4, 1], [1, 1], [1, 4], [0, 4]] as Array<[number, number]> };

	it('按横条拆成矩形，凹进去的地方不算铜', () => {
		const rects = padShapes(pad);
		expect(rects.length).toBeGreaterThan(1);
		const probe = { kind: 'rect' as const, x: 3, y: 3, w: 0.2, h: 0.2 };
		// 空角里离两条边都有约 1.9mm
		expect(Math.min(...rects.map(r => gap(r, probe).d))).toBeGreaterThan(1.5);
		// 横条上确实有铜
		expect(Math.min(...rects.map(r => gap(r, { ...probe, y: 0.5 }).d))).toBe(0);
	});

	it('量间距按真实轮廓：斜焊盘不按外接矩形和横条算，在里面算重叠', () => {
		const h = Math.SQRT1_2;
		const slanted = { number: '1', net: 'A', x: 0, y: 0, width: 2 * h, height: 2 * h, layer: 'top' as const, polygon: [[h, 0], [0, h], [-h, 0], [0, -h]] as Array<[number, number]> };
		const [copper] = copperOf({ components: [{ ref: 'C1', pads: [slanted] }], tracks: [], vias: [] } as never);
		const track = (x1: number, y1: number, x2: number, y2: number) => ({ kind: 'capsule' as const, x1, y1, x2, y2, r: 0.1 });
		expect(gap(track(1, -1, 1, 1), copper!.shape).d).toBeCloseTo(1 - h - 0.1);
		const d = (0.5 + 0.3) * Math.SQRT2;
		expect(gap(copper!.shape, track(d, 0, 0, d)).d).toBeCloseTo(0.2);
		expect(gap(track(0, 0, 0.01, 0), copper!.shape).d).toBe(0);
		expect(gap(copper!.shape, { kind: 'rect', x: 0, y: 0, w: 9, h: 9 }).d).toBe(0);
		expect(gap(copper!.shape, { kind: 'poly', points: slanted.polygon.map(([x, y]) => [x + 2, y]) }).d).toBeCloseTo(2 - 2 * h);
	});

	it('普通焊盘还是一个矩形', () => {
		expect(padShapes({ ...pad, polygon: undefined })).toEqual([{ kind: 'rect', x: 0, y: 0, w: 4, h: 4 }]);
	});
});
