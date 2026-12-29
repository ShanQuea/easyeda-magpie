import { Buffer } from 'node:buffer';
import { encode as encodePng } from 'fast-png';
import { encode as encodeJpeg } from 'jpeg-js';
import { describe, expect, it } from 'vitest';
import { tools, WithImages, Workspace } from '../src';
import { sweepSameWords } from '../src/brick-build';
import { decodePicture } from '../src/shape-tools';
import { FakeHost } from './fake-host';

const tool = (name: string) => tools.find(t => t.name === name)!;
const MIL = 0.0254;

function base64(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString('base64');
}

/** 白底上一个黑色实心圆的 PNG */
function discPng(w = 120, h = 80): string {
	const data = new Uint8Array(w * h * 4);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const inside = (x - w / 2) ** 2 + (y - h / 2) ** 2 < (h * 0.4) ** 2;
			data.set(inside ? [0, 0, 0, 255] : [255, 255, 255, 255], (y * w + x) * 4);
		}
	}
	return base64(encodePng({ width: w, height: h, data, channels: 4, depth: 8 }));
}

function pcbSource(outline: Array<[number, number]>, refs: string[]): string {
	const row = (outer: object, data: object) => `${JSON.stringify(outer)}||${JSON.stringify(data)}|`;
	const path = [outline[0]![0], outline[0]![1], 'L', ...outline.slice(1).flat(), outline[0]![0], outline[0]![1]];
	return [
		row({ type: 'DOCHEAD', ticket: 1 }, { docType: 'FOOTPRINT', uuid: 'fp' }),
		row({ type: 'PAD', id: 'e1', ticket: 1 }, { num: '1', layerId: 1, centerX: -20, centerY: 0, defaultPad: { width: 20, height: 20 } }),
		row({ type: 'PAD', id: 'e2', ticket: 1 }, { num: '2', layerId: 1, centerX: 20, centerY: 0, defaultPad: { width: 20, height: 20 } }),
		row({ type: 'DOCHEAD', ticket: 1 }, { docType: 'PCB' }),
		row({ type: 'LAYER', id: '["LAYER",1]', ticket: 1 }, { layerId: 1, use: true }),
		row({ type: 'LAYER', id: '["LAYER",2]', ticket: 1 }, { layerId: 2, use: true }),
		...refs.flatMap((ref, i) => [
			row({ type: 'COMPONENT', id: `p${i}`, ticket: 1 }, { layerId: 1, x: 0, y: 0, angle: 0 }),
			row({ type: 'ATTR', id: `p${i}d`, ticket: 1 }, { parentId: `p${i}`, key: 'Designator', value: ref }),
			row({ type: 'ATTR', id: `p${i}f`, ticket: 1 }, { parentId: `p${i}`, key: 'Footprint', value: 'fp' }),
		]),
		row({ type: 'POLY', id: 'o1', ticket: 1 }, { layerId: 11, width: 10, path }),
	].join('\n');
}

function shapedHost(refs: string[]) {
	const host = new FakeHost([]);
	let polygon: Array<[number, number]> = [];
	host.drawOutline = async (width, height, relative) => {
		host.outlines.push([width, height]);
		polygon = (relative ?? []).map(([x, y]) => [x - width / 2, y - height / 2]);
		return { box: [-width / 2, -height / 2, width / 2, height / 2] };
	};
	host.readProject = async () => ({ text: pcbSource(polygon.length ? polygon : [[-2000, -2000], [2000, -2000], [2000, 2000], [-2000, 2000]], refs) });
	return host;
}

describe('造型板工具', () => {
	it('preview_shape 报尺寸、灯间距、主控放不放得下，能看图的模型给预览图', async () => {
		const host = new FakeHost([]);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const big = await tool('preview_shape').run(ctx, { shape: 'heart', width: 60, leds: 16 }) as any;
		expect(big.shape).toBe('心形');
		expect(big.size).toMatch(/^60 × 5\d\.\d+ mm$/);
		expect(big.ledSpacingMm).toBeGreaterThan(8);
		expect(big.mcuModuleFitsAt).toHaveLength(2);
		expect(big.warnings).toBeUndefined();

		const small = await tool('preview_shape').run(ctx, { shape: 'star', width: 25, leds: 30 }) as any;
		expect(small.warnings.join(' ')).toMatch(/ESP32-C3/);
		expect(small.warnings.join(' ')).toMatch(/apart/);
		expect(host.confirmed).toEqual([]);

		let svg = '';
		host.rasterize = async (s) => {
			svg = s;
			return 'PNG';
		};
		const pictured = await tool('preview_shape').run(ctx, { shape: 'cat', width: 50, leds: 10 });
		expect(pictured).toBeInstanceOf(WithImages);
		expect((pictured as WithImages).images[0]!.data).toBe('PNG');
		expect(svg.match(/<circle/g)).toHaveLength(10);
	});

	it('图片描边：读用户的 PNG 当板框，宽度按要求缩放', async () => {
		const host = new FakeHost([]);
		const asked: Array<string | undefined> = [];
		host.readImage = async (path) => {
			asked.push(path);
			return { name: 'disc.png', mediaType: 'image/png', data: discPng() };
		};
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const result = await tool('preview_shape').run(ctx, { shape: 'image', width: 40 }) as any;
		expect(result.shape).toBe('图片 disc.png 的轮廓');
		expect(result.size).toMatch(/^40 × (39|40)\.\d+ mm$/);
		// 第二次换尺寸不再弹窗，用上次的图
		await tool('preview_shape').run(ctx, { shape: 'image', width: 30 });
		expect(asked).toEqual([undefined]);
	});

	it('set_shape_outline 画上次预览的形状，place_along_outline 沿边一圈排灯、电容往里放', async () => {
		const refs = ['D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6'];
		const host = shapedHost(refs);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		const square = await tool('place_along_outline').run(ctx, { refs: ['D1', 'D2'], check: true }) as any;
		expect(square.ok).toBe(true);
		const [sx, sy] = square.positions[0].match(/^D1 \(([\d.]+), ([\d.]+)\) 0°/).slice(1).map(Number);
		expect(Math.abs(sx - 50.8)).toBeLessThan(0.6);
		expect(Math.abs(sy - 98.6)).toBeLessThan(0.3);
		await expect(tool('place_along_outline').run(ctx, { refs: ['X9'] })).rejects.toThrow(/Not on the PCB: X9/);

		await tool('preview_shape').run(ctx, { shape: 'circle', width: 40 });
		const drawn = await tool('set_shape_outline').run(ctx, {}) as any;
		expect(drawn.applied).toBe(true);
		expect(host.confirmed[0]![0]).toMatch(/^画圆形板框（40×40mm/);
		expect(host.outlines[0]![0]).toBeCloseTo(40 / MIL, 0);

		const units = refs.slice(0, 6).map((d, i) => [d, refs[i + 6]!]);
		const check = await tool('place_along_outline').run(ctx, { units, check: true }) as any;
		expect(check.ok).toBe(true);
		expect(check.spacingMm).toBeGreaterThan(17);
		expect(Object.keys(host.placed)).toEqual([]);

		const done = await tool('place_along_outline').run(ctx, { units }) as any;
		expect(done.applied).toBe(true);
		const at = (ref: string) => [host.placed[ref]!.x * MIL, host.placed[ref]!.y * MIL] as const;
		const [x1, y1] = at('D1');
		expect(Math.abs(x1)).toBeLessThan(0.8);
		expect(y1).toBeGreaterThan(16.3);
		expect(y1).toBeLessThan(17.3);
		expect(Math.hypot(...at('C1'))).toBeCloseTo(Math.hypot(x1, y1) - (0.508 + 0.4), 1);
		// 顺时针：第二颗在右边
		expect(at('D2')[0]).toBeGreaterThan(5);
		expect([0, 360, 359, 1]).toContain(Math.round(host.placed.D1!.rotation));
		expect(host.confirmed.at(-1)!.length).toBe(12);

		const corner = await tool('place_parts').run(ctx, { parts: [{ ref: 'D1', x: 1.5, y: 1.5 }], check: true }) as any;
		expect(corner.offBoard).toEqual(['D1']);
		let svg = '';
		host.rasterize = async (s) => {
			svg = s;
			return 'PNG';
		};
		await tool('get_layout').run(ctx, {});
		expect(svg).toMatch(/<path d="M[^"]+Z" fill="#12361c"/);
	});

	it('place_along_outline 拒绝放到形状外面', async () => {
		const host = shapedHost(['D1', 'C1']);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('preview_shape').run(ctx, { shape: 'heart', width: 30 });
		await tool('set_shape_outline').run(ctx, {});
		const result = await tool('place_along_outline').run(ctx, { units: [['D1', 'C1']], margin: 1, gap: 40 }) as any;
		expect(result.applied).toBe(false);
		expect(result.outside).toEqual(['C1']);
	});

	it('add_silkscreen_image 按图片比例印到顶层丝印，超出板子先拒', async () => {
		const host = shapedHost([]);
		const placed: any[] = [];
		host.readImage = async () => ({ name: 'disc.png', mediaType: 'image/png', data: discPng(120, 80) });
		host.placeImage = async (image, at) => {
			placed.push(at);
			return { placed: true };
		};
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('preview_shape').run(ctx, { shape: 'circle', width: 40 });
		await tool('set_shape_outline').run(ctx, {});
		const tooBig = await tool('add_silkscreen_image').run(ctx, { x: 20, y: 20, width: 38 }) as any;
		expect(tooBig.applied).toBe(false);
		const ok = await tool('add_silkscreen_image').run(ctx, { x: 20, y: 20, width: 15 }) as any;
		expect(ok.applied).toBe(true);
		expect(ok.size).toBe('15 × 10 mm');
		expect(placed[0].layer).toBe(3);
		expect(placed[0].x * MIL).toBeCloseTo(-7.5, 1);
		expect(placed[0].y * MIL).toBeCloseTo(5, 1);
		expect(placed[0].width * MIL).toBeCloseTo(15, 1);
		expect(host.confirmed.at(-1)![0]).toMatch(/正面丝印/);
	});

	it('上回会话印的同一句话擦掉，用户自己的图案和背面的不碰', async () => {
		const host = shapedHost([]);
		const at = { x: 0, y: 0 };
		host.listImages = async () => [
			{ id: 'old-big', layer: 3, ...at, width: 800, height: 200 },
			{ id: 'old-small', layer: 3, ...at, width: 300, height: 75.1 },
			{ id: 'logo', layer: 3, ...at, width: 300, height: 300 },
			{ id: 'back', layer: 4, ...at, width: 800, height: 200 },
			{ id: 'new', layer: 3, ...at, width: 600, height: 150 },
		];
		const gone: string[] = [];
		host.deleteImages = async (ids) => {
			gone.push(...ids);
			return { deleted: ids.length };
		};
		const workspace = new Workspace(host);
		await sweepSameWords(workspace);
		expect(gone).toEqual([]);
		workspace.prints = ['new'];
		await sweepSameWords(workspace);
		expect(gone).toEqual(['old-big', 'old-small']);
	});

	it('decodePicture 认 JPEG 和带调色板的 PNG', () => {
		const w = 16;
		const h = 8;
		const rgba = new Uint8Array(w * h * 4).fill(255);
		rgba.set([0, 0, 0, 255], 0);
		const jpeg = decodePicture({ mediaType: 'image/jpeg', data: base64(encodeJpeg({ width: w, height: h, data: rgba }, 95).data) });
		expect([jpeg.width, jpeg.height]).toEqual([w, h]);
		expect(jpeg.data[4 * 8]).toBeGreaterThan(200);
		const indexed = encodePng({ width: 4, height: 1, data: new Uint8Array([0, 1, 1, 0]), channels: 1, depth: 8, palette: [[255, 0, 0], [0, 0, 255]] });
		const png = decodePicture({ mediaType: 'image/png', data: base64(indexed) });
		expect(Array.from(png.data.slice(0, 8))).toEqual([255, 0, 0, 255, 0, 0, 255, 255]);
		expect(() => decodePicture({ mediaType: 'image/gif', data: '' })).toThrow(/PNG and JPEG/);
	});
});
