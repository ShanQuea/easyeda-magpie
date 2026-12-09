import type { RoutingPlan } from '@jlc-magpie/core';
import type { Board } from '@jlc-magpie/model';
import type { RouteCheck } from './check';
import type { RouteOutput } from './convert';
import type { RelieveResult } from './relieve';
import type { RouteTask } from './task';
import type { RoutingAngleIssue } from './tighten';
import { checkRouting, withRouting } from './check';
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

export function finish(board: Board, task: RouteTask, plan: RoutingPlan, raw: RouteOutput): Finished {
	const eased = relieve(board, task, plan, raw);
	const oct = octilinear(board, task, eased);
	const out = tighten(board, task, oct);
	return { out: { tracks: out.tracks, vias: out.vias }, check: checkRouting(board, task, plan, out), angles: routingAngles(board, out), widened: eased.widened, narrowed: eased.narrowed, kept: oct.kept };
}

export function faults(check: RouteCheck): number {
	return check.open.length + check.violations.length + new Set(check.belowCurrentMinimum.map(({ track }) => track.net)).size;
}
