import type { Copper, RoutingPlan } from '@jlc-magpie/core';
import type { Board, Track } from '@jlc-magpie/model';
import type { RouteOutput } from './convert';
import type { RouteTask } from './task';
import { boxGap, copperOf, gap, sharedLayers } from '@jlc-magpie/core';
import { GAP_SPARE, withLoosePads, withRouting } from './check';

export interface RelieveResult extends RouteOutput {
	/** 最后还比计划窄的段 */
	narrowed: Array<{ net: string; width: number; planned: number }>;
	/** 加宽回计划宽度的段数 */
	widened: number;
}

export function relieve(board: Board, task: RouteTask, plan: RoutingPlan, out: RouteOutput): RelieveResult {
	const planned = new Map(plan.nets.map(n => [n.net, n.width]));
	const targetOf = (t: Track) => planned.get(t.net!) ?? plan.defaults.width;
	const fixed = copperOf(withLoosePads(withRouting(board, task, { tracks: [], vias: out.vias })));
	const widest = (tracks: Track[]) => copperOf({ ...board, components: [], vias: [], tracks: tracks.map(t => ({ ...t, width: Math.max(t.width, targetOf(t)) })) });
	const protectedNets = new Set(task.preferFullWidth);
	const obstacles = [...fixed, ...widest(out.tracks)];
	const sections = out.tracks.flatMap(track => protectedNets.has(track.net!) ? localSections(track, targetOf(track), task.clearance, board.copperLayers, obstacles) : [track]);
	const fresh = widest(sections);
	const layers = board.copperLayers;
	const narrowed: RelieveResult['narrowed'] = [];
	let widened = 0;
	const tracks: Track[] = sections.map((t, i) => {
		const target = targetOf(t);
		const want = Math.max(t.width, target);
		const floor = Math.max(Math.min(plan.defaults.minWidth, target), plan.nets.find(n => n.net === t.net)?.minWidth ?? 0);
		const shape = { kind: 'capsule' as const, x1: t.x1, y1: t.y1, x2: t.x2, y2: t.y2, r: 0 };
		const reach = want / 2 + task.clearance;
		const box: [number, number, number, number] = [Math.min(t.x1, t.x2) - reach, Math.min(t.y1, t.y2) - reach, Math.max(t.x1, t.x2) + reach, Math.max(t.y1, t.y2) + reach];
		const self = { what: 'track' as const, net: t.net!, layers: [t.layer], shape, box };
		let room = board.outline
			? Math.min(Math.min(t.x1, t.x2) - board.outline[0], Math.min(t.y1, t.y2) - board.outline[1], board.outline[2] - Math.max(t.x1, t.x2), board.outline[3] - Math.max(t.y1, t.y2)) - (board.rules?.edge ?? task.clearance)
			: Infinity;
		for (const c of chain(fixed, fresh)) {
			if (c.net === t.net || boxGap(c.box, box) > 0 || !sharedLayers(c, self, layers).length)
				continue;
			room = Math.min(room, gap(c.shape, shape).d - task.clearance);
		}
		const fit = Math.floor(2 * (room - GAP_SPARE) * 1000) / 1000;
		const width = Math.max(Math.min(floor, t.width), Math.min(want, fit));
		if (width < target - 1e-6)
			narrowed.push({ net: t.net!, width, planned: target });
		else if (t.width < target - 1e-6)
			widened++;
		fresh[i] = { ...fresh[i]!, shape: { ...shape, r: width / 2 } };
		return width === t.width ? t : { ...t, width };
	});
	return { tracks, vias: out.vias, narrowed, widened };
}

function localSections(track: Track, width: number, clearance: number, layers: string[], obstacles: Copper[]): Track[] {
	const radius = width / 2 + clearance;
	const dx = track.x2 - track.x1;
	const dy = track.y2 - track.y1;
	const length = Math.hypot(dx, dy);
	if (length < 2 * radius)
		return [track];
	const shape = { kind: 'capsule' as const, x1: track.x1, y1: track.y1, x2: track.x2, y2: track.y2, r: 0 };
	const self: Copper = {
		what: 'track',
		net: track.net!,
		layers: [track.layer],
		shape,
		box: [Math.min(track.x1, track.x2), Math.min(track.y1, track.y2), Math.max(track.x1, track.x2), Math.max(track.y1, track.y2)],
	};
	const pinches: Array<[number, number]> = [];
	for (const obstacle of obstacles) {
		if (obstacle.net === track.net || boxGap(self.box, obstacle.box) > radius || !sharedLayers(self, obstacle, layers).length || gap(shape, obstacle.shape).d >= radius - 1e-6)
			continue;
		const [left, bottom, right, top] = obstacle.box;
		let start = 0;
		let end = 1;
		for (const [from, delta, low, high] of [[track.x1, dx, left, right], [track.y1, dy, bottom, top]] as const) {
			if (Math.abs(delta) < 1e-9)
				continue;
			const enter = (low - radius - from) / delta;
			const leave = (high + radius - from) / delta;
			start = Math.max(start, Math.min(enter, leave));
			end = Math.min(end, Math.max(enter, leave));
		}
		if (start < end)
			pinches.push([start, end]);
	}
	const cuts = [0];
	let end = 0;
	for (const [from, to] of pinches.sort((first, second) => first[0] - second[0])) {
		if (from > end + 1e-6)
			cuts.push(...end ? [end, from] : [from]);
		end = Math.max(end, to);
	}
	if (end > 1e-6 && end < 1 - 1e-6)
		cuts.push(end);
	cuts.push(1);
	return cuts.slice(1).map((to, index) => {
		const from = cuts[index]!;
		return { ...track, x1: track.x1 + from * dx, y1: track.y1 + from * dy, x2: track.x1 + to * dx, y2: track.y1 + to * dy };
	});
}

function* chain<T>(...lists: T[][]): Generator<T> {
	for (const list of lists)
		yield* list;
}
