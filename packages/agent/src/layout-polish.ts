import type { Pt } from '@jlc-magpie/bricks';

type Box = [number, number, number, number];
export interface PieceShape { extent: Box; pads: Array<{ x: number; y: number; w: number; h: number; net?: string }> }
export interface Piece {
	ref: string;
	x: number;
	y: number;
	angle: number;
	/** 离别的件至少多远 */
	gap: number;
	core?: boolean;
	group: string;
	/** 不许动：插座、灯圈、用户点名放的 */
	fixed?: boolean;
	shape: (angle: number) => PieceShape;
	lanes?: (angle: number) => Box[];
}
export interface PolishRules {
	/** 这块地方在板子里、没压着不许放的 */
	open: (box: Box) => boolean;
	/** 只有这几根线不许进的地方 */
	quiet: Array<{ box: Box; nets: string[] }>;
	heavy: string[];
	/** 试多少步 */
	steps?: number;
}
export interface PolishScore { wire: number; crossings: number; total: number }

export const CORE_GAP = 0.9;

interface NetEdges { cost: number; edges: Array<[number, number, number, number]>; counted: boolean; box: Box }

const isGround = (net: string) => /^[ADP]?GND/i.test(net);
const hits = (a: Box, b: Box) => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
const shift = (b: Box, x: number, y: number): Box => [b[0] + x, b[1] + y, b[2] + x, b[3] + y];
const round = (v: number) => Math.round(v * 100) / 100;
const WIDE_NET = 7;
const CROSSING = 3;
const FEED = 2.5;
const FEED_NEAR = 3;
const DENSE_PADS = 20;
const RING = 1.2;
const RING_COST = 3.5;
const EXIT_DEPTH = 3;
const EXIT_WIDTH = 1.5;
const EXIT_COST = 10;

function crosses([ax, ay, bx, by]: NetEdges['edges'][number], [cx, cy, dx, dy]: NetEdges['edges'][number]): boolean {
	const side = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) => (qx - px) * (ry - py) - (qy - py) * (rx - px);
	return side(ax, ay, bx, by, cx, cy) * side(ax, ay, bx, by, dx, dy) < 0 && side(cx, cy, dx, dy, ax, ay) * side(cx, cy, dx, dy, bx, by) < 0;
}

export function polish(input: Piece[], rules: PolishRules): { pieces: Piece[]; before: PolishScore; after: PolishScore } {
	const pieces = input.map(p => ({ ...p }));
	const n = pieces.length;
	const turned = pieces.map(p => [0, 90, 180, 270].map(angle => p.shape(angle)));
	const shapeOf = (i: number) => {
		const quarter = pieces[i]!.angle / 90;
		return turned[i]![quarter] ?? pieces[i]!.shape(pieces[i]!.angle);
	};
	const heavy = new Set(rules.heavy);
	let seed = 20251209;
	const random = () => {
		seed = (seed + 0x6D2B79F5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const members = new Map<string, Array<[number, number]>>();
	pieces.forEach((p, i) => p.shape(p.angle).pads.forEach((d, k) => d.net && !isGround(d.net) && members.set(d.net, [...members.get(d.net) ?? [], [i, k]])));
	for (const [net, list] of members) {
		if (new Set(list.map(([i]) => i)).size < 2)
			members.delete(net);
	}
	const names = [...members.keys()];
	const netsOf = pieces.map((_, i) => names.flatMap((net, k) => (members.get(net)!.some(([j]) => j === i) ? [k] : [])));
	const at = (i: number, k: number): Pt => {
		const p = pieces[i]!;
		const d = shapeOf(i).pads[k]!;
		return [p.x + d.x, p.y + d.y];
	};
	const boxOf = (i: number) => shift(shapeOf(i).extent, pieces[i]!.x, pieces[i]!.y);
	/** 每个件现在占的地方，挪了才重算 */
	const boxes = pieces.map((_, i) => boxOf(i));

	/** 一个网络串起来的最短长度 */
	const measure = (k: number): NetEdges => {
		const list = members.get(names[k]!)!;
		const points = list.map(([i, d]) => at(i, d));
		const wide = points.length >= WIDE_NET;
		const near = points.map(p => Math.abs(p[0] - points[0]![0]) + Math.abs(p[1] - points[0]![1]));
		const from = points.map(() => 0);
		const inTree = points.map((_, i) => i === 0);
		const edges: NetEdges['edges'] = [];
		let sum = 0;
		for (let step = 1; step < points.length; step++) {
			let best = -1;
			for (let i = 0; i < points.length; i++) {
				if (!inTree[i] && (best < 0 || near[i]! < near[best]!))
					best = i;
			}
			inTree[best] = true;
			sum += near[best]!;
			edges.push([...points[best]!, ...points[from[best]!]!]);
			for (let i = 0; i < points.length; i++) {
				const d = inTree[i] ? 0 : Math.abs(points[i]![0] - points[best]![0]) + Math.abs(points[i]![1] - points[best]![1]);
				if (!inTree[i] && d < near[i]!)
					[near[i], from[i]] = [d, best];
			}
		}
		const box: Box = [Infinity, Infinity, -Infinity, -Infinity];
		for (const [x, y] of points) {
			box[0] = Math.min(box[0], x);
			box[1] = Math.min(box[1], y);
			box[2] = Math.max(box[2], x);
			box[3] = Math.max(box[3], y);
		}
		return { cost: sum * (heavy.has(names[k]!) ? 2.5 : wide ? 0.5 : 1), edges, counted: !wide, box };
	};
	const state = names.map((_, k) => measure(k));
	/** 这几个网络和所有网络之间的交叉数 */
	const crossingsOf = (ks: number[]) => {
		const mine = new Set(ks);
		let count = 0;
		for (const k of ks) {
			if (!state[k]!.counted)
				continue;
			for (let j = 0; j < state.length; j++) {
				if (j === k || !state[j]!.counted || (mine.has(j) && j < k) || !hits(state[k]!.box, state[j]!.box))
					continue;
				const [x1, y1, x2, y2] = state[j]!.box;
				for (const a of state[k]!.edges) {
					if (Math.max(a[0], a[2]) < x1 || Math.min(a[0], a[2]) > x2 || Math.max(a[1], a[3]) < y1 || Math.min(a[1], a[3]) > y2)
						continue;
					for (const b of state[j]!.edges)
						count += crosses(a, b) ? 1 : 0;
				}
			}
		}
		return count;
	};

	const feeds = (() => {
		const pads = pieces.map(p => p.shape(p.angle).pads);
		const caps = pieces.flatMap((p, i) => {
			const k = pads[i]!.findIndex(d => d.net && !isGround(d.net));
			return pads[i]!.length === 2 && k >= 0 && pads[i]!.some(d => d.net && isGround(d.net)) ? [{ i, k, group: p.group, net: pads[i]![k]!.net! }] : [];
		});
		const pins = (cap: typeof caps[number], chips: number[]) => chips.flatMap(j => pads[j]!.flatMap((d, m) => {
			const [a, b] = [at(cap.i, cap.k), at(j, m)];
			return d.net === cap.net ? [{ i: cap.i, k: cap.k, j, m, far: Math.hypot(a[0] - b[0], a[1] - b[1]) }] : [];
		})).sort((a, b) => a.far - b.far);
		const chips = pieces.flatMap((_, j) => (pads[j]!.length > 2 ? [j] : [])).sort((a, b) => pads[a]!.length - pads[b]!.length);
		const spare = new Set(caps);
		const found: Array<{ i: number; k: number; j: number; m: number }> = [];
		for (const j of chips) {
			const own = caps.filter(c => c.group === pieces[j]!.group);
			for (const net of new Set(own.map(c => c.net))) {
				const pick = own.filter(c => c.net === net && spare.has(c)).flatMap(c => pins(c, [j]).slice(0, 1).map(pin => ({ c, pin }))).sort((a, b) => a.pin.far - b.pin.far)[0];
				if (pick) {
					spare.delete(pick.c);
					found.push(pick.pin);
				}
			}
		}
		for (const c of spare)
			found.push(...pins(c, chips.filter(j => pieces[j]!.group === c.group)).slice(0, 1));
		return found;
	})();
	const feedCost = (moved: Set<number>) => feeds.reduce((sum, f) => {
		if (!moved.has(f.i) && !moved.has(f.j))
			return sum;
		const [a, b] = [at(f.i, f.k), at(f.j, f.m)];
		const far = Math.hypot(a[0] - b[0], a[1] - b[1]);
		return sum + (far + Math.max(0, far - FEED_NEAR)) * FEED;
	}, 0);
	const dense = pieces.flatMap((p, i) => (p.shape(p.angle).pads.length >= DENSE_PADS ? [i] : []));
	/** 这个件上有没有这个网络 */
	const carries = pieces.map(p => new Set(p.shape(p.angle).pads.flatMap(d => (d.net ? [d.net] : []))));
	const exits = new Map(dense.map(c => [c, turned[c]!.map((s) => {
		const out: Array<{ net: string; box: Box }> = [];
		const [x1, y1, x2, y2] = s.extent;
		const sides: Array<[(d: PieceShape['pads'][number]) => number, (lo: number, hi: number) => Box, boolean]> = [
			[d => d.x - d.w / 2 - x1, (lo, hi) => [x1 - EXIT_DEPTH, lo, x1, hi], true],
			[d => x2 - d.x - d.w / 2, (lo, hi) => [x2, lo, x2 + EXIT_DEPTH, hi], true],
			[d => d.y - d.h / 2 - y1, (lo, hi) => [lo, y1 - EXIT_DEPTH, hi, y1], false],
			[d => y2 - d.y - d.h / 2, (lo, hi) => [lo, y2, hi, y2 + EXIT_DEPTH], false],
		];
		for (const net of heavy) {
			for (const [far, box, upright] of sides) {
				const at = s.pads.filter(d => d.net === net && far(d) < 1 && sides.every(([other]) => far(d) <= other(d))).map(d => (upright ? d.y : d.x));
				if (!at.length)
					continue;
				const mid = (Math.min(...at) + Math.max(...at)) / 2;
				const half = Math.max(EXIT_WIDTH, Math.max(...at) - Math.min(...at)) / 2;
				out.push({ net, box: box(mid - half, mid + half) });
			}
		}
		return out;
	})] as const));
	const overlap = (a: Box, b: Box) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
	const ringCost = (moved: Set<number>) => {
		let sum = 0;
		for (const c of dense) {
			const b = boxes[c]!;
			for (const { net, box } of exits.get(c)![pieces[c]!.angle / 90] ?? []) {
				const way = shift(box, pieces[c]!.x, pieces[c]!.y);
				for (let i = 0; i < n; i++) {
					if (i !== c && (moved.has(i) || moved.has(c)) && !carries[i]!.has(net))
						sum += overlap(way, boxes[i]!) * EXIT_COST;
				}
			}
			const ring: Box = [b[0] - RING, b[1] - RING, b[2] + RING, b[3] + RING];
			for (let i = 0; i < n; i++) {
				if (i === c || (!moved.has(i) && !moved.has(c)))
					continue;
				const o = boxes[i]!;
				const w = Math.min(o[2], ring[2]) - Math.max(o[0], ring[0]);
				const h = Math.min(o[3], ring[3]) - Math.max(o[1], ring[1]);
				if (w > 0 && h > 0)
					sum += w * h * RING_COST;
			}
		}
		return sum;
	};
	const lanes = new Map(pieces.flatMap((p, i) => {
		const four = p.lanes ? [0, 90, 180, 270].map(p.lanes) : [];
		return four.some(l => l.length) ? [[i, four] as const] : [];
	}));
	/** 有几处过道被占着 */
	const blocked = (moved: Set<number>) => {
		let count = 0;
		for (const [i, four] of lanes) {
			for (const lane of four[pieces[i]!.angle / 90] ?? []) {
				const way = shift(lane, pieces[i]!.x, pieces[i]!.y);
				for (let j = 0; j < n; j++)
					count += j !== i && (moved.has(i) || moved.has(j)) && hits(way, boxes[j]!) ? 1 : 0;
			}
		}
		return count;
	};
	const heavyPart = pieces.map(p => p.shape(p.angle).pads.some(d => d.net && heavy.has(d.net)));
	const allowed = (moved: Set<number>) => {
		for (const i of moved) {
			const p = pieces[i]!;
			const [x1, y1, x2, y2] = boxes[i]!;
			for (let j = 0; j < n; j++) {
				if (j === i || (moved.has(j) && j < i))
					continue;
				const q = pieces[j]!;
				const o = boxes[j]!;
				const same = p.group === q.group;
				const need = Math.max(p.core && same ? CORE_GAP : p.gap, q.core && same ? CORE_GAP : q.gap);
				if (x1 - need < o[2] && x2 + need > o[0] && y1 - need < o[3] && y2 + need > o[1])
					return false;
			}
		}
		// 在不在板子里算起来最慢，留到最后
		return [...moved].every(i => rules.open(boxes[i]!) && !(heavyPart[i] && rules.quiet.some(q => hits(boxes[i]!, q.box))));
	};

	const all = new Set(pieces.map((_, i) => i));
	const everything = names.map((_, k) => k);
	const score = (): PolishScore => {
		const wire = state.reduce((sum, s) => sum + s.cost, 0);
		const crossings = crossingsOf(everything);
		return { wire: Math.round(wire), crossings, total: Math.round(wire + crossings * CROSSING + feedCost(all) + ringCost(all)) };
	};
	const before = score();
	const free = pieces.flatMap((p, i) => (p.fixed ? [] : [i]));
	if (!free.length)
		return { pieces, before, after: before };
	const groups = [...new Set(free.map(i => pieces[i]!.group))].map(g => free.filter(i => pieces[i]!.group === g)).filter(g => g.length > 2);
	const steps = rules.steps ?? 40000;
	let current = before.total;
	let best = { total: current, pieces: pieces.map(p => ({ ...p })) };
	const [hot, cold] = [6, 0.15];
	for (let step = 0; step < steps; step++) {
		const t = hot * (cold / hot) ** (step / steps);
		const reach = 0.5 + 7 * (1 - step / steps);
		const pick = free[Math.floor(random() * free.length)]!;
		const kind = random();
		let moved = [pick];
		const jump = (): Pt => [(random() * 2 - 1) * reach, (random() * 2 - 1) * reach];
		const old = new Map<number, [number, number, number]>();
		const keep = (i: number) => old.set(i, [pieces[i]!.x, pieces[i]!.y, pieces[i]!.angle]);
		if (kind < 0.08 && groups.length) {
			// 整组一起挪
			moved = groups[Math.floor(random() * groups.length)]!;
			const [dx, dy] = jump();
			moved.forEach((i) => {
				keep(i);
				[pieces[i]!.x, pieces[i]!.y] = [round(pieces[i]!.x + dx), round(pieces[i]!.y + dy)];
			});
		}
		else if (kind < 0.2) {
			// 两个件换位置
			const other = free[Math.floor(random() * free.length)]!;
			if (other === pick)
				continue;
			moved = [pick, other];
			moved.forEach(keep);
			const [a, b] = [pieces[pick]!, pieces[other]!];
			[a.x, a.y, b.x, b.y] = [b.x, b.y, a.x, a.y];
		}
		else if (kind < 0.4 && netsOf[pick]!.length) {
			// 跳到它要接的脚旁边
			const net = names[netsOf[pick]![Math.floor(random() * netsOf[pick]!.length)]!]!;
			const ends = members.get(net)!.filter(([i]) => i !== pick);
			const [i, k] = ends[Math.floor(random() * ends.length)]!;
			const [x, y] = at(i, k);
			keep(pick);
			const [dx, dy] = [(random() * 2 - 1) * 4, (random() * 2 - 1) * 4];
			[pieces[pick]!.x, pieces[pick]!.y, pieces[pick]!.angle] = [round(x + dx), round(y + dy), Math.floor(random() * 4) * 90];
		}
		else {
			keep(pick);
			const p = pieces[pick]!;
			if (kind < 0.6)
				p.angle = (p.angle + 90 + Math.floor(random() * 3) * 90) % 360;
			if (kind > 0.5) {
				const [dx, dy] = jump();
				[p.x, p.y] = [round(p.x + dx), round(p.y + dy)];
			}
		}
		const set = new Set(moved);
		const place = (i: number, x: number, y: number, angle: number) => {
			const p = pieces[i]!;
			[p.x, p.y, p.angle] = [x, y, angle];
			boxes[i] = boxOf(i);
		};
		const back = () => old.forEach(([x, y, angle], i) => place(i, x, y, angle));
		moved.forEach(i => boxes[i] = boxOf(i));
		if (!allowed(set)) {
			back();
			continue;
		}
		const now = moved.map(i => [pieces[i]!.x, pieces[i]!.y, pieces[i]!.angle] as const);
		const nets = [...new Set(moved.flatMap(i => netsOf[i]!))];
		const inWay = lanes.size ? blocked(set) : 0;
		back();
		if (inWay && inWay > blocked(set))
			continue;
		const was = nets.reduce((sum, k) => sum + state[k]!.cost, 0) + crossingsOf(nets) * CROSSING + feedCost(set) + ringCost(set);
		moved.forEach((i, m) => place(i, ...now[m]!));
		const saved = nets.map(k => state[k]!);
		nets.forEach(k => state[k] = measure(k));
		const next = nets.reduce((sum, k) => sum + state[k]!.cost, 0) + crossingsOf(nets) * CROSSING + feedCost(set) + ringCost(set);
		if (next <= was || random() < Math.exp((was - next) / t)) {
			current += next - was;
			if (current < best.total - 0.01)
				best = { total: current, pieces: pieces.map(p => ({ ...p })) };
		}
		else {
			back();
			nets.forEach((k, m) => state[k] = saved[m]!);
		}
	}
	best.pieces.forEach((p, i) => {
		Object.assign(pieces[i]!, p);
		boxes[i] = boxOf(i);
	});
	everything.forEach(k => state[k] = measure(k));
	return { pieces, before, after: score() };
}
