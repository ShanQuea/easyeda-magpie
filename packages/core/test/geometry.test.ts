import { describe, expect, it } from 'vitest';
import { gap, padShapes } from '../src';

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

	it('普通焊盘还是一个矩形', () => {
		expect(padShapes({ ...pad, polygon: undefined })).toEqual([{ kind: 'rect', x: 0, y: 0, w: 4, h: 4 }]);
	});
});
