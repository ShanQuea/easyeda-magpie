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
