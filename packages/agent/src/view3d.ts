import type { Board } from '@jlc-magpie/model';
import { bodyOf } from '@jlc-magpie/core';
import { encode } from 'fast-png';

type Vec = [number, number, number];
type Box = [number, number, number, number];

export interface Mesh {
	pos: Float32Array;
	col?: Float32Array;
	tris: Uint32Array;
	mat: Int32Array;
	mats: string[];
	/** mtl 里的 Kd */
	kd: Record<string, Vec>;
}

export function parseObj(obj: string, mtl?: string): Mesh {
	const pos: number[] = [];
	const col: number[] = [];
	const tris: number[] = [];
	const mat: number[] = [];
	const mats: string[] = [];
	let current = -1;
	let start = 0;
	while (start < obj.length) {
		let end = obj.indexOf('\n', start);
		if (end < 0)
			end = obj.length;
		const line = obj.slice(start, end).trim();
		start = end + 1;
		if (line.startsWith('v ')) {
			const t = line.split(/\s+/);
			pos.push(Number(t[1]), Number(t[2]), Number(t[3]));
			if (t.length >= 7)
				col.push(Number(t[4]), Number(t[5]), Number(t[6]));
		}
		else if (line.startsWith('f ')) {
			const count = pos.length / 3;
			const idx = line.split(/\s+/).slice(1).map((t) => {
				const i = Number.parseInt(t, 10);
				return i < 0 ? count + i : i - 1;
			});
			for (let k = 1; k + 1 < idx.length; k++) {
				tris.push(idx[0]!, idx[k]!, idx[k + 1]!);
				mat.push(current);
			}
		}
		else if (line.startsWith('usemtl ')) {
			const name = line.slice(7).trim();
			current = mats.indexOf(name);
			if (current < 0)
				current = mats.push(name) - 1;
		}
	}
	const kd: Record<string, Vec> = {};
	let name = '';
	for (const raw of (mtl ?? '').split('\n')) {
		const line = raw.trim();
		if (line.startsWith('newmtl '))
			name = line.slice(7).trim();
		else if (line.startsWith('Kd ') && name)
			kd[name] = line.split(/\s+/).slice(1, 4).map(Number) as Vec;
	}
	return {
		pos: Float32Array.from(pos),
		...col.length === pos.length && { col: Float32Array.from(col.map(c => (c > 1 ? c / 255 : c))) },
		tris: Uint32Array.from(tris),
		mat: Int32Array.from(mat),
		mats,
		kd,
	};
}

export interface Placed {
	pos: Float32Array;
	/** 认出来是板子本身的三角形 */
	board: Uint8Array;
	thickness: number;
	/** 和 PCB 坐标对上了，能标位号 */
	matched: boolean;
	peak?: (x: number, y: number) => number;
	note: string;
}

const AXES: Vec[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const FLAT = Math.cos(Math.PI / 180);
const ASPECT = 0.02;

function sub(a: Vec, b: Vec): Vec {
	return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
function cross(a: Vec, b: Vec): Vec {
	return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function dot(a: Vec, b: Vec): number {
	return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function norm(a: Vec): Vec {
	const l = Math.hypot(...a) || 1;
	return [a[0] / l, a[1] / l, a[2] / l];
}
function vertex(p: Float32Array, i: number): Vec {
	return [p[3 * i]!, p[3 * i + 1]!, p[3 * i + 2]!];
}

/** 每个三角形的法线（单位长）和面积 */
function faces(pos: Float32Array, tris: Uint32Array): { n: Float32Array; area: Float32Array } {
	const n = new Float32Array(tris.length);
	const area = new Float32Array(tris.length / 3);
	for (let t = 0; t < area.length; t++) {
		const a = vertex(pos, tris[3 * t]!);
		const c = cross(sub(vertex(pos, tris[3 * t + 1]!), a), sub(vertex(pos, tris[3 * t + 2]!), a));
		const l = Math.hypot(...c);
		area[t] = l / 2;
		if (l)
			n.set([c[0] / l, c[1] / l, c[2] / l], 3 * t);
	}
	return { n, area };
}

export function place(mesh: Mesh, board: Board): Placed {
	const { pos, tris } = mesh;
	const { n, area } = faces(pos, tris);
	const flat = AXES.map((_, a) => {
		let s = 0;
		for (let t = 0; t < area.length; t++)
			s += Math.abs(n[3 * t + a]!) > FLAT ? area[t]! : 0;
		return s;
	});
	const axis = flat.indexOf(Math.max(...flat));
	const levels = new Map<number, { area: number; at: number; box: Box }>();
	let lo = Infinity;
	let hi = -Infinity;
	for (let i = axis; i < pos.length; i += 3) {
		lo = Math.min(lo, pos[i]!);
		hi = Math.max(hi, pos[i]!);
	}
	const bin = (hi - lo) / 1000 || 1;
	for (let t = 0; t < area.length; t++) {
		if (Math.abs(n[3 * t + axis]!) > FLAT) {
			const at = pos[3 * tris[3 * t]! + axis]!;
			const l = levels.get(Math.round(at / bin)) ?? { area: 0, at, box: [Infinity, Infinity, -Infinity, -Infinity] };
			l.area += area[t]!;
			for (let k = 0; k < 3; k++) {
				const [x, y] = [1, 2].map(d => pos[3 * tris[3 * t + k]! + (axis + d) % 3]!) as [number, number];
				l.box = [Math.min(l.box[0], x), Math.min(l.box[1], y), Math.max(l.box[2], x), Math.max(l.box[3], y)];
			}
			levels.set(Math.round(at / bin), l);
		}
	}
	const [first, second, ...others] = [...levels.values()].sort((a, b) => b.area - a.area);
	const faces2 = [first, second ?? first].filter(l => !!l);
	const sizeOf = (b: Box) => (b[2] - b[0]) * (b[3] - b[1]);
	const plate = faces2.map(l => l.box).sort((a, b) => sizeOf(a) - sizeOf(b))[0];
	const slack = plate ? 0.02 * Math.max(plate[2] - plate[0], plate[3] - plate[1]) : 0;
	const whole = others.filter(l => plate && l.area > 0.3 * sizeOf(plate) && l.box[0] < plate[0] + slack && l.box[1] < plate[1] + slack && l.box[2] > plate[2] - slack && l.box[3] > plate[3] - slack);
	const heightsOf = [...faces2, ...whole].map(l => l.at);
	const b0 = heightsOf.length ? Math.min(...heightsOf) : 0;
	const b1 = heightsOf.length ? Math.max(...heightsOf) : 0;
	// 正面朝哪边：器件多的那面高出板子更多
	const tops = board.components.filter(c => c.side !== 'bottom').length;
	const above = (hi - b1 > b0 - lo) === (tops >= board.components.length - tops);
	const up: Vec = AXES[axis]!.map(v => (above ? v : -v)) as Vec;
	const surface = above ? b1 : -b0;
	const thickness = b1 - b0;
	const u: Vec = AXES[(axis + 1) % 3]!;
	const v = cross(up, u);
	const local = (i: number): Vec => {
		const p = vertex(pos, i);
		return [dot(p, u), dot(p, v), dot(p, up) - surface];
	};
	const boardTri = new Uint8Array(area.length);
	const faceBox: [Box, Box] = [[Infinity, Infinity, -Infinity, -Infinity], [Infinity, Infinity, -Infinity, -Infinity]];
	const levelBox: [Box, Box] = [[Infinity, Infinity, -Infinity, -Infinity], [Infinity, Infinity, -Infinity, -Infinity]];
	const grow = (f: Box, ps: Vec[]) => {
		for (const p of ps)
			[f[0], f[1], f[2], f[3]] = [Math.min(f[0], p[0]), Math.min(f[1], p[1]), Math.max(f[2], p[0]), Math.max(f[3], p[1])];
	};
	for (let t = 0; t < area.length; t++) {
		const ps = [0, 1, 2].map(k => local(tris[3 * t + k]!));
		const inSlab = ps.every(p => p[2] <= bin && p[2] >= -thickness - bin);
		if (!inSlab)
			continue;
		boardTri[t] = 1;
		if (Math.abs(dot([n[3 * t]!, n[3 * t + 1]!, n[3 * t + 2]!], up)) > FLAT) {
			grow(faceBox[ps[0]![2] > -thickness / 2 ? 0 : 1], ps);
			if (Math.abs(ps[0]![2]) <= bin)
				grow(levelBox[0], ps);
			else if (Math.abs(ps[0]![2] + thickness) <= bin)
				grow(levelBox[1], ps);
		}
	}
	const ub: Box = [Math.max(faceBox[0][0], faceBox[1][0]), Math.max(faceBox[0][1], faceBox[1][1]), Math.min(faceBox[0][2], faceBox[1][2]), Math.min(faceBox[0][3], faceBox[1][3])];
	const candidates = [ub, levelBox[1], levelBox[0]].filter(b => b[2] > b[0] && b[3] > b[1]);
	const raw = new Float32Array(pos.length);
	for (let i = 0; i < pos.length / 3; i++)
		raw.set(local(i), 3 * i);
	const unmatched = (note: string): Placed => ({ pos: raw, board: boardTri, thickness, matched: false, note });
	const o = board.outline;
	if (!o || !candidates.length)
		return unmatched(o ? 'board surface not found in the model' : 'no board outline');
	const parts = board.components.filter((c) => {
		if (c.side === 'bottom' || !c.pads.length)
			return false;
		const b = bodyOf(c);
		const [cx, cy] = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
		return cx > o[0] && cx < o[2] && cy > o[1] && cy < o[3];
	});
	let best: { score: number; map: (x: number, y: number) => [number, number]; s: number } | undefined;
	for (const face of candidates) {
		const hmap = heights(raw, tris, boardTri, face);
		for (let k = 0; k < 4; k++) {
			const turn = (x: number, y: number): [number, number] => [[x, -y, -x, y][k]!, [y, x, -y, -x][k]!];
			const corners = [turn(face[0], face[1]), turn(face[2], face[3])];
			const box: Box = [Math.min(corners[0]![0], corners[1]![0]), Math.min(corners[0]![1], corners[1]![1]), Math.max(corners[0]![0], corners[1]![0]), Math.max(corners[0]![1], corners[1]![1])];
			const s = (o[2] - o[0]) / (box[2] - box[0]);
			if (Math.abs((o[3] - o[1]) / (box[3] - box[1]) - s) > ASPECT * s)
				continue;
			const map = (x: number, y: number): [number, number] => {
				const [tx, ty] = turn(x, y);
				return [o[0] + (tx - box[0]) * s, o[1] + (ty - box[1]) * s];
			};
			const back = (x: number, y: number): [number, number] => {
				const [tx, ty] = [(x - o[0]) / s + box[0], (y - o[1]) / s + box[1]];
				return [[tx, ty, -tx, -ty][k]!, [ty, -tx, -ty, tx][k]!];
			};
			const hit = parts.filter((c) => {
				const b = bodyOf(c);
				return hmap(...back((b[0] + b[2]) / 2, (b[1] + b[3]) / 2)) > bin;
			}).length;
			const score = parts.length ? hit / parts.length : 0;
			if (!best || score > best.score)
				best = { score, map, s };
		}
	}
	if (!best)
		return unmatched('the model\'s board shape does not match the outline');
	if (best.score < 0.5)
		return unmatched(`only ${Math.round(best.score * 100)}% of the parts line up with the model`);
	const out = new Float32Array(pos.length);
	for (let i = 0; i < pos.length / 3; i++) {
		const [x, y] = best.map(raw[3 * i]!, raw[3 * i + 1]!);
		out.set([x, y, raw[3 * i + 2]! * best.s], 3 * i);
	}
	const peak = heights(out, tris, boardTri, o);
	return { pos: out, board: boardTri, thickness: thickness * best.s, matched: true, peak, note: `${Math.round(best.score * 100)}% of the top parts line up with the model` };
}

function heights(p: Float32Array, tris: Uint32Array, boardTri: Uint8Array, ub: Box): (x: number, y: number) => number {
	const cells = 400;
	const step = Math.max(ub[2] - ub[0], ub[3] - ub[1]) / cells || 1;
	const w = Math.ceil((ub[2] - ub[0]) / step) + 1;
	const h = Math.ceil((ub[3] - ub[1]) / step) + 1;
	const scr = new Float32Array(p.length);
	for (let i = 0; i < p.length / 3; i++)
		scr.set([(p[3 * i]! - ub[0]) / step, (p[3 * i + 1]! - ub[1]) / step, p[3 * i + 2]!], 3 * i);
	const keep = (t: number) => !boardTri[t];
	const { depth } = raster(scr, tris, w, h, keep, () => [0, 0, 0]);
	return (x, y) => {
		const cx = Math.round((x - ub[0]) / step);
		const cy = Math.round((y - ub[1]) / step);
		const d = cx >= 0 && cy >= 0 && cx < w && cy < h ? depth[cy * w + cx]! : -Infinity;
		return Number.isFinite(d) ? d : 0;
	};
}

function raster(scr: Float32Array, tris: Uint32Array, w: number, h: number, keep: (t: number) => boolean, shade: (t: number) => Vec): { depth: Float32Array; rgb: Uint8Array } {
	const depth = new Float32Array(w * h).fill(-Infinity);
	const rgb = new Uint8Array(w * h * 3);
	for (let t = 0; t < tris.length / 3; t++) {
		if (!keep(t))
			continue;
		const [a, b, c] = [tris[3 * t]!, tris[3 * t + 1]!, tris[3 * t + 2]!];
		const ax = scr[3 * a]!;
		const ay = scr[3 * a + 1]!;
		const az = scr[3 * a + 2]!;
		const bx = scr[3 * b]!;
		const by = scr[3 * b + 1]!;
		const bz = scr[3 * b + 2]!;
		const cx = scr[3 * c]!;
		const cy = scr[3 * c + 1]!;
		const cz = scr[3 * c + 2]!;
		const den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
		if (!den)
			continue;
		const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx)));
		const x1 = Math.min(w - 1, Math.ceil(Math.max(ax, bx, cx)));
		const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy)));
		const y1 = Math.min(h - 1, Math.ceil(Math.max(ay, by, cy)));
		if (x0 > x1 || y0 > y1)
			continue;
		let color: Vec | undefined;
		for (let y = y0; y <= y1; y++) {
			for (let x = x0; x <= x1; x++) {
				const l1 = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / den;
				const l2 = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / den;
				const l3 = 1 - l1 - l2;
				// 边上留一点余量，相邻三角形之间不漏缝
				if (l1 < -1e-4 || l2 < -1e-4 || l3 < -1e-4)
					continue;
				const z = l1 * az + l2 * bz + l3 * cz;
				const i = y * w + x;
				if (z <= depth[i]!)
					continue;
				depth[i] = z;
				color ??= shade(t);
				rgb[3 * i] = Math.round(color[0] * 255);
				rgb[3 * i + 1] = Math.round(color[1] * 255);
				rgb[3 * i + 2] = Math.round(color[2] * 255);
			}
		}
	}
	return { depth, rgb };
}

export const VIEWS = ['top', 'underside', 'iso', 'from-left', 'from-right', 'from-bottom', 'from-top'] as const;
export type View = typeof VIEWS[number];

const CAMERAS: Record<View, { f: Vec; up: Vec; say: string }> = {
	'top': { f: [0, 0, -1], up: [0, 1, 0], say: 'from above, oriented as get_layout' },
	'underside': { f: [0, 0, 1], up: [0, 1, 0], say: 'from below, left and right mirrored' },
	'iso': { f: norm([1, 1, -1.2]), up: [0, 0, 1], say: 'from above the bottom-left corner' },
	'from-left': { f: norm([1, 0, -0.35]), up: [0, 0, 1], say: 'from outside the left edge, slightly above' },
	'from-right': { f: norm([-1, 0, -0.35]), up: [0, 0, 1], say: 'from outside the right edge, slightly above' },
	'from-bottom': { f: norm([0, 1, -0.35]), up: [0, 0, 1], say: 'from outside the bottom edge, slightly above' },
	'from-top': { f: norm([0, -1, -0.35]), up: [0, 0, 1], say: 'from outside the top edge, slightly above' },
};

const BOARD_GREEN: Vec = [0.12, 0.42, 0.22];
const BACKGROUND: Vec = [0.16, 0.17, 0.19];

function paletteOf(name: string): Vec {
	let h = 0;
	for (const ch of name)
		h = (h * 31 + ch.charCodeAt(0)) >>> 0;
	const g = 0.45 + (h % 40) / 100;
	return [g, g * (0.95 + ((h >> 8) % 10) / 100), g * (0.9 + ((h >> 16) % 15) / 100)];
}

export interface Shot {
	view: View;
	svg: string;
	width: number;
	height: number;
	labels: number;
}

function clipToFocus(pos: Float32Array, tris: Uint32Array, box: Box) {
	const points: number[] = [];
	const indices: number[] = [];
	const sourceFaces: number[] = [];
	const edges = [
		{ axis: 0, limit: box[0], sign: 1 },
		{ axis: 0, limit: box[2], sign: -1 },
		{ axis: 1, limit: box[1], sign: 1 },
		{ axis: 1, limit: box[3], sign: -1 },
	] as const;
	for (let offset = 0; offset < tris.length; offset += 3) {
		let polygon = [vertex(pos, tris[offset]!), vertex(pos, tris[offset + 1]!), vertex(pos, tris[offset + 2]!)];
		for (const { axis, limit, sign } of edges) {
			if (polygon.length < 3)
				break;
			const clipped: Vec[] = [];
			let previous = polygon.at(-1)!;
			for (const current of polygon) {
				const from = sign * (previous[axis] - limit);
				const to = sign * (current[axis] - limit);
				if ((from >= 0) !== (to >= 0)) {
					const fraction = from / (from - to);
					const intersection: Vec = [
						previous[0] + (current[0] - previous[0]) * fraction,
						previous[1] + (current[1] - previous[1]) * fraction,
						previous[2] + (current[2] - previous[2]) * fraction,
					];
					intersection[axis] = limit;
					clipped.push(intersection);
				}
				if (to >= 0)
					clipped.push(current);
				previous = current;
			}
			polygon = clipped;
		}
		if (polygon.length < 3)
			continue;
		const base = points.length / 3;
		for (const point of polygon)
			points.push(...point);
		for (let i = 1; i + 1 < polygon.length; i++) {
			indices.push(base, base + i, base + i + 1);
			sourceFaces.push(offset / 3);
		}
	}
	return { pos: Float32Array.from(points), tris: Uint32Array.from(indices), sourceFaces };
}

export function shoot(mesh: Mesh, placed: Placed, board: Board, view: View, size: [number, number], focus?: Box): Shot {
	const [w, h] = size;
	const cam = CAMERAS[view];
	const right = norm(cross(cam.f, cam.up));
	const up = cross(right, cam.f);
	const clipped = focus && clipToFocus(placed.pos, mesh.tris, focus);
	const p = clipped ? clipped.pos : placed.pos;
	const tris = clipped ? clipped.tris : mesh.tris;
	const scr = new Float32Array(p.length);
	let bx: Box = [Infinity, Infinity, -Infinity, -Infinity];
	for (const index of tris) {
		const v = vertex(p, index);
		const sx = dot(v, right);
		const sy = dot(v, up);
		bx = [Math.min(bx[0], sx), Math.min(bx[1], sy), Math.max(bx[2], sx), Math.max(bx[3], sy)];
	}
	if (!Number.isFinite(bx[0]))
		throw new Error(focus ? 'Nothing of the model inside focus' : 'The 3D model is empty');
	// 四周留 4% 的白边
	const scale = Math.min(w / (bx[2] - bx[0]), h / (bx[3] - bx[1])) * 0.92;
	const ox = (w - (bx[2] - bx[0]) * scale) / 2;
	const oy = (h - (bx[3] - bx[1]) * scale) / 2;
	const toScreen = (v: Vec): Vec => [ox + (dot(v, right) - bx[0]) * scale, h - oy - (dot(v, up) - bx[1]) * scale, -dot(v, cam.f)];
	for (let i = 0; i < p.length / 3; i++)
		scr.set(toScreen(vertex(p, i)), 3 * i);
	const { n } = faces(placed.pos, mesh.tris);
	const light = norm([-cam.f[0] - right[0] * 0.4 + up[0] * 0.5, -cam.f[1] - right[1] * 0.4 + up[1] * 0.5, -cam.f[2] - right[2] * 0.4 + up[2] * 0.5]);
	const colorOf = (t: number): Vec => {
		if (placed.board[t])
			return BOARD_GREEN;
		if (mesh.col) {
			const c: Vec = [0, 0, 0];
			for (let k = 0; k < 3; k++) {
				const i = mesh.tris[3 * t + k]!;
				c[0] += mesh.col[3 * i]! / 3;
				c[1] += mesh.col[3 * i + 1]! / 3;
				c[2] += mesh.col[3 * i + 2]! / 3;
			}
			return c;
		}
		const name = mesh.mats[mesh.mat[t]!];
		return name ? mesh.kd[name] ?? paletteOf(name) : paletteOf('');
	};
	const shade = (index: number): Vec => {
		const t = clipped ? clipped.sourceFaces[index]! : index;
		const k = 0.35 + 0.65 * Math.abs(dot([n[3 * t]!, n[3 * t + 1]!, n[3 * t + 2]!], light));
		const c = colorOf(t);
		return [Math.min(1, c[0] * k), Math.min(1, c[1] * k), Math.min(1, c[2] * k)];
	};
	const { depth, rgb } = raster(scr, tris, w, h, () => true, shade);
	const bg = BACKGROUND.map(c => Math.round(c * 255));
	for (let i = 0; i < w * h; i++) {
		if (depth[i] === -Infinity)
			rgb.set(bg, 3 * i);
	}
	const labels: string[] = [];
	if (placed.matched) {
		const below = view === 'underside';
		for (const c of board.components) {
			if ((c.side === 'bottom') !== below || !c.pads.length)
				continue;
			const b = bodyOf(c);
			const [cx, cy] = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
			if (focus && !(cx >= focus[0] && cx <= focus[2] && cy >= focus[1] && cy <= focus[3]))
				continue;
			const top = below ? -placed.thickness : placed.peak?.(cx, cy) ?? 0;
			const [sx, sy, sz] = toScreen([cx, cy, top]);
			const px = Math.round(sx);
			const py = Math.round(sy);
			if (px < 0 || py < 0 || px >= w || py >= h)
				continue;
			if (depth[py * w + px]! > sz + placed.thickness)
				continue;
			labels.push(`<text x="${px}" y="${py}">${escapeXml(c.ref)}</text>`);
		}
	}
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`
		+ `<image href="data:image/png;base64,${base64(encode({ data: rgb, width: w, height: h, channels: 3 }))}" width="${w}" height="${h}"/>`
		+ `<g font-family="Arial,sans-serif" font-size="12" font-weight="bold" fill="#fff" stroke="#000" stroke-width="2.5" paint-order="stroke" text-anchor="middle">${labels.join('')}</g>`
		+ `<text x="8" y="18" font-family="Arial,sans-serif" font-size="14" fill="#ddd">${view}</text></svg>`;
	return { view, svg, width: w, height: h, labels: labels.length };
}

export function describeView(view: View): string {
	return CAMERAS[view].say;
}

function escapeXml(s: string): string {
	return s.replace(/[<>&"]/g, c => `&#${c.charCodeAt(0)};`);
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function base64(bytes: Uint8Array): string {
	const parts: string[] = [];
	let chunk = '';
	for (let i = 0; i < bytes.length; i += 3) {
		const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
		chunk += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]! + (i + 1 < bytes.length ? B64[(n >> 6) & 63]! : '=') + (i + 2 < bytes.length ? B64[n & 63]! : '=');
		if (chunk.length >= 8192) {
			parts.push(chunk);
			chunk = '';
		}
	}
	parts.push(chunk);
	return parts.join('');
}
