import type { Brick, BrickCategory, PlaceHint, Pt } from '@jlc-magpie/bricks';
import type { Board, BoardComponent } from '@jlc-magpie/model';
import type { PlaceRequest } from './board-view';
import type { Piece, PolishScore } from './layout-polish';
import { bbox, inset, perimeter, pointInPolygon, slotsAlong } from '@jlc-magpie/bricks';
import { bodyOf, withMoves } from '@jlc-magpie/core';
import { facing } from './board-edge';
import { CORE_GAP, polish } from './layout-polish';

export type Box = [number, number, number, number];
type Side = 'left' | 'bottom' | 'right' | 'top';
export type Spot = Side | 'center' | 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
export const SPOTS: Spot[] = ['left', 'right', 'top', 'bottom', 'center', 'top-left', 'top-right', 'bottom-left', 'bottom-right'];

export type BrickParts = Map<string, Array<{ key: string; unit?: number; ref: string }>>;
export type BrickRoles = Map<string, { category: BrickCategory; place?: PlaceHint }>;

export interface LayoutTextRequest {
	/** 字的宽高比 */
	aspect: number;
	/** 最高多少 mm，放不下自动缩小 */
	height: number;
	/** 最矮多少 mm，再小就不印了 */
	min: number;
}

export interface BrickLayoutOptions {
	/** 灯离板边多远 */
	margin?: number;
	/** 印的大字：先占地方，别的件让着它 */
	title?: LayoutTextRequest;
	small?: LayoutTextRequest;
	/** 件和件之间留多少走线的空 */
	gap?: number;
	/** 灯串：沿板边一圈，还是在上面排成行 */
	lights?: 'ring' | 'row';
	/** 用户点名要放在哪：积木实例 → 方位 */
	spots?: Record<string, Spot>;
	antenna?: boolean;
	wishes?: PlaceWish[];
	hold?: Map<string, PlaceRequest>;
	heavy?: string[];
	/** 零件多的板子摆完再磨多少步，0 不磨 */
	polish?: number;
	onPolish?: (before: PolishScore, after: PolishScore) => void;
	/** 上次的大字印在哪：还空着就不挪 */
	holdTitle?: TextSpot;
}

export interface PlaceWish {
	ref: string;
	x?: number;
	y?: number;
	angle?: number;
	/** 挨着这个件 */
	near?: string;
	/** 靠哪边 */
	side?: Spot;
}

export interface TextSpot { x: number; y: number; width: number; height: number }

export interface BrickLayout {
	requests: PlaceRequest[];
	title?: TextSpot;
	small?: TextSpot;
	/** 供电插座朝哪边 */
	plugSide?: Side;
	/** 不能铺铜走线的地方（天线下面） */
	keepouts: Box[];
	quiet?: Array<{ box: Box; nets: string[] }>;
	/** 插上去的屏幕盖住的地方 */
	covers: Box[];
	/** 放不下的件；空的才算成功 */
	unplaced: string[];
}

interface Shape { body: Box; pads: Array<{ number: string; x: number; y: number; w: number; h: number; net?: string }>; extent: Box }
const COPPER_TO_EDGE = 0.35;
const TURNS = [0, 90, 180, 270];
const CLUSTER_GRID = 7;
const CLUSTER_REACH = 14;
const FORMATION = 14;
const NUDGE = 8;
const EXACT = 1.5;
const DENSE_PADS = 20;
const LANE_SIGNALS = 4;
const LANE = 2.5;
const HALO = 2.2;
const FINE_PITCH = 0.65;
const POLISH_STEPS = 240000;
const BIG_CAP = 25;

const CROWDED = 60;
const DETOUR = 12;
/** 大电流离磁传感器至少这么远（mm） */
const QUIET = 3;

const cores = new WeakMap<Pt[], { x: number; y: number; r: number }>();
function coreOf(poly: Pt[]) {
	let core = cores.get(poly);
	if (!core) {
		const [x0, y0, x1, y1] = bbox(poly);
		const [x, y] = [(x0 + x1) / 2, (y0 + y1) / 2];
		const toEdge = poly.map(([ax, ay], i) => {
			const [bx, by] = poly[(i + 1) % poly.length]!;
			const t = Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2 || 1)));
			return Math.hypot(ax + t * (bx - ax) - x, ay + t * (by - ay) - y);
		});
		cores.set(poly, core = { x, y, r: pointInPolygon([x, y], poly) ? Math.min(...toEdge) - 0.001 : 0 });
	}
	return core;
}
function inside(b: Box, poly: Pt[]) {
	const [x0, y0, x1, y1] = b;
	const { x, y, r } = coreOf(poly);
	if (Math.max(x1 - x, x - x0) ** 2 + Math.max(y1 - y, y - y0) ** 2 < r * r)
		return true;
	const samples: Pt[] = [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [(x0 + x1) / 2, y0], [(x0 + x1) / 2, y1], [x0, (y0 + y1) / 2], [x1, (y0 + y1) / 2]];
	return samples.every(p => pointInPolygon(p, poly)) && !poly.some(([x, y]) => x > x0 && x < x1 && y > y0 && y < y1);
}
const grow = (b: Box, d: number): Box => [b[0] - d, b[1] - d, b[2] + d, b[3] + d];
const hits = (a: Box, b: Box) => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
const shift = (b: Box, x: number, y: number): Box => [b[0] + x, b[1] + y, b[2] + x, b[3] + y];
const round = (v: number) => Number(v.toFixed(2));

function shapeAt(board: Board, c: BoardComponent, angle: number): Shape {
	const t = withMoves(board, [{ ref: c.ref, x: c.x, y: c.y, angle }]).components.find(x => x.ref === c.ref)!;
	const b = bodyOf(t);
	const [mx, my] = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
	const body = shift(b, -mx, -my);
	const extent: Box = [...body];
	for (const p of t.pads) {
		extent[0] = Math.min(extent[0], p.x - p.width / 2 - mx);
		extent[1] = Math.min(extent[1], p.y - p.height / 2 - my);
		extent[2] = Math.max(extent[2], p.x + p.width / 2 - mx);
		extent[3] = Math.max(extent[3], p.y + p.height / 2 - my);
	}
	return { body, extent, pads: t.pads.map(p => ({ number: p.number, x: p.x - mx, y: p.y - my, w: p.width, h: p.height, net: p.net })) };
}

function edgeAt(outline: Pt[], side: Side, at: number): number | undefined {
	const vertical = side === 'bottom' || side === 'top';
	const cross: number[] = [];
	for (let i = 0; i < outline.length; i++) {
		const a = outline[i]!;
		const b = outline[(i + 1) % outline.length]!;
		const [u0, v0] = vertical ? a : [a[1], a[0]];
		const [u1, v1] = vertical ? b : [b[1], b[0]];
		if ((u0 > at) !== (u1 > at))
			cross.push(v0 + (at - u0) * (v1 - v0) / (u1 - u0));
	}
	if (!cross.length)
		return undefined;
	return side === 'bottom' || side === 'left' ? Math.min(...cross) : Math.max(...cross);
}

/** 点到板边最近有多远 */
function toEdge([x, y]: Pt, outline: Pt[]): number {
	return Math.min(...outline.map(([ax, ay], i) => {
		const [bx, by] = outline[(i + 1) % outline.length]!;
		const [dx, dy] = [bx - ax, by - ay];
		const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
		return Math.hypot(x - ax - t * dx, y - ay - t * dy);
	}));
}

export function mouthOf(c: BoardComponent): Side | undefined {
	const side = facing(c);
	if (side || c.pads.length < 4)
		return side;
	const area = (p: BoardComponent['pads'][number]) => p.width * p.height;
	const [a, b, ...row] = [...c.pads].sort((p, q) => area(q) - area(p));
	if (area(a!) - area(b!) > 0.01 || area(b!) - area(row[0]!) < 0.01)
		return undefined;
	const spread = (k: 'x' | 'y') => Math.max(...row.map(p => p[k])) - Math.min(...row.map(p => p[k]));
	const [along, across] = spread('x') > spread('y') ? ['x', 'y'] as const : ['y', 'x'] as const;
	const [lo, hi] = [Math.min(...row.map(p => p[along])), Math.max(...row.map(p => p[along]))];
	const depth = [a!, b!].map(p => p[across] - row[0]![across]);
	if (spread(across) > 0.3 || Math.min(a![along], b![along]) >= lo || Math.max(a![along], b![along]) <= hi || Math.abs(depth[0]! - depth[1]!) > 0.3 || Math.abs(depth[0]!) < 1)
		return undefined;
	return across === 'y' ? depth[0]! < 0 ? 'bottom' : 'top' : depth[0]! < 0 ? 'left' : 'right';
}

function placePlug(board: Board, c: BoardComponent, outline: Pt[], blocked: (box: Box) => boolean, wish?: Spot, target?: Pt, turn?: number): { request: PlaceRequest; shape: Shape; side: Side } | undefined {
	const [, , w, h] = bbox(outline);
	const bias: Record<Side, number> = { bottom: 0, left: 2.5, right: 2.5, top: 5 };
	for (const side of Object.keys(bias) as Side[]) {
		if (wish?.split('-').includes(side))
			bias[side] = -20;
	}
	let best: { cost: number; request: PlaceRequest; shape: Shape; side: Side } | undefined;
	for (const angle of turn === undefined ? TURNS : [turn]) {
		const turned = withMoves(board, [{ ref: c.ref, x: c.x, y: c.y, angle }]).components.find(x => x.ref === c.ref)!;
		const side = mouthOf(turned);
		if (!side)
			continue;
		const shape = shapeAt(board, c, angle);
		const vertical = side === 'bottom' || side === 'top';
		const half = vertical ? shape.extent[2] : shape.extent[3];
		const backs = facing(turned) ? [0, 0.2, 0.4, 0.6] : [0, 0.2, 0.4, 0.6, 0.8, 1, 1.2, 1.4];
		const span = vertical ? w : h;
		for (let at = half + 1; at <= span - half - 1; at += 0.5) {
			const samples = Array.from({ length: 9 }, (_, i) => edgeAt(outline, side, at - half + (2 * half * i) / 8));
			if (samples.includes(undefined))
				continue;
			const [lo, hi] = [Math.min(...samples as number[]), Math.max(...samples as number[])];
			if (hi - lo > 2.2)
				continue;
			const y = side === 'bottom' ? lo - shape.body[1] : side === 'top' ? hi - shape.body[3] : side === 'left' ? lo - shape.body[0] : hi - shape.body[2];
			const cost = (hi - lo) * 3 + bias[side] + (target ? Math.hypot((vertical ? at : y) - target[0], (vertical ? y : at) - target[1]) * 2 : Math.abs(at - span / 2) * 0.05);
			for (const back of backs) {
				if (best && cost + back * 2 >= best.cost)
					break;
				const inward = side === 'bottom' || side === 'left' ? y + back : y - back;
				const [px, py] = vertical ? [at, inward] : [inward, at];
				if (blocked(shift(shape.extent, px, py)))
					break;
				const corners = shape.pads.flatMap(p => [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]): Pt => [px + p.x + i! * p.w / 2, py + p.y + j! * p.h / 2]));
				if (corners.every(p => pointInPolygon(p, outline) && toEdge(p, outline) >= COPPER_TO_EDGE)) {
					best = { cost: cost + back * 2, request: { ref: c.ref, x: px, y: py, angle }, shape, side };
					break;
				}
			}
		}
	}
	return best;
}

function square(angle: number): number {
	return (Math.round(angle / 90) * 90 + 720) % 360;
}

function antennaOf(s: Shape): { side: Side; depth: number } | undefined {
	if (!s.pads.length)
		return undefined;
	const pad: Box = [Math.min(...s.pads.map(p => p.x - p.w / 2)), Math.min(...s.pads.map(p => p.y - p.h / 2)), Math.max(...s.pads.map(p => p.x + p.w / 2)), Math.max(...s.pads.map(p => p.y + p.h / 2))];
	const gaps: Array<[Side, number]> = [['left', pad[0] - s.body[0]], ['bottom', pad[1] - s.body[1]], ['right', s.body[2] - pad[2]], ['top', s.body[3] - pad[3]]];
	const [side, depth] = gaps.sort((a, b) => b[1] - a[1])[0]!;
	return depth >= 3 ? { side, depth } : undefined;
}

/** 方位对应板上哪个点（占宽、高的几成） */
const ANCHOR: Record<Spot, [number, number]> = {
	'left': [0.12, 0.5],
	'right': [0.88, 0.5],
	'top': [0.5, 0.88],
	'bottom': [0.5, 0.12],
	'center': [0.5, 0.5],
	'top-left': [0.12, 0.88],
	'top-right': [0.88, 0.88],
	'bottom-left': [0.12, 0.12],
	'bottom-right': [0.88, 0.12],
};

/** 没写摆放提示的积木按类别来 */
function hintOf(role: { category: BrickCategory; place?: PlaceHint } | undefined): PlaceHint {
	const base: PlaceHint = role?.category === 'input' ? { reach: true } : role?.category === 'light' ? { reach: true } : {};
	return { ...base, ...role?.place };
}

export function rolesOf(instances: Array<{ id: string; brick: string }>, lookup: (id: string) => Brick | undefined): BrickRoles {
	return new Map(instances.flatMap(({ id, brick }) => {
		const b = lookup(brick);
		return b ? [[id, { category: b.category, ...b.place && { place: b.place } }] as const] : [];
	}));
}

function isBareChip({ pads }: BoardComponent): boolean {
	return pads.length >= DENSE_PADS && pads.some((p, i) => i > 0 && Math.hypot(p.x - pads[i - 1]!.x, p.y - pads[i - 1]!.y) <= FINE_PITCH);
}

export function layoutBricks(board: Board, bricks: BrickParts, roles: BrickRoles, outline: Pt[], options: BrickLayoutOptions = {}): BrickLayout {
	const margin = options.margin ?? 3;
	const gap = options.gap ?? 0.8;
	const spots = options.spots ?? {};
	const byRef = new Map(board.components.map(c => [c.ref, c]));
	const instanceOf = new Map([...bricks].flatMap(([id, parts]) => parts.map(p => [p.ref, { id, ...p }] as const)));
	const hints = new Map([...bricks.keys()].map(id => [id, hintOf(roles.get(id))]));
	const [, , W, H] = bbox(outline);
	const usable = inset(outline, 0.6) ?? outline;
	const taken: Array<{ box: Box; gap: number; core?: string }> = [];
	const pads: Array<{ x: number; y: number; net: string; ref: string }> = [];
	const requests: PlaceRequest[] = [];
	/** 每个件在 taken 里排第几 */
	const seat = new Map<string, number>();
	const done = new Set<string>();
	const unplaced: string[] = [];
	const keepouts: Box[] = [];
	const covers: Box[] = [];
	const cache = new Map<string, Shape>();
	const shapeOf = (ref: string, angle: number) => {
		const key = `${ref}@${angle}`;
		let s = cache.get(key);
		if (!s)
			cache.set(key, s = shapeAt(board, byRef.get(ref)!, angle));
		return s;
	};
	const sizeOf = (ref: string) => {
		const b = shapeOf(ref, 0).extent;
		return (b[2] - b[0]) * (b[3] - b[1]);
	};
	const netSize = new Map<string, number>();
	for (const c of board.components) {
		for (const p of c.pads) {
			if (p.net)
				netSize.set(p.net, (netSize.get(p.net) ?? 0) + 1);
		}
	}
	const isGround = (net: string) => /^[ADP]?GND/i.test(net);
	const crowded = instanceOf.size > CROWDED;
	const leaving = new Map<string, Set<string>>();
	const leavingOf = (ref: string) => {
		let nets = leaving.get(ref);
		if (!nets) {
			const own = byRef.get(ref)!.pads;
			const dense = crowded && own.length >= DENSE_PADS && own.some(p => p.net && options.heavy?.includes(p.net));
			const elsewhere = (net: string) => board.components.some(c => c.ref !== ref && instanceOf.get(c.ref)?.id !== instanceOf.get(ref)?.id && c.pads.some(p => p.net === net));
			nets = new Set(dense ? own.flatMap(p => (p.net && !isGround(p.net) && !options.heavy?.includes(p.net) && (netSize.get(p.net) ?? 0) <= 6 && elsewhere(p.net) ? [p.net] : [])) : []);
			leaving.set(ref, nets);
		}
		return nets;
	};
	const outward = (s: Shape, p: Shape['pads'][number]): Pt | undefined => {
		const [x1, y1, x2, y2] = s.extent;
		const [near, out] = ([[p.x - p.w / 2 - x1, [-1, 0]], [x2 - p.x - p.w / 2, [1, 0]], [p.y - p.h / 2 - y1, [0, -1]], [y2 - p.y - p.h / 2, [0, 1]]] as Array<[number, Pt]>).sort((a, b) => a[0] - b[0])[0]!;
		return near < 1 ? out : undefined;
	};
	const lanes: Box[] = [];
	const lanesOf = (ref: string, s: Shape, x: number, y: number): Box[] => {
		const nets = leavingOf(ref);
		const sides = new Map<string, Array<Shape['pads'][number]>>();
		for (const p of nets.size ? s.pads.filter(p => p.net && nets.has(p.net)) : []) {
			const out = outward(s, p);
			if (out)
				sides.set(out.join(), [...sides.get(out.join()) ?? [], p]);
		}
		return [...sides].filter(([, pins]) => pins.length >= LANE_SIGNALS).map(([side, pins]) => {
			const [dx, dy] = side.split(',').map(Number) as Pt;
			const [l, b, r, t] = [Math.min(...pins.map(p => p.x - p.w / 2)), Math.min(...pins.map(p => p.y - p.h / 2)), Math.max(...pins.map(p => p.x + p.w / 2)), Math.max(...pins.map(p => p.y + p.h / 2))];
			const e = s.extent;
			const box: Box = dx ? [dx > 0 ? e[2] : e[0] - LANE, b, dx > 0 ? e[2] + LANE : e[0], t] : [l, dy > 0 ? e[3] : e[1] - LANE, r, dy > 0 ? e[3] + LANE : e[1]];
			return shift(box, x, y);
		});
	};
	const quiet: Array<{ box: Box; nets: string[] }> = [];
	const heavyPads = (ref: string) => byRef.get(ref)!.pads.filter(p => p.net && options.heavy?.includes(p.net)).length;
	const blocksLane = (ref: string, s: Shape, x: number, y: number) => {
		const box = shift(s.extent, x, y);
		return (quiet.some(q => hits(box, q.box)) && heavyPads(ref) > 0) || lanes.some(l => hits(box, l)) || lanesOf(ref, s, x, y).some(l => taken.some(t => hits(t.box, l)));
	};
	const put = (request: PlaceRequest, shape: Shape, own = gap) => {
		requests.push({ ...request, x: round(request.x), y: round(request.y) });
		done.add(request.ref);
		seat.set(request.ref, taken.length);
		taken.push({ box: shift(shape.extent, request.x, request.y), gap: own });
		lanes.push(...lanesOf(request.ref, shape, request.x, request.y));
		for (const p of shape.pads) {
			if (p.net && !isGround(p.net))
				pads.push({ x: request.x + p.x, y: request.y + p.y, net: p.net, ref: request.ref });
		}
	};
	const free = (box: Box, own: number, id?: string) => !taken.some(t => hits(grow(box, Math.max(own, t.core !== undefined && t.core === id ? CORE_GAP : t.gap)), t.box)) && inside(box, usable);
	const partsOf = (id: string) => (bricks.get(id) ?? []).filter(p => byRef.has(p.ref));
	const ids = (...categories: BrickCategory[]) => [...bricks.keys()].filter(id => categories.includes(roles.get(id)?.category as BrickCategory));
	const mainOf = (id: string) => {
		const parts = partsOf(id).filter(p => p.unit === undefined);
		const big = parts.filter(p => !/^[RCL]\d/.test(p.key));
		return (big.length ? big : parts).sort((a, b) => sizeOf(b.ref) - sizeOf(a.ref))[0]?.ref;
	};

	type Cost = (x: number, y: number, s: Shape, angle: number) => number;
	let within: Box | undefined;
	const seek = (ref: string, cost: Cost, own: number, angles = TURNS, fits?: (x: number, y: number, angle: number) => boolean, exact?: Pt) => {
		interface Cell { x: number; y: number; angle: number; cost: number }
		const id = instanceOf.get(ref)?.id;
		const picky = lanes.length > 0 || quiet.length > 0 || leavingOf(ref).size > 0;
		let roomy: Cell | undefined;
		let any: Cell | undefined;
		const look = (x: number, y: number, s: Shape, angle: number, price: number) => {
			if (roomy && price >= roomy.cost)
				return;
			if (!free(shift(s.extent, x, y), own, id) || (fits && !fits(x, y, angle)))
				return;
			const cell = { x, y, angle, cost: price };
			if (!any || price < any.cost)
				any = cell;
			if (!picky || !blocksLane(ref, s, x, y))
				roomy = cell;
		};
		for (const angle of exact ? angles : []) {
			const s = shapeOf(ref, angle);
			look(exact![0], exact![1], s, angle, cost(exact![0], exact![1], s, angle) - 0.01);
		}
		for (const angle of angles) {
			const s = shapeOf(ref, angle);
			const from = (start: number, low: number) => start + Math.max(0, Math.ceil((low - start) / 0.5)) * 0.5;
			for (let x = from(1 - s.extent[0], within?.[0] ?? 0); x <= Math.min(W - s.extent[2] - 1, within?.[2] ?? W); x += 0.5) {
				for (let y = from(1 - s.extent[1], within?.[1] ?? 0); y <= Math.min(H - s.extent[3] - 1, within?.[3] ?? H); y += 0.5)
					look(x, y, s, angle, cost(x, y, s, angle));
			}
		}
		const found = roomy ?? (within ? undefined : any);
		return found && { request: { ref, x: found.x, y: found.y, angle: found.angle } satisfies PlaceRequest, shape: shapeOf(ref, found.angle) };
	};
	/** 用户点了名的往那边靠 */
	const toward = (id: string, weight = 1): Cost | undefined => {
		const spot = spots[id];
		if (!spot)
			return undefined;
		const [ax, ay] = ANCHOR[spot];
		return (x, y) => Math.hypot(x - W * ax, y - H * ay) * weight;
	};

	const endsOf = (refs: string[]) => {
		const me = instanceOf.get(refs[0]!);
		const ends = new Map<string, { at: Array<{ x: number; y: number }>; weight: number }>();
		for (const net of new Set(refs.flatMap(ref => byRef.get(ref)!.pads.map(p => p.net)))) {
			if (!net || isGround(net))
				continue;
			const all = pads.filter(p => p.net === net);
			const friends = all.filter((p) => {
				const other = instanceOf.get(p.ref);
				return me && other && me.id === other.id && me.unit === other.unit;
			});
			const heavy = options.heavy?.includes(net);
			if (friends.length)
				ends.set(net, { at: friends, weight: heavy ? 5 : 3 });
			else if (all.length)
				ends.set(net, { at: all, weight: heavy ? 2.5 : (netSize.get(net) ?? 0) > 6 ? 0.3 : 1.5 });
		}
		return ends;
	};
	const reachOf = (ref: string, s: Shape, p: Shape['pads'][number], x: number, y: number, at: Array<{ x: number; y: number }>) => {
		let near = Infinity;
		let to: { x: number; y: number } | undefined;
		for (const q of at) {
			const d = Math.abs(x + p.x - q.x) + Math.abs(y + p.y - q.y);
			if (d < near)
				[near, to] = [d, q];
		}
		const way = leavingOf(ref).has(p.net!) ? outward(s, p) : undefined;
		return way && to && way[0] * (to.x - x - p.x) + way[1] * (to.y - y - p.y) < 0 ? near + DETOUR : near;
	};
	/** 到已经摆好的件要拉多长的线 */
	const wireCost = (ref: string): Cost => {
		const ends = endsOf([ref]);
		return (x, y, s) => {
			let sum = Math.hypot(x - W / 2, y - H / 2) * 0.02;
			for (const p of s.pads) {
				const end = p.net ? ends.get(p.net) : undefined;
				if (end)
					sum += reachOf(ref, s, p, x, y, end.at) * end.weight;
			}
			return sum;
		};
	};
	const uncovered = (ref: string) => !covers.length ? undefined : (x: number, y: number, angle: number) => !covers.some(c => hits(shift(shapeOf(ref, angle).extent, x, y), c));
	const tall = (ref: string) => {
		const key = instanceOf.get(ref)?.key ?? '';
		return /^K\d/.test(key) || (/^C\d/.test(key) && sizeOf(ref) > BIG_CAP);
	};
	const settle = (ref: string | undefined, own = gap, cost?: Cost, wanted?: (x: number, y: number, angle: number) => boolean, angles = TURNS, mustFit = false) => {
		if (!ref || !byRef.has(ref) || done.has(ref) || unplaced.includes(ref))
			return undefined;
		const fits = wanted ?? (tall(ref) ? uncovered(ref) : undefined);
		const found = seek(ref, cost ?? wireCost(ref), own, angles, fits) ?? (fits && !mustFit && !(within && tall(ref)) ? seek(ref, cost ?? wireCost(ref), own, angles) : undefined);
		if (found)
			put(found.request, found.shape, own);
		else
			unplaced.push(ref);
		return found;
	};

	const coverAt = (cover: NonNullable<PlaceHint['cover']>, x: number, y: number): Box => [x - cover.width / 2, y + cover.above - cover.height, x + cover.width / 2, y + cover.above];
	/** 天线前面到板边这一块 */
	const zone = (ref: string, x: number, y: number, angle: number): { box: Box; strip: Box; gapToEdge: number } | undefined => {
		const s = shapeOf(ref, angle);
		const a = antennaOf(s);
		if (!a)
			return undefined;
		const b = shift(s.body, x, y);
		const reach = 6;
		const limit = a.side === 'left' ? edgeAt(outline, 'left', y) : a.side === 'right' ? edgeAt(outline, 'right', y) : edgeAt(outline, a.side, x);
		const edge = limit ?? (a.side === 'left' || a.side === 'bottom' ? 0 : a.side === 'right' ? W : H);
		const gapToEdge = Math.max(0, a.side === 'left' ? b[0] - edge : a.side === 'bottom' ? b[1] - edge : a.side === 'right' ? edge - b[2] : edge - b[3]);
		const out = Math.min(reach, gapToEdge);
		const strip: Box = a.side === 'left' ? [b[0], b[1], b[0] + a.depth - 0.3, b[3]] : a.side === 'bottom' ? [b[0], b[1], b[2], b[1] + a.depth - 0.3] : a.side === 'right' ? [b[2] - a.depth + 0.3, b[1], b[2], b[3]] : [b[0], b[3] - a.depth + 0.3, b[2], b[3]];
		const box: Box = a.side === 'left' ? [b[0] - out, b[1], strip[2], b[3]] : a.side === 'bottom' ? [b[0], b[1] - out, b[2], strip[3]] : a.side === 'right' ? [strip[0], b[1], b[2] + out, b[3]] : [b[0], strip[1], b[2], b[3] + out];
		return { box, strip, gapToEdge };
	};
	const clearAntenna = (ref: string) => {
		const at = requests.find(r => r.ref === ref)!;
		const z = options.antenna ? zone(ref, at.x, at.y, at.angle ?? 0) : undefined;
		if (!z)
			return;
		const body = taken.findIndex(t => hits(t.box, shift(shapeOf(ref, at.angle ?? 0).body, at.x, at.y)));
		const clear = taken.some((t, i) => i !== body && hits(t.box, z.box)) ? z.strip : z.box;
		taken.push({ box: clear, gap: 0 });
		keepouts.push(clear.map(round) as Box);
	};
	const claim = (ref: string) => {
		const id = instanceOf.get(ref)?.id;
		if (!id)
			return;
		const cover = hints.get(id)!.cover;
		const at = requests.find(r => r.ref === ref)!;
		if (cover && partsOf(id).find(p => p.key === cover.part)?.ref === ref)
			covers.push(coverAt(cover, at.x, at.y));
		if (roles.get(id)?.category === 'mcu' && mainOf(id) === ref)
			clearAntenna(ref);
	};
	const plugs = [...bricks.keys()].flatMap(id => partsOf(id)
		.filter(p => /^J\d/.test(p.key) && hints.get(id)!.cover?.part !== p.key && hints.get(id)!.edge?.[p.key] !== 'near' && (hints.get(id)!.edge?.[p.key] === 'plug' || facing(byRef.get(p.ref)!)))
		.map(p => ({ id, ref: p.ref })));
	const isPlug = (ref: string) => plugs.some(p => p.ref === ref);
	const blockedPlug = (box: Box) => taken.some(t => hits(grow(box, Math.max(0.9, t.gap)), t.box));
	let plugSide: Side | undefined;

	const hold = options.hold ?? new Map<string, PlaceRequest>();
	const wishes = (options.wishes ?? []).filter(w => byRef.has(w.ref));
	const follow = new Set<string>();
	for (const w of wishes) {
		const id = instanceOf.get(w.ref)?.id;
		if (id && mainOf(id) === w.ref)
			partsOf(id).filter(p => p.unit === undefined && p.ref !== w.ref && !isPlug(p.ref) && !wishes.some(o => o.ref === p.ref)).forEach(p => follow.add(p.ref));
	}
	const boxOf = (r: PlaceRequest) => shift(shapeOf(r.ref, square(r.angle ?? 0)).extent, r.x, r.y);
	const staying = (ref: string, near?: string) => [...hold.values()].filter(r => byRef.has(r.ref) && r.ref !== ref && !done.has(r.ref) && (r.ref === near || (!follow.has(r.ref) && !wishes.some(o => o.ref === r.ref) && sizeOf(r.ref) > sizeOf(ref))));
	const bring = (lead: PlaceRequest, from: PlaceRequest) => {
		const turn = square((lead.angle ?? 0) - (from.angle ?? 0));
		const [cos, sin] = [[1, 0], [0, 1], [-1, 0], [0, -1]][turn / 90]! as Pt;
		const mates = partsOf(instanceOf.get(lead.ref)!.id).filter(p => follow.has(p.ref) && hold.has(p.ref) && !done.has(p.ref)).sort((a, b) => sizeOf(b.ref) - sizeOf(a.ref));
		for (const { ref } of mates) {
			const old = hold.get(ref)!;
			const [dx, dy] = [old.x - from.x, old.y - from.y];
			// 离得远的本来就没贴着它，不用跟
			if (Math.hypot(dx, dy) > FORMATION)
				continue;
			const next = { ref, x: lead.x + dx * cos - dy * sin, y: lead.y + dx * sin + dy * cos, angle: square((old.angle ?? 0) + turn) };
			const box = boxOf(next);
			if (!inside(box, usable) || taken.some(t => hits(grow(box, 0.1), t.box)) || staying(ref).some(r => hits(grow(box, 0.1), boxOf(r))))
				continue;
			put(next, shapeOf(ref, next.angle), 0.45);
			claim(ref);
		}
	};
	for (const w of wishes) {
		const old = hold.get(w.ref);
		const friend = w.near ? requests.find(r => r.ref === w.near) ?? hold.get(w.near) : undefined;
		const spot = w.side && ANCHOR[w.side];
		const target: Pt | undefined = w.x !== undefined && w.y !== undefined ? [w.x, w.y] : friend ? [friend.x, friend.y] : spot ? [W * spot[0], H * spot[1]] : old && [old.x, old.y];
		const turn = w.angle === undefined ? undefined : square(w.angle);
		if (isPlug(w.ref)) {
			const found = placePlug(board, byRef.get(w.ref)!, outline, blockedPlug, w.side, target, turn);
			if (found) {
				put(found.request, found.shape, 0.9);
				plugSide ??= found.side;
				continue;
			}
		}
		const wire = wireCost(w.ref);
		const look = (keep: PlaceRequest[]) => {
			const n = taken.length;
			taken.push(...keep.map(r => ({ box: boxOf(r), gap: Math.max(0.5, gap - 0.35) })));
			const spot = seek(w.ref, (x, y, shape, angle) => (target ? Math.hypot(x - target[0], y - target[1]) * 3 : 0) + wire(x, y, shape, angle) * 0.05 + (old && turn === undefined && angle !== (old.angle ?? 0) ? 4 : 0), 0.5, turn === undefined ? TURNS : [turn], undefined, target && w.x !== undefined ? target : undefined);
			taken.length = n;
			return spot;
		};
		const keep = staying(w.ref, w.near);
		let found = look(keep);
		const near = byRef.get(w.ref)!.pads.length > 2 ? EXACT : NUDGE;
		if (!found || ((w.x !== undefined || w.side === 'center') && Math.hypot(found.request.x - target![0], found.request.y - target![1]) > near))
			found = look(keep.filter(r => r.ref === w.near)) ?? found;
		if (found) {
			put(found.request, found.shape);
			claim(w.ref);
			if (old && follow.size && mainOf(instanceOf.get(w.ref)?.id ?? '') === w.ref)
				bring(requests.at(-1)!, old);
		}
	}
	const bumped: PlaceRequest[] = [];
	const stays = [...hold.values()].filter(r => byRef.has(r.ref) && !done.has(r.ref) && !follow.has(r.ref)).sort((a, b) => sizeOf(b.ref) - sizeOf(a.ref));
	for (const r of stays) {
		if (follow.has(r.ref))
			continue;
		const angle = r.angle ?? 0;
		const shape = shapeOf(r.ref, angle);
		const box = shift(shape.extent, r.x, r.y);
		if (taken.some(t => hits(grow(box, Math.max(0.1, t.gap - 0.35)), t.box))) {
			bumped.push(r);
			// 芯片要挪，它的小件跟着一起挪
			const id = instanceOf.get(r.ref)?.id;
			if (id && mainOf(id) === r.ref && byRef.get(r.ref)!.pads.length > 2)
				partsOf(id).filter(p => p.unit === undefined && p.ref !== r.ref && !done.has(p.ref) && !isPlug(p.ref)).forEach(p => follow.add(p.ref));
			continue;
		}
		if (isPlug(r.ref)) {
			const side = mouthOf(withMoves(board, [{ ref: r.ref, x: byRef.get(r.ref)!.x, y: byRef.get(r.ref)!.y, angle }]).components.find(c => c.ref === r.ref)!);
			const edge = side && edgeAt(outline, side, side === 'left' || side === 'right' ? r.y : r.x);
			const reach = side === 'left' ? shape.body[0] + r.x : side === 'bottom' ? shape.body[1] + r.y : side === 'right' ? shape.body[2] + r.x : shape.body[3] + r.y;
			if (!side || edge === undefined || Math.abs(edge - reach) > 1.5)
				continue;
			plugSide ??= side;
		}
		else {
			const z = options.antenna && roles.get(instanceOf.get(r.ref)?.id ?? '')?.category === 'mcu' && mainOf(instanceOf.get(r.ref)!.id) === r.ref ? zone(r.ref, r.x, r.y, angle) : undefined;
			if (!inside(box, usable) || (z && z.gapToEdge > 3))
				continue;
		}
		put(r, shape, 0.45);
		claim(r.ref);
	}
	for (const r of bumped.filter(r => byRef.get(r.ref)!.pads.length > 2 && !isPlug(r.ref) && instanceOf.get(r.ref)?.unit === undefined && !spots[instanceOf.get(r.ref)?.id ?? ''])) {
		const wire = wireCost(r.ref);
		if (settle(r.ref, 0.5, (x, y, s, angle) => Math.hypot(x - r.x, y - r.y) * 3 + wire(x, y, s, angle) * 0.05 + (angle === square(r.angle ?? 0) ? 0 : 4))) {
			claim(r.ref);
			bring(requests.at(-1)!, r);
		}
	}
	let title: TextSpot | undefined;
	if (options.title && options.holdTitle) {
		const t = options.holdTitle;
		const box: Box = [t.x - t.width / 2, t.y - t.height / 2, t.x + t.width / 2, t.y + t.height / 2];
		if (Math.abs(t.width / t.height - options.title.aspect) < 0.15 * options.title.aspect && inside(box, usable) && !taken.some(o => hits(box, o.box)) && !covers.some(c => hits(box, c))) {
			title = t;
			taken.push({ box, gap: 0.5 });
		}
	}

	plugs.sort((a, b) => Number(roles.get(b.id)?.category === 'power') - Number(roles.get(a.id)?.category === 'power'));
	for (const { id, ref } of plugs) {
		if (done.has(ref))
			continue;
		const found = placePlug(board, byRef.get(ref)!, outline, blockedPlug, spots[id]);
		if (!found) {
			if (TURNS.some(angle => mouthOf(withMoves(board, [{ ref, x: byRef.get(ref)!.x, y: byRef.get(ref)!.y, angle }]).components.find(c => c.ref === ref)!)))
				unplaced.push(ref);
			else
				settle(ref, 0.9, (x, y) => toEdge([x, y], outline));
			continue;
		}
		put(found.request, found.shape, 0.9);
		plugSide ??= found.side;
	}

	const chain = ids('light').flatMap(id => partsOf(id).filter(p => p.unit !== undefined && p.key.startsWith('D')).sort((a, b) => a.unit! - b.unit!).map(p => p.ref));
	const lights = chain.some(ref => done.has(ref)) ? [] : chain;
	const path = lights.length && options.lights !== 'row' ? inset(outline, margin) : undefined;
	let slots: Array<{ x: number; y: number; angle: number }> | undefined;
	if (path) {
		const dense = slotsAlong(path, Math.max(200, Math.round(perimeter(path) * 2)));
		const ok = dense.map((s) => {
			const box = shift(shapeOf(lights[0]!, 45).extent, s.x, s.y);
			return !taken.some(t => hits(grow(box, 1.6), t.box));
		});
		const start = ok.findIndex((v, i) => v && !ok[(i - 1 + ok.length) % ok.length]);
		const run = (start < 0 ? dense : [...dense.slice(start), ...dense.slice(0, start)].filter((_, i) => ok[(i + start) % ok.length]));
		if (run.length)
			slots = lights.map((_, i) => run[Math.min(run.length - 1, Math.floor((i + 0.5) / lights.length * run.length))]!);
	}
	else if (lights.length && options.lights === 'row') {
		const pitch = 7.5;
		const reach = W - 2 * margin - 3;
		const rows = Math.ceil(lights.length / Math.max(1, Math.floor(reach / pitch) + 1));
		const perRow = Math.ceil(lights.length / rows);
		slots = lights.map((_, i) => {
			const row = Math.floor(i / perRow);
			const n = Math.min(perRow, lights.length - row * perRow);
			// 来回走，上一行的尾巴挨着下一行的头
			const k = row % 2 ? n - 1 - i % perRow : i % perRow;
			const step = Math.min(12, reach / Math.max(1, perRow - 1));
			return { x: W / 2 + (k - (perRow - 1) / 2) * step, y: H - margin - 1 - row * 6.5, angle: row % 2 ? 180 : 0 };
		});
		if (rows * 6.5 + margin > H * 0.6)
			slots = undefined;
	}
	if (slots) {
		const at = slots;
		// 灯朝哪边转，串起来的线最短
		const wire = (turn: number) => {
			let sum = 0;
			for (let i = 1; i < lights.length; i++) {
				const seen = (k: number) => shapeOf(lights[k]!, square(at[k]!.angle + turn)).pads.map(p => ({ net: p.net, x: p.x + at[k]!.x, y: p.y + at[k]!.y }));
				const [a, b] = [seen(i - 1), seen(i)];
				for (const p of a) {
					const q = b.find(o => o.net && o.net === p.net && (netSize.get(o.net) ?? 0) <= 2);
					if (q)
						sum += Math.hypot(p.x - q.x, p.y - q.y);
				}
			}
			return sum;
		};
		const turn = [...TURNS].sort((a, b) => wire(a) - wire(b))[0]!;
		lights.forEach((ref, i) => {
			const s = at[i]!;
			const angle = square(s.angle + turn);
			const shape = shapeOf(ref, angle);
			const box = shift(shape.extent, s.x, s.y);
			if (options.lights === 'row' && !free(box, 0.45))
				unplaced.push(ref);
			else
				put({ ref, x: s.x, y: s.y, angle }, shape, 0.45);
		});
	}
	else {
		unplaced.push(...lights);
	}

	for (const [id, hint] of hints) {
		const cover = hint.cover;
		const ref = cover && partsOf(id).find(p => p.key === cover.part)?.ref;
		if (!cover || !ref)
			continue;
		const boxAt = (x: number, y: number) => coverAt(cover, x, y);
		const upright = TURNS.filter((angle) => {
			const p = [...shapeOf(ref, angle).pads].sort((a, b) => Number(a.number) - Number(b.number));
			return p.length > 1 && p.at(-1)!.x - p[0]!.x > 1 && Math.abs(p.at(-1)!.y - p[0]!.y) < 0.5;
		});
		const found = settle(ref, 0.8, toward(id) ?? ((x, y) => Math.hypot(x - W / 2, y - H * 0.85)), (x, y) => {
			const box = boxAt(x, y);
			const frame: Box = [-0.5, -0.5, W + 0.5, H + 0.5];
			const visible = [...chain, ...plugs.map(p => p.ref)].some(r => requests.some(q => q.ref === r && hits(shift(shapeOf(r, q.angle ?? 0).extent, q.x, q.y), box)));
			return !visible && box[0] >= frame[0] && box[1] >= frame[1] && box[2] <= frame[2] && box[3] <= frame[3];
		}, upright.length ? upright : TURNS, true);
		if (found)
			covers.push(boxAt(found.request.x, found.request.y));
	}

	for (const [id, spot] of Object.entries(spots)) {
		const ref = spot === 'center' && roles.get(id)?.category !== 'mcu' && !hints.get(id)?.cover && !partsOf(id).some(p => p.unit !== undefined) ? mainOf(id) : undefined;
		if (!ref || isPlug(ref))
			continue;
		const wire = wireCost(ref);
		const fresh = !done.has(ref);
		if (fresh && !settle(ref, 0.8, (x, y, s, angle) => Math.hypot(x - W / 2, y - H / 2) * 10 + wire(x, y, s, angle) * 0.01))
			continue;
		const at = requests.find(r => r.ref === ref)!;
		const nets = options.heavy?.filter(net => !byRef.get(ref)!.pads.some(p => p.net === net)) ?? [];
		if (roles.get(id)?.category === 'sensor' && nets.length)
			quiet.push({ box: grow(shift(shapeOf(ref, at.angle ?? 0).extent, at.x, at.y), QUIET).map(round) as Box, nets });
		if (!fresh)
			continue;
		for (const p of partsOf(id).filter(q => !isPlug(q.ref)).sort((a, b) => sizeOf(b.ref) - sizeOf(a.ref)))
			settle(p.ref);
	}

	/** 尽量大地放一行字 */
	const writeText = (want: LayoutTextRequest, cost: (x: number, y: number) => number): TextSpot | undefined => {
		for (let height = want.height; height >= want.min; height -= 0.5) {
			const width = height * want.aspect;
			if (width > W * 0.72)
				continue;
			let best = Infinity;
			let spot: TextSpot | undefined;
			for (let x = width / 2 + 1; x <= W - width / 2 - 1; x += 0.5) {
				for (let y = height / 2 + 1; y <= H - height / 2 - 1; y += 0.5) {
					const c = cost(x, y);
					const box: Box = [x - width / 2, y - height / 2, x + width / 2, y + height / 2];
					if (c < best && free(box, 0.8) && !covers.some(k => hits(box, k))) {
						best = c;
						spot = { x: round(x), y: round(y), width: round(width), height };
					}
				}
			}
			if (spot) {
				taken.push({ box: [spot.x - spot.width / 2, spot.y - spot.height / 2, spot.x + spot.width / 2, spot.y + spot.height / 2], gap: 0.5 });
				return spot;
			}
		}
		return undefined;
	};
	const writeTitle = () => title ??= options.title && writeText({ ...options.title, min: crowded ? Math.min(options.title.min, 2) : options.title.min }, (x, y) => Math.hypot(x - W / 2, (y - H * 0.6) * 0.8));
	if (!crowded)
		writeTitle();

	const nurse = (id: string, at: PlaceRequest, shape: Shape) => {
		const waiting = new Map<string, Pt[]>();
		for (const p of shape.pads.filter(p => p.net && !isGround(p.net)))
			waiting.set(p.net!, [...waiting.get(p.net!) ?? [], [at.x + p.x, at.y + p.y]]);
		const own = partsOf(id).filter(p => p.unit === undefined && !isPlug(p.ref) && !p.key.startsWith('SW') && !done.has(p.ref));
		const feeds = (ref: string) => {
			const nets = byRef.get(ref)!.pads.map(p => p.net);
			return nets.length === 2 && nets.some(n => n && isGround(n)) ? nets.find(n => n && !isGround(n) && waiting.has(n)) : undefined;
		};
		const caps = own.filter(p => /^C\d/.test(p.key) && feeds(p.ref)).sort((a, b) => sizeOf(a.ref) - sizeOf(b.ref));
		for (const { ref } of caps) {
			const net = feeds(ref)!;
			const pins = waiting.get(net)!;
			const reach = (x: number, y: number, s: Shape) => {
				const pad = s.pads.find(p => p.net === net)!;
				return Math.min(...pins.map(([px, py]) => Math.hypot(x + pad.x - px, y + pad.y - py)));
			};
			const found = settle(ref, Math.min(gap, 0.5), reach);
			if (!found || pins.length < 2)
				continue;
			const pad = found.shape.pads.find(p => p.net === net)!;
			const [px, py] = [found.request.x + pad.x, found.request.y + pad.y];
			const near = Math.min(...pins.map(p => Math.hypot(p[0] - px, p[1] - py)));
			const served = pins.find(p => Math.hypot(p[0] - px, p[1] - py) === near)!;
			// 挨着的两只供电脚共用一颗
			const rest = pins.filter(p => Math.hypot(p[0] - served[0], p[1] - served[1]) > 1.5);
			waiting.set(net, rest.length ? rest : pins);
		}
		for (const { ref } of own.filter(p => !done.has(p.ref)).sort((a, b) => sizeOf(b.ref) - sizeOf(a.ref)))
			settle(ref);
	};

	for (const id of ids('mcu')) {
		const ref = mainOf(id);
		if (!ref)
			continue;
		const home: Cost = toward(id) ?? ((x, y) => Math.hypot(x - W / 2, y - H * 0.42));
		const cost: Cost = options.antenna
			? (x, y, _s, angle) => {
					const z = zone(ref, x, y, angle);
					return home(x, y, _s, angle) * (z ? 0.35 : 1) + (z ? Math.min(12, z.gapToEdge) * 1.5 + [...taken.map(t => t.box), ...covers].filter(b => hits(b, z.box)).length * 8 : 0);
				}
			: home;
		const bare = crowded && isBareChip(byRef.get(ref)!);
		const at = settle(ref, bare ? HALO : 1.3, cost);
		if (!at)
			continue;
		if (bare) {
			taken.at(-1)!.core = id;
			nurse(id, at.request, at.shape);
		}
		clearAntenna(ref);
	}

	const inputs = ids('input');
	inputs.forEach((id, i) => {
		const ref = mainOf(id);
		if (ref)
			settle(ref, 0.8, toward(id) ?? ((x, y) => Math.hypot(x - W * (i + 1) / (inputs.length + 1), y - H * 0.16)), uncovered(ref));
	});

	for (const id of ids('light')) {
		const ref = partsOf(id).some(p => p.unit !== undefined) ? undefined : partsOf(id).find(p => p.key.startsWith('D'))?.ref;
		if (ref)
			settle(ref, gap, toward(id) ?? ((x, y) => Math.hypot(x - W / 2, y - H * 0.85)), uncovered(ref));
	}
	for (const [id] of bricks) {
		for (const p of partsOf(id).filter(q => /^J\d/.test(q.key) && !done.has(q.ref))) {
			const wire = wireCost(p.ref);
			const wish = toward(id);
			settle(p.ref, gap, (x, y, s, angle) => {
				const b = shift(s.extent, x, y);
				return Math.min(b[0], b[1], W - b[2], H - b[3]) * 4 + wire(x, y, s, angle) * 0.3 + (wish?.(x, y, s, angle) ?? 0) * 2;
			}, uncovered(p.ref));
			for (const c of partsOf(id).filter(q => /^C\d/.test(q.key) && !done.has(q.ref) && sizeOf(q.ref) > BIG_CAP))
				settle(c.ref);
		}
	}

	const mark = () => {
		const [r, t, p, u, l] = [requests.length, taken.length, pads.length, unplaced.length, lanes.length];
		return () => {
			requests.splice(r).forEach(q => done.delete(q.ref));
			taken.length = t;
			pads.length = p;
			unplaced.length = u;
			lanes.length = l;
		};
	};
	const tightOf = (id: string) => partsOf(id).filter(p => p.unit === undefined && !isPlug(p.ref) && !done.has(p.ref) && (byRef.get(p.ref)!.pads.length > 2 || /^L\d/.test(p.key) || heavyPads(p.ref)));
	const spreadOf = (placed: PlaceRequest[]) => {
		const nets = new Map<string, Pt[]>();
		for (const r of placed) {
			for (const p of shapeOf(r.ref, r.angle ?? 0).pads.filter(p => p.net && !isGround(p.net)))
				nets.set(p.net!, [...nets.get(p.net!) ?? [], [r.x + p.x, r.y + p.y]]);
		}
		let sum = 0;
		for (const [net, points] of nets) {
			const left = points.slice(1).map(p => ({ p, d: Math.abs(p[0] - points[0]![0]) + Math.abs(p[1] - points[0]![1]) }));
			while (left.length) {
				left.sort((a, b) => b.d - a.d);
				const { p, d } = left.pop()!;
				sum += d * (options.heavy?.includes(net) ? 5 : 3);
				left.forEach(q => q.d = Math.min(q.d, Math.abs(q.p[0] - p[0]) + Math.abs(q.p[1] - p[1])));
			}
		}
		return sum;
	};
	const huddle = (id: string, only?: string[]) => {
		const heavy = heavyPads;
		const own = partsOf(id).filter(p => p.unit === undefined && !isPlug(p.ref) && (!only || only.includes(p.ref)));
		if (!own.some(p => heavy(p.ref)))
			return;
		const chips = own.filter(p => byRef.get(p.ref)!.pads.length > 2);
		const first = new Set(chips.flatMap((chip) => {
			const nets = new Set(byRef.get(chip.ref)!.pads.flatMap(d => (d.net && options.heavy?.includes(d.net) ? [d.net] : [])));
			const caps = own.filter(p => /^C\d/.test(p.key) && byRef.get(p.ref)!.pads.some(d => d.net && nets.has(d.net)) && byRef.get(p.ref)!.pads.some(d => d.net && isGround(d.net)));
			return caps.sort((a, b) => sizeOf(a.ref) - sizeOf(b.ref)).slice(0, 1).map(p => p.ref);
		}));
		const rank = (p: { key: string; ref: string }) => (byRef.get(p.ref)!.pads.length > 2 ? 3 : first.has(p.ref) ? 2.5 : /^L\d/.test(p.key) ? 2 : heavy(p.ref) ? 1 : 0);
		for (const p of own.sort((a, b) => rank(b) - rank(a) || sizeOf(b.ref) - sizeOf(a.ref)))
			settle(p.ref);
	};
	const cluster = (id: string, lead: string) => {
		const tight = tightOf(id);
		if (tight.length < 3 || !tight.some(p => heavyPads(p.ref)))
			return;
		const out = wireCost(lead);
		const ends = endsOf(tight.map(p => p.ref));
		const outside = (placed: PlaceRequest[]) => {
			const best = new Map<string, number>();
			for (const r of placed) {
				const s = shapeOf(r.ref, r.angle ?? 0);
				for (const p of s.pads) {
					const end = p.net ? ends.get(p.net) : undefined;
					if (end)
						best.set(p.net!, Math.min(best.get(p.net!) ?? Infinity, reachOf(r.ref, s, p, r.x, r.y, end.at) * end.weight));
				}
			}
			return [...best.values()].reduce((sum, d) => sum + d, 0);
		};
		const tries: Pt[] = Array.from({ length: CLUSTER_GRID ** 2 }, (_, i) => [W * (i % CLUSTER_GRID + 0.5) / CLUSTER_GRID, H * (Math.floor(i / CLUSTER_GRID) + 0.5) / CLUSTER_GRID]);
		let best: { score: number; placed: PlaceRequest[] } | undefined;
		for (const [ax, ay] of tries) {
			const back = mark();
			const from = requests.length;
			within = [ax - W / CLUSTER_GRID, ay - H / CLUSTER_GRID, ax + W / CLUSTER_GRID, ay + H / CLUSTER_GRID];
			const at = settle(lead, 0.8, (x, y, s, angle) => Math.hypot(x - ax, y - ay) + out(x, y, s, angle) * 0.1)?.request;
			if (at) {
				within = [at.x - CLUSTER_REACH, at.y - CLUSTER_REACH, at.x + CLUSTER_REACH, at.y + CLUSTER_REACH];
				huddle(id, tight.map(p => p.ref));
				const placed = requests.slice(from);
				if (unplaced.length === 0 || !tight.some(p => unplaced.includes(p.ref))) {
					const score = outside(placed) + spreadOf(placed);
					if (!best || score < best.score)
						best = { score, placed };
				}
			}
			within = undefined;
			back();
		}
		best?.placed.forEach(r => put(r, shapeOf(r.ref, r.angle ?? 0), r.ref === lead ? 0.8 : gap));
	};

	const draws = (id: string) => partsOf(id).reduce((n, p) => n + byRef.get(p.ref)!.pads.filter(d => d.net && options.heavy?.includes(d.net)).length, 0);
	const others = (['sensor', 'sound', 'power', 'motor', 'display', 'interface', 'connector'] as const).flatMap(c => ids(c).sort((a, b) => Number(draws(b) > 0) - Number(draws(a) > 0)));
	if (crowded) {
		const bulk = (id: string) => tightOf(id).reduce((sum, p) => sum + sizeOf(p.ref), 0);
		const groups = others.filter(id => !hints.get(id)!.away?.length && tightOf(id).length >= 3 && tightOf(id).some(p => heavyPads(p.ref)));
		const at = groups.map(id => others.indexOf(id)).sort((a, b) => a - b);
		groups.sort((a, b) => bulk(b) - bulk(a)).forEach((id, i) => others[at[i]!] = id);
	}
	for (const id of others) {
		const ref = mainOf(id);
		if (!ref)
			continue;
		if (done.has(ref)) {
			huddle(id);
			continue;
		}
		const away = hints.get(id)!.away;
		const wire = wireCost(ref);
		const wish = toward(id, 2);
		if (!away?.length && !wish) {
			cluster(id, ref);
			settle(ref, roles.get(id)!.category === 'interface' ? gap : 0.8, wire, roles.get(id)!.category === 'sound' ? uncovered(ref) : undefined);
			huddle(id);
			continue;
		}
		const avoid = requests.filter(r => away?.includes(roles.get(instanceOf.get(r.ref)?.id ?? '')?.category as BrickCategory) && sizeOf(r.ref) > 2).map(r => ({ r, box: shift(shapeOf(r.ref, r.angle ?? 0).extent, r.x, r.y) }));
		settle(ref, 0.8, (x, y, s, angle) => {
			const close = Math.max(0, ...avoid.map(({ r, box }) => Math.max(14 - Math.hypot(x - r.x, y - r.y), 9 - Math.hypot(Math.max(0, box[0] - x, x - box[2]), Math.max(0, box[1] - y, y - box[3])))));
			return wire(x, y, s, angle) * 0.4 + close * 6 + (wish?.(x, y, s, angle) ?? 0) + Math.min(x, y, W - x, H - y) * 0.3;
		}, uncovered(ref));
	}

	const isLightUnit = (ref: string) => instanceOf.get(ref)!.unit !== undefined && roles.get(instanceOf.get(ref)!.id)?.category === 'light';
	const rest = board.components.map(c => c.ref).filter(ref => instanceOf.has(ref) && !done.has(ref) && !unplaced.includes(ref));
	const order = (ref: string) => (isLightUnit(ref) ? 1000 : sizeOf(ref));
	for (const ref of rest.sort((a, b) => order(b) - order(a)))
		settle(ref, isLightUnit(ref) ? Math.min(gap, 0.6) : gap, undefined, instanceOf.get(ref)!.key.startsWith('SW') ? uncovered(ref) : undefined);

	const steps = options.polish ?? POLISH_STEPS;
	if (crowded && !unplaced.length && steps && !hold.size && !wishes.length) {
		const settled = requests.map((r): Piece => {
			const { id, unit, key } = instanceOf.get(r.ref) ?? { id: r.ref, key: '' };
			const main = mainOf(id) === r.ref;
			const role = roles.get(id)?.category;
			return {
				ref: r.ref,
				x: r.x,
				y: r.y,
				angle: r.angle ?? 0,
				gap: taken[seat.get(r.ref)!]!.gap,
				core: taken[seat.get(r.ref)!]!.core !== undefined,
				group: unit === undefined ? id : `${id} ${unit}`,
				fixed: isPlug(r.ref) || /^J\d/.test(key) || (covers.length > 0 && tall(r.ref)) || (role === 'light' && !/^[RC]\d/.test(key)) || (main && (!!spots[id] || !!hints.get(id)?.away?.length || role === 'display' || role === 'input' || !!antennaOf(shapeOf(r.ref, r.angle ?? 0)))),
				shape: angle => shapeOf(r.ref, angle),
				lanes: angle => lanesOf(r.ref, shapeOf(r.ref, angle), 0, 0),
			};
		});
		const { pieces, before, after } = polish(settled, { open: box => inside(box, usable) && ![...keepouts, ...covers].some(k => hits(box, k)), quiet, heavy: options.heavy ?? [], steps });
		if (after.total < before.total) {
			pieces.forEach((p, i) => {
				requests[i] = { ...requests[i]!, x: p.x, y: p.y, angle: p.angle };
				taken[seat.get(p.ref)!]!.box = shift(shapeOf(p.ref, p.angle).extent, p.x, p.y);
			});
		}
		options.onPolish?.(before, after);
	}

	writeTitle();

	// 10. 小字：剩下的空地里靠下、靠右
	const small = options.small && writeText(options.small, (x, y) => Math.hypot(x - W * 0.8, y - H * 0.1));
	return { requests, ...title && { title }, ...small && { small }, ...plugSide && { plugSide }, keepouts, ...quiet.length && { quiet }, covers, unplaced };
}

export async function layoutChoices(board: Board, bricks: BrickParts, roles: BrickRoles, outline: Pt[], options: BrickLayoutOptions = {}): Promise<BrickLayout[]> {
	const [mcu, ...more] = [...bricks.keys()].filter(id => roles.get(id)?.category === 'mcu');
	const count = [...bricks.values()].reduce((sum, parts) => sum + parts.length, 0);
	const chips = board.components.filter(c => bricks.get(mcu ?? '')?.some(p => p.ref === c.ref));
	if (!mcu || more.length || count <= CROWDED || options.spots?.[mcu] || options.hold?.size || options.wishes?.length || !chips.some(isBareChip))
		return [layoutBricks(board, bricks, roles, outline, options)];
	const named = new Set(Object.values(options.spots ?? {}));
	const tries = [undefined, ...(Object.keys(ANCHOR) as Spot[]).filter(spot => spot !== 'center' && !named.has(spot))];
	const found: Array<{ layout: BrickLayout; bad: number }> = [];
	for (const spot of tries) {
		await new Promise(resolve => setTimeout(resolve, 0));
		let total = 0;
		const layout = layoutBricks(board, bricks, roles, outline, { ...options, ...spot && { spots: { ...options.spots, [mcu]: spot } }, onPolish: (_, after) => total = after.total });
		found.push({ layout, bad: total + layout.unplaced.length * 100000 + (options.title && !layout.title ? 50000 : 0) });
	}
	return found.sort((a, b) => a.bad - b.bad).map(f => f.layout);
}

export function movedParts(layout: Pick<BrickLayout, 'requests'>, hold: Map<string, PlaceRequest>): string[] {
	return layout.requests.filter((r) => {
		const old = hold.get(r.ref);
		return !!old && (Math.hypot(old.x - r.x, old.y - r.y) > 0.05 || ((old.angle ?? 0) - (r.angle ?? 0)) % 360 !== 0);
	}).map(r => r.ref);
}

export function growLayout(board: Board, bricks: BrickParts, roles: BrickRoles, outline: Pt[], from: [number, number], options: BrickLayoutOptions & { hold: Map<string, PlaceRequest> }): BrickLayout {
	const [, , w, h] = bbox(outline);
	const [dw, dh] = [w - from[0], h - from[1]];
	let best: { layout: BrickLayout; bad: number } | undefined;
	for (const [dx, dy] of dw > 0.05 || dh > 0.05 ? [[0, 0], [dw, 0], [0, dh], [dw, dh]] as const : [[0, 0]] as const) {
		const hold = new Map([...options.hold].map(([ref, r]) => [ref, { ...r, x: r.x + dx, y: r.y + dy }]));
		const title = options.holdTitle && { ...options.holdTitle, x: options.holdTitle.x + dx, y: options.holdTitle.y + dy };
		const layout = layoutBricks(board, bricks, roles, outline, { ...options, hold, ...title && { holdTitle: title } });
		const bad = layout.unplaced.length * 1000 + (options.title && !layout.title ? 500 : 0)
			+ movedParts(layout, hold).reduce((sum, ref) => sum + 1 + Math.hypot(hold.get(ref)!.x - layout.requests.find(r => r.ref === ref)!.x, hold.get(ref)!.y - layout.requests.find(r => r.ref === ref)!.y), 0);
		if (!best || bad < best.bad)
			best = { layout, bad };
		if (!bad)
			break;
	}
	return best!.layout;
}

export function estimateSize(board: Board, bricks: BrickParts, roles: BrickRoles, options: { title?: boolean; tight?: boolean } = {}): [number, number] {
	const [room, spare] = options.tight ? [0.8, 1.25] : [1.6, 1.75];
	const area = board.components.reduce((sum, c) => {
		const b = bodyOf(c);
		return sum + (b[2] - b[0] + room) * (b[3] - b[1] + room);
	}, 0) * spare + (options.title ? 120 : 0);
	const covers = [...bricks.keys()].flatMap(id => roles.get(id)?.place?.cover ?? []);
	const lights = [...bricks].filter(([id]) => roles.get(id)?.category === 'light').flatMap(([, parts]) => parts.filter(p => p.unit !== undefined && p.key.startsWith('D'))).length;
	const width = Math.max(28, Math.sqrt(area * 1.35), ...covers.map(c => c.width + 4), lights ? Math.min(lights, 6) * 7.5 + 6 : 0);
	const height = Math.max(24, area / width, ...covers.map(c => c.height + 14));
	return [Math.ceil(width), Math.ceil(height)];
}
