import type { Board, Track } from '@jlc-magpie/model';
import type { RouteOutput } from './convert';
import type { RouteTask } from './task';
import { boxGap, copperOf, gap, sharedLayers } from '@jlc-magpie/core';
import { withLoosePads, withRouting } from './check';

const ANGLE_EPS = 1e-3;

export interface OctilinearResult extends RouteOutput {
	fixed: number;
	kept: number;
}

export function octilinear(board: Board, task: RouteTask, out: RouteOutput): OctilinearResult {
	const others = copperOf(withLoosePads(withRouting(board, task, out)));
	const layers = board.copperLayers;
	const tracks: Track[] = [];
	let fixed = 0;
	let kept = 0;
	for (const t of out.tracks) {
		const dx = t.x2 - t.x1;
		const dy = t.y2 - t.y1;
		const ax = Math.abs(dx);
		const ay = Math.abs(dy);
		if (ax < ANGLE_EPS || ay < ANGLE_EPS || Math.abs(ax - ay) < ANGLE_EPS) {
			tracks.push(t);
			continue;
		}
		const choice = bends(t).find(parts => parts.every(p => clear(p, others, layers, task.clearance)));
		if (choice) {
			tracks.push(...choice);
			others.push(...copperOf({ ...board, components: [], tracks: choice, vias: [] }));
			fixed++;
		}
		else {
			tracks.push(t);
			kept++;
		}
	}
	return { tracks, vias: out.vias, fixed, kept };
}

function bends(t: Track): Track[][] {
	const dx = t.x2 - t.x1;
	const dy = t.y2 - t.y1;
	const d = Math.min(Math.abs(dx), Math.abs(dy));
	const diag = { x: Math.sign(dx) * d, y: Math.sign(dy) * d };
	const mids = [
		{ x: t.x2 - diag.x, y: t.y2 - diag.y },
		{ x: t.x1 + diag.x, y: t.y1 + diag.y },
	];
	return mids.map(m => [
		{ ...t, x2: m.x, y2: m.y },
		{ ...t, x1: m.x, y1: m.y },
	].filter(s => Math.hypot(s.x2 - s.x1, s.y2 - s.y1) > ANGLE_EPS));
}

function clear(t: Track, copper: ReturnType<typeof copperOf>, layers: string[], clearance: number): boolean {
	const shape = { kind: 'capsule' as const, x1: t.x1, y1: t.y1, x2: t.x2, y2: t.y2, r: t.width / 2 };
	const box: [number, number, number, number] = [Math.min(t.x1, t.x2) - shape.r, Math.min(t.y1, t.y2) - shape.r, Math.max(t.x1, t.x2) + shape.r, Math.max(t.y1, t.y2) + shape.r];
	const self = { what: 'track' as const, net: t.net!, layers: [t.layer], shape, box };
	return copper.every(c => c.net === t.net
		|| boxGap(c.box, box) >= clearance
		|| !sharedLayers(c, self, layers).length
		|| gap(c.shape, shape).d >= clearance);
}
