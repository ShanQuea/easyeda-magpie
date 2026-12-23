/// <reference lib="dom" />
import type { Pt } from '@jlc-magpie/bricks';
import { pointInPolygon } from '@jlc-magpie/bricks';

export interface SceneInput {
	pos: Float32Array;
	tris: Uint32Array;
	/** 每个三角形的颜色（0..1） */
	color: Float32Array;
	/** 认出来是板子本身的三角形 */
	boardTri: Uint8Array;
	/** 板框（PCB 坐标 mm） */
	outline: Pt[];
	/** 器件外形框（PCB 坐标 mm） */
	parts: Array<{ ref: string; box: [number, number, number, number] }>;
	/** 不管在哪都要留的件（模拟要用的） */
	keep: string[];
}

export interface SceneGroup {
	/** 组 0 是板子本身 */
	ref: string;
	box: [number, number, number, number, number, number];
}

export interface PackedScene {
	data: string;
	vertices: number;
	indices: number;
	origin: [number, number, number];
	scale: [number, number, number];
	groups: SceneGroup[];
	/** 离板远、没画出来的件数 */
	omitted: number;
	outline: Pt[];
}

const PRINT = 0.15;
/** 板框外留多少毫米也算「板子附近」 */
const NEAR = 3;

export async function packScene(input: SceneInput): Promise<PackedScene> {
	const { pos, tris, color, boardTri, outline } = input;
	const xs = outline.map(p => p[0]);
	const ys = outline.map(p => p[1]);
	const ob = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
	const near = (b: number[]) => b[0]! < ob[2]! + NEAR && b[2]! > ob[0]! - NEAR && b[1]! < ob[3]! + NEAR && b[3]! > ob[1]! - NEAR;
	const keep = new Set(input.keep);
	const shown = input.parts.filter(p => keep.has(p.ref) || near(p.box));
	const omitted = input.parts.length - shown.length;
	const groups: SceneGroup[] = [{ ref: '', box: [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity] }];
	for (const p of shown)
		groups.push({ ref: p.ref, box: [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity] });
	// 三角形 → 组；-1 不要
	const groupOf = new Int32Array(tris.length / 3).fill(-1);
	const slack = 0.25;
	let under = 0;
	for (let t = 0; t < groupOf.length; t++) {
		if (boardTri[t])
			under = Math.min(under, pos[3 * tris[3 * t]! + 2]!);
	}
	const printed = (t: number) => {
		const z = [0, 1, 2].map(k => pos[3 * tris[3 * t + k]! + 2]!);
		return z.every(v => Math.abs(v) < PRINT) || z.every(v => Math.abs(v - under) < PRINT);
	};
	for (let t = 0; t < groupOf.length; t++) {
		const a = tris[3 * t]!;
		const b = tris[3 * t + 1]!;
		const c = tris[3 * t + 2]!;
		const cx = (pos[3 * a]! + pos[3 * b]! + pos[3 * c]!) / 3;
		const cy = (pos[3 * a + 1]! + pos[3 * b + 1]! + pos[3 * c + 1]!) / 3;
		const inBox = cx > ob[0]! - 0.5 && cx < ob[2]! + 0.5 && cy > ob[1]! - 0.5 && cy < ob[3]! + 0.5;
		if (boardTri[t] && inBox && insideOrOnEdge(cx, cy, outline)) {
			groupOf[t] = 0;
			continue;
		}
		let best = -1;
		let bestArea = Infinity;
		for (let g = 0; g < shown.length; g++) {
			const box = shown[g]!.box;
			if (cx < box[0] - slack || cx > box[2] + slack || cy < box[1] - slack || cy > box[3] + slack)
				continue;
			const area = (box[2] - box[0]) * (box[3] - box[1]);
			if (area < bestArea) {
				bestArea = area;
				best = g + 1;
			}
		}
		groupOf[t] = best < 0 && inBox && insideOrOnEdge(cx, cy, outline) && printed(t) ? 0 : best;
	}
	const remap = new Map<string, number>();
	const outPos: number[] = [];
	const outGroup: number[] = [];
	const outColor: number[] = [];
	const outTris: number[] = [];
	// 先按组排三角形，页面上同一组连在一起
	const order = [...groupOf.keys()].filter(t => groupOf[t]! >= 0).sort((p, q) => groupOf[p]! - groupOf[q]!);
	for (const t of order) {
		const g = groupOf[t]!;
		const rgb = [0, 1, 2].map(k => Math.round(Math.min(1, Math.max(0, color[3 * t + k]!)) * 255));
		for (let k = 0; k < 3; k++) {
			const v = tris[3 * t + k]!;
			const key = `${v},${g},${rgb.join(',')}`;
			let index = remap.get(key);
			if (index === undefined) {
				index = outGroup.length;
				remap.set(key, index);
				const p = [pos[3 * v]!, pos[3 * v + 1]!, pos[3 * v + 2]!];
				outPos.push(...p);
				outGroup.push(g);
				outColor.push(...rgb);
				const box = groups[g]!.box;
				for (let a = 0; a < 3; a++) {
					box[a] = Math.min(box[a]!, p[a]!);
					box[a + 3] = Math.max(box[a + 3]!, p[a]!);
				}
			}
			outTris.push(index);
		}
	}
	for (let g = 1; g < groups.length; g++) {
		const box = groups[g]!.box;
		if (!Number.isFinite(box[0])) {
			const b = shown[g - 1]!.box;
			groups[g]!.box = [b[0], b[1], 0, b[2], b[3], 0.5];
		}
	}
	const vertices = outGroup.length;
	const lo = [0, 1, 2].map(a => Math.min(...groups.map(g => g.box[a]!).filter(Number.isFinite)));
	const hi = [0, 1, 2].map(a => Math.max(...groups.map(g => g.box[a + 3]!).filter(Number.isFinite)));
	const scale = lo.map((l, a) => ((hi[a]! - l) || 1) / 65535) as [number, number, number];
	const indexBytes = outTris.length * 4;
	const bytes = new Uint8Array(indexBytes + vertices * 6 + vertices * 2 + vertices * 3);
	const view = new DataView(bytes.buffer);
	outTris.forEach((v, i) => view.setUint32(i * 4, v, true));
	let at = indexBytes;
	for (let i = 0; i < vertices * 3; i++, at += 2)
		view.setUint16(at, Math.round((outPos[i]! - lo[i % 3]!) / scale[i % 3]!), true);
	for (let i = 0; i < vertices; i++, at += 2)
		view.setUint16(at, outGroup[i]!, true);
	bytes.set(outColor, at);
	return { data: await gzipBase64(bytes), vertices, indices: outTris.length, origin: lo as [number, number, number], scale, groups, omitted, outline };
}

function insideOrOnEdge(x: number, y: number, poly: Pt[]): boolean {
	if (pointInPolygon([x, y], poly))
		return true;
	for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
		const [ax, ay] = poly[j]!;
		const [bx, by] = poly[i]!;
		const dx = bx - ax;
		const dy = by - ay;
		const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
		if (Math.hypot(ax + t * dx - x, ay + t * dy - y) < 0.3)
			return true;
	}
	return false;
}

async function gzipBase64(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
	const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
	const packed = new Uint8Array(await new Response(stream).arrayBuffer());
	let binary = '';
	for (let i = 0; i < packed.length; i += 0x8000)
		binary += String.fromCharCode(...packed.subarray(i, i + 0x8000));
	return btoa(binary);
}
