import type { RoutingPlan } from '@jlc-magpie/core';
import type { Board } from '@jlc-magpie/model';
import type { RouteOutput, RouteTask } from '@jlc-magpie/router/post';
import { boxGap, copperOf, gap } from '@jlc-magpie/core';
import { buildRouteTask, checkRouting, withRouting } from '@jlc-magpie/router/post';

export function existingConnectivity(board: Board, plan: RoutingPlan, targets: string[]) {
	if (!targets.length)
		return { open: [], connected: [], poured: [] };
	const bare = { ...board, tracks: [], vias: [] };
	const wanted = new Set(targets);
	const fixedNets = [...new Set(board.components.flatMap(part => part.pads.map(pad => pad.net).filter((net): net is string => !!net && !wanted.has(net))))];
	const task = buildRouteTask(bare, plan, { fixedNets, stitch: 'none' });
	const { open } = checkRouting(bare, task, plan, { tracks: board.tracks, vias: board.vias });
	const unconnected = new Set(open);
	return { open, connected: task.nets.filter(net => !unconnected.has(net)), poured: targets.filter(net => task.pour.includes(net)) };
}

export function routingBoardKey(board: Board): string {
	return JSON.stringify([
		board.outline,
		board.copperLayers,
		board.layerIds,
		board.rules,
		board.components.map(({ ref, uniqueId, x, y, angle, side, pads, holes }) => ({ ref, uniqueId, x, y, angle, side, pads, holes })),
		board.tracks,
		board.vias,
		board.pours.map(({ net, layer, bbox }) => ({ net, layer, bbox })),
	]);
}

const SAME_PLACE = 0.005;

function close(a: unknown, b: unknown): boolean {
	if (typeof a === 'number' && typeof b === 'number')
		return Math.abs(a - b) <= SAME_PLACE;
	if (!a || !b || typeof a !== 'object' || typeof b !== 'object')
		return a === b;
	if (Array.isArray(a) !== Array.isArray(b))
		return false;
	const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>];
	const keys = Object.keys(x);
	return keys.length === Object.keys(y).length && keys.every(key => Object.hasOwn(y, key) && close(x[key], y[key]));
}

export function routingBoardChanges(before: string, after: string): string[] {
	const names = ['outline', 'copper layers', 'layer ids', 'rules', 'parts', 'tracks', 'vias', 'pours'];
	const [a, b] = [before, after].map(key => JSON.parse(key) as unknown[]) as [unknown[], unknown[]];
	const exact = new Set(['copper layers', 'layer ids', 'rules']);
	return names.flatMap((name, i) => {
		if (!exact.has(name) && close(a[i], b[i]))
			return [];
		if (JSON.stringify(a[i]) === JSON.stringify(b[i]))
			return [];
		if (!Array.isArray(a[i]) || !Array.isArray(b[i]))
			return [name];
		const [was, now] = [a[i], b[i]].map(list => (list as unknown[]).map(item => JSON.stringify(item))) as [string[], string[]];
		const [wasSet, nowSet] = [new Set(was), new Set(now)];
		const gone = was.filter(item => !nowSet.has(item));
		const added = now.filter(item => !wasSet.has(item));
		if (!gone.length && !added.length)
			return [`${name} (same items, different order)`];
		const refs = name === 'parts' ? [...new Set([...gone, ...added].map(item => (JSON.parse(item) as { ref: string }).ref))].slice(0, 6) : [];
		return [`${name} (${was.length} → ${now.length}, ${Math.max(gone.length, added.length)} differ${refs.length ? `: ${refs.join(', ')}` : ''})`];
	});
}

const rounded = (value: number) => Number(value.toFixed(2));

export function routingPinches(board: Board, task: RouteTask, plan: RoutingPlan, out: RouteOutput) {
	const preferred = new Set(task.preferFullWidth);
	const widths = new Map(plan.nets.map(net => [net.net, net]));
	const [originX, originY] = board.outline ?? [0, 0];
	const narrow = out.tracks.filter(track => preferred.has(track.net!) && track.width < (widths.get(track.net!)?.width ?? 0) - 1e-3);
	if (!narrow.length)
		return [];
	const copper = copperOf(withRouting(board, task, out));
	return narrow.sort((first, second) => {
		const deficit = (net: string | undefined, width: number) => (widths.get(net!)?.width ?? 0) - width;
		return deficit(second.net, second.width) - deficit(first.net, first.width);
	}).slice(0, 12).map((track) => {
		const net = widths.get(track.net!)!;
		const target = copperOf({ ...board, tracks: [{ ...track, width: net.width }], vias: [], components: [] })[0]!;
		const nearby = copper.filter(obstacle => obstacle.net !== track.net && (obstacle.layers === 'all' || obstacle.layers.includes(track.layer)) && boxGap(target.box, obstacle.box) < task.clearance)
			.map(obstacle => ({ obstacle, gap: gap(obstacle.shape, target.shape).d }))
			.filter(obstacle => obstacle.gap < task.clearance)
			.sort((first, second) => first.gap - second.gap)
			.at(0);
		const pos = (x: number, y: number) => [rounded(x - originX), rounded(y - originY)];
		return {
			net: track.net,
			layer: track.layer,
			from: pos(track.x1, track.y1),
			to: pos(track.x2, track.y2),
			widthMm: rounded(track.width),
			targetMm: rounded(net.width),
			...net.minWidth !== undefined && { currentMinimumMm: rounded(net.minWidth) },
			...nearby && { nearby: { net: nearby.obstacle.net, type: nearby.obstacle.what, ...nearby.obstacle.ref && { pin: `${nearby.obstacle.ref}.${nearby.obstacle.pad}` } } },
		};
	});
}

/** 点到线段多远 */
export function segmentDistance(x: number, y: number, t: { x1: number; y1: number; x2: number; y2: number }): number {
	const [dx, dy] = [t.x2 - t.x1, t.y2 - t.y1];
	const k = Math.max(0, Math.min(1, ((x - t.x1) * dx + (y - t.y1) * dy) / (dx * dx + dy * dy || 1)));
	return Math.hypot(x - t.x1 - k * dx, y - t.y1 - k * dy);
}

export function staleCopper(board: Board, nets: string[], fresh: { tracks: Board['tracks']; vias: Board['vias'] }, clearance: number): string[] {
	const old = copperOf({ ...board, components: [], tracks: board.tracks.filter(t => t.net && nets.includes(t.net)), vias: board.vias.filter(v => v.net && nets.includes(v.net)) });
	const drawn = copperOf({ ...board, components: [], tracks: fresh.tracks, vias: fresh.vias });
	const share = (a: string[] | 'all', b: string[] | 'all') => a === 'all' || b === 'all' || a.some(layer => b.includes(layer));
	const hit = new Set<string>();
	for (const a of old) {
		if (!hit.has(a.net) && drawn.some(b => b.net !== a.net && share(a.layers, b.layers) && boxGap(a.box, b.box) < clearance && gap(a.shape, b.shape).d < clearance - 1e-3))
			hit.add(a.net);
	}
	return [...hit];
}

export function routingBottlenecks(board: Board, affected: string[], replaced: string[], clearance: number) {
	const [originX, originY] = board.outline ?? [0, 0];
	const removed = new Set(replaced);
	const keptCopper = copperOf({ ...board, components: [] }).filter(copper => !removed.has(copper.net));
	const nearbyLimit = Math.max(0.5, 3 * clearance);
	return affected.slice(0, 12).map((net) => {
		const pads = board.components.flatMap(part => part.pads.filter(pad => pad.net === net).map(pad => ({ ...pad, ref: part.ref })));
		const nearby = new Map<string, { net: string; layers: string[] | 'all'; gapMm: number }>();
		for (const pad of pads) {
			const shape = { kind: 'rect' as const, x: pad.x, y: pad.y, w: pad.width, h: pad.height };
			for (const copper of keptCopper) {
				if (copper.net === net || (pad.layer !== 'all' && copper.layers !== 'all' && !copper.layers.includes(pad.layer)))
					continue;
				const [left, bottom, right, top] = copper.box;
				if (Math.max(left - pad.x, pad.x - right) > nearbyLimit + pad.width / 2 || Math.max(bottom - pad.y, pad.y - top) > nearbyLimit + pad.height / 2)
					continue;
				const distance = gap(shape, copper.shape).d;
				const key = `${copper.net}\0${copper.layers}`;
				if (distance <= nearbyLimit && distance < (nearby.get(key)?.gapMm ?? Infinity))
					nearby.set(key, { net: copper.net, layers: copper.layers, gapMm: distance });
			}
		}
		return {
			net,
			padCount: pads.length,
			pads: pads.slice(0, 12).map(pad => ({ pin: `${pad.ref}.${pad.number}`, x: rounded(pad.x - originX), y: rounded(pad.y - originY), layer: pad.layer })),
			nearbyExistingCopper: [...nearby.values()].sort((first, second) => first.gapMm - second.gapMm).slice(0, 6).map(copper => ({ ...copper, gapMm: rounded(copper.gapMm) })),
		};
	});
}
