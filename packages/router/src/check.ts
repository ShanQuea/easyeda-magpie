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

export function withRouting(board: Board, task: RouteTask, out: RouteOutput): Board {
	const replaced = new Set(task.nets);
	return {
		...board,
		tracks: [...board.tracks.filter(t => !t.net || !replaced.has(t.net)), ...out.tracks],
		vias: [...board.vias.filter(v => !v.net || !replaced.has(v.net)), ...out.vias],
	};
}

const EPS = 1e-3;

export function checkRouting(board: Board, task: RouteTask, plan: RoutingPlan, out: RouteOutput): RouteCheck {
	const routedBoard = withRouting(board, task, out);
	const copper = copperOf(routedBoard);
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
			if (b.what === 'pad' && b.net !== a.net && sharedLayers(a, b, layers).length && boxGap(a.box, b.box) < task.clearance && gap(a.shape, b.shape).d < task.clearance - EPS) {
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
			if (g.d < task.clearance - EPS) {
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
		if (minimum !== undefined && t.width < minimum - 1e-6)
			belowCurrentMinimum.push({ track: t, minimum });
		const want = planned.get(t.net!) ?? plan.defaults.width;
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
