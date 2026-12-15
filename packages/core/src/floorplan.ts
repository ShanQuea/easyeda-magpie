import type { Board, BoardComponent, BoardPad } from '@jlc-magpie/model';
import type { AnalysisContext } from './engine/types';
import { createAnalysisContext } from './engine/analysis';
import { planSatellites } from './placement';
import { isSupplyPin } from './rules/util';

type Box = [number, number, number, number];
export type Side = 'left' | 'right' | 'top' | 'bottom';
export type Region = Side | 'center' | 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

export interface LayoutBlock {
	name: string;
	refs: string[];
	/** 放在板子哪一片；不给就跟着连线走 */
	region?: Region;
}

export interface LayoutOptions {
	doubleSided?: boolean;
	repack?: string[];
	blocks?: LayoutBlock[];
	edges?: Record<string, Side>;
	all?: boolean;
	keep?: string[];
	/** 器件外框之间的间隙 mm */
	gap?: number;
	labels?: boolean;
	tidy?: boolean;
}

export interface LayoutMove {
	ref: string;
	x: number;
	y: number;
	angle: number;
	block: string;
	side?: BoardComponent['side'];
}

export interface LayoutPlan {
	moves: LayoutMove[];
	blocks: Array<{ name: string; refs: string[]; region?: Region; box?: Box }>;
	/** 原地不动的器件 */
	fixed: string[];
	unplaced: Array<{ ref: string; why: string }>;
	wirelength: { before?: number; after: number };
	/** 有没有给位号留地方 */
	labels?: boolean;
}

const COURTYARD = 0.25;

const grow = (b: Box, d: number): Box => [b[0] - d, b[1] - d, b[2] + d, b[3] + d];
/** 刚好贴着的不算重叠 */
const overlap = (a: Box, b: Box) => a[0] < b[2] - 1e-6 && b[0] < a[2] - 1e-6 && a[1] < b[3] - 1e-6 && b[1] < a[3] - 1e-6;
const within = (a: Box, o: Box) => a[0] >= o[0] - 1e-6 && a[1] >= o[1] - 1e-6 && a[2] <= o[2] + 1e-6 && a[3] <= o[3] + 1e-6;
const inside = (p: { x: number; y: number }, b: Box) => p.x >= b[0] && p.x <= b[2] && p.y >= b[1] && p.y <= b[3];
const mid = (b: Box) => ({ x: (b[0] + b[2]) / 2, y: (b[1] + b[3]) / 2 });
const boxArea = (b: Box) => (b[2] - b[0]) * (b[3] - b[1]);
const round = (v: number) => Math.round(v * 1000) / 1000;

interface Shape { ref: string; x: number; y: number; angle: number; pads: BoardPad[]; body: Box; side: BoardComponent['side']; through: boolean; label?: [number, number] }

const CHAR_WIDTH = 0.8;
export const STROKE = 0.15;

/** 位号文字横放时的宽高（mm） */
export function labelSize(c: BoardComponent): [number, number] | undefined {
	return c.label ? [c.label.text.length * c.label.size * CHAR_WIDTH, c.label.size] : undefined;
}

function room(s: Shape): Box {
	if (!s.label)
		return s.body;
	const [w, h] = s.label;
	const cx = (s.body[0] + s.body[2]) / 2;
	return [Math.min(s.body[0], cx - w / 2), s.body[1], Math.max(s.body[2], cx + w / 2), s.body[3] + h * STROKE + h];
}

export function planLayout(ctx: AnalysisContext, options: LayoutOptions = {}): LayoutPlan {
	const board = ctx.snapshot.board;
	if (options.doubleSided && board?.outline && !board.tracks.length && !board.vias.length && !board.pours.length) {
		for (const refs of automaticBottomGroups(ctx, board, options)) {
			const trial = withMoves(board, board.components.filter(part => refs.has(part.ref)).map(part => ({
				ref: part.ref,
				x: part.x,
				y: part.y,
				angle: part.angle,
				side: 'bottom',
			})));
			const plan = planLayout(createAnalysisContext({ ...ctx.snapshot, board: trial }, ctx.config), {
				...options,
				doubleSided: false,
				repack: [...options.repack ?? [], ...refs],
			});
			if (plan.unplaced.length === 0) {
				return {
					...plan,
					moves: plan.moves.map(move => refs.has(move.ref) ? { ...move, side: 'bottom' } : move),
					wirelength: { after: plan.wirelength.after },
				};
			}
		}
	}
	if (options.labels === false || !board?.components.some(c => c.label))
		return planOnce(ctx, { ...options, labels: false });
	const roomy = planOnce(ctx, options);
	if (!roomy.unplaced.length)
		return { ...roomy, labels: true };
	const bare = { ...board, components: board.components.map(({ label: _, ...c }) => c) };
	return { ...planOnce(createAnalysisContext({ ...ctx.snapshot, board: bare }, ctx.config), { ...options, labels: false }), labels: false };
}

function automaticBottomGroups(ctx: AnalysisContext, board: Board, options: LayoutOptions): Set<string>[] {
	const topology = ctx.get('topology');
	const fixed = new Set([...options.keep ?? [], ...Object.keys(options.edges ?? {})]);
	const regulators = new Set(ctx.get('regulators').map(regulator => regulator.component.ref));
	const parts = new Map(board.components.map(part => [part.ref, part]));
	const ground = topology.isGround;
	const netsOf = (part: BoardComponent) => part.pads.flatMap(pad => pad.net && !ground(pad.net) ? [pad.net] : []);
	const eligible = (part: BoardComponent) => {
		const info = topology.component(part.ref);
		return !fixed.has(part.ref) && part.side === 'top' && !!info && !regulators.has(part.ref)
			&& ['ic', 'resistor', 'capacitor', 'inductor', 'ferrite', 'crystal'].includes(info.kind)
			&& !/antenna|wi-?fi|bluetooth|wireless|radio|\brf\b|esp32|esp8266/i.test(`${info.mpn ?? ''} ${info.description ?? ''}`)
			&& part.angle % 90 === 0 && !part.holes?.length && part.pads.length > 0
			&& part.pads.every(pad => pad.layer === 'top' && !pad.drill);
	};
	const candidates = groupParts(ctx, board.components, options.blocks ?? []).flatMap((group) => {
		const refs = new Set(group.refs);
		const members = [...refs].map(ref => parts.get(ref)!);
		if (members.length < 2 || members.length >= board.components.length || !members.every(eligible))
			return [];
		const inside = new Map<string, Set<string>>();
		for (const part of members) {
			for (const net of netsOf(part)) {
				let peers = inside.get(net);
				if (!peers) {
					peers = new Set();
					inside.set(net, peers);
				}
				peers.add(part.ref);
			}
		}
		const connected = new Set([members[0]!.ref]);
		const seenNets = new Set<string>();
		for (const ref of connected) {
			for (const net of netsOf(parts.get(ref)!)) {
				if (seenNets.has(net))
					continue;
				seenNets.add(net);
				for (const peer of inside.get(net)!)
					connected.add(peer);
			}
		}
		if (connected.size !== refs.size)
			return [];
		const outsideNets = board.components.filter(part => !refs.has(part.ref)).flatMap(netsOf);
		const crossing = new Set(outsideNets.filter(net => inside.has(net)));
		return [{ refs, crossing: crossing.size, area: members.reduce((sum, part) => sum + boxArea(bodyOf(part)), 0) }];
	});
	return candidates.sort((a, b) => a.crossing - b.crossing || b.area - a.area).slice(0, 3).map(candidate => candidate.refs);
}

function planOnce(ctx: AnalysisContext, options: LayoutOptions): LayoutPlan {
	const board = ctx.snapshot.board;
	if (!board?.outline)
		throw new Error('no board outline: draw the board outline first');
	const topo = ctx.get('topology');
	const gap = options.gap ?? 2 * COURTYARD;
	const area: Box = [board.outline[0] + gap / 2, board.outline[1] + gap / 2, board.outline[2] - gap / 2, board.outline[3] - gap / 2];
	const keep = new Set(options.keep ?? []);
	const onBoard = board.components.filter(c => c.pads.length);
	const piled = new Set<string>();
	for (const [index, a] of onBoard.entries()) {
		for (const b of onBoard.slice(index + 1)) {
			if ((a.side === b.side || a.pads.some(p => p.layer === 'all') || b.pads.some(p => p.layer === 'all')) && overlap(bodyOf(a), bodyOf(b))) {
				piled.add(a.ref);
				piled.add(b.ref);
			}
		}
	}
	const repack = new Set(options.repack);
	const moving = onBoard.filter(c => !keep.has(c.ref) && (options.all || repack.has(c.ref) || piled.has(c.ref) || !within(bodyOf(c), board.outline!)));
	const movingRefs = new Set(moving.map(c => c.ref));
	const fixed = onBoard.filter(c => !movingRefs.has(c.ref));

	const weight = new Map<string, number>();
	for (const c of onBoard) {
		for (const p of c.pads) {
			if (p.net && !topo.isGround(p.net))
				weight.set(p.net, (weight.get(p.net) ?? 0) + 1);
		}
	}
	for (const [net, k] of weight)
		weight.set(net, k > 1 ? 1 / (k - 1) : 0);

	const blocks = groupParts(ctx, moving, options.blocks ?? []);
	const serves = new Map(blocks.flatMap(b => Object.entries(b.serves ?? {})));
	const shape = (c: BoardComponent) => {
		const s = shapeOf(c);
		return serves.has(c.ref) ? { ...s, label: undefined } : s;
	};

	const placed = new Map<string, Shape>();
	const netPads = new Map<string, Array<{ x: number; y: number; ref: string }>>();
	const sides = onBoard.map(c => bodyOf(c)).map(b => Math.max(b[2] - b[0], b[3] - b[1])).sort((x, y) => x - y);
	const cell = Math.max(gap, sides[sides.length >> 1] ?? 1);
	const grid = new Map<string, Set<string>>();
	const cells = (b: Box) => {
		const out: string[] = [];
		for (let i = Math.floor(b[0] / cell); i <= Math.floor(b[2] / cell); i++) {
			for (let j = Math.floor(b[1] / cell); j <= Math.floor(b[3] / cell); j++)
				out.push(`${i},${j}`);
		}
		return out;
	};
	const put = (s: Shape) => {
		placed.set(s.ref, s);
		for (const k of cells(grow(room(s), gap / 2))) {
			const set = grid.get(k);
			if (set)
				set.add(s.ref);
			else grid.set(k, new Set([s.ref]));
		}
		for (const p of s.pads) {
			if (p.net && weight.get(p.net))
				netPads.set(p.net, [...netPads.get(p.net) ?? [], { x: p.x, y: p.y, ref: s.ref }]);
		}
	};
	const lift = (ref: string) => {
		const s = placed.get(ref);
		if (!s)
			return;
		placed.delete(ref);
		for (const k of cells(grow(room(s), gap / 2)))
			grid.get(k)?.delete(ref);
		for (const net of new Set(s.pads.map(p => p.net))) {
			const list = net && netPads.get(net);
			if (list)
				netPads.set(net!, list.filter(q => q.ref !== ref));
		}
	};
	for (const c of fixed)
		put(shape(c));

	/** 和 s 撞上的已摆器件 */
	const hits = (s: Shape) => {
		const b = grow(room(s), gap / 2);
		const found: Shape[] = [];
		const seen = new Set<string>();
		for (const k of cells(b)) {
			for (const ref of grid.get(k) ?? []) {
				if (seen.has(ref) || ref === s.ref)
					continue;
				seen.add(ref);
				const o = placed.get(ref)!;
				if ((s.through || o.through || s.side === o.side) && overlap(b, grow(room(o), gap / 2)))
					found.push(o);
			}
		}
		return found;
	};
	const clash = (s: Shape) => hits(s).length > 0;
	const linkTo = (p: BoardPad): [number, Array<{ x: number; y: number; ref: string }> | undefined] => {
		const w = p.net ? weight.get(p.net) ?? 0 : 0;
		const others = w ? netPads.get(p.net!) : undefined;
		return [w, others?.length ? others : undefined];
	};
	const pinsFor = (ref: string, pads: BoardPad[]) => {
		const ic = serves.get(ref);
		const chip = ic && placed.get(ic);
		const rail = pads.find(p => p.net && !topo.isGround(p.net))?.net;
		const target = chip && rail ? chip.pads.filter(p => p.net === rail) : [];
		return target.length ? { rail, target } : undefined;
	};
	const wire = (s: Shape) => {
		const decap = pinsFor(s.ref, s.pads);
		if (decap) {
			const own = s.pads.filter(p => p.net === decap.rail);
			return Math.min(...own.flatMap(p => decap.target.map(q => Math.hypot(p.x - q.x, p.y - q.y))));
		}
		let sum = 0;
		let linked = false;
		for (const p of s.pads) {
			const [w, others] = linkTo(p);
			if (!others)
				continue;
			// 每个候选位置都要算，别分配数组
			let d2 = Infinity;
			for (const q of others) {
				if (q.ref === s.ref)
					continue;
				const dx = p.x - q.x;
				const dy = p.y - q.y;
				d2 = Math.min(d2, dx * dx + dy * dy);
			}
			if (Number.isFinite(d2)) {
				linked = true;
				sum += w * Math.sqrt(d2);
			}
		}
		return linked ? sum : undefined;
	};
	const ideal = (c: BoardComponent): { x: number; y: number } | undefined => {
		const decap = pinsFor(c.ref, c.pads);
		if (decap)
			return decap.target[0]!;
		let sx = 0;
		let sy = 0;
		let sw = 0;
		for (const p of c.pads) {
			const [w, others] = linkTo(p);
			if (!others)
				continue;
			for (const q of others) {
				sx += w * q.x;
				sy += w * q.y;
				sw += w;
			}
		}
		return sw ? { x: sx / sw, y: sy / sw } : undefined;
	};

	const moves: LayoutMove[] = [];
	const edgeOf = new Map<string, Side>();
	const zoneOf = new Map<string, Box>();
	const unplaced: LayoutPlan['unplaced'] = [];
	const center = { x: (area[0] + area[2]) / 2, y: (area[1] + area[3]) / 2 };
	const parts = new Map(moving.map(c => [c.ref, c]));
	const kind = (ref: string) => topo.component(ref)?.kind;
	const plug = (c: BoardComponent) => kind(c.ref) === 'connector';

	const size = (b: Group) => b.refs.reduce((s, r) => s + boxArea(room(shape(parts.get(r)!))), 0);
	const fill = Math.min(1, onBoard.reduce((sum, c) => sum + boxArea(room(shape(c))), 0) / boxArea(area));
	const pending = [...blocks].sort((a, b) => Number(!!b.region) - Number(!!a.region) || size(b) - size(a));
	while (pending.length) {
		const pick = placed.size ? pending.reduce((best, b) => linkage(b) > linkage(best) ? b : best, pending[0]!) : pending[0]!;
		pending.splice(pending.indexOf(pick), 1);
		const region = pick.region ? regionBox(area, pick.region, size(pick) / fill) : undefined;
		const anchor = region ? mid(region) : undefined;
		const members = pick.refs.map(r => parts.get(r)!);
		const left = new Set(members.map(c => c.ref));
		while (left.size) {
			const ready = (c: BoardComponent) => Number(!!pinsFor(c.ref, c.pads));
			const big = (c: BoardComponent) => region ? boxArea(bodyOf(c)) : 0;
			const next = [...left].map(r => parts.get(r)!).sort((a, b) => ready(b) - ready(a) || big(b) - big(a) || linkOf(b) - linkOf(a) || boxArea(bodyOf(b)) - boxArea(bodyOf(a)))[0]!;
			left.delete(next.ref);
			const target = ideal(next) ?? anchor ?? center;
			const side = options.edges?.[next.ref] ?? (kind(next.ref) === 'connector' ? nearestSide(target, area) : undefined);
			const zone = side || members.length === 1 ? undefined : region;
			let inZone: Shape | undefined;
			let grown = zone;
			const body = bodyOf(next);
			const ring = Math.max(body[2] - body[0], body[3] - body[1], gap);
			while (grown && !inZone && !within(area, grown)) {
				inZone = search(next, target, side, grown);
				if (!inZone)
					grown = grow(grown, ring);
			}
			const s = inZone || search(next, target, side, undefined) || evict(next, target, side, undefined);
			if (!s) {
				unplaced.push({ ref: next.ref, why: 'no free spot on the board' });
				continue;
			}
			put(s);
			moves.push({ ref: s.ref, x: round(s.x), y: round(s.y), angle: s.angle, block: pick.name });
			if (side)
				edgeOf.set(s.ref, side);
			if (inZone)
				zoneOf.set(s.ref, grown!);
			else if (!side && region && inside(mid(s.body), region))
				zoneOf.set(s.ref, region);
		}
	}

	for (let improved = true; improved;) {
		improved = false;
		for (const m of moves) {
			const was = placed.get(m.ref)!;
			lift(m.ref);
			const part = parts.get(m.ref)!;
			const before = wire(was);
			const target = ideal(part);
			const now = target && before !== undefined ? search(part, target, edgeOf.get(m.ref), zoneOf.get(m.ref)) : undefined;
			const after = now && wire(now);
			if (now && after !== undefined && after < before! - gap) {
				put(now);
				Object.assign(m, { x: round(now.x), y: round(now.y), angle: now.angle });
				improved = true;
			}
			else {
				put(was);
			}
		}
	}
	// 挪完可能空出地方，没摆上的再试一次
	for (const u of [...unplaced]) {
		const part = parts.get(u.ref)!;
		const s = search(part, ideal(part) ?? center, options.edges?.[u.ref], undefined);
		if (!s)
			continue;
		put(s);
		moves.push({ ref: s.ref, x: round(s.x), y: round(s.y), angle: s.angle, block: blocks.find(b => b.refs.includes(u.ref))!.name });
		unplaced.splice(unplaced.indexOf(u), 1);
	}

	function evict(c: BoardComponent, target: { x: number; y: number }, side: Side | undefined, region: Box | undefined): Shape | undefined {
		const s = search(c, target, side, region, true);
		if (!s)
			return undefined;
		const out = hits(s).map(o => o.ref);
		const lost = out.map(ref => ({ ref, block: moves.find(m => m.ref === ref)!.block }));
		for (const ref of out) {
			lift(ref);
			moves.splice(moves.findIndex(m => m.ref === ref), 1);
		}
		put(s);
		for (const { ref, block } of lost) {
			const part = parts.get(ref)!;
			const again = search(part, ideal(part) ?? target, options.edges?.[ref], undefined);
			if (!again) {
				unplaced.push({ ref, why: 'no free spot on the board' });
				continue;
			}
			put(again);
			moves.push({ ref, x: round(again.x), y: round(again.y), angle: again.angle, block });
		}
		lift(s.ref);
		return s;
	}

	function linkOf(c: BoardComponent): number {
		return c.pads.reduce((s, p) => s + (p.net && netPads.get(p.net)?.length ? weight.get(p.net)! : 0), 0);
	}
	function linkage(b: Group): number {
		return b.refs.reduce((s, r) => s + linkOf(parts.get(r)!), 0);
	}

	function search(c: BoardComponent, target: { x: number; y: number }, side: Side | undefined, region: Box | undefined, evicting = false): Shape | undefined {
		const turns = [0, 90, 180, 270].map(d => turn(shape(c), d));
		const minSide = Math.min(...turns.map(t => Math.min(t.body[2] - t.body[0], t.body[3] - t.body[1])));
		const step = Math.max(gap, minSide / 2);
		const rings = Math.ceil(Math.hypot(area[2] - area[0], area[3] - area[1]) / step);
		let best: { s: Shape; cost: number; pushed: number } | undefined;
		let found = -1;
		for (let r = 0; r <= rings && (found < 0 || r <= found + 2); r++) {
			for (const t of turns) {
				const candidates = side ? edgeShapes(t, side, area, target, r, step, gap, plug(c)) : ring(target, r, step).map(([cx, cy]) => outline(t, cx, cy));
				for (const box of candidates) {
					if (!(side ? onEdge(box, side, area, plug(c)) : within(room(box), area)) || (region && !inside(mid(box.body), region)))
						continue;
					const [cx, cy] = [mid(box.body).x, mid(box.body).y];
					const hit = hits(box);
					if (hit.length && (!evicting || hit.some(o => !parts.has(o.ref))))
						continue;
					const s = side ? box : moveTo(t, cx, cy);
					const pushed = hit.reduce((sum, o) => sum + boxArea(o.body), 0);
					const cost = wire(s) ?? Math.hypot(cx - target.x, cy - target.y);
					if (!best || pushed < best.pushed - 1e-9 || (Math.abs(pushed - best.pushed) <= 1e-9 && cost < best.cost - 1e-9))
						best = { s, cost, pushed };
					if (found < 0)
						found = r;
				}
			}
		}
		return best?.s;
	}

	const after = withMoves(board, moves);
	let refined = after;
	const touched = new Set(moves.map(m => m.ref));
	const satellites = new Set(serves.keys());
	for (const ic of moving.filter(c => kind(c.ref) === 'ic')) {
		const sub = createAnalysisContext({ ...ctx.snapshot, board: refined }, ctx.config);
		let plan;
		try {
			plan = planSatellites(sub, ic.ref, { clearance: gap, caps: blocks.find(b => b.refs.includes(ic.ref))?.refs });
		}
		catch {
			continue;
		}
		for (const part of [...plan.moves, ...plan.kept, ...plan.skipped])
			satellites.add(part.ref);
		let changed = false;
		for (const m of plan.moves.filter(m => touched.has(m.ref))) {
			const was = placed.get(m.ref)!;
			const now = shape(withMoves(board, [m]).components.find(c => c.ref === m.ref)!);
			lift(m.ref);
			if (!within(room(now), area) || clash(now)) {
				put(was);
				continue;
			}
			put(now);
			const i = moves.findIndex(x => x.ref === m.ref);
			moves[i] = { ...moves[i]!, x: round(m.x), y: round(m.y), angle: m.angle };
			changed = true;
		}
		if (changed)
			refined = withMoves(board, moves);
	}

	if (options.tidy !== false && tidy())
		refined = withMoves(board, moves);

	function tidy(): boolean {
		let changed = false;
		const small = (ref: string) => touched.has(ref) && placed.get(ref)?.pads.length === 2 && !edgeOf.has(ref) && kind(ref) !== 'connector';
		const rowable = new Set(['resistor', 'capacitor', 'inductor', 'ferrite']);
		const endpointSignature = (ref: string) => {
			const component = topo.component(ref);
			const anchors = new Set<string>();
			for (const pin of component?.pins ?? []) {
				if (!pin.net)
					continue;
				for (const { component: peer } of topo.pins(pin.net)) {
					const peerKind = kind(peer.ref);
					if (peer.ref !== ref && (peerKind === 'ic' || peerKind === 'connector' || peer.pins.length > 2))
						anchors.add(peer.ref);
				}
			}
			return [...anchors].sort().join('\0');
		};
		const endpoints = new Map([...touched].map(ref => [ref, endpointSignature(ref)]));
		const fits = (now: Shape) => {
			const zone = zoneOf.get(now.ref);
			return within(room(now), area) && (!zone || inside(mid(now.body), zone)) && !clash(now);
		};
		const record = (now: Shape) => {
			const index = moves.findIndex(move => move.ref === now.ref);
			moves[index] = { ...moves[index]!, x: round(now.x), y: round(now.y), angle: now.angle };
			changed = true;
		};
		const targets = (member: Shape) => member.pads.map(pad => pad.net ? netPads.get(pad.net)?.filter(pin => pin.ref !== member.ref) : undefined);
		const respectsEscape = (member: Shape, limit: number) => {
			const goals = targets(member);
			const costs = escapeCost(member, goals);
			const best = bestTurn(member, (_pad, index) => goals[index]);
			return costs.backtrack <= limit + 1e-6 && (!best || best.gain <= 0.1);
		};
		const tryPut = (was: Shape, now: Shape, allowance: number) => {
			lift(was.ref);
			const before = wire(was);
			const after = wire(now);
			const limit = satellites.has(was.ref) ? 0 : allowance;
			const escapeLimit = escapeCost(was, targets(was)).backtrack + gap / 4;
			if (fits(now) && respectsEscape(now, escapeLimit) && (before === undefined || after === undefined || after <= before + limit + 1e-9)) {
				put(now);
				record(now);
				return true;
			}
			put(was);
			return false;
		};
		for (const b of blocks) {
			const refs = b.refs.filter(ref => small(ref) && !satellites.has(ref));
			for (const r of refs) {
				const was = placed.get(r)!;
				lift(r);
				const goals = targets(was);
				const best = bestTurn(was, (_pad, index) => goals[index]);
				put(was);
				if (best && best.gain > 1e-6)
					tryPut(was, best.shape, gap / 4);
			}
		}
		const grouped = new Set<string>();
		for (const block of blocks) {
			const passives = block.refs.filter((ref) => {
				const type = kind(ref);
				return small(ref) && !satellites.has(ref) && !!type && rowable.has(type) && !placed.get(ref)!.through;
			});
			for (const ref of passives) {
				if (grouped.has(ref))
					continue;
				const seed = placed.get(ref)!;
				const footprint = topo.component(ref)?.footprint;
				const [short, long] = bodySize(seed);
				const peers = passives.filter(peer => peer !== ref && !grouped.has(peer) && kind(peer) === kind(ref))
					.filter(peer => topo.component(peer)?.footprint === footprint)
					.map(peer => placed.get(peer)!)
					.filter((peer) => {
						const [peerShort, peerLong] = bodySize(peer);
						return peer.side === seed.side && Math.abs(peerShort - short) < 0.1 && Math.abs(peerLong - long) < 0.1;
					});
				const origin = mid(seed.body);
				for (const axis of ['x', 'y'] as const) {
					const cross = axis === 'x' ? 'y' : 'x';
					const nearby = peers.filter(peer => peer.side === seed.side
						&& Math.abs(mid(peer.body)[cross] - origin[cross]) <= short + gap
						&& Math.abs(mid(peer.body)[axis] - origin[axis]) <= 4 * (long + gap));
					const cohorts = seed.pads.filter(pad => pad.net).map(pad => [
						seed,
						...nearby.filter(peer => peer.pads.some(pin => pin.net === pad.net)),
					]);
					const signature = endpoints.get(ref) ?? '';
					if (signature.split('\0').filter(Boolean).length >= 2)
						cohorts.push([seed, ...nearby.filter(peer => endpoints.get(peer.ref) === signature)]);
					cohorts.sort((first, second) => second.length - first.length);
					const cohort = cohorts[0];
					if (cohort && cohort.length >= 2 && tryRow(cohort, axis)) {
						for (const member of cohort)
							grouped.add(member.ref);
						break;
					}
				}
			}
		}
		const order = [...touched].filter(r => placed.has(r) && kind(r) !== 'connector').sort((x, y) => boxArea(placed.get(y)!.body) - boxArea(placed.get(x)!.body));
		const done: string[] = fixed.map(c => c.ref).filter(r => placed.has(r));
		for (const r of order) {
			const was = placed.get(r)!;
			if (small(r) && !grouped.has(r) && !satellites.has(r)) {
				const a = mid(was.body);
				const w = was.body[2] - was.body[0];
				const h = was.body[3] - was.body[1];
				let best: { dx: number; dy: number } | undefined;
				const anchors = done.filter(d => small(r) ? kind(d) !== 'connector' : true);
				for (const o of anchors.map(d => placed.get(d)!)) {
					const c = mid(o.body);
					const ow = o.body[2] - o.body[0];
					const oh = o.body[3] - o.body[1];
					const dx = c.x - a.x;
					const dy = c.y - a.y;
					const near = (gapAlong: number, size: number) => gapAlong < size;
					if (Math.abs(dy) > 1e-6 && Math.abs(dy) < (h + oh) / 2 && near(Math.abs(dx) - (w + ow) / 2, Math.max(w, ow)) && (!best || Math.abs(dy) < Math.abs(best.dx + best.dy)))
						best = { dx: 0, dy };
					// 同一列
					if (Math.abs(dx) > 1e-6 && Math.abs(dx) < (w + ow) / 2 && near(Math.abs(dy) - (h + oh) / 2, Math.max(h, oh)) && (!best || Math.abs(dx) < Math.abs(best.dx + best.dy)))
						best = { dx, dy: 0 };
				}
				if (best)
					tryPut(was, shift(was, best.dx, best.dy), Math.abs(best.dx + best.dy));
			}
			done.push(r);
		}
		return changed;

		function tryRow(row: Shape[], axis: 'x' | 'y'): boolean {
			const cross = axis === 'x' ? 'y' : 'x';
			row.sort((first, second) => mid(first.body)[axis] - mid(second.body)[axis]);
			const points = row.map(member => mid(member.body));
			const lateral = points.map(point => point[cross]).sort((first, second) => first - second);
			const along = points.map(point => point[axis]).sort((first, second) => first - second);
			const center = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
			const median = (values: number[]) => values[Math.floor(values.length / 2)]!;
			const axisCount = row.filter(member => padAxis(member) === axis).length;
			const directions = axisCount * 2 >= row.length ? [axis, cross] : [cross, axis];
			const before = row.map(member => wire(member));
			const beforeTotal = before.reduce<number>((sum, length) => sum + (length ?? 0), 0);
			const escapeLimits = row.map(member => escapeCost(member, targets(member)).backtrack + gap / 4);
			let best: { candidates: Shape[]; score: number } | undefined;
			const lineCandidates = [...new Set([median(lateral), center(lateral), ...lateral])];
			const alongCandidates = [...new Set([median(along), center(along), ...along])];
			for (const [direction, line, anchor] of directions.flatMap(direction => lineCandidates.flatMap(line =>
				alongCandidates.map(anchor => [direction, line, anchor] as const)))) {
				const turns = row.map(member => padAxis(member) === direction ? member : turn(member, 90));
				const roomPitch = Math.max(...turns.map((member) => {
					const box = room(member);
					const size = axis === 'x' ? box[2] - box[0] : box[3] - box[1];
					return size + gap + 0.002;
				}));
				const spacing = roomPitch;
				const candidates = turns.map((member, index) => {
					const position = anchor + (index - (row.length - 1) / 2) * spacing;
					const point = axis === 'x' ? { x: position, y: line } : { x: line, y: position };
					const forward = moveTo(member, point.x, point.y);
					const reverse = moveTo(turn(member, 180), point.x, point.y);
					const goals = targets(member);
					return escapeCost(reverse, goals).cost + 1e-9 < escapeCost(forward, goals).cost ? reverse : forward;
				});
				for (const member of row)
					lift(member.ref);
				let valid = true;
				for (const [index, member] of candidates.entries()) {
					if (!fits(member) || !respectsEscape(member, escapeLimits[index]!)) {
						valid = false;
						break;
					}
					put(member);
				}
				if (valid) {
					const routedLengths = candidates.map(member => wire(member) ?? 0);
					const routeTotal = routedLengths.reduce((sum, length) => sum + length, 0);
					const routeAllowance = Math.max(gap * row.length * 2, beforeTotal * 0.5);
					const movement = candidates.reduce((sum, member, index) => {
						const next = mid(member.body);
						const previous = points[index]!;
						return sum + Math.hypot(next.x - previous.x, next.y - previous.y);
					}, 0);
					if (routeTotal <= beforeTotal + routeAllowance + 1e-9) {
						const score = routeTotal + movement * 0.001;
						if (!best || score < best.score)
							best = { candidates, score };
					}
				}
				for (const member of candidates)
					lift(member.ref);
				for (const member of row)
					put(member);
			}
			if (!best)
				return false;
			for (const member of row)
				lift(member.ref);
			for (const member of best.candidates) {
				put(member);
				record(member);
			}
			return true;
		}
	}

	const final = new Map(refined.components.map(c => [c.ref, c]));
	return {
		moves,
		blocks: blocks.map(b => ({ name: b.name, refs: b.refs, ...b.region && { region: b.region }, box: unionBox(b.refs.map(r => final.get(r)).filter((c): c is BoardComponent => !!c && touched.has(c.ref)).map(bodyOf)) })),
		fixed: fixed.map(c => c.ref),
		unplaced,
		wirelength: {
			...!onBoard.some(c => !within(bodyOf(c), board.outline!)) && { before: round(hpwl(onBoard, topo.isGround)) },
			after: round(hpwl(refined.components.filter(c => c.pads.length), topo.isGround)),
		},
	};
}

interface Group {
	name: string;
	refs: string[];
	region?: Region;
	serves?: Record<string, string>;
}

export function groupParts(ctx: AnalysisContext, parts: BoardComponent[], given: LayoutBlock[]): Group[] {
	const topo = ctx.get('topology');
	const refs = new Set(parts.map(c => c.ref));
	const groups: Group[] = given.map(b => ({ name: b.name, refs: b.refs.filter(r => refs.has(r)), region: b.region })).filter(b => b.refs.length);
	const owner = new Map<string, string>();
	for (const g of groups) {
		for (const r of g.refs)
			owner.set(r, g.name);
	}
	const free = parts.filter(c => !owner.has(c.ref));
	const isCore = (c: BoardComponent) => {
		const k = topo.component(c.ref)?.kind;
		return k === 'ic' || k === 'connector' || (k === 'other' && c.pads.length > 3);
	};
	for (const c of free.filter(isCore)) {
		groups.push({ name: c.ref, refs: [c.ref] });
		owner.set(c.ref, c.ref);
	}
	const sources = new Map<string, string>();
	for (const r of ctx.get('regulators')) {
		if (r.outputNet)
			sources.set(r.outputNet, r.component.ref);
	}
	const shunts = new Map<string, BoardComponent[]>();
	for (const c of free.filter(c => !owner.has(c.ref))) {
		const part = topo.component(c.ref);
		const nets = part?.pins.map(p => p.net) ?? [];
		if (part?.kind !== 'capacitor' || nets.length !== 2 || nets.filter(n => topo.isGround(n)).length !== 1)
			continue;
		const rail = nets.find(n => !topo.isGround(n))!;
		shunts.set(rail, [...shunts.get(rail) ?? [], c]);
	}
	for (const [rail, caps] of shunts) {
		const users = topo.componentsOn(rail, 'ic').filter(ic => owner.has(ic.ref) && ic.ref !== sources.get(rail) && ic.pins.some(p => p.net === rail && isSupplyPin(p.name))).map(ic => ic.ref);
		const source = sources.get(rail);
		const takers = [...users, ...source && owner.has(source) ? [source] : []];
		if (!takers.length)
			continue;
		const sorted = [...caps].sort((x, y) => (topo.component(x.ref)?.value?.value ?? 0) - (topo.component(y.ref)?.value?.value ?? 0));
		sorted.forEach((cap, i) => {
			const to = i < users.length ? users[i]! : source && owner.has(source) ? source : takers[i % takers.length]!;
			owner.set(cap.ref, owner.get(to)!);
			const g = groups.find(g => g.name === owner.get(to))!;
			g.refs.push(cap.ref);
			g.serves = { ...g.serves, [cap.ref]: to };
		});
	}
	const weightOf = (net: string) => 1 / Math.max(1, topo.pins(net).length - 1);
	const netsOf = (ref: string) => new Set((topo.component(ref)?.pins ?? []).map(p => p.net).filter((n): n is string => !!n && !topo.isGround(n)));
	let rest = free.filter(c => !owner.has(c.ref));
	while (rest.length) {
		const assigned: Array<[string, string]> = [];
		for (const c of rest) {
			const score = new Map<string, number>();
			for (const net of netsOf(c.ref)) {
				for (const pin of topo.pins(net)) {
					const g = pin.component.ref !== c.ref ? owner.get(pin.component.ref) : undefined;
					if (g)
						score.set(g, (score.get(g) ?? 0) + weightOf(net));
				}
			}
			const best = [...score].sort((a, b) => b[1] - a[1])[0];
			if (best)
				assigned.push([c.ref, best[0]]);
		}
		if (!assigned.length)
			break;
		for (const [ref, g] of assigned) {
			owner.set(ref, g);
			groups.find(x => x.name === g)!.refs.push(ref);
		}
		rest = rest.filter(c => !owner.has(c.ref));
	}
	for (const c of rest)
		groups.push({ name: c.ref, refs: [c.ref] });
	return groups;
}

function shapeOf(c: BoardComponent): Shape {
	const label = labelSize(c);
	return { ref: c.ref, x: c.x, y: c.y, angle: c.angle, pads: c.pads, body: bodyOf(c), side: c.side, through: c.pads.some(p => p.layer === 'all'), ...label && { label } };
}

function bodySize(shape: Shape): [number, number] {
	const width = shape.body[2] - shape.body[0];
	const height = shape.body[3] - shape.body[1];
	return [Math.min(width, height), Math.max(width, height)];
}

function padAxis(shape: Shape): 'x' | 'y' {
	const [first, second] = shape.pads;
	return Math.abs(first!.x - second!.x) >= Math.abs(first!.y - second!.y) ? 'x' : 'y';
}

export function bodyOf(c: BoardComponent): Box {
	return c.body ?? unionBox(c.pads.map(p => [p.x - p.width / 2, p.y - p.height / 2, p.x + p.width / 2, p.y + p.height / 2] as Box)) ?? [c.x, c.y, c.x, c.y];
}

function turn(s: Shape, delta: number): Shape {
	const r = (delta * Math.PI) / 180;
	const rawCos = Math.cos(r);
	const rawSin = Math.sin(r);
	const cos = Math.abs(rawCos) < 1e-9 ? 0 : Math.abs(rawCos - 1) < 1e-9 ? 1 : Math.abs(rawCos + 1) < 1e-9 ? -1 : rawCos;
	const sin = Math.abs(rawSin) < 1e-9 ? 0 : Math.abs(rawSin - 1) < 1e-9 ? 1 : Math.abs(rawSin + 1) < 1e-9 ? -1 : rawSin;
	const at = (x: number, y: number) => [s.x + (x - s.x) * cos - (y - s.y) * sin, s.y + (x - s.x) * sin + (y - s.y) * cos] as const;
	const corners = [
		at(s.body[0], s.body[1]),
		at(s.body[2], s.body[1]),
		at(s.body[2], s.body[3]),
		at(s.body[0], s.body[3]),
	];
	return {
		...s,
		angle: (((s.angle + delta) % 360) + 360) % 360,
		body: [
			Math.min(...corners.map(c => c[0])),
			Math.min(...corners.map(c => c[1])),
			Math.max(...corners.map(c => c[0])),
			Math.max(...corners.map(c => c[1])),
		],
		pads: s.pads.map((p) => {
			const [x, y] = at(p.x, p.y);
			const width = Math.abs(p.width * cos) + Math.abs(p.height * sin);
			const height = Math.abs(p.width * sin) + Math.abs(p.height * cos);
			return { ...p, x, y, width, height, polygon: p.polygon?.map(([px, py]) => [...at(px, py)] as [number, number]) };
		}),
	};
}

function outline(s: Shape, cx: number, cy: number): Shape {
	const dx = cx - (s.body[0] + s.body[2]) / 2;
	const dy = cy - (s.body[1] + s.body[3]) / 2;
	return { ...s, body: [s.body[0] + dx, s.body[1] + dy, s.body[2] + dx, s.body[3] + dy] };
}

/** 平移到本体中心落在 (cx, cy) */
function moveTo(s: Shape, cx: number, cy: number): Shape {
	const dx = cx - (s.body[0] + s.body[2]) / 2;
	const dy = cy - (s.body[1] + s.body[3]) / 2;
	return {
		...s,
		x: s.x + dx,
		y: s.y + dy,
		body: [s.body[0] + dx, s.body[1] + dy, s.body[2] + dx, s.body[3] + dy],
		pads: s.pads.map(p => ({ ...p, x: p.x + dx, y: p.y + dy, polygon: p.polygon?.map(([x, y]) => [x + dx, y + dy] as [number, number]) })),
	};
}

function bestTurn(s: Shape, targets: (p: BoardPad, index: number) => Array<{ x: number; y: number }> | undefined): { shape: Shape; gain: number } | undefined {
	if (s.pads.length !== 2)
		return undefined;
	const goals = s.pads.map(targets);
	if (!goals.some(g => g?.length))
		return undefined;
	const cost = (shape: Shape) => escapeCost(shape, goals).cost;
	const at = mid(s.body);
	const best = [90, 180, 270].map(d => moveTo(turn(s, d), at.x, at.y)).reduce((a, b) => (cost(b) < cost(a) - 1e-9 ? b : a), s);
	return { shape: best, gain: cost(s) - cost(best) };
}

function escapeCost(shape: Shape, goals: Array<Array<{ x: number; y: number }> | undefined>) {
	const axis = padAxis(shape);
	const [first, second] = shape.pads;
	const pitch = Math.abs(first![axis] - second![axis]);
	let cost = 0;
	let backtrack = 0;
	for (const [index, pad] of shape.pads.entries()) {
		const outward = Math.sign(pad[axis] - shape.pads[1 - index]![axis]);
		let best = Infinity;
		let retreat = 0;
		for (const target of goals[index] ?? []) {
			const backwards = Math.min(pitch, Math.max(0, outward * (pad[axis] - target[axis]) - pad[axis === 'x' ? 'width' : 'height'] / 2));
			const length = Math.hypot(pad.x - target.x, pad.y - target.y) + backwards;
			if (length < best) {
				best = length;
				retreat = backwards;
			}
		}
		if (Number.isFinite(best)) {
			cost += best;
			backtrack += retreat;
		}
	}
	return { cost, backtrack };
}

export function turnHints(board: Board, isGround: (net: string) => boolean): Array<{ ref: string; from: number; to: number; gain: number }> {
	const pads = new Map<string, Array<{ x: number; y: number; ref: string }>>();
	for (const c of board.components) {
		for (const p of c.pads) {
			if (p.net && !isGround(p.net))
				pads.set(p.net, [...pads.get(p.net) ?? [], { x: p.x, y: p.y, ref: c.ref }]);
		}
	}
	const out: Array<{ ref: string; from: number; to: number; gain: number }> = [];
	for (const c of board.components) {
		const best = bestTurn(shapeOf(c), p => (p.net ? pads.get(p.net)?.filter(q => q.ref !== c.ref) : undefined));
		if (best && best.gain > 1e-6)
			out.push({ ref: c.ref, from: c.angle, to: best.shape.angle, gain: best.gain });
	}
	return out.sort((a, b) => b.gain - a.gain);
}

/** 摆完的板子，给细摆和验收用 */
export function withMoves(board: Board, moves: Array<{ ref: string; x: number; y: number; angle: number; side?: BoardComponent['side'] }>): Board {
	const by = new Map(moves.map(m => [m.ref, m]));
	return {
		...board,
		components: board.components.map((c) => {
			const m = by.get(c.ref);
			if (!m)
				return c;
			const side = m.side ?? c.side;
			const flipped = side !== c.side;
			const r = c.angle * Math.PI / 180;
			const cos = Math.cos(2 * r);
			const sin = Math.sin(2 * r);
			const mirror = (x: number, y: number): [number, number] => flipped
				? [c.x + cos * (x - c.x) + sin * (y - c.y), c.y + sin * (x - c.x) - cos * (y - c.y)]
				: [x, y];
			const mirrorBox = (box: Box): Box => {
				const corners = [mirror(box[0], box[1]), mirror(box[0], box[3]), mirror(box[2], box[1]), mirror(box[2], box[3])];
				return unionBox(corners.map(([x, y]) => [x, y, x, y]))!;
			};
			const shape = shapeOf(c);
			if (flipped) {
				shape.body = mirrorBox(shape.body);
				shape.pads = shape.pads.map((p) => {
					const [x, y] = mirror(p.x, p.y);
					const layer = p.layer === 'top' ? 'bottom' : p.layer === 'bottom' ? 'top' : p.layer;
					return { ...p, x, y, layer, polygon: p.polygon?.map(([x, y]) => mirror(x, y)) };
				});
			}
			const t = turn(shape, m.angle - c.angle);
			const dx = m.x - t.x;
			const dy = m.y - t.y;
			const body = (!flipped && turnBody(shape.body, c.x, c.y, c.angle, m.angle)) || t.body;
			return {
				...c,
				x: m.x,
				y: m.y,
				angle: m.angle,
				side,
				body: [body[0] + dx, body[1] + dy, body[2] + dx, body[3] + dy],
				pads: t.pads.map(p => ({ ...p, x: p.x + dx, y: p.y + dy, polygon: p.polygon?.map(([x, y]) => [x + dx, y + dy] as [number, number]) })),
				...c.holes && { holes: c.holes.map((hole) => {
					const rotated = turn({ ...shape, body: mirrorBox(hole), pads: [] }, m.angle - c.angle).body;
					return [rotated[0] + dx, rotated[1] + dy, rotated[2] + dx, rotated[3] + dy] as Box;
				}) },
			};
		}),
	};
}

export function turnBody(body: Box, ox: number, oy: number, from: number, to: number): Box | undefined {
	const a = (from * Math.PI) / 180;
	const c = Math.abs(Math.cos(a));
	const s = Math.abs(Math.sin(a));
	const den = c * c - s * s;
	if (Math.abs(den) < 0.2)
		return undefined;
	const W = body[2] - body[0];
	const H = body[3] - body[1];
	const w = (W * c - H * s) / den;
	const h = (H * c - W * s) / den;
	if (!(w > 0 && h > 0))
		return undefined;
	const d = ((to - from) * Math.PI) / 180;
	const cx = (body[0] + body[2]) / 2 - ox;
	const cy = (body[1] + body[3]) / 2 - oy;
	const nx = ox + cx * Math.cos(d) - cy * Math.sin(d);
	const ny = oy + cx * Math.sin(d) + cy * Math.cos(d);
	const b = (to * Math.PI) / 180;
	const C = Math.abs(Math.cos(b));
	const S = Math.abs(Math.sin(b));
	const nw = w * C + h * S;
	const nh = w * S + h * C;
	return [nx - nw / 2, ny - nh / 2, nx + nw / 2, ny + nh / 2];
}

function ring(c: { x: number; y: number }, r: number, step: number): Array<[number, number]> {
	if (r === 0)
		return [[c.x, c.y]];
	const out: Array<[number, number]> = [];
	for (let i = -r; i <= r; i++) {
		out.push([c.x + i * step, c.y - r * step], [c.x + i * step, c.y + r * step]);
		if (Math.abs(i) < r)
			out.push([c.x - r * step, c.y + i * step], [c.x + r * step, c.y + i * step]);
	}
	return out.sort((a, b) => Math.hypot(a[0] - c.x, a[1] - c.y) - Math.hypot(b[0] - c.x, b[1] - c.y));
}

function edgeShapes(t: Shape, side: Side, area: Box, target: { x: number; y: number }, r: number, step: number, gap: number, plug: boolean): Shape[] {
	const pads = padBox(t.pads);
	const beyond = (s: Side) => s === 'left' ? pads[0] - t.body[0] : s === 'right' ? t.body[2] - pads[2] : s === 'bottom' ? pads[1] - t.body[1] : t.body[3] - pads[3];
	const opposite: Record<Side, Side> = { left: 'right', right: 'left', bottom: 'top', top: 'bottom' };
	if (plug && beyond(opposite[side]) - beyond(side) > gap)
		return [];
	const along = side === 'left' || side === 'right';
	const edge = plug ? pads : t.body;
	const dEdge = side === 'left' ? area[0] - edge[0] : side === 'right' ? area[2] - edge[2] : side === 'bottom' ? area[1] - edge[1] : area[3] - edge[3];
	return (r === 0 ? [0] : [r * step, -r * step]).map((o) => {
		const dLat = along ? target.y + o - (pads[1] + pads[3]) / 2 : target.x + o - (pads[0] + pads[2]) / 2;
		return along ? shift(t, dEdge, dLat) : shift(t, dLat, dEdge);
	});
}

function onEdge(s: Shape, side: Side, area: Box, plug: boolean): boolean {
	if (!plug)
		return within(s.body, area);
	const open: Box = [side === 'left' ? -Infinity : area[0], side === 'bottom' ? -Infinity : area[1], side === 'right' ? Infinity : area[2], side === 'top' ? Infinity : area[3]];
	return within(padBox(s.pads), area) && within(s.body, open);
}

function padBox(pads: BoardPad[]): Box {
	return unionBox(pads.map(p => [p.x - p.width / 2, p.y - p.height / 2, p.x + p.width / 2, p.y + p.height / 2] as Box))!;
}

function shift(s: Shape, dx: number, dy: number): Shape {
	return moveTo(s, (s.body[0] + s.body[2]) / 2 + dx, (s.body[1] + s.body[3]) / 2 + dy);
}

function nearestSide(p: { x: number; y: number }, area: Box): Side {
	const d: Array<[Side, number]> = [['left', p.x - area[0]], ['right', area[2] - p.x], ['bottom', p.y - area[1]], ['top', area[3] - p.y]];
	return d.sort((a, b) => a[1] - b[1])[0]![0];
}

function regionBox(a: Box, region: Region, need: number): Box {
	const w = a[2] - a[0];
	const h = a[3] - a[1];
	if (region === 'left' || region === 'right') {
		const d = Math.min(w, need / h);
		return region === 'left' ? [a[0], a[1], a[0] + d, a[3]] : [a[2] - d, a[1], a[2], a[3]];
	}
	if (region === 'top' || region === 'bottom') {
		const d = Math.min(h, need / w);
		return region === 'bottom' ? [a[0], a[1], a[2], a[1] + d] : [a[0], a[3] - d, a[2], a[3]];
	}
	// 角上和中间按板子的长宽比取一块
	const k = Math.min(1, Math.sqrt(need / (w * h)));
	const [bw, bh] = [w * k, h * k];
	const x0 = /left/.test(region) ? a[0] : /right/.test(region) ? a[2] - bw : (a[0] + a[2] - bw) / 2;
	const y0 = /bottom/.test(region) ? a[1] : /top/.test(region) ? a[3] - bh : (a[1] + a[3] - bh) / 2;
	return [x0, y0, x0 + bw, y0 + bh];
}

export function hpwl(components: BoardComponent[], isGround: (net: string) => boolean): number {
	const boxes = new Map<string, Box>();
	for (const c of components) {
		for (const p of c.pads) {
			if (!p.net || isGround(p.net))
				continue;
			const b = boxes.get(p.net);
			boxes.set(p.net, b ? [Math.min(b[0], p.x), Math.min(b[1], p.y), Math.max(b[2], p.x), Math.max(b[3], p.y)] : [p.x, p.y, p.x, p.y]);
		}
	}
	let sum = 0;
	for (const b of boxes.values())
		sum += b[2] - b[0] + b[3] - b[1];
	return sum;
}

function unionBox(boxes: Box[]): Box | undefined {
	if (!boxes.length)
		return undefined;
	return [Math.min(...boxes.map(b => b[0])), Math.min(...boxes.map(b => b[1])), Math.max(...boxes.map(b => b[2])), Math.max(...boxes.map(b => b[3]))];
}
