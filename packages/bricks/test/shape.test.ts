import type { Bitmap, Pt } from '../src';
import { describe, expect, it } from 'vitest';
import { area, bbox, capacity, inset, largestContour, perimeter, pointInPolygon, PRESET_SHAPES, presetShape, rasterize, shapeSvg, slotsAlong, traceImage } from '../src';

const near = (a: number, b: number, tol: number) => expect(Math.abs(a - b)).toBeLessThanOrEqual(tol);

/** 点到多边形边的最近距离 */
function edgeDistance(p: Pt, poly: Pt[]): number {
	return Math.min(...poly.map((a, i) => {
		const b = poly[(i + 1) % poly.length]!;
		const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / ((b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2)));
		return Math.hypot(p[0] - a[0] - t * (b[0] - a[0]), p[1] - a[1] - t * (b[1] - a[1]));
	}));
}

function picture(w: number, h: number, inside: (x: number, y: number) => boolean, color: [number, number, number, number] = [20, 20, 20, 255], background: [number, number, number, number] = [250, 250, 250, 255]): Bitmap {
	const data = new Uint8ClampedArray(w * h * 4);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++)
			data.set(inside(x, y) ? color : background, (y * w + x) * 4);
	}
	return { width: w, height: h, data };
}

describe('preset shapes', () => {
	it('every preset is a closed outline at the requested width, origin at the bottom-left', () => {
		for (const name of PRESET_SHAPES) {
			const poly = presetShape(name, { width: 60 });
			const [x0, y0, x1, y1] = bbox(poly);
			expect(x0, name).toBe(0);
			expect(y0, name).toBe(0);
			near(x1, 60, 0.01);
			expect(y1, name).toBeGreaterThan(10);
			expect(poly.length, name).toBeGreaterThan(5);
			expect(Math.abs(area(poly)), name).toBeGreaterThan(300);
		}
	});

	it('the heart has its notch on top and its tip at the bottom', () => {
		const heart = presetShape('heart', { width: 50 });
		const [, , w, h] = bbox(heart);
		// 顶上中间凹进去，两个瓣比中间高
		const top = (x: number) => Math.max(...heart.filter(p => Math.abs(p[0] - x) < 1.5).map(p => p[1]));
		expect(top(w / 2)).toBeLessThan(top(w * 0.27) - 3);
		// 最低点在中间
		const lowest = heart.reduce((a, b) => (b[1] < a[1] ? b : a));
		near(lowest[0], w / 2, 1);
		expect(h).toBeGreaterThan(40);
	});

	it('a cat head is one outline with two ears above the head', () => {
		const cat = presetShape('cat', { width: 40 });
		const [, , w, h] = bbox(cat);
		const ear = (x: number) => Math.max(...cat.filter(p => Math.abs(p[0] - x) < 2).map(p => p[1]));
		expect(ear(w * 0.12)).toBeGreaterThan(ear(w / 2) + 3);
		expect(h).toBeGreaterThan(30);
	});
});

describe('raster tools', () => {
	it('rasterize then trace gives back the same square', () => {
		const square: Pt[] = [[0, 0], [20, 0], [20, 10], [0, 10]];
		const loop = largestContour(rasterize([square], 0.25))!;
		near(Math.abs(area(loop)), 200, 6);
		expect(area(loop)).toBeGreaterThan(0);
	});

	it('rounds the heart notch so a 1 mm mill can cut it, leaving outer tips sharp', () => {
		const heart = presetShape('heart', { width: 50 });
		const [, , w] = bbox(heart);
		const notch = heart.filter(p => Math.abs(p[0] - w / 2) < 0.3).reduce((a, b) => (b[1] > a[1] ? b : a));
		const mill: Pt = [w / 2, notch[1] + 0.55];
		expect(pointInPolygon(mill, heart)).toBe(false);
		expect(edgeDistance(mill, heart)).toBeGreaterThan(0.45);
		// 星形外凸的尖角保留
		const star = presetShape('star', { width: 40 });
		expect(Math.max(...star.map(p => p[1]))).toBeCloseTo(bbox(star)[3], 5);
		expect(star).toHaveLength(10);
	});

	it('inset keeps a margin from every edge, even inside the heart notch', () => {
		const heart = presetShape('heart', { width: 50 });
		const inner = inset(heart, 3)!;
		expect(inner.every(p => pointInPolygon(p, heart))).toBe(true);
		const distances = inner.map(p => edgeDistance(p, heart));
		expect(Math.min(...distances)).toBeGreaterThan(2.5);
		expect(Math.max(...distances)).toBeLessThan(3.6);
		expect(inset(presetShape('circle', { width: 5 }), 3)).toBeUndefined();
	});
});

describe('slots along a path', () => {
	it('spreads LEDs evenly, starting at the top and going clockwise', () => {
		const circle = presetShape('circle', { width: 40 });
		const path = inset(circle, 3)!;
		const slots = slotsAlong(path, 12);
		expect(slots).toHaveLength(12);
		// 第一颗在正上方
		near(slots[0]!.x, 20, 0.8);
		expect(slots[0]!.y).toBeGreaterThan(35);
		// 顺时针：第二颗在右边
		expect(slots[1]!.x).toBeGreaterThan(slots[0]!.x);
		const gaps = slots.map((s, i) => Math.hypot(s.x - slots[(i + 1) % 12]!.x, s.y - slots[(i + 1) % 12]!.y));
		near(Math.min(...gaps), Math.max(...gaps), 0.5);
		for (const s of slots) {
			const t = (s.inward * Math.PI) / 180;
			const before = Math.hypot(s.x - 20, s.y - 20);
			const after = Math.hypot(s.x + 2 * Math.cos(t) - 20, s.y + 2 * Math.sin(t) - 20);
			expect(after).toBeLessThan(before);
		}
		expect(capacity(path, 5)).toBe(Math.floor(perimeter(path) / 5));
	});
});

describe('traceImage', () => {
	it('outlines a dark disc on white at the requested width', () => {
		const img = picture(200, 120, (x, y) => (x - 100) ** 2 + (y - 60) ** 2 < 50 ** 2);
		const traced = traceImage(img, { width: 30 });
		expect(traced.mode).toBe('dark');
		const [, , w, h] = bbox(traced.outline);
		near(w, 30, 0.01);
		near(h, 30, 1);
	});

	it('uses transparency when the picture has it, and keeps y up', () => {
		// 透明背景上一个“上宽下窄”的梯形
		const img = picture(100, 100, (x, y) => y > 10 && y < 90 && Math.abs(x - 50) < 10 + (90 - y) * 0.4, [200, 50, 50, 255], [0, 0, 0, 0]);
		const traced = traceImage(img, { width: 40 });
		expect(traced.mode).toBe('alpha');
		const [, , w, h] = bbox(traced.outline);
		const widthAt = (y: number) => {
			const xs = traced.outline.filter(p => Math.abs(p[1] - y) < h * 0.08).map(p => p[0]);
			return Math.max(...xs) - Math.min(...xs);
		};
		expect(widthAt(h * 0.9)).toBeGreaterThan(widthAt(h * 0.1) + w * 0.3);
	});

	it('flips a light shape on a dark background and refuses an empty picture', () => {
		const img = picture(120, 120, (x, y) => Math.abs(x - 60) < 30 && Math.abs(y - 60) < 20, [250, 250, 250, 255], [10, 10, 10, 255]);
		const traced = traceImage(img, { width: 60 });
		expect(traced.mode).toBe('light');
		const [, , , h] = bbox(traced.outline);
		near(h, 40, 2);
		expect(() => traceImage(picture(50, 50, () => false), { width: 20 })).toThrow(/No clear shape/);
	});
});

it('shapeSvg draws the outline and numbered LEDs', () => {
	const heart = presetShape('heart', { width: 50 });
	const { svg, width, height } = shapeSvg(heart, { inner: inset(heart, 3), slots: slotsAlong(inset(heart, 3)!, 10) });
	expect(svg.match(/<circle/g)).toHaveLength(10);
	expect(width).toBeGreaterThan(100);
	expect(height).toBeGreaterThan(100);
});
