import type { Board, Track } from '@jlc-magpie/model';
import type { RouteOutput, RouteStrategy } from '@jlc-magpie/router/post';
import type { Tool } from './tools';
import { padShapes } from '@jlc-magpie/core';

type Box = [number, number, number, number];

export const strategyTools: Tool[] = [
	{
		name: 'set_routing_strategy',
		description: `Tell the router how to route, the way a designer would: you decide, the router finds exact clearance-correct paths. Coordinates are mm from the bottom-left corner of the outline, as in get_layout. Hard rules (the router fails a net rather than break them): nets[].layers, nets[].maxVias = 0, keepouts. Soft preferences: directions (going against a layer's direction costs more than along it, less than a diagonal), maxVias above 0 (via cost raised and routed again when exceeded), order. Fields given replace the earlier ones of the same kind; nets merge by net name (an entry with only "net" clears that net's rules); reset: true drops everything first. Typical 2-layer start: {"directions":{"top":"horizontal","bottom":"vertical"}}. Then route_board, look at its picture and stats, and adjust: a net that wanders gets waypoints, a sensitive net gets layers ["top"] and maxVias 0, an antenna or switching area gets a keepout.`,
		input: {
			type: 'object',
			properties: {
				directions: { type: 'object', description: 'Main direction per copper layer, e.g. {"top":"horizontal","bottom":"vertical"}' },
				nets: { type: 'array', items: { type: 'object' }, description: 'e.g. [{"net":"USB_DP","layers":["top"],"maxVias":0},{"net":"OSC_IN","waypoints":[[12.5,8],[14,8]]}]' },
				keepouts: { type: 'array', items: { type: 'object' }, description: 'e.g. [{"box":[0,20,8,27],"note":"antenna"},{"polygon":[[10,2],[16,2],[16,6],[12,8]],"nets":["I2C_SDA","I2C_SCL"]}]; layers default all, nets default all' },
				order: { type: 'array', items: { type: 'string' }, description: 'Nets to route first, in order' },
				reset: { type: 'boolean' },
			},
		},
		async run({ workspace }, input) {
			const ctx = await workspace.analysis();
			const board = ctx.snapshot.board;
			if (!board)
				throw new Error(`No PCB data (${workspace.boardStatus})`);
			const nets = new Set(ctx.get('topology').netNames);
			const layers = board.copperLayers;
			const s: RouteStrategy = input.reset ? {} : structuredClone(workspace.strategy);
			const checkLayers = (ls: unknown, what: string) => {
				const list = Array.isArray(ls) ? ls.map(String) : [];
				const bad = list.filter(l => !layers.includes(l));
				if (bad.length)
					throw new Error(`${what}: no layer ${bad.join(', ')} (this board has ${layers.join(', ')})`);
				return list;
			};
			const checkNet = (n: string) => {
				if (!nets.has(n))
					throw new Error(`No net ${n}`);
				return n;
			};
			if (input.directions && typeof input.directions === 'object') {
				const d = input.directions as Record<string, unknown>;
				checkLayers(Object.keys(d), 'directions');
				if (Object.values(d).some(v => v !== 'horizontal' && v !== 'vertical'))
					throw new Error('directions are "horizontal" or "vertical"');
				s.directions = d as RouteStrategy['directions'];
			}
			for (const raw of Array.isArray(input.nets) ? input.nets as Array<Record<string, unknown>> : []) {
				const net = checkNet(String(raw.net ?? ''));
				const rule: NonNullable<RouteStrategy['nets']>[string] = {};
				if (raw.layers !== undefined)
					rule.layers = checkLayers(raw.layers, net);
				if (raw.maxVias !== undefined) {
					if (!(Number(raw.maxVias) >= 0))
						throw new Error('maxVias is a number of vias, 0 or more');
					rule.maxVias = Math.floor(Number(raw.maxVias));
				}
				if (raw.waypoints !== undefined) {
					const pts = Array.isArray(raw.waypoints) ? raw.waypoints as unknown[] : [];
					if (!pts.every(p => Array.isArray(p) && p.length === 2 && p.every(v => Number.isFinite(Number(v)))))
						throw new Error('waypoints are [[x, y], ...] in mm');
					rule.waypoints = pts.map(p => (p as number[]).map(Number) as [number, number]);
				}
				s.nets = { ...s.nets };
				if (Object.keys(rule).length)
					s.nets[net] = rule;
				else delete s.nets[net];
			}
			if (Array.isArray(input.keepouts)) {
				s.keepouts = (input.keepouts as Array<Record<string, unknown>>).flatMap((k) => {
					const common = {
						...k.layers !== undefined && { layers: checkLayers(k.layers, 'keepout') },
						...k.nets !== undefined && { nets: (Array.isArray(k.nets) ? k.nets.map(String) : []).map(checkNet) },
					};
					if (k.polygon !== undefined) {
						const poly = Array.isArray(k.polygon) ? k.polygon as unknown[] : [];
						if (poly.length < 3 || poly.some(p => !Array.isArray(p) || p.length !== 2 || !p.every(v => Number.isFinite(Number(v)))))
							throw new Error('keepout polygon must have at least 3 finite [x, y] points in mm');
						const pts = poly.map(p => (p as number[]).map(Number) as [number, number]);
						const xs = pts.map(p => p[0]);
						const ys = pts.map(p => p[1]);
						if (Math.max(...xs) <= Math.min(...xs) || Math.max(...ys) <= Math.min(...ys))
							throw new Error('keepout polygon must span nonzero area');
						const strips = padShapes({ number: '', x: 0, y: 0, width: 0, height: 0, layer: 'top', polygon: pts });
						return strips.map(strip => ({
							box: [strip.x - strip.w / 2, strip.y - strip.h / 2, strip.x + strip.w / 2, strip.y + strip.h / 2] as Box,
							...common,
						}));
					}
					const box = Array.isArray(k.box) ? k.box.map(Number) : [];
					if (box.length !== 4 || box.some(v => !Number.isFinite(v)) || box[0]! >= box[2]! || box[1]! >= box[3]!)
						throw new Error('keepout box is [x1, y1, x2, y2] in mm with x1 < x2 and y1 < y2 (or pass polygon)');
					return [{
						box: box as Box,
						...common,
					}];
				});
			}
			if (Array.isArray(input.order))
				s.order = input.order.map(String).map(checkNet);
			workspace.strategy = s;
			return { strategy: s, next: 'route_board to route with it' };
		},
	},
];

export function toBoard(s: RouteStrategy, board: Board): RouteStrategy {
	const [ox, oy] = board.outline ?? [0, 0];
	return {
		...s,
		...s.nets && { nets: Object.fromEntries(Object.entries(s.nets).map(([n, r]) => [n, { ...r, ...r.waypoints && { waypoints: r.waypoints.map(([x, y]) => [x + ox, y + oy] as [number, number]) } }])) },
		...s.keepouts && { keepouts: s.keepouts.map(k => ({ ...k, box: [k.box[0] + ox, k.box[1] + oy, k.box[2] + ox, k.box[3] + oy] as Box })) },
	};
}

const length = (t: Track) => Math.hypot(t.x2 - t.x1, t.y2 - t.y1);
const slanted = (t: Track) => Math.abs(t.x2 - t.x1) > 1e-6 && Math.abs(t.y2 - t.y1) > 1e-6;

export function routingStats(board: Board, out: RouteOutput, strategy: RouteStrategy, pour: string[]) {
	const [ox, oy] = board.outline ?? [0, 0];
	const at = (x: number, y: number) => `(${(x - ox).toFixed(1)}, ${(y - oy).toFixed(1)})`;
	const signal = out.tracks.filter(t => !pour.includes(t.net ?? ''));
	const total = signal.reduce((s, t) => s + length(t), 0);
	const bottom = board.copperLayers.at(-1);
	const onBottom = board.copperLayers.length > 1 ? signal.filter(t => t.layer === bottom).reduce((s, t) => s + length(t), 0) : 0;
	const vias = new Map<string, number>();
	for (const v of out.vias.filter(v => !pour.includes(v.net ?? '')))
		vias.set(v.net!, (vias.get(v.net!) ?? 0) + 1);
	const diagonals = signal.filter(slanted).sort((a, b) => length(b) - length(a));
	const issues: string[] = [];
	for (const [net, rule] of Object.entries(strategy.nets ?? {})) {
		const mine = out.tracks.filter(t => t.net === net);
		if (rule.maxVias !== undefined && (vias.get(net) ?? 0) > rule.maxVias)
			issues.push(`${net}: ${vias.get(net)} vias, max ${rule.maxVias}`);
		const wrong = rule.layers && mine.filter(t => !rule.layers!.includes(t.layer));
		if (wrong?.length)
			issues.push(`${net}: tracks on ${[...new Set(wrong.map(t => t.layer))].join(', ')}`);
		for (const [x, y] of rule.waypoints ?? []) {
			const miss = Math.min(Infinity, ...mine.map(t => gap(t, x, y)));
			if (mine.length && miss > Math.max(...mine.map(t => t.width)))
				issues.push(`${net}: passes ${miss.toFixed(2)}mm from waypoint ${at(x, y)}`);
		}
	}
	for (const k of strategy.keepouts ?? []) {
		const inside = out.tracks.filter(t => (!k.layers || k.layers.includes(t.layer)) && (!k.nets || k.nets.includes(t.net!)) && crossesBox(t, k.box));
		if (inside.length)
			issues.push(`keepout ${at(k.box[0], k.box[1])}-${at(k.box[2], k.box[3])} has tracks of ${[...new Set(inside.map(t => t.net))].join(', ')}`);
	}
	return {
		signalVias: Object.fromEntries([...vias].sort((a, b) => b[1] - a[1])),
		...board.copperLayers.length > 1 && { bottomShare: `${total ? Math.round((100 * onBottom) / total) : 0}% of signal track length on ${bottom}` },
		diagonalShare: `${total ? Math.round((100 * diagonals.reduce((s, t) => s + length(t), 0)) / total) : 0}% of signal track length at 45°`,
		...diagonals.length && { longestDiagonals: diagonals.slice(0, 5).map(t => `${t.net} ${length(t).toFixed(1)}mm at ${at((t.x1 + t.x2) / 2, (t.y1 + t.y2) / 2)} on ${t.layer}`) },
		...issues.length && { strategyNotKept: issues },
	};
}

export function crossesBox(t: Track, box: Box): boolean {
	let [u0, u1] = [0, 1];
	const dx = t.x2 - t.x1;
	const dy = t.y2 - t.y1;
	for (const [p, q] of [[-dx, t.x1 - box[0]], [dx, box[2] - t.x1], [-dy, t.y1 - box[1]], [dy, box[3] - t.y1]] as const) {
		if (Math.abs(p) < 1e-12) {
			if (q <= 1e-9)
				return false;
			continue;
		}
		const r = q / p;
		if (p < 0)
			u0 = Math.max(u0, r);
		else u1 = Math.min(u1, r);
	}
	return u1 - u0 > 1e-9;
}

function gap(t: Track, x: number, y: number): number {
	const dx = t.x2 - t.x1;
	const dy = t.y2 - t.y1;
	const len2 = dx * dx + dy * dy;
	const u = len2 ? Math.max(0, Math.min(1, ((x - t.x1) * dx + (y - t.y1) * dy) / len2)) : 0;
	return Math.hypot(x - t.x1 - u * dx, y - t.y1 - u * dy);
}
