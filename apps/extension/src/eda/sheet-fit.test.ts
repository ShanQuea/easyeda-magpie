import type { Rect } from './sheet-fit';
import { describe, expect, it } from 'vitest';
import { dimensions, inside, insideFrame, pinnedFit, planFit, sizeOf } from './sheet-fit';

const A4: Rect = [0, 0, ...dimensions('A4', [0, 0, 2, 1])];

describe('图纸尺寸', () => {
	it('按长边认出是哪一档', () => {
		expect(sizeOf(A4)).toBe('A4');
		const [w, h] = dimensions('A2', A4);
		expect(sizeOf([0, 0, w, h])).toBe('A2');
		expect(w).toBeGreaterThan(h);
	});

	it('内容靠近上框但没有越界，保留现有图框', () => {
		const content: Rect[] = [[10, 400, 250, A4[3] - 5]];
		expect(inside(content, A4)).toBe(false);
		expect(insideFrame(content, A4)).toBe(true);
		expect(planFit(content, A4)).toEqual({ size: 'A4', box: A4 });
	});

	it('挑装得下的最小一档，框的左上角对着内容的左上角', () => {
		// 一块从 A4 框下面伸出去 300
		const blocks: Rect[] = [[100, 400, 500, 780], [100, -300, 600, 350]];
		expect(inside(blocks, A4)).toBe(false);
		const fit = planFit(blocks, A4)!;
		expect(fit.size).toBe('A3');
		expect(inside(blocks, fit.box)).toBe(true);
		expect(fit.box[0]).toBeCloseTo(60);
		expect(fit.box[3]).toBeCloseTo(820);
	});

	it('压到标题栏就再大一档', () => {
		const [w, h] = dimensions('A4', A4);
		const blocks: Rect[] = [[40, h - 140, 140, h - 40], [w - 200, 60, w - 60, 120]];
		expect(planFit(blocks, A4)!.size).toBe('A3');
	});

	it('a2 上只有一角有东西时缩回 A4', () => {
		const a2: Rect = [0, 0, ...dimensions('A2', A4)];
		const blocks: Rect[] = [[50, a2[3] - 600, 700, a2[3] - 50]];
		expect(planFit(blocks, a2)!.size).toBe('A4');
	});

	it('框挪不动时只改大小：往右往上装得下就挑最小一档，左下角外面的装不下', () => {
		expect(pinnedFit([[50, 400, 700, 780]], A4)).toBe('A4');
		expect(pinnedFit([[10, 400, 250, A4[3] - 5]], A4)).toBe('A4');
		expect(pinnedFit([[50, 400, 700, 1000]], A4)).toBe('A3');
		expect(pinnedFit([[160, -715, 901, 1]], A4)).toBeUndefined();
	});
});
