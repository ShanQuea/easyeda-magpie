import type { Copper } from '@jlc-magpie/core';
import type { Board, Track } from '@jlc-magpie/model';
import type { RouteOutput } from './convert';
import type { RouteTask } from './task';
import { boxGap, copperOf, gap, sharedLayers } from '@jlc-magpie/core';
import { withRouting } from './check';

const CHAMFER = 4;
/** 坐标合并用的精度，布线器的点是浮点 */
const EPS = 1e-3;

export interface TightenResult extends RouteOutput {
	/** 拉直前后的段数 */
	before: number;
	after: number;
}

type Point = [number, number];

export function tighten(board: Board, task: RouteTask, out: RouteOutput): TightenResult {
	const layers = board.copperLayers;
	const o = board.outline;
	const copper = copperOf(withRouting(board, task, out)).filter(c => c.what !== 'track' || !task.nets.includes(c.net));
	const unconnected = board.components.map(c => ({ ...c, pads: c.pads.filter(p => !p.net).map(p => ({ ...p, net: `\u0000${c.ref}.${p.number}` })) }));
	copper.push(...copperOf({ ...board, tracks: [], vias: [], components: unconnected }));
	const vias = new Set(out.vias.map(v => key([v.x, v.y])));
	const tracks: Track[] = [];
	const groups = new Map<string, Track[]>();
	for (const t of out.tracks)
		groups.set(`${t.net}\u0000${t.layer}`, [...groups.get(`${t.net}\u0000${t.layer}`) ?? [], t]);
	const anchors = new Set<string>();
	const anchorPoints = new Map<string, Point[]>();
	for (const [net, rule] of Object.entries(task.strategy?.nets ?? {})) {
		const mine = out.tracks.filter(t => t.net === net);
		for (const [x, y] of rule.waypoints ?? []) {
			const best = mine.map(t => closest(t, [x, y])).sort((a, b) => a.d - b.d)[0];
			if (!best)
				continue;
			anchors.add(key(best.p));
			anchorPoints.set(net, [...anchorPoints.get(net) ?? [], best.p]);
		}
	}
	for (const [k, group] of groups) {
		const net = group[0]!.net;
		const joints = [...group.flatMap(ends), ...out.vias.filter(v => v.net === net).map(v => [v.x, v.y] as Point), ...anchorPoints.get(net!) ?? []];
		groups.set(k, group.flatMap(t => split(t, joints)));
	}
	const settled: Copper[] = [];
	for (const net of new Set(out.tracks.map(t => t.net!))) {
		const done = new Set(settled.map(c => c.net));
		const others = [...copper, ...settled, ...out.tracks.filter(t => t.net !== net && !done.has(t.net!)).map(trackCopper)];
		const pads = copper.filter(c => c.net === net && c.what === 'pad');
		const mineNow: Track[] = [];
		for (const [k, group] of groups) {
			if (!k.startsWith(`${net}\u0000`))
				continue;
			for (const chain of chains(group, p => vias.has(key(p)) || anchors.has(key(p)) || pads.some(c => onPad(p, c, group[0]!.layer)))) {
				const width = chain.width;
				const layer = chain.layer;
				// 策略的禁布区，拉直出来的线也不许进
				const keepouts = (task.strategy?.keepouts ?? []).filter(k => (!k.layers || k.layers.includes(layer)) && (!k.nets || k.nets.includes(net)));
				const ok = (t: Track) => inside(t, o, board.rules?.edge ?? task.clearance) && clear(t, others, layers, task.clearance) && keepouts.every(k => keepoutGap(t, k.box) >= t.width / 2 - EPS);
				mineNow.push(...pull(chain.points, (a, b, diagonal) => route(a, b, { net, layer, width }, diagonal).find(ts => ts.every(ok))).map(([a, b]) => ({ net, layer, width, x1: a[0], y1: a[1], x2: b[0], y2: b[1] })));
			}
		}
		tracks.push(...mineNow);
		settled.push(...mineNow.map(trackCopper));
	}
	const chamfered = bevel(board, task, { tracks, vias: out.vias });
	return { tracks: chamfered, vias: out.vias, before: out.tracks.length, after: chamfered.length };
}

export interface RoutingAngleIssue {
	net: string;
	layer: string;
	x: number;
	y: number;
	type: 'segment' | 'corner';
}

export function routingAngles(board: Board, out: RouteOutput): RoutingAngleIssue[] {
	const issues: RoutingAngleIssue[] = [];
	for (const track of out.tracks) {
		const dx = Math.abs(track.x2 - track.x1);
		const dy = Math.abs(track.y2 - track.y1);
		if (track.net && dx >= EPS && dy >= EPS && Math.abs(dx - dy) >= EPS)
			issues.push({ net: track.net, layer: track.layer, x: (track.x1 + track.x2) / 2, y: (track.y1 + track.y2) / 2, type: 'segment' });
	}
	for (const corner of corners(board, out)) {
		const [x, y] = corner.at;
		issues.push({ net: corner.net, layer: corner.layer, x, y, type: 'corner' });
	}
	return issues;
}

interface Corner {
	net: string;
	layer: string;
	at: Point;
	ends: Array<{ track: Track; start: boolean; far: Point }>;
	dot: number;
}

function corners(board: Board, out: RouteOutput): Corner[] {
	const junctions = new Map<string, Omit<Corner, 'dot'>>();
	for (const track of out.tracks) {
		if (!track.net)
			continue;
		const [first, second] = ends(track);
		for (const [at, far, start] of [[first, second, true], [second, first, false]] as const) {
			const id = `${track.net}\0${track.layer}\0${key(at)}`;
			const junction = junctions.get(id) ?? { net: track.net, layer: track.layer, at, ends: [] };
			junction.ends.push({ track, start, far });
			junctions.set(id, junction);
		}
	}
	const pads = copperOf({ ...board, tracks: [], vias: [] });
	const viaAt = new Set([...board.vias, ...out.vias].map(via => `${via.net}\0${key([via.x, via.y])}`));
	const found: Corner[] = [];
	for (const junction of junctions.values()) {
		const [first, second] = junction.ends;
		if (!first || !second || junction.ends.length !== 2)
			continue;
		const [x, y] = junction.at;
		const [dx1, dy1] = [first.far[0] - x, first.far[1] - y];
		const [dx2, dy2] = [second.far[0] - x, second.far[1] - y];
		const length = Math.hypot(dx1, dy1) * Math.hypot(dx2, dy2);
		const dot = (dx1 * dx2 + dy1 * dy2) / length;
		if (!(dot > -Math.SQRT1_2 + 0.02))
			continue;
		if (viaAt.has(`${junction.net}\0${key(junction.at)}`) || pads.some(pad => pad.net === junction.net && onPad(junction.at, pad, junction.layer)))
			continue;
		found.push({ ...junction, dot });
	}
	return found;
}

function bevel(board: Board, task: RouteTask, out: RouteOutput): Track[] {
	const routed = withRouting(board, task, out);
	const copper = copperOf({
		...routed,
		components: routed.components.map(part => ({ ...part, pads: part.pads.map(pad => pad.net ? pad : { ...pad, net: `\0${part.ref}.${pad.number}` }) })),
	});
	const shortened = new Map<Track, Track>();
	const added: Track[] = [];
	for (const corner of corners(board, out)) {
		const [first, second] = corner.ends;
		if (Math.abs(corner.dot) > 0.01 || !first || !second || first.track.width !== second.track.width)
			continue;
		const [x, y] = corner.at;
		const leg = (end: typeof first) => Math.hypot(end.far[0] - x, end.far[1] - y);
		const width = first.track.width;
		const cut = Math.min(leg(first) / 3, leg(second) / 3, width);
		if (cut < 2 * EPS)
			continue;
		const trim = (end: typeof first, length: number): Point => [x + (end.far[0] - x) * cut / length, y + (end.far[1] - y) * cut / length];
		const [a, b] = [trim(first, leg(first)), trim(second, leg(second))];
		const diagonal: Track = { net: corner.net, layer: corner.layer, width, x1: a[0], y1: a[1], x2: b[0], y2: b[1] };
		const bound = board.rules?.edge ?? task.clearance;
		if (!inside(diagonal, board.outline, bound) || !clear(diagonal, copper, board.copperLayers, task.clearance))
			continue;
		const blocked = task.strategy?.keepouts?.some(keepout => (!keepout.layers || keepout.layers.includes(corner.layer)) && (!keepout.nets || keepout.nets.includes(corner.net)) && keepoutGap(diagonal, keepout.box) < width / 2);
		const waypoint = task.strategy?.nets?.[corner.net]?.waypoints?.some(point => same(point, corner.at));
		if (blocked || waypoint)
			continue;
		for (const [end, point] of [[first, a], [second, b]] as const) {
			const track = shortened.get(end.track) ?? end.track;
			shortened.set(end.track, end.start ? { ...track, x1: point[0], y1: point[1] } : { ...track, x2: point[0], y2: point[1] });
		}
		added.push(diagonal);
		copper.push(trackCopper(diagonal));
	}
	return [...out.tracks.map(track => shortened.get(track) ?? track), ...added];
}

function pull(points: Point[], link: (a: Point, b: Point, diagonal: boolean) => Track[] | undefined): Array<[Point, Point]> {
	const out: Array<[Point, Point]> = [];
	let i = 0;
	while (i < points.length - 1) {
		let jumped = false;
		for (const diagonal of [false, true]) {
			for (let j = points.length - 1; j > i + 1 && !jumped; j--) {
				const ts = link(points[i]!, points[j]!, diagonal);
				if (ts && (!diagonal || slant(ts.map(t => [[t.x1, t.y1], [t.x2, t.y2]] as [Point, Point])) <= slant(points.slice(i, j + 1).slice(1).map((q, k) => [points[i + k]!, q] as [Point, Point])) + EPS)) {
					out.push(...ts.map(t => [[t.x1, t.y1], [t.x2, t.y2]] as [Point, Point]));
					i = j;
					jumped = true;
				}
			}
			if (jumped)
				break;
		}
		if (!jumped) {
			out.push([points[i]!, points[i + 1]!]);
			i++;
		}
	}
	return merge(out);
}

/** 几段线里斜着的总长 */
function slant(segs: Array<[Point, Point]>): number {
	return segs.reduce((sum, [a, b]) => sum + (Math.abs(a[0] - b[0]) > EPS && Math.abs(a[1] - b[1]) > EPS ? Math.hypot(b[0] - a[0], b[1] - a[1]) : 0), 0);
}

/** 同方向首尾相接的段并成一段 */
function merge(segs: Array<[Point, Point]>): Array<[Point, Point]> {
	const out: Array<[Point, Point]> = [];
	for (const s of segs) {
		const last = out.at(-1);
		if (last && same(last[1], s[0]) && collinear(last[0], last[1], s[1]))
			last[1] = s[1];
		else if (!same(s[0], s[1]))
			out.push([s[0], s[1]]);
	}
	return out;
}

function route(a: Point, b: Point, t: Omit<Track, 'x1' | 'y1' | 'x2' | 'y2'>, diagonal: boolean): Track[][] {
	const dx = b[0] - a[0];
	const dy = b[1] - a[1];
	const ax = Math.abs(dx);
	const ay = Math.abs(dy);
	const seg = (p: Point, q: Point): Track => ({ ...t, x1: p[0], y1: p[1], x2: q[0], y2: q[1] });
	const path = (...pts: Point[]) => pts.slice(1).map((q, i) => seg(pts[i]!, q)).filter(s => Math.hypot(s.x2 - s.x1, s.y2 - s.y1) > EPS);
	if (ax < EPS || ay < EPS)
		return diagonal ? [] : [[seg(a, b)]];
	const sx = Math.sign(dx);
	const sy = Math.sign(dy);
	const c = Math.min(ax, ay, CHAMFER * t.width);
	if (!diagonal) {
		const out: Track[][] = [
			path(a, [b[0] - sx * c, a[1]], [b[0], a[1] + sy * c], b),
			path(a, [a[0], b[1] - sy * c], [a[0] + sx * c, b[1]], b),
		];
		if (Math.abs(ax - ay) < EPS && ax <= CHAMFER * t.width + EPS)
			out.unshift([seg(a, b)]);
		return out;
	}
	const d = Math.min(ax, ay);
	const diag: Point = [sx * d, sy * d];
	return [[b[0] - diag[0], b[1] - diag[1]] as Point, [a[0] + diag[0], a[1] + diag[1]] as Point].map(m => path(a, m, b));
}

function chains(tracks: Track[], fixed: (p: Point) => boolean): Array<{ points: Point[]; width: number; layer: Track['layer'] }> {
	const at = new Map<string, Track[]>();
	for (const t of tracks) {
		for (const p of ends(t))
			at.set(key(p), [...at.get(key(p)) ?? [], t]);
	}
	const stop = (p: Point, from: Track) => {
		const here = at.get(key(p))!;
		return here.length !== 2 || fixed(p) || here.some(t => t.width !== from.width);
	};
	const used = new Set<Track>();
	const out: Array<{ points: Point[]; width: number; layer: Track['layer'] }> = [];
	const walk = (start: Point, first: Track) => {
		const points: Point[] = [start];
		let t = first;
		let p = start;
		for (;;) {
			used.add(t);
			const [a, b] = ends(t);
			p = same(a, p) ? b : a;
			points.push(p);
			if (stop(p, t))
				break;
			const next = at.get(key(p))!.find(x => x !== t && !used.has(x));
			if (!next)
				break;
			t = next;
		}
		out.push({ points, width: first.width, layer: first.layer });
	};
	for (const t of tracks) {
		for (const p of ends(t)) {
			if (!used.has(t) && stop(p, t))
				walk(p, t);
		}
	}
	for (const t of tracks) {
		if (!used.has(t))
			walk(ends(t)[0], t);
	}
	return out;
}

/** 线段上离 p 最近的点和距离 */
function closest(t: Track, p: Point): { p: Point; d: number } {
	const dx = t.x2 - t.x1;
	const dy = t.y2 - t.y1;
	const len2 = dx * dx + dy * dy;
	const u = len2 ? Math.max(0, Math.min(1, ((p[0] - t.x1) * dx + (p[1] - t.y1) * dy) / len2)) : 0;
	const q: Point = [t.x1 + u * dx, t.y1 + u * dy];
	return { p: q, d: Math.hypot(q[0] - p[0], q[1] - p[1]) };
}

function keepoutGap(t: Track, [x1, y1, x2, y2]: [number, number, number, number]): number {
	const inBox = (p: Point) => p[0] >= x1 && p[0] <= x2 && p[1] >= y1 && p[1] <= y2;
	const a: Point = [t.x1, t.y1];
	const b: Point = [t.x2, t.y2];
	if (inBox(a) || inBox(b))
		return 0;
	const edges: Array<[Point, Point]> = [[[x1, y1], [x2, y1]], [[x2, y1], [x2, y2]], [[x2, y2], [x1, y2]], [[x1, y2], [x1, y1]]];
	const cross = (p: Point, q: Point, r: Point) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
	if (edges.some(([p, q]) => cross(a, b, p) * cross(a, b, q) < 0 && cross(p, q, a) * cross(p, q, b) < 0))
		return 0;
	const seg = (p: Point, q: Point): Track => ({ ...t, x1: p[0], y1: p[1], x2: q[0], y2: q[1] });
	return Math.min(...edges.flatMap(([p, q]) => [closest(t, p).d, closest(seg(p, q), a).d, closest(seg(p, q), b).d]));
}

function split(t: Track, points: Point[]): Track[] {
	const dx = t.x2 - t.x1;
	const dy = t.y2 - t.y1;
	const len2 = dx * dx + dy * dy;
	if (!len2)
		return [t];
	const cuts = points
		.map(p => ({ p, u: ((p[0] - t.x1) * dx + (p[1] - t.y1) * dy) / len2 }))
		.filter(({ p, u }) => u > 1e-6 && u < 1 - 1e-6 && Math.hypot(t.x1 + u * dx - p[0], t.y1 + u * dy - p[1]) < EPS)
		.sort((a, b) => a.u - b.u);
	if (!cuts.length)
		return [t];
	const out: Track[] = [];
	let from: Point = [t.x1, t.y1];
	for (const { p } of cuts) {
		if (!same(from, p))
			out.push({ ...t, x1: from[0], y1: from[1], x2: p[0], y2: p[1] });
		from = p;
	}
	out.push({ ...t, x1: from[0], y1: from[1] });
	return out;
}

function ends(t: Track): [Point, Point] {
	return [[t.x1, t.y1], [t.x2, t.y2]];
}

function key(p: Point): string {
	return `${Math.round(p[0] / EPS)},${Math.round(p[1] / EPS)}`;
}

function same(a: Point, b: Point): boolean {
	return Math.abs(a[0] - b[0]) < EPS && Math.abs(a[1] - b[1]) < EPS;
}

function collinear(a: Point, b: Point, c: Point): boolean {
	const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
	const dot = (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]);
	return Math.abs(cross) < EPS * EPS * 100 && dot > 0;
}

function trackCopper(t: Track): Copper {
	const r = t.width / 2;
	return { what: 'track', net: t.net!, layers: [t.layer], shape: { kind: 'capsule', x1: t.x1, y1: t.y1, x2: t.x2, y2: t.y2, r }, box: [Math.min(t.x1, t.x2) - r, Math.min(t.y1, t.y2) - r, Math.max(t.x1, t.x2) + r, Math.max(t.y1, t.y2) + r] };
}

function onPad(p: Point, c: Copper, layer: Track['layer']): boolean {
	if (c.layers !== 'all' && !c.layers.includes(layer))
		return false;
	return p[0] >= c.box[0] - EPS && p[0] <= c.box[2] + EPS && p[1] >= c.box[1] - EPS && p[1] <= c.box[3] + EPS;
}

function inside(t: Track, o: Board['outline'], clearance: number): boolean {
	if (!o)
		return true;
	const m = clearance + t.width / 2;
	return Math.min(t.x1, t.x2) >= o[0] + m && Math.max(t.x1, t.x2) <= o[2] - m && Math.min(t.y1, t.y2) >= o[1] + m && Math.max(t.y1, t.y2) <= o[3] - m;
}

function clear(t: Track, copper: Copper[], layers: string[], clearance: number): boolean {
	const self = trackCopper(t);
	return copper.every(c => c.net === t.net
		|| boxGap(c.box, self.box) >= clearance
		|| !sharedLayers(c, self, layers).length
		|| gap(c.shape, self.shape).d >= clearance);
}
