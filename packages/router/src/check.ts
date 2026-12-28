import type { Copper, RoutingPlan } from '@jlc-magpie/core';
import type { Board, Track } from '@jlc-magpie/model';
import type { RouteOutput } from './convert';
import type { RouteTask } from './task';
import { boxGap, copperOf, gap, sharedLayers } from '@jlc-magpie/core';

export interface Violation {
	nets: [string, string];
	gap: number;
	x: number;
	y: number;
	/** 哪边是新布的铜（拆线重布只拆这边） */
	fresh: string[];
}

export interface RouteCheck {
	routed: number;
	total: number;
	/** 没连通的网络 */
	open: string[];
	violations: Violation[];
	preexisting: Violation[];
	/** 比计划窄的线 */
	narrow: Array<{ net: string; width: number; planned: number; length: number }>;
	belowCurrentMinimum: Array<{ track: Track; minimum: number }>;
}

/** 碰上就算连上、线宽差这么点不算窄 */
const EPS = 1e-3;

export const NECK_REACH = 2;

/** 这段线整个都在自己网络的窄脚旁边 */
export function atNarrowPad(board: Board, t: Track, minimum: number): boolean {
	return board.components.some(c => c.pads.some((p) => {
		if (p.net !== t.net || (p.layer !== 'all' && p.layer !== t.layer) || Math.min(p.width, p.height) >= minimum)
			return false;
		return [[t.x1, t.y1], [t.x2, t.y2]].every(([x, y]) => Math.hypot(Math.max(0, Math.abs(x! - p.x) - p.width / 2), Math.max(0, Math.abs(y! - p.y) - p.height / 2)) <= NECK_REACH + 0.1);
	}));
}

function insideOwnPad(board: Board, t: Track): boolean {
	return board.components.some(c => c.pads.some(p => p.net === t.net && (p.layer === 'all' || p.layer === t.layer)
		&& [[t.x1, t.y1], [t.x2, t.y2]].every(([x, y]) => Math.abs(x! - p.x) <= p.width / 2 + EPS && Math.abs(y! - p.y) <= p.height / 2 + EPS)));
}

export function withRouting(board: Board, task: RouteTask, out: RouteOutput): Board {
	const replaced = new Set(task.nets);
	return {
		...board,
		tracks: [...board.tracks.filter(t => !t.net || !replaced.has(t.net)), ...out.tracks],
		vias: [...board.vias.filter(v => !v.net || !replaced.has(v.net)), ...out.vias],
	};
}

/** 工程没设线距时嘉立创按 6mil 查 */
const DEFAULT_CLEARANCE = 0.1524;

export function withLoosePads(board: Board): Board {
	const grow = Math.max(0, (board.rules?.hole ?? 0) - (board.rules?.clearance ?? DEFAULT_CLEARANCE));
	return {
		...board,
		components: board.components.map(c => ({
			...c,
			pads: [
				...c.pads.map(p => p.net ? p : { ...p, net: `${c.ref}.${p.number} (no net)` }),
				...(c.holes ?? []).map(([x1, y1, x2, y2], i) => ({
					number: `hole${i + 1}`,
					net: `${c.ref} hole ${i + 1}`,
					x: (x1 + x2) / 2,
					y: (y1 + y2) / 2,
					width: x2 - x1 + 2 * grow,
					height: y2 - y1 + 2 * grow,
					layer: 'all' as const,
				})),
			],
		})),
	};
}

const GAP_EPS = 1e-4;
export const GAP_SPARE = 1e-3;

export function checkRouting(board: Board, task: RouteTask, plan: RoutingPlan, out: RouteOutput): RouteCheck {
	const routedBoard = withRouting(board, task, out);
	const copper = copperOf(withLoosePads(routedBoard));
	const layers = board.copperLayers;
	const nets = new Set(task.nets);

	const cell = Math.max(1, task.clearance * 10);
	const grid = new Map<string, number[]>();
	const key = (i: number, j: number) => `${i},${j}`;
	copper.forEach((c, idx) => {
		for (let i = Math.floor(c.box[0] / cell); i <= Math.floor(c.box[2] / cell); i++) {
			for (let j = Math.floor(c.box[1] / cell); j <= Math.floor(c.box[3] / cell); j++)
				grid.set(key(i, j), [...grid.get(key(i, j)) ?? [], idx]);
		}
	});
	const near = (idx: number, reach: number) => {
		const c = copper[idx]!;
		const found = new Set<number>();
		for (let i = Math.floor((c.box[0] - reach) / cell); i <= Math.floor((c.box[2] + reach) / cell); i++) {
			for (let j = Math.floor((c.box[1] - reach) / cell); j <= Math.floor((c.box[3] + reach) / cell); j++) {
				for (const k of grid.get(key(i, j)) ?? []) {
					if (k > idx)
						found.add(k);
				}
			}
		}
		return found;
	};

	const crowded = new Set<string>();
	copper.forEach((a, i) => {
		if (a.what !== 'pad')
			return;
		for (const j of near(i, task.clearance)) {
			const b = copper[j]!;
			if (b.what === 'pad' && b.net !== a.net && sharedLayers(a, b, layers).length && boxGap(a.box, b.box) < task.clearance && gap(a.shape, b.shape).d < task.clearance - GAP_EPS) {
				crowded.add(`${a.net}\0${b.ref}.${b.pad}`);
				crowded.add(`${b.net}\0${a.ref}.${a.pad}`);
			}
		}
	});

	const parent = copper.map((_, i) => i);
	const find = (i: number): number => parent[i] === i ? i : (parent[i] = find(parent[i]!));
	const violations: Violation[] = [];
	const preexisting: Violation[] = [];
	const seen = new Set<string>();
	copper.forEach((a, i) => {
		for (const j of near(i, task.clearance)) {
			const b = copper[j]!;
			if (boxGap(a.box, b.box) > task.clearance || !sharedLayers(a, b, layers).length)
				continue;
			const g = gap(a.shape, b.shape);
			if (a.net === b.net) {
				if (g.d <= EPS)
					parent[find(i)] = find(j);
				continue;
			}
			if (!isNew(a) && !isNew(b))
				continue;
			if (g.d < task.clearance - GAP_EPS) {
				const pair = [a.net, b.net].sort() as [string, string];
				const id = `${pair.join('|')}@${g.x.toFixed(1)},${g.y.toFixed(1)}`;
				if (!seen.has(id)) {
					seen.add(id);
					const old = (n: Copper, o: Copper) => isNew(n) && o.what === 'pad' && crowded.has(`${n.net}\0${o.ref}.${o.pad}`);
					(old(a, b) || old(b, a) ? preexisting : violations).push({ nets: pair, gap: g.d, x: g.x, y: g.y, fresh: [...new Set([a, b].filter(isNew).map(c => c.net))] });
				}
			}
		}
	});

	function isNew(c: Copper): boolean {
		return c.what !== 'pad' && nets.has(c.net);
	}

	const open: string[] = [];
	for (const net of task.nets) {
		const pads = copper.map((c, i) => [c, i] as const).filter(([c]) => c.what === 'pad' && c.net === net).map(([, i]) => find(i));
		if (new Set(pads).size > 1)
			open.push(net);
	}

	const planned = new Map(plan.nets.map(n => [n.net, n.width]));
	const minimums = new Map(plan.nets.map(n => [n.net, n.minWidth]));
	const belowCurrentMinimum: RouteCheck['belowCurrentMinimum'] = [];
	const narrow = new Map<string, { net: string; width: number; planned: number; length: number }>();
	for (const t of out.tracks) {
		const minimum = minimums.get(t.net!);
		const want = planned.get(t.net!) ?? plan.defaults.width;
		if (t.width >= Math.max(want - EPS, minimum ?? 0) || insideOwnPad(board, t))
			continue;
		if (minimum !== undefined && t.width < minimum - 1e-6 && !atNarrowPad(board, t, minimum))
			belowCurrentMinimum.push({ track: t, minimum });
		if (t.width < want - EPS) {
			const old = narrow.get(t.net!);
			const length = (old?.length ?? 0) + Math.hypot(t.x2 - t.x1, t.y2 - t.y1);
			narrow.set(t.net!, { net: t.net!, width: Math.min(t.width, old?.width ?? Infinity), planned: want, length });
		}
	}

	return {
		routed: task.nets.length - open.length,
		total: task.nets.length,
		open,
		violations: violations.sort((a, b) => a.gap - b.gap),
		preexisting,
		narrow: [...narrow.values()],
		belowCurrentMinimum,
	};
}
