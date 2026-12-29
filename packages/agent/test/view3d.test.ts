import type { Board } from '@jlc-magpie/model';
import { Buffer } from 'node:buffer';
import { decode } from 'fast-png';
import { describe, expect, it } from 'vitest';
import { parseObj, place, shoot } from '../src/view3d';

type Vec = [number, number, number];

function cuboid(lo: Vec, hi: Vec, map: (p: Vec) => Vec, base: number, mtl: string): string {
	const pts: Vec[] = [];
	for (const z of [lo[2], hi[2]]) {
		for (const y of [lo[1], hi[1]]) {
			for (const x of [lo[0], hi[0]])
				pts.push(map([x, y, z]));
		}
	}
	const quads = [[0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]];
	return [
		`usemtl ${mtl}`,
		...pts.map(p => `v ${p.join(' ')}`),
		...quads.map(q => `f ${q.map(i => i + base + 1).join(' ')}`),
	].join('\n');
}

function model(map: (p: Vec) => Vec): string {
	return [
		cuboid([0, 0, -1.6], [30, 20, 0], map, 0, 'board'),
		cuboid([5, 7, 0], [11, 13, 1], map, 8, 'chip'),
		cuboid([22, 3, 0], [31, 9, 3.2], map, 16, 'usb'),
	].join('\n');
}

const pad = (x: number, y: number) => ({ number: '1', x, y, width: 1, height: 1, layer: 'top' as const });
const board = {
	outline: [100, 50, 130, 70],
	copperLayers: ['top', 'bottom'],
	components: [
		{ ref: 'U1', x: 108, y: 60, angle: 0, side: 'top', pads: [pad(106, 60), pad(110, 60)], body: [105, 57, 111, 63] },
		{ ref: 'J1', x: 126, y: 56, angle: 0, side: 'top', pads: [pad(123, 56), pad(125, 56)], body: [122, 53, 131, 59] },
	],
	tracks: [],
	vias: [],
} as unknown as Board;

describe('view_3d 渲染', () => {
	it('z 朝上、单位 mm 的模型直接对上板子', () => {
		const mesh = parseObj(model(p => [p[0] + 100, p[1] + 50, p[2]]));
		expect(mesh.tris.length / 3).toBe(36);
		const placed = place(mesh, board);
		expect(placed.matched).toBe(true);
		expect(placed.thickness).toBeCloseTo(1.6);
		const shot = shoot(mesh, placed, board, 'top', [320, 240]);
		expect(shot.labels).toBe(2);
		expect(shot.svg).toContain('>U1<');
		expect(shot.svg).toContain('data:image/png;base64,iVBOR');
	});

	it('y 朝上、单位 mil、转了 90° 的模型也认得出来', () => {
		const MIL = 1 / 0.0254;
		const mesh = parseObj(model(p => [-p[1] * MIL, p[2] * MIL, -p[0] * MIL]));
		const placed = place(mesh, board);
		expect(placed.matched).toBe(true);
		expect(placed.thickness).toBeCloseTo(1.6, 3);
		let found = false;
		for (let i = 0; i < placed.pos.length / 3; i++) {
			const [x, y, z] = [placed.pos[3 * i]!, placed.pos[3 * i + 1]!, placed.pos[3 * i + 2]!];
			if (Math.abs(x - 105) < 1e-3 && Math.abs(y - 57) < 1e-3 && Math.abs(z - 1) < 1e-3)
				found = true;
		}
		expect(found).toBe(true);
		expect(shoot(mesh, placed, board, 'from-right', [320, 240]).svg).toContain('>J1<');
	});

	it('四层板导出来是三片基材叠着：整叠都算板子，零件站在最上面那片上', () => {
		const at = (p: Vec): Vec => [p[0] + 100, p[1] + 50, p[2]];
		const mesh = parseObj([
			cuboid([0, 0, -0.2], [30, 20, 0], at, 0, 'board'),
			cuboid([0, 0, -1.4], [30, 20, -0.2], at, 8, 'board'),
			cuboid([0, 0, -1.6], [30, 20, -1.4], at, 16, 'board'),
			cuboid([1, 1, 0], [21, 19, 1], at, 24, 'chip'),
			cuboid([22, 3, 0], [31, 9, 3.2], at, 32, 'usb'),
			// 真机导出的薄片会原地重复几十次
			...Array.from({ length: 20 }, (_, i) => cuboid([0, 0, -1.6], [30, 20, -1.4], at, 40 + 8 * i, 'board')),
		].join('\n'));
		const placed = place(mesh, board);
		expect(placed.matched).toBe(true);
		expect(placed.thickness).toBeCloseTo(1.6);
		expect([...placed.board].filter(Boolean).length).toBe(23 * 12 + 4);
		expect(Math.max(...[...placed.pos].filter((_, i) => i % 3 === 2))).toBeCloseTo(3.2);
	});

	it('只看几个件时框外的不画也不标', () => {
		const mesh = parseObj(model(p => [p[0] + 100, p[1] + 50, p[2]]));
		const placed = place(mesh, board);
		const shot = shoot(mesh, placed, board, 'iso', [320, 240], [120, 51, 132, 61]);
		expect(shot.svg).toContain('>J1<');
		expect(shot.svg).not.toContain('>U1<');
	});

	it('局部特写保留穿过选区的板面，即使三角形中心都在选区外', () => {
		const mesh = parseObj(model(p => [p[0] + 100, p[1] + 50, p[2]]));
		const placed = place(mesh, board);
		const w = 160;
		const h = 120;
		for (const view of ['top', 'iso', 'from-right'] as const) {
			const { svg } = shoot(mesh, placed, board, view, [w, h], [111, 61, 116, 65]);
			const encoded = /;base64,([^"]+)"/.exec(svg)?.[1];
			expect(encoded).toBeDefined();
			const { data, channels } = decode(Buffer.from(encoded!, 'base64'));
			let green = 0;
			for (let i = 0; i < data.length; i += channels) {
				if (data[i + 1]! > Math.max(data[i]!, data[i + 2]!) + 10)
					green++;
			}
			expect(green / (w * h), view).toBeGreaterThan(0.25);
		}
	});

	it('板子形状对不上板框就不标位号', () => {
		const mesh = parseObj(model(p => [p[0], p[1] * 2, p[2]]));
		const placed = place(mesh, board);
		expect(placed.matched).toBe(false);
		expect(shoot(mesh, placed, board, 'top', [160, 120]).labels).toBe(0);
	});

	it('mtl 的颜色和顶点色都读', () => {
		const mesh = parseObj('v 0 0 0 255 0 0\nv 1 0 0 255 0 0\nv 0 1 0 255 0 0\nusemtl red\nf 1 2 3', 'newmtl red\nKd 1 0 0');
		expect(mesh.kd.red).toEqual([1, 0, 0]);
		expect(mesh.col?.[0]).toBe(1);
	});
});
