import type { RoutingPlan } from '@jlc-magpie/core';
import type { Board, BoardPad } from '@jlc-magpie/model';
import type { StitchPad } from './pours';
import { padShapes } from '@jlc-magpie/core';
import { outsideObstacles } from './outline';

export interface SrjPoint {
	x: number;
	y: number;
	layer?: string;
	layers?: string[];
}

export interface SrjObstacle {
	type: 'rect';
	layers: string[];
	center: { x: number; y: number };
	width: number;
	height: number;
	connectedTo: string[];
}

export interface SrjConnection {
	name: string;
	pointsToConnect: SrjPoint[];
	nominalTraceWidth: number;
	minTraceWidth?: number;
}

export interface Srj {
	layerCount: number;
	minTraceWidth: number;
	nominalTraceWidth: number;
	minViaDiameter: number;
	minViaPadDiameter: number;
	minViaHoleDiameter: number;
	defaultObstacleMargin: number;
	minTraceToPadEdgeClearance: number;
	minPadEdgeToPadEdgeClearance: number;
	minViaEdgeToPadEdgeClearance: number;
	minViaHoleEdgeToViaHoleEdgeClearance: number;
	minTraceToHoleEdgeClearance: number;
	obstacles: SrjObstacle[];
	connections: SrjConnection[];
	differentialPairs?: Array<{ connectionNames: [string, string]; traceGap: number; lengthTolerance: number }>;
	bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

export interface RouteStrategy {
	/** 每层主方向 */
	directions?: Record<string, 'horizontal' | 'vertical'>;
	nets?: Record<string, {
		/** 只许走这些层 */
		layers?: string[];
		maxVias?: number;
		/** 依次经过这些点 */
		waypoints?: Array<[number, number]>;
	}>;
	keepouts?: Array<{ box: [number, number, number, number]; layers?: string[]; nets?: string[] }>;
	/** 先布这些 */
	order?: string[];
}

export interface RouteTask {
	srj: Srj;
	preferFullWidth?: string[];
	/** 交给布线器的网络 */
	nets: string[];
	/** 留给铺铜、不布的 */
	pour: string[];
	fixed: string[];
	stitch: StitchPad[];
	guard?: StitchPad[];
	clearance: number;
	viaDiameter: number;
	holeToHole: number;
	notes: string[];
	strategy?: RouteStrategy;
	avoid?: Array<{ box: [number, number, number, number]; layer: string; nets: string[]; pins: Array<{ net: string; x: number; y: number }>; escape: number }>;
}

export interface TaskOptions {
	fixedNets?: string[];
	margin?: number;
	strategy?: RouteStrategy;
	stitch?: 'all' | 'none' | StitchPad[];
}

const MIN_FEATURE = 0.01;

function crowded(board: Board, p: Board['components'][number]['pads'][number], reach: number): boolean {
	return board.components.some(c => c.pads.some(q => q.net && q.net !== p.net && (q.layer === p.layer || q.layer === 'all' || p.layer === 'all')
		&& Math.max(Math.abs(q.x - p.x) - (q.width + p.width) / 2, Math.abs(q.y - p.y) - (q.height + p.height) / 2) < reach));
}

export function buildRouteTask(board: Board, plan: RoutingPlan, options: TaskOptions = {}): RouteTask {
	const notes: string[] = [];
	const layers = board.copperLayers;
	const { width, clearance: planClearance, viaDiameter, viaDrill } = plan.defaults;
	const clearance = planClearance + (options.margin ?? 0);
	const bounds = boundsOf(board, Math.max(clearance, board.rules?.edge ?? 0));
	if (!board.outline)
		notes.push('no board outline: routing inside the pads bounding box');

	const fixed = new Set(options.fixedNets ?? []);
	const planned = new Map(plan.nets.map(n => [n.net, n]));
	const pour = new Set(plan.pour);
	for (const p of board.pours) {
		const cls = p.net && planned.get(p.net)?.class;
		if (cls === 'ground' || cls === 'power')
			pour.add(p.net!);
	}

	const obstacles: SrjObstacle[] = [];
	const points = new Map<string, SrjPoint[]>();
	const stitch: RouteTask['stitch'] = [];
	const guard: StitchPad[] = [];
	const asked = options.stitch ?? 'none';
	let shrunk = 0;
	for (const c of board.components) {
		for (const p of c.pads) {
			const padLayers = p.layer === 'all' ? layers : layers.includes(p.layer) ? [p.layer] : [];
			if (!padLayers.length || !Number.isFinite(p.x) || !Number.isFinite(p.y))
				continue;
			if (!(p.width >= MIN_FEATURE) || !(p.height >= MIN_FEATURE))
				shrunk++;
			const noisy = p.net && plan.noisy.includes(p.net);
			const grow = noisy && !crowded(board, p, plan.keepAway + clearance) ? 2 * plan.keepAway : 0;
			for (const r of padShapes(p)) {
				obstacles.push({
					type: 'rect',
					layers: padLayers,
					center: { x: r.x, y: r.y },
					width: Math.max(MIN_FEATURE, r.w || 0) + grow,
					height: Math.max(MIN_FEATURE, r.h || 0) + grow,
					connectedTo: p.net ? [p.net] : [],
				});
			}
			if (p.net && pour.has(p.net) && p.layer !== 'all' && layers.length > 1 && layers.includes(p.layer) && !stitched(board, p)) {
				const selected = Array.isArray(asked) ? asked.find(target => target.net === p.net && target.layer === p.layer && Math.hypot(target.x - p.x, target.y - p.y) < 1e-6) : undefined;
				if (selected || asked === 'all')
					stitch.push(selected ?? { net: p.net, x: p.x, y: p.y, layer: p.layer });
				else if (board.pours.every(o => o.net !== p.net) || board.pours.some(o => o.net === p.net && o.layer !== p.layer))
					guard.push({ net: p.net, x: p.x, y: p.y, layer: p.layer });
			}
			if (!p.net || pour.has(p.net) || fixed.has(p.net))
				continue;
			const x = clamp(p.x, bounds[0], bounds[2]);
			const y = clamp(p.y, bounds[1], bounds[3]);
			const pt: SrjPoint = p.layer === 'all' ? { x, y, layers: [...layers] } : { x, y, layer: p.layer };
			points.set(p.net, [...points.get(p.net) ?? [], pt]);
		}
	}
	const holeGap = Math.max(0, (board.rules?.hole ?? 0) - clearance);
	for (const [x1, y1, x2, y2] of board.components.flatMap(c => c.holes ?? []))
		obstacles.push({ type: 'rect', layers, center: { x: (x1 + x2) / 2, y: (y1 + y2) / 2 }, width: x2 - x1 + 2 * holeGap, height: y2 - y1 + 2 * holeGap, connectedTo: [] });
	if (shrunk)
		notes.push(`${shrunk} pads with no size were given a ${MIN_FEATURE}mm placeholder`);
	if (board.outline && board.outlineShape && board.outlineShape.length >= 3)
		obstacles.push(...outsideObstacles(board.outlineShape, board.outline, layers, Math.max(0, (board.rules?.edge ?? 0) - clearance)));

	const connections: SrjConnection[] = [...points]
		.filter(([, pts]) => pts.length >= 2)
		.map(([name, pts]) => ({ name, pointsToConnect: pts, nominalTraceWidth: planned.get(name)?.width ?? width, ...planned.get(name)?.minWidth && { minTraceWidth: planned.get(name)!.minWidth } }));
	const routed = new Set(connections.map(c => c.name));

	for (const t of board.tracks.filter(t => !(t.net && routed.has(t.net)) && layers.includes(t.layer)))
		obstacles.push(...segmentObstacles(t.x1, t.y1, t.x2, t.y2, t.width, t.layer, t.net ?? ''));
	for (const v of board.vias.filter(v => !(v.net && routed.has(v.net))))
		obstacles.push({ type: 'rect', layers, center: { x: v.x, y: v.y }, width: v.diameter, height: v.diameter, connectedTo: v.net ? [v.net] : [] });
	const differentialPairs = [];
	for (const p of plan.pairs.filter(p => routed.has(p.nets[0]) && routed.has(p.nets[1]))) {
		const counts = p.nets.map(n => points.get(n)!.length);
		if (counts.every(n => n === 2) && p.gap !== undefined && p.lengthTolerance !== undefined)
			differentialPairs.push({ connectionNames: p.nets, traceGap: p.gap, lengthTolerance: p.lengthTolerance });
		else if (counts.every(n => n === 2))
			notes.push(`${p.nets.join('/')} is identified as a pair but pairGap or lengthTolerance is unset; nets receive priority ordering only, no coupled-gap/skew guarantee.`);
		else
			notes.push(`${p.nets.join('/')} has ${counts.join('+')} terminals; the coupled-pair router requires exactly two terminals per net. These nets are not coupled or length-matched; route critical connector/ESD/MCU legs as explicit stages and verify them separately.`);
	}

	const srj: Srj = {
		layerCount: layers.length,
		minTraceWidth: Math.min(plan.defaults.minWidth, ...connections.map(c => c.nominalTraceWidth)),
		nominalTraceWidth: width,
		minViaDiameter: viaDiameter,
		minViaPadDiameter: viaDiameter,
		minViaHoleDiameter: viaDrill,
		defaultObstacleMargin: clearance,
		minTraceToPadEdgeClearance: clearance,
		minPadEdgeToPadEdgeClearance: clearance,
		minViaEdgeToPadEdgeClearance: clearance,
		minViaHoleEdgeToViaHoleEdgeClearance: clearance,
		minTraceToHoleEdgeClearance: clearance,
		obstacles,
		connections,
		...differentialPairs.length && { differentialPairs },
		bounds: { minX: bounds[0], minY: bounds[1], maxX: bounds[2], maxY: bounds[3] },
	};
	const criticalClasses = new Set<string>(['diff-pair', 'clock', 'high-current', 'switch-node', 'analog']);
	const order = [...new Set([
		...options.strategy?.order ?? [],
		...plan.nets.filter(net => routed.has(net.net) && criticalClasses.has(net.class)).map(net => net.net),
	])];
	const strategy: RouteStrategy = { ...options.strategy, order };
	const avoid = board.components.flatMap(c => innerRing(c, layers));
	const preferFullWidth = plan.nets.filter(net => routed.has(net.net) && (net.class === 'power' || net.class === 'high-current' || net.minWidth !== undefined)).map(net => net.net);
	return { srj, nets: [...routed], preferFullWidth, pour: [...pour], fixed: [...fixed], stitch, ...guard.length && routed.size && { guard }, clearance, viaDiameter, holeToHole: board.rules?.holeToHole ?? clearance, notes, strategy, ...avoid.length && { avoid } };
}

function innerRing(c: Board['components'][number], layers: string[]): NonNullable<RouteTask['avoid']> {
	const pads = c.pads.filter(p => p.layer !== 'all');
	if (pads.length < 4)
		return [];
	const xs = pads.map(p => p.x);
	const ys = pads.map(p => p.y);
	const [cx, cy] = [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
	const [hw, hh] = [(Math.max(...xs) - Math.min(...xs)) / 2 || 1, (Math.max(...ys) - Math.min(...ys)) / 2 || 1];
	const side = (p: BoardPad) => {
		const u = (p.x - cx) / hw;
		const v = (p.y - cy) / hh;
		if (Math.max(Math.abs(u), Math.abs(v)) < 0.5)
			return 'middle';
		return Math.abs(u) > Math.abs(v) ? (u < 0 ? 'left' : 'right') : (v < 0 ? 'bottom' : 'top');
	};
	const by = (s: string) => pads.filter(p => side(p) === s);
	const [l, r, b, t] = ['left', 'right', 'bottom', 'top'].map(by);
	if (![l, r, b, t].every(g => g!.length))
		return [];
	const box: [number, number, number, number] = [
		Math.max(...l!.map(p => p.x + p.width / 2)),
		Math.max(...b!.map(p => p.y + p.height / 2)),
		Math.min(...r!.map(p => p.x - p.width / 2)),
		Math.min(...t!.map(p => p.y - p.height / 2)),
	];
	if (box[0] >= box[2] || box[1] >= box[3])
		return [];
	const layer = pads[0]!.layer;
	if (!layers.includes(layer))
		return [];
	const nets = [...new Set(pads.filter(p => side(p) === 'middle' && p.net).map(p => p.net!))];
	const escape = Math.max(...[...l!, ...r!].map(p => p.width), ...[...b!, ...t!].map(p => p.height));
	const pins = pads.filter(p => p.net && side(p) !== 'middle').map(p => ({ net: p.net!, x: p.x, y: p.y }));
	return [{ box, layer, nets, pins, escape }];
}

function stitched(board: Board, p: BoardPad): boolean {
	const inside = (x: number, y: number, grow: number) => Math.abs(x - p.x) <= p.width / 2 + grow && Math.abs(y - p.y) <= p.height / 2 + grow;
	const vias = board.vias.filter(v => v.net === p.net);
	if (vias.some(v => inside(v.x, v.y, v.diameter / 2)))
		return true;
	return board.tracks.some(t => t.net === p.net && t.layer === p.layer && [[t.x1, t.y1, t.x2, t.y2], [t.x2, t.y2, t.x1, t.y1]].some(([x1, y1, x2, y2]) =>
		inside(x1!, y1!, 0) && vias.some(v => Math.hypot(v.x - x2!, v.y - y2!) <= v.diameter / 2)));
}

function boundsOf(board: Board, clearance: number): [number, number, number, number] {
	if (board.outline) {
		const [a, b, c, d] = board.outline;
		// 线离板边也要留间距
		return [a + clearance, b + clearance, c - clearance, d - clearance];
	}
	const pads = board.components.flatMap(c => c.pads);
	if (!pads.length)
		return [0, 0, 1, 1];
	const pad = Math.max(1, ...pads.map(p => Math.max(p.width, p.height)));
	return [
		Math.min(...pads.map(p => p.x)) - pad,
		Math.min(...pads.map(p => p.y)) - pad,
		Math.max(...pads.map(p => p.x)) + pad,
		Math.max(...pads.map(p => p.y)) + pad,
	];
}

export function segmentObstacles(x1: number, y1: number, x2: number, y2: number, w: number, layer: string, net: string): SrjObstacle[] {
	const len = Math.hypot(x2 - x1, y2 - y1);
	if (x1 === x2 || y1 === y2) {
		return [{ type: 'rect', layers: [layer], center: { x: (x1 + x2) / 2, y: (y1 + y2) / 2 }, width: Math.abs(x2 - x1) + w, height: Math.abs(y2 - y1) + w, connectedTo: net ? [net] : [] }];
	}
	const n = Math.max(1, Math.ceil(len / w));
	return Array.from({ length: n + 1 }, (_, i) => ({
		type: 'rect' as const,
		layers: [layer],
		center: { x: x1 + (x2 - x1) * i / n, y: y1 + (y2 - y1) * i / n },
		width: w,
		height: w,
		connectedTo: net ? [net] : [],
	}));
}

function clamp(v: number, lo: number, hi: number): number {
	return Math.min(hi, Math.max(lo, v));
}
