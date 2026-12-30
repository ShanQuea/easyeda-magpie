import type { Pt } from '@jlc-magpie/bricks';
import type { PlanOverride } from '@jlc-magpie/core';
import type { Board, CopperLayer, Snapshot } from '@jlc-magpie/model';
import type { RouteOutput, RouteStrategy, RouteTask } from '@jlc-magpie/router/post';
import type { PlaceRequest } from './board-view';
import type { BrickLayout, BrickParts, BrickRoles } from './brick-layout';
import type { ToolContext } from './tools';
import { bbox, pointInPolygon } from '@jlc-magpie/bricks';
import { bodyOf, createAnalysisContext, resolveConfig, routingPlan } from '@jlc-magpie/core';
import { buildRouteTask, checkRouting, faults, mergeRepair, planRepair, withRouting } from '@jlc-magpie/router/post';
import { placeAt } from './board-view';
import { routeAndRepair } from './route-tools';
import { segmentDistance } from './routing-diagnostics';

export interface RouteScore {
	/** 没接上的网络 */
	open: string[];
	/** 离得太近的地方 */
	tooClose: number;
	wireMm: number;
	vias: number;
	/** 绕得最长的几条 */
	longest: Array<{ net: string; mm: number }>;
}

const isGround = (net: string | undefined) => !net || /^[ADP]?GND/i.test(net);

export function copperScore(copper: Pick<Board, 'tracks' | 'vias'>, open: string[] = [], tooClose = 0): RouteScore {
	const length = new Map<string, number>();
	for (const t of copper.tracks) {
		if (!isGround(t.net))
			length.set(t.net!, (length.get(t.net!) ?? 0) + Math.hypot(t.x2 - t.x1, t.y2 - t.y1));
	}
	const sorted = [...length].sort((a, b) => b[1] - a[1]);
	return {
		open,
		tooClose,
		wireMm: Math.round(sorted.reduce((n, [, mm]) => n + mm, 0)),
		vias: copper.vias.filter(v => !isGround(v.net)).length,
		longest: sorted.slice(0, 4).map(([net, mm]) => ({ net, mm: Math.round(mm) })),
	};
}

export const routesClean = (score: RouteScore) => !score.open.length && !score.tooClose;

export const costOf = (score: RouteScore) => score.wireMm + score.vias * 3;

export function boardWith(board: Board, layout: Pick<BrickLayout, 'requests'>, outline: Pt[]): Board {
	const [, , w, h] = bbox(outline);
	const frame: Board['outline'] = [0, 0, w, h];
	const pours = board.copperLayers.map((layer: CopperLayer) => ({ net: 'GND', layer, bbox: frame }));
	return placeAt({ ...board, outline: frame, outlineShape: outline, tracks: [], vias: [], pours }, layout.requests).board;
}

const OUTER_ONLY = 0.8;

export function layerRules(board: Board, routing: PlanOverride[]): NonNullable<RouteStrategy['nets']> {
	if (board.copperLayers.length < 4)
		return {};
	const open = board.copperLayers.filter(l => l !== 'inner1');
	const outer = board.copperLayers.filter(l => l === 'top' || l === 'bottom');
	const amps = new Map(routing.map(o => [o.net, o.current ?? 0]));
	const nets = new Set(board.components.flatMap(c => c.pads.flatMap(p => (isGround(p.net) ? [] : [p.net!]))));
	return Object.fromEntries([...nets].map(net => [net, { layers: (amps.get(net) ?? 0) >= OUTER_ONLY ? outer : open }]));
}

const HOT_PAD = 1.8;
const CHIP_PADS = 5;
export const HOT_AMPS = 0.8;
export function coolingVias(board: Board, routing: PlanOverride[]): Board['vias'] {
	const currents = new Map(routing.map(o => [o.net, o.current ?? 0]));
	const via = { diameter: board.rules?.via?.diameter ?? 0.61, drill: board.rules?.via?.drill ?? 0.305 };
	// 已经有别的线从底下穿过去的地方不打
	const reach = via.diameter / 2 + (board.rules?.clearance ?? 0.15);
	const crossed = (x: number, y: number) => board.tracks.some(t => !isGround(t.net) && segmentDistance(x, y, t) < reach + t.width / 2);
	const out: Board['vias'] = [];
	for (const c of board.components) {
		if (c.pads.length < CHIP_PADS)
			continue;
		if (board.outline && (c.x < board.outline[0] || c.y < board.outline[1] || c.x > board.outline[2] || c.y > board.outline[3]))
			continue;
		const hot = c.pads.some(p => (currents.get(p.net ?? '') ?? 0) >= HOT_AMPS);
		for (const p of c.pads) {
			if (p.layer === 'all' || !/^[ADP]?GND$/i.test(p.net ?? '') || Math.min(p.width, p.height) < HOT_PAD || (!hot && !ringed(c.pads, p)))
				continue;
			const free = (x: number, y: number) => !board.vias.some(v => Math.hypot(v.x - x, v.y - y) < via.diameter + 0.1) && !crossed(x, y);
			if (!hot) {
				const [dx, dy] = [p.width / 4, p.height / 4];
				out.push(...([[-dx, -dy], [dx, dy], [dx, -dy], [-dx, dy]] as const).map(([a, b]) => [p.x + a, p.y + b] as const).filter(([x, y]) => free(x, y)).slice(0, 2).map(([x, y]) => ({ net: p.net!, x, y, ...via })));
				continue;
			}
			const count = (size: number) => Math.min(3, Math.max(2, Math.floor((size - via.diameter - 0.2) / 1.1) + 1));
			const [nx, ny] = [count(p.width), count(p.height)];
			const at = (i: number, n: number, size: number) => (n === 1 ? 0 : (i / (n - 1) - 0.5) * (size - via.diameter - 0.3));
			for (let i = 0; i < nx; i++) {
				for (let j = 0; j < ny; j++) {
					const [x, y] = [p.x + at(i, nx, p.width), p.y + at(j, ny, p.height)];
					if (free(x, y))
						out.push({ net: p.net!, x, y, ...via });
				}
			}
		}
	}
	return out;
}

/** 四面都有别的脚围着 */
function ringed(pads: Board['components'][number]['pads'], p: Board['components'][number]['pads'][number]): boolean {
	const [w, h] = [p.width / 2, p.height / 2];
	const beside = pads.filter(q => q !== p && Math.abs(q.y - p.y) < h);
	const above = pads.filter(q => q !== p && Math.abs(q.x - p.x) < w);
	return beside.some(q => q.x < p.x - w) && beside.some(q => q.x > p.x + w) && above.some(q => q.y < p.y - h) && above.some(q => q.y > p.y + h);
}

export const FEW_LEFT = 4;

export const isEarth = (net: string) => /^(?:[ADP]?GND|VSS)$/i.test(net);

/** 从这几个脚旁边经过的线（地除外） */
export function wiresAround(board: Board | undefined, pads: string[], reach = 1.6): string[] {
	const nets = new Set<string>();
	for (const name of pads) {
		const [ref, pin] = name.split('.');
		for (const p of board?.components.find(c => c.ref === ref)?.pads.filter(p => p.number === pin) ?? []) {
			for (const t of board!.tracks) {
				if (!t.net || t.net === p.net)
					continue;
				const [dx, dy] = [t.x2 - t.x1, t.y2 - t.y1];
				const at = Math.max(0, Math.min(1, ((p.x - t.x1) * dx + (p.y - t.y1) * dy) / (dx * dx + dy * dy || 1)));
				if (Math.hypot(t.x1 + at * dx - p.x, t.y1 + at * dy - p.y) < reach + Math.max(p.width, p.height) / 2)
					nets.add(t.net);
			}
		}
	}
	return [...nets];
}

export function blockersOf(board: Board | undefined, nets: string[], reach: number, near: string[] = []): string[] {
	const pads = nets.flatMap((net) => {
		const own = board?.components.flatMap(c => c.pads.filter(p => p.net === net).map(p => `${c.ref}.${p.number}`)) ?? [];
		return own.length <= 4 ? own : [];
	});
	const spread = (net: string) => board!.components.reduce((n, c) => n + c.pads.filter(p => p.net === net).length, 0) > 6;
	return wiresAround(board, [...pads, ...near], reach).filter(net => !nets.includes(net) && !isEarth(net) && !spread(net)).slice(0, 12);
}

export interface Race { signal: AbortSignal; hold: (left: number) => Promise<void> }

export function raceTrials<T>(list: T[], atOnce: number, tryOut: (at: T, race: Race) => Promise<Trial | undefined>): Promise<{ at: T; trial?: Trial }> {
	const stop = new AbortController();
	const { signal } = stop;
	const todo = [...list];
	const held: Array<{ left: number; go: () => void }> = [];
	const bad = ({ score }: Trial) => score.open.length + score.tooClose;
	let best: { at: T; trial: Trial } | undefined;
	let busy = 0;
	return new Promise((resolve) => {
		const next = () => {
			if (signal.aborted)
				return;
			while (busy < atOnce && todo.length)
				start(todo.shift()!);
			if (busy)
				return;
			const closest = best ? undefined : held.sort((a, b) => a.left - b.left).shift();
			if (closest) {
				busy++;
				return closest.go();
			}
			stop.abort();
			resolve(best ?? { at: list[0]! });
		};
		const hold = async (left: number) => {
			if (!left)
				return;
			await new Promise<void>((go, no) => {
				signal.addEventListener('abort', () => no(new Error('stopped')), { once: true });
				held.push({ left, go });
				busy--;
				next();
			});
		};
		function start(at: T) {
			busy++;
			void tryOut(at, { signal, hold }).catch(() => undefined).then((trial) => {
				if (signal.aborted)
					return;
				if (trial && (!best || bad(trial) < bad(best.trial)))
					best = { at, trial };
				if (trial && routesClean(trial.score)) {
					stop.abort();
					return resolve({ at, trial });
				}
				busy--;
				next();
			});
		}
		next();
	});
}

export interface Trial {
	score: RouteScore;
	out: RouteOutput;
	nets: string[];
	/** 试的时候零件摆在哪 */
	board: Board;
	kept?: boolean;
}

function sideBySide(ctx: ToolContext, race: Race, leftOf: (out: RouteOutput) => number): ToolContext {
	const { workspace } = ctx;
	const { host } = workspace;
	let first = true;
	const route = async (task: RouteTask) => {
		const result = await host.route!(task, { beside: true, signal: race.signal });
		if (first && result.out)
			await race.hold(leftOf(result.out));
		first = false;
		return result;
	};
	const own: typeof host = Object.create(host, { route: { value: route } });
	return { ...ctx, workspace: Object.create(workspace, { host: { value: own } }) };
}

export async function trialRoute(from: ToolContext, snapshot: Snapshot, layout: BrickLayout, outline: Pt[], race?: Race): Promise<Trial | undefined> {
	if (!from.workspace.host.route || !snapshot.board)
		return undefined;
	const bare = boardWith(snapshot.board, layout, outline);
	const routing = from.workspace.routing.filter(o => o.current);
	const board = { ...bare, vias: coolingVias(bare, routing) };
	const plan = routingPlan(createAnalysisContext({ ...snapshot, board }, resolveConfig(from.workspace.effectiveConfig())), routing);
	const task = buildRouteTask(board, plan, { stitch: 'none', strategy: { nets: layerRules(board, routing), keepouts: [...layout.keepouts.map(box => ({ box })), ...layout.quiet ?? []] } });
	const ctx = race ? sideBySide(from, race, out => checkRouting(board, task, plan, out).open.length) : from;
	const { done, ...failed } = await routeAndRepair(ctx, board, plan, task, true);
	if (!done)
		throw new Error(`trial routing: ${'error' in failed ? failed.error : 'no result'}`);
	let { out, check } = done;
	for (const reach of [1.2, 3]) {
		if (!check.open.length || check.open.length > FEW_LEFT)
			break;
		const nets = [...check.open, ...blockersOf(withRouting(board, task, out), check.open, reach)];
		const repair = planRepair(board, task, plan, out, { ...check, open: nets, violations: [], belowCurrentMinimum: [] });
		const again = repair && await routeAndRepair(ctx, withRouting(board, task, repair.keep), plan, repair.task, true);
		if (!repair || !again?.done)
			break;
		const next = mergeRepair(repair, again.done.out);
		const verdict = checkRouting(board, task, plan, next);
		if (faults(verdict) < faults(check))
			[out, check] = [next, verdict];
	}
	return { score: copperScore(out, check.open, check.violations.length), out, nets: task.nets, board };
}

export function keepCopper(board: Board, layout: Pick<BrickLayout, 'requests'>, outline: Pt[]): Trial {
	const [x, y] = board.outline!;
	const out: RouteOutput = {
		tracks: board.tracks.map(({ id: _id, ...t }) => ({ ...t, x1: t.x1 - x, y1: t.y1 - y, x2: t.x2 - x, y2: t.y2 - y })),
		vias: board.vias.map(v => ({ ...v, x: v.x - x, y: v.y - y })),
	};
	return { score: copperScore(board), out, nets: [...new Set([...board.tracks, ...board.vias].flatMap(t => t.net ?? []))], board: boardWith(board, layout, outline), kept: true };
}

export function carryOver(trial: Trial, live: Board): RouteOutput | undefined {
	const o = live.outline;
	if (!o)
		return undefined;
	const byRef = new Map(live.components.map(c => [c.ref, c]));
	const same = trial.board.components.every((c) => {
		const now = byRef.get(c.ref);
		return now?.pads.length === c.pads.length && c.pads.every((p, i) => Math.hypot(now.pads[i]!.x - o[0] - p.x, now.pads[i]!.y - o[1] - p.y) < 0.01 && now.pads[i]!.net === p.net);
	});
	return same
		? {
				tracks: trial.out.tracks.map(t => ({ ...t, x1: t.x1 + o[0], y1: t.y1 + o[1], x2: t.x2 + o[0], y2: t.y2 + o[1] })),
				vias: trial.out.vias.map(v => ({ ...v, x: v.x + o[0], y: v.y + o[1] })),
			}
		: undefined;
}

export function leadOf(board: Board, bricks: BrickParts, id: string): string | undefined {
	const size = (ref: string) => {
		const c = board.components.find(x => x.ref === ref);
		if (!c)
			return -1;
		const b = bodyOf(c);
		return (b[2] - b[0]) * (b[3] - b[1]);
	};
	return [...bricks.get(id) ?? []].filter(p => p.unit === undefined || p.unit === 1 || p.unit === 0).sort((a, b) => size(b.ref) - size(a.ref))[0]?.ref;
}

const r1 = (v: number) => Number(v.toFixed(1));

/** 板上最大的几块空地，1mm 一格 */
export function emptySpots(board: Board, taken: Array<[number, number, number, number]> = [], count = 3): string[] {
	const o = board.outline!;
	const [W, H] = [Math.floor(o[2] - o[0]), Math.floor(o[3] - o[1])];
	if (W < 5 || H < 5 || W * H > 250_000)
		return [];
	const shape = board.outlineShape?.map(([x, y]): Pt => [x - o[0], y - o[1]]);
	const boxes = [...board.components.map(bodyOf).map((b): [number, number, number, number] => [b[0] - o[0], b[1] - o[1], b[2] - o[0], b[3] - o[1]]), ...taken];
	const free = Array.from({ length: H }, (_, y) => Array.from({ length: W }, (_, x) => {
		const [cx, cy] = [x + 0.5, y + 0.5];
		return (!shape || pointInPolygon([cx, cy], shape)) && !boxes.some(b => cx > b[0] - 0.5 && cx < b[2] + 0.5 && cy > b[1] - 0.5 && cy < b[3] + 0.5);
	}));
	const out: string[] = [];
	while (out.length < count) {
		const up = Array.from({ length: W }, () => 0);
		let best = { area: 0, x: 0, y: 0, w: 0, h: 0 };
		for (let y = 0; y < H; y++) {
			for (let x = 0; x < W; x++)
				up[x] = free[y]![x] ? up[x]! + 1 : 0;
			for (let x = 0; x < W; x++) {
				let low = up[x]!;
				for (let k = x; k < W && low > 0; k++) {
					low = Math.min(low, up[k]!);
					const area = low * (k - x + 1);
					if (area > best.area && low >= 5 && k - x + 1 >= 5)
						best = { area, x, y: y - low + 1, w: k - x + 1, h: low };
				}
			}
		}
		if (!best.area)
			break;
		out.push(`${best.w} × ${best.h} mm around (${r1(best.x + best.w / 2)}, ${r1(best.y + best.h / 2)})`);
		for (let y = best.y; y < best.y + best.h; y++)
			free[y]!.fill(false, best.x, best.x + best.w);
	}
	return out;
}

export function describePlaces(board: Board, bricks: BrickParts, roles: BrickRoles, names: (id: string) => string | undefined, taken: Array<[number, number, number, number]> = []) {
	const o = board.outline;
	if (!o)
		return undefined;
	const [W, H] = [o[2] - o[0], o[3] - o[1]];
	const where = (ref: string) => {
		const c = board.components.find(x => x.ref === ref)!;
		const b = bodyOf(c);
		return { x: r1((b[0] + b[2]) / 2 - o[0]), y: r1((b[1] + b[3]) / 2 - o[1]), w: r1(b[2] - b[0]), h: r1(b[3] - b[1]), angle: Math.round(c.angle) };
	};
	const parts = [...bricks].flatMap(([id, list]) => {
		const ref = leadOf(board, bricks, id);
		if (!ref || !board.components.some(c => c.ref === ref))
			return [];
		const at = where(ref);
		const name = names(id);
		const units = new Set(list.flatMap(p => (p.unit === undefined ? [] : [p.unit])));
		if (units.size > 1) {
			const lights = list.filter(p => p.unit !== undefined && p.key.startsWith('D')).sort((a, b) => a.unit! - b.unit!).filter(p => board.components.some(c => c.ref === p.ref));
			if (lights.length > 1) {
				const [a, b] = [where(lights[0]!.ref), where(lights.at(-1)!.ref)];
				return [`${id}${name ? ` (${name})` : ''}: ${lights.length} in a chain, first ${lights[0]!.ref} at (${a.x}, ${a.y}), last ${lights.at(-1)!.ref} at (${b.x}, ${b.y})`];
			}
		}
		return [`${id}${name ? ` (${name})` : ''}: ${ref} at (${at.x}, ${at.y}), ${at.w} × ${at.h} mm, ${at.angle}°, ${roles.get(id)?.category ?? 'part'}${list.length > 1 ? `, with ${list.length - 1} small parts` : ''}`];
	});
	const filled = board.components.reduce((n, c) => {
		const b = bodyOf(c);
		return n + (b[2] - b[0]) * (b[3] - b[1]);
	}, 0) / (W * H);
	const empty = emptySpots(board, taken);
	return {
		origin: `mm from the bottom-left corner; the board is ${r1(W)} wide and ${r1(H)} high`,
		parts,
		filled: `${Math.round(filled * 100)}%`,
		...empty.length && { empty },
	};
}

export function placedNow(board: Board): Map<string, PlaceRequest> {
	const o = board.outline;
	if (!o)
		return new Map();
	return new Map(board.components.map((c) => {
		const b = bodyOf(c);
		return [c.ref, { ref: c.ref, x: (b[0] + b[2]) / 2 - o[0], y: (b[1] + b[3]) / 2 - o[1], angle: c.angle }];
	}));
}
