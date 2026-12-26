import type { Bitmap, PresetShape, Pt } from '@jlc-magpie/bricks';
import type { Board } from '@jlc-magpie/model';
import type { PlaceRequest } from './board-view';
import type { Tool, ToolContext } from './tools';
import type { Workspace } from './workspace';
import { area, bbox, capacity, fitRect, inset, largestInnerCircle, perimeter, pointInPolygon, PRESET_SHAPES, presetShape, shapeSvg, slotsAlong, traceImage } from '@jlc-magpie/bricks';
import { bodyOf, withMoves } from '@jlc-magpie/core';
import { convertIndexedToRgb, decode as decodePng } from 'fast-png';
import { decode as decodeJpeg } from 'jpeg-js';
import { shapedOutline } from './board-view';
import { applyPlacement } from './layout-tools';
import { WithImages } from './llm';
import { draw, requireMethod } from './tools';

interface Picture { name: string; mediaType: string; data: string }

interface ShapeState {
	label: string;
	/** mm，左下角为原点 */
	outline: Pt[];
	/** 画到板上了 */
	drawn?: boolean;
	/** 最近读过的图片，丝印接着用，不再弹窗 */
	picture?: Picture;
}

const shapes = new WeakMap<Workspace, ShapeState>();

export function currentShape(workspace: Workspace): Pt[] | undefined {
	const outline = shapes.get(workspace)?.outline;
	return outline?.length ? outline : undefined;
}

const mil = (v: number) => Math.round(v / 0.0254 * 100) / 100;
const mm = (v: number) => Number(v.toFixed(2));

const NAMES: Record<PresetShape, { zh: string; en: string }> = {
	'heart': { zh: '心形', en: 'heart' },
	'circle': { zh: '圆形', en: 'circle' },
	'ellipse': { zh: '椭圆', en: 'ellipse' },
	'star': { zh: '星形', en: 'star' },
	'polygon': { zh: '正多边形', en: 'polygon' },
	'rounded-rect': { zh: '圆角矩形', en: 'rounded rectangle' },
	'cloud': { zh: '云朵', en: 'cloud' },
	'cat': { zh: '猫头', en: 'cat head' },
	'drop': { zh: '水滴', en: 'drop' },
};

function bytesOf(data: string): Uint8Array {
	const bin = atob(data);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++)
		out[i] = bin.charCodeAt(i);
	return out;
}

/** PNG / JPEG 解成 RGBA */
export function decodePicture(picture: { mediaType: string; data: string }): Bitmap {
	const bytes = bytesOf(picture.data);
	if (picture.mediaType === 'image/jpeg') {
		const jpeg = decodeJpeg(bytes, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 50, maxMemoryUsageInMB: 512 });
		return { width: jpeg.width, height: jpeg.height, data: jpeg.data };
	}
	if (picture.mediaType !== 'image/png')
		throw new Error(`Only PNG and JPEG pictures are supported (got ${picture.mediaType})`);
	const png = decodePng(bytes);
	const { width, height } = png;
	let data: ArrayLike<number> = png.data;
	let channels = png.channels;
	let depth: number = png.depth;
	if (png.palette) {
		data = convertIndexedToRgb(png);
		channels = png.palette[0]!.length;
		depth = 8;
	}
	else if (depth < 8) {
		const rowBytes = Math.ceil(width * channels * depth / 8);
		const unpacked = new Uint8Array(width * height * channels);
		const max = (1 << depth) - 1;
		for (let y = 0; y < height; y++) {
			for (let i = 0; i < width * channels; i++) {
				const bit = i * depth;
				const byte = png.data[y * rowBytes + (bit >> 3)]!;
				unpacked[y * width * channels + i] = Math.round(((byte >> (8 - depth - (bit & 7))) & max) * 255 / max);
			}
		}
		data = unpacked;
		depth = 8;
	}
	const scale = depth === 16 ? 1 / 257 : 1;
	const rgba = new Uint8ClampedArray(width * height * 4);
	for (let i = 0; i < width * height; i++) {
		const at = (c: number) => data[i * channels + c]! * scale;
		const [r, g, b, a] = channels === 1
			? [at(0), at(0), at(0), 255]
			: channels === 2
				? [at(0), at(0), at(0), at(1)]
				: channels === 3
					? [at(0), at(1), at(2), 255]
					: [at(0), at(1), at(2), at(3)];
		rgba.set([r, g, b, a], i * 4);
	}
	return { width, height, data: rgba };
}

async function readPicture(ctx: ToolContext, path: unknown, reuse = true): Promise<Picture> {
	const state = shapes.get(ctx.workspace);
	if (typeof path !== 'string' && reuse && state?.picture)
		return state.picture;
	requireMethod(ctx, 'readImage');
	if (!ctx.workspace.host.readImage)
		throw new Error('This host cannot read pictures');
	const picture = await ctx.workspace.host.readImage(typeof path === 'string' && path ? path : undefined);
	if (!picture)
		throw new Error(ctx.locale === 'zh' ? '没有选图片' : 'No picture was chosen');
	return picture;
}

const shapeInput = {
	shape: { type: 'string', enum: [...PRESET_SHAPES, 'image'], description: 'A ready shape, or image to trace the outline of a picture (one dark shape on a light or transparent background works best)' },
	width: { type: 'number', description: 'Board width in mm' },
	height: { type: 'number', description: 'Board height in mm; default keeps the shape\'s own proportions' },
	points: { type: 'number', description: 'Star points (default 5) or polygon sides (default 6)' },
	cornerRadius: { type: 'number', description: 'rounded-rect corner radius in mm' },
	image: { type: 'string', description: 'shape image: picture file path (PNG/JPEG). Omit to let the user pick a file (in EasyEDA) or reuse the last picture' },
	threshold: { type: 'number', description: 'shape image: brightness 0-255 separating shape from background; default automatic' },
	invert: { type: 'boolean', description: 'shape image: the shape is the light part' },
	detail: { type: 'number', description: 'shape image: 0 (smooth, few corners) to 1 (keeps small bumps); default 0.5' },
};

async function buildShape(ctx: ToolContext, input: Record<string, unknown>): Promise<ShapeState> {
	const width = Number(input.width);
	if (!(width > 0))
		throw new Error('width must be a positive number of mm');
	const height = input.height === undefined ? undefined : Number(input.height);
	if (height !== undefined && !(height > 0))
		throw new Error('height must be a positive number of mm');
	if (width > 300 || (height ?? 0) > 300)
		throw new Error('A shaped board over 300 mm is not something to start with; keep it under 300 mm');
	const zh = ctx.locale === 'zh';
	if (input.shape === 'image') {
		const picture = await readPicture(ctx, input.image);
		const traced = traceImage(decodePicture(picture), {
			width,
			...height && { height },
			...input.threshold !== undefined && { threshold: Number(input.threshold) },
			...input.invert !== undefined && { invert: !!input.invert },
			...input.detail !== undefined && { detail: Number(input.detail) },
		});
		return { label: zh ? `图片 ${picture.name} 的轮廓` : `the outline of ${picture.name}`, outline: traced.outline, picture };
	}
	const name = input.shape as PresetShape;
	if (!PRESET_SHAPES.includes(name))
		throw new Error(`shape must be one of ${[...PRESET_SHAPES, 'image'].join(', ')}`);
	const outline = presetShape(name, {
		width,
		...height && { height },
		...input.points !== undefined && { points: Number(input.points) },
		...input.cornerRadius !== undefined && { cornerRadius: Number(input.cornerRadius) },
	});
	const previous = shapes.get(ctx.workspace);
	return { label: NAMES[name][zh ? 'zh' : 'en'], outline, ...previous?.picture && { picture: previous.picture } };
}

function describeShape(state: ShapeState, leds: number | undefined, margin: number) {
	const [, , w, h] = bbox(state.outline);
	const path = inset(state.outline, margin);
	const center = largestInnerCircle(state.outline);
	const module = fitRect(state.outline, 14, 17.5);
	const warnings: string[] = [];
	if (!path)
		warnings.push(`The shape is too thin for parts ${margin} mm from the edge; make it bigger or use a smaller margin`);
	const spacing = path && leds ? perimeter(path) / leds : undefined;
	if (spacing !== undefined && spacing < 4)
		warnings.push(`${leds} LEDs are only ${mm(spacing)} mm apart; 2020 LEDs with their capacitors need about 4 mm or more`);
	if (!module)
		warnings.push('An ESP32-C3 module (about 14 × 17.5 mm with clearance) does not fit inside; make the board bigger or put the MCU on another board');
	return {
		shape: state.label,
		size: `${mm(w)} × ${mm(h)} mm`,
		areaMm2: mm(Math.abs(area(state.outline))),
		vertices: state.outline.length,
		ledPath: path ? { marginMm: margin, lengthMm: mm(perimeter(path)), maxLedsAt5mm: capacity(path, 5) } : undefined,
		...spacing !== undefined && { ledSpacingMm: mm(spacing) },
		roomyCenter: { at: [center.x, center.y], diameterMm: center.diameter },
		...module && { mcuModuleFitsAt: module },
		...warnings.length && { warnings },
	};
}

async function picture(ctx: ToolContext, state: ShapeState, leds: number | undefined, margin: number, result: Record<string, unknown>) {
	const rasterize = ctx.workspace.host.rasterize;
	const path = inset(state.outline, margin);
	if (!rasterize || ctx.vision === false)
		return result;
	const { svg, width, height } = shapeSvg(state.outline, { ...path && { inner: path }, ...path && leds && { slots: slotsAlong(path, leds) } });
	return new WithImages({ ...result, picture: 'attached below: green board, dashed blue line where the LEDs go, pink dots are LEDs (the yellow one marked 1 is the first in the chain)' }, [{ mediaType: 'image/png', data: await rasterize(svg, width, height) }]);
}

export async function previewShape(ctx: ToolContext, input: Record<string, unknown>, leds: number | undefined, margin: number, extra: Record<string, unknown> = {}) {
	const state = await buildShape(ctx, input);
	shapes.set(ctx.workspace, state);
	return picture(ctx, state, leds, margin, { ...describeShape(state, leds, margin), ...extra });
}

async function pictureOfText(ctx: ToolContext, text: string): Promise<Picture> {
	const rasterize = ctx.workspace.host.rasterize;
	if (!rasterize)
		throw new Error('This host cannot draw text as a picture; give an image file instead');
	const escaped = text.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
	// 汉字一个字宽，字母、数字约 0.62
	const units = [...text].reduce((n, c) => n + (c.codePointAt(0)! > 0x2E80 ? 1 : 0.62), 0);
	const height = 260;
	const width = Math.ceil(units * 200 + 40);
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width * 3}" height="${height * 3}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#fff"/><text x="50%" y="195" text-anchor="middle" font-family="Microsoft YaHei, PingFang SC, Noto Sans CJK SC, SimHei, Arial, sans-serif" font-weight="700" font-size="190" fill="#000">${escaped}</text></svg>`;
	return { name: text, mediaType: 'image/png', data: await rasterize(svg, width * 3, height * 3) };
}

function numberOr(value: unknown, fallback: number): number {
	const n = Number(value);
	return value === undefined || !Number.isFinite(n) ? fallback : n;
}

export function boardShape(ctx: ToolContext, board: Board): Pt[] {
	const o = board.outline!;
	const shaped = shapedOutline(board);
	if (shaped)
		return shaped.map(([x, y]) => [x - o[0], y - o[1]]);
	const state = shapes.get(ctx.workspace);
	const [w, h] = [o[2] - o[0], o[3] - o[1]];
	if (state?.outline.length) {
		const [, , sw, sh] = bbox(state.outline);
		if (Math.abs(sw - w) < 0.5 && Math.abs(sh - h) < 0.5)
			return state.outline;
	}
	return [[0, 0], [w, 0], [w, h], [0, h]];
}

export const shapeTools: Tool[] = [
	{
		name: 'preview_shape',
		group: 'shape',
		description: `Design a shaped board (a heart, star, cloud, cat head, or the outline traced from the user's picture) and show a preview picture before anything is drawn. Shows where a ring of LEDs would go, how far apart they would be, and whether an ESP32-C3 module fits inside. Try sizes and shapes freely; set_shape_outline then draws the last previewed shape. Ready shapes: ${PRESET_SHAPES.join(', ')}. Inner corners are rounded so the board house can mill them.`,
		input: {
			type: 'object',
			properties: {
				...shapeInput,
				leds: { type: 'number', description: 'How many LEDs to show along the edge' },
				margin: { type: 'number', description: 'LED centre distance from the edge in mm; default 3' },
			},
			required: ['shape', 'width'],
		},
		async run(ctx, input) {
			const leds = input.leds === undefined ? undefined : Math.max(1, Math.round(Number(input.leds)));
			return previewShape(ctx, input, leds, numberOr(input.margin, 3), { next: 'If the user likes it, draw it with set_shape_outline.' });
		},
	},
	{
		name: 'set_shape_outline',
		group: 'shape',
		description: 'Draw the shaped board outline on the PCB, replacing the old outline: the shape last shown by preview_shape, or a new one from the same inputs. The outline is centred on the parts already on the PCB. Then run update_pcb (if not done) and place_along_outline for LED rings. The user is asked to confirm.',
		input: { type: 'object', properties: shapeInput },
		write: true,
		async run(ctx, input) {
			const state = input.shape !== undefined ? await buildShape(ctx, input) : shapes.get(ctx.workspace);
			if (!state)
				throw new Error('No shape yet: call preview_shape first, or pass shape and width');
			const [, , w, h] = bbox(state.outline);
			const zh = ctx.locale === 'zh';
			const line = zh ? `画${state.label}板框（${mm(w)}×${mm(h)}mm，${state.outline.length} 个顶点，替换原有板框）` : `Draw ${state.label} as the board outline (${mm(w)}×${mm(h)}mm, ${state.outline.length} vertices, replacing the old one)`;
			const result = await draw(ctx, 'drawOutline', [line], async () => {
				await ctx.workspace.host.drawOutline!(mil(w), mil(h), state.outline.map(([x, y]) => [mil(x), mil(y)]));
			});
			if (!result.applied)
				return result;
			shapes.set(ctx.workspace, { ...state, drawn: true });
			return { ...result, size: `${mm(w)} × ${mm(h)} mm`, next: 'Parts may now stick out of the new shape: place LEDs with place_along_outline and the rest with place_parts (positions in mm from the bottom-left of the outline; check they are inside the shape with get_layout).' };
		},
	},
	{
		name: 'place_along_outline',
		group: 'shape',
		description: 'Put parts in an even ring following the shaped outline, in chain order (clockwise from the top by default), each turned to follow the curve. Give units from draw_bricks for an LED chain ([[LED, its capacitor], ...]): the first ref of each unit goes on the ring, the others are set further inside next to it. Follows the real outline on the PCB (a shaped board, or a ring inside a rectangular one). check: true moves nothing and only reports. The user is asked to confirm.',
		input: {
			type: 'object',
			properties: {
				units: { type: 'array', items: { type: 'array' }, description: 'Groups in chain order, e.g. [["D1","C9"],["D2","C10"]]; the first of each group sits on the ring' },
				refs: { type: 'array', items: { type: 'string' }, description: 'Or just the parts in order, without companions' },
				margin: { type: 'number', description: 'Distance of the ring from the board edge in mm; default 3' },
				gap: { type: 'number', description: 'Clearance between a part and the next one of its unit, in mm; default 0.4 (spacing follows the real footprint sizes)' },
				start: { type: 'number', description: 'Where the first part goes, as an angle from the centre in degrees (90 = top, default)' },
				counterClockwise: { type: 'boolean', description: 'Go round counter-clockwise' },
				rotate: { type: 'string', enum: ['follow', 'fixed'], description: 'follow (default) turns each part along the curve; fixed keeps the current angles' },
				turn: { type: 'number', description: 'Extra degrees added to every part when following the curve, e.g. 90 or 180 to face the data pins the other way' },
				check: { type: 'boolean', description: 'Only report, move nothing' },
			},
		},
		write: true,
		async run(ctx, input) {
			const units: string[][] = Array.isArray(input.units)
				? (input.units as unknown[]).map(u => (Array.isArray(u) ? u.map(String) : [String(u)]))
				: Array.isArray(input.refs) ? (input.refs as unknown[]).map(r => [String(r)]) : [];
			if (!units.length || units.some(u => !u.length || u.some(r => !r)))
				throw new Error('Give units [[LED, capacitor], ...] or refs [...]');
			const analysis = await ctx.workspace.analysis();
			const board = analysis.snapshot.board;
			if (!board?.outline)
				throw new Error('The PCB has no outline yet: draw one with set_shape_outline');
			const outline = boardShape(ctx, board);
			const margin = numberOr(input.margin, 3);
			const gap = numberOr(input.gap, 0.4);
			const path = inset(outline, margin);
			if (!path)
				throw new Error(`The shape is too thin for a ring ${margin} mm from the edge; use a smaller margin`);
			const slots = slotsAlong(path, units.length, { startAngle: numberOr(input.start, 90), clockwise: !input.counterClockwise });
			const follow = input.rotate !== 'fixed';
			const turn = numberOr(input.turn, 0);
			const byRef = new Map(board.components.map(c => [c.ref, c]));
			const unknown = units.flat().filter(ref => !byRef.has(ref));
			if (unknown.length)
				throw new Error(`Not on the PCB: ${unknown.join(', ')} (run update_pcb first)`);
			const halfBox = (ref: string, angle: number | undefined): [number, number] => {
				const c = byRef.get(ref)!;
				const turned = withMoves(board, [{ ref, x: c.x, y: c.y, angle: angle ?? c.angle }]).components.find(p => p.ref === ref)!;
				const [x0, y0, x1, y1] = bodyOf(turned);
				return [(x1 - x0) / 2, (y1 - y0) / 2];
			};
			const requests: PlaceRequest[] = [];
			const outside: string[] = [];
			units.forEach((unit, i) => {
				const slot = slots[i]!;
				const toward = (slot.inward * Math.PI) / 180;
				const [ux, uy] = [Math.cos(toward), Math.sin(toward)];
				const angle = follow ? Math.round(((slot.angle + turn) % 360 + 360) % 360) : undefined;
				let along = 0;
				let previous: [number, number] | undefined;
				for (const ref of unit) {
					const half = halfBox(ref, angle);
					if (previous) {
						const needX = Math.abs(ux) > 1e-6 ? (previous[0] + half[0] + gap) / Math.abs(ux) : Infinity;
						const needY = Math.abs(uy) > 1e-6 ? (previous[1] + half[1] + gap) / Math.abs(uy) : Infinity;
						along += Math.min(needX, needY);
					}
					previous = half;
					const x = mm(slot.x + ux * along);
					const y = mm(slot.y + uy * along);
					if (!pointInPolygon([x, y], outline))
						outside.push(ref);
					requests.push({ ref, x, y, ...angle !== undefined && { angle } });
				}
			});
			const spacing = mm(perimeter(path) / units.length);
			if (outside.length)
				return { applied: false, reason: 'Some parts would land outside the shape; use a bigger margin or a smaller gap', outside };
			const extra = { ringLengthMm: mm(perimeter(path)), spacingMm: spacing, ...spacing < 4 && { warning: 'Parts are packed tighter than 4 mm; LEDs and capacitors may collide' } };
			return applyPlacement(ctx, board, requests, input, extra);
		},
	},
	{
		name: 'add_silkscreen_image',
		group: 'shape',
		description: 'Print a picture on the board\'s silkscreen (white ink): a logo, a drawing, or words (give text, e.g. a name, and no picture is needed). The picture is traced into a one-colour pattern. Position is the picture centre in mm from the bottom-left of the outline; keep it off pads. Uses the last picture read by preview_shape unless image is given. The user is asked to confirm.',
		input: {
			type: 'object',
			properties: {
				text: { type: 'string', description: 'Print these words instead of a picture' },
				image: { type: 'string', description: 'Picture file path (PNG/JPEG); omit to reuse the last picture or let the user pick one' },
				pick: { type: 'boolean', description: 'Ask the user to pick a new picture even if one was used before' },
				x: { type: 'number', description: 'Centre, mm from the left of the outline' },
				y: { type: 'number', description: 'Centre, mm from the bottom of the outline' },
				width: { type: 'number', description: 'Printed width in mm (height follows the picture)' },
				side: { type: 'string', enum: ['top', 'bottom'], description: 'Default top' },
				invert: { type: 'boolean', description: 'Print the light parts of the picture instead of the dark parts' },
			},
			required: ['x', 'y', 'width'],
		},
		write: true,
		async run(ctx, input) {
			const width = Number(input.width);
			const x = Number(input.x);
			const y = Number(input.y);
			if (!(width > 0) || !Number.isFinite(x) || !Number.isFinite(y))
				throw new Error('x, y and a positive width in mm are required');
			const analysis = await ctx.workspace.analysis();
			const board = analysis.snapshot.board;
			if (!board?.outline)
				throw new Error('The PCB has no outline yet');
			requireMethod(ctx, 'placeImage');
			const text = typeof input.text === 'string' ? input.text.trim() : '';
			const image = text ? await pictureOfText(ctx, text) : await readPicture(ctx, input.image, !input.pick);
			const bitmap = decodePicture(image);
			const height = mm(width * bitmap.height / bitmap.width);
			const state = shapes.get(ctx.workspace);
			const corners: Pt[] = [[x - width / 2, y - height / 2], [x + width / 2, y - height / 2], [x + width / 2, y + height / 2], [x - width / 2, y + height / 2]];
			const shape = boardShape(ctx, board);
			const off = corners.filter(p => !pointInPolygon(p, shape));
			if (off.length)
				return { applied: false, reason: `The ${mm(width)}×${height} mm picture would stick out of the board there; move it or make it smaller` };
			const side = input.side === 'bottom' ? 'bottom' : 'top';
			const zh = ctx.locale === 'zh';
			const line = zh
				? `把图片 ${image.name} 印到${side === 'top' ? '正面' : '背面'}丝印：${mm(width)}×${height}mm，中心 (${mm(x)}, ${mm(y)})mm`
				: `Print ${image.name} on the ${side} silkscreen: ${mm(width)}×${height}mm centred at (${mm(x)}, ${mm(y)})mm`;
			let placed = false;
			let id: string | undefined;
			const result = await draw(ctx, 'placeImage', [line], async () => {
				({ placed, id } = await ctx.workspace.host.placeImage!(image, {
					x: mil(board.outline![0] + x - width / 2),
					y: mil(board.outline![1] + y + height / 2),
					width: mil(width),
					height: mil(height),
					layer: side === 'top' ? 3 : 4,
					...input.invert !== undefined && { invert: !!input.invert },
				}));
			});
			if (!result.applied)
				return result;
			if (id)
				ctx.workspace.prints.push(id);
			if (state && !text)
				shapes.set(ctx.workspace, { ...state, picture: image });
			return { ...result, placed, size: `${mm(width)} × ${height} mm`, ...!placed && { warning: 'EasyEDA did not report the picture as placed; check the silkscreen layer' } };
		},
	},
];
