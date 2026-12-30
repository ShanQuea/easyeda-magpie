import type { RoutingPlan } from '@jlc-magpie/core';
import type { Board } from '@jlc-magpie/model';
import type { RouteCheck, Violation } from './check';
import type { RouteOutput } from './convert';
import type { RelieveResult } from './relieve';
import type { RouteTask } from './task';
import type { RoutingAngleIssue } from './tighten';
import { checkRouting, GAP_SPARE, withRouting } from './check';
import { octilinear } from './octilinear';
import { relieve } from './relieve';
import { buildRouteTask } from './task';
import { routingAngles, tighten } from './tighten';

export interface RepairTask {
	/** 只含要重布的网络 */
	task: RouteTask;
	/** 拆完剩下的 */
	keep: RouteOutput;
	/** 为什么拆，给用户看 */
	reasons: Map<string, 'open' | 'clearance' | 'angle'>;
}

export function badNets(task: RouteTask, plan: RoutingPlan, check: RouteCheck, angles: RoutingAngleIssue[] = []): RepairTask['reasons'] {
	const mine = new Set(task.nets);
	const bad: RepairTask['reasons'] = new Map();
	for (const net of check.open)
		bad.set(net, 'open');
	for (const { track } of check.belowCurrentMinimum) {
		if (track.net && mine.has(track.net) && !bad.has(track.net))
			bad.set(track.net, 'clearance');
	}
	for (const v of check.violations) {
		for (const net of v.fresh) {
			if (mine.has(net) && !bad.has(net))
				bad.set(net, 'clearance');
		}
	}
	for (const { net } of angles) {
		if (mine.has(net) && !bad.has(net))
			bad.set(net, 'angle');
	}
	for (const p of plan.pairs) {
		const hit = p.nets.find(n => bad.has(n));
		for (const net of p.nets) {
			if (hit && mine.has(net) && !bad.has(net))
				bad.set(net, bad.get(hit)!);
		}
	}
	return bad;
}

export function planRepair(board: Board, task: RouteTask, plan: RoutingPlan, out: RouteOutput, check: RouteCheck, angles: RoutingAngleIssue[] = []): RepairTask | undefined {
	const reasons = badNets(task, plan, check, angles);
	if (!reasons.size)
		return undefined;
	const keep: RouteOutput = {
		tracks: out.tracks.filter(t => !reasons.has(t.net!)),
		vias: out.vias.filter(v => !reasons.has(v.net!)),
	};
	const short = Math.max(0, ...check.violations.filter(v => v.nets.some(n => reasons.has(n))).map(v => task.clearance - v.gap));
	const base = task.clearance - plan.defaults.clearance;
	const next = buildRouteTask(withRouting(board, task, keep), plan, {
		fixedNets: [...task.fixed, ...task.nets.filter(n => !reasons.has(n))],
		margin: base + short,
		stitch: 'none',
		...task.strategy && { strategy: task.strategy },
	});
	return next.nets.length ? { task: next, keep, reasons } : undefined;
}

/** 重布的结果并回去 */
export function mergeRepair(repair: RepairTask, out: RouteOutput): RouteOutput {
	return { tracks: [...repair.keep.tracks, ...out.tracks], vias: [...repair.keep.vias, ...out.vias] };
}

export interface Finished {
	out: RouteOutput;
	check: RouteCheck;
	angles: RoutingAngleIssue[];
	widened: number;
	narrowed: RelieveResult['narrowed'];
	/** 折不成 45° 保留原样的段 */
	kept: number;
}

const SHAVE_MAX = 0.1;
/** 削窄的那一小段往两头各留多长 */
const SHAVE_REACH = 0.6;

export function shave(board: Board, task: RouteTask, plan: RoutingPlan, out: RouteOutput): { out: RouteOutput; check: RouteCheck } {
	let best = { out, check: checkRouting(board, task, plan, out) };
	const tried = new Set<string>();
	const floor = Math.min(task.srj.minTraceWidth, board.rules?.track?.min ?? Infinity);
	for (;;) {
		const spot = (v: Violation) => `${v.nets.join('|')}@${v.x.toFixed(1)},${v.y.toFixed(1)}`;
		const v = best.check.violations.find(v => !tried.has(spot(v)) && task.clearance - v.gap <= SHAVE_MAX);
		if (!v)
			return best;
		tried.add(spot(v));
		// 先削粗的那条，不行再削另一条
		const widest = (net: string) => Math.max(0, ...best.out.tracks.filter(t => t.net === net && foot(t, v.x, v.y).d <= t.width / 2 + task.clearance).map(t => t.width));
		for (const net of [...v.fresh].sort((a, b) => widest(b) - widest(a))) {
			const next = { tracks: best.out.tracks.flatMap(t => (t.net === net ? trim(t, v, task, floor) : [t])), vias: best.out.vias };
			const check = checkRouting(board, task, plan, next);
			if (faults(check) < faults(best.check)) {
				best = { out: next, check };
				break;
			}
		}
	}
}

/** 一段线在 v 旁边削窄，离得远的原样 */
function trim(t: RouteOutput['tracks'][number], v: Violation, task: RouteTask, floor: number): RouteOutput['tracks'] {
	const cut = 2 * (task.clearance - v.gap + 2 * GAP_SPARE);
	const { k, d } = foot(t, v.x, v.y);
	if (d > t.width / 2 + task.clearance || t.width - cut < floor - 1e-9)
		return [t];
	const at = (s: number) => ({ x: t.x1 + (t.x2 - t.x1) * s, y: t.y1 + (t.y2 - t.y1) * s });
	const reach = (SHAVE_REACH + t.width / 2) / (Math.hypot(t.x2 - t.x1, t.y2 - t.y1) || 1);
	const stops = [0, k - reach < 0.2 ? 0 : k - reach, k + reach > 0.8 ? 1 : k + reach, 1];
	return stops.slice(1).flatMap((to, n) => {
		const [a, b] = [at(stops[n]!), at(to)];
		return to - stops[n]! > 1e-9 ? [{ ...t, x1: a.x, y1: a.y, x2: b.x, y2: b.y, width: n === 1 ? t.width - cut : t.width }] : [];
	});
}

function foot(t: { x1: number; y1: number; x2: number; y2: number }, x: number, y: number): { k: number; d: number } {
	const [dx, dy] = [t.x2 - t.x1, t.y2 - t.y1];
	const k = Math.max(0, Math.min(1, ((x - t.x1) * dx + (y - t.y1) * dy) / (dx * dx + dy * dy || 1)));
	return { k, d: Math.hypot(t.x1 + k * dx - x, t.y1 + k * dy - y) };
}

export function finish(board: Board, task: RouteTask, plan: RoutingPlan, raw: RouteOutput): Finished {
	const eased = relieve(board, task, plan, raw);
	const oct = octilinear(board, task, eased);
	const straight = tighten(board, task, oct);
	const { out, check } = shave(board, task, plan, { tracks: straight.tracks, vias: straight.vias });
	return { out, check, angles: routingAngles(board, out), widened: eased.widened, narrowed: eased.narrowed, kept: oct.kept };
}

export function faults(check: RouteCheck): number {
	return check.open.length + check.violations.length + new Set(check.belowCurrentMinimum.map(({ track }) => track.net)).size;
}
