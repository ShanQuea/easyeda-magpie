import type { Board, BoardComponent, BoardPad, Track, Via } from '@jlc-magpie/model';
import type { AnalysisContext } from '../engine/types';

export interface PlacedPad extends BoardPad {
	component: BoardComponent;
}

export interface Layout {
	board: Board;
	component: (ref: string) => BoardComponent | undefined;
	tracks: (net: string) => readonly Track[];
	vias: (net: string) => readonly Via[];
	pads: (net: string) => readonly PlacedPad[];
	hasPour: (net: string, layer?: string) => boolean;
	copper: (layer: string) => number;
}

const EMPTY: readonly never[] = Object.freeze([]);

export function layout(ctx: AnalysisContext): Layout | undefined {
	const board = ctx.snapshot.board;
	if (!board)
		return undefined;
	const group = <T extends { net?: string }>(items: T[]) => {
		const map = new Map<string, T[]>();
		for (const item of items) {
			if (!item.net)
				continue;
			const list = map.get(item.net);
			if (list)
				list.push(item);
			else map.set(item.net, [item]);
		}
		return map;
	};
	const tracks = group(board.tracks);
	const vias = group(board.vias);
	const pads = group(board.components.flatMap(component => component.pads.map(p => ({ ...p, component }))));
	const byRef = new Map(board.components.map(c => [c.ref, c]));
	const pours = new Set(board.pours.flatMap(p => p.net ? [p.net, `${p.net}\0${p.layer}`] : []));
	return {
		board,
		component: ref => byRef.get(ref),
		tracks: net => tracks.get(net) ?? EMPTY,
		vias: net => vias.get(net) ?? EMPTY,
		pads: net => pads.get(net) ?? EMPTY,
		hasPour: (net, layer) => pours.has(layer ? `${net}\0${layer}` : net),
		copper: layer => board.copperThickness[layer] ?? (layer === 'top' || layer === 'bottom' ? 0.035 : 0.0175),
	};
}

export const NECK_REACH = 2;

/** 这段线整个都在自己网络的窄脚旁边 */
export function atNarrowPad(board: Board, t: Track, minimum: number): boolean {
	return board.components.some(c => c.pads.some((p) => {
		if (p.net !== t.net || (p.layer !== 'all' && p.layer !== t.layer) || Math.min(p.width, p.height) >= minimum)
			return false;
		return [[t.x1, t.y1], [t.x2, t.y2]].every(([x, y]) => Math.hypot(Math.max(0, Math.abs(x! - p.x) - p.width / 2), Math.max(0, Math.abs(y! - p.y) - p.height / 2)) <= NECK_REACH + 0.1);
	}));
}

export function trackLength(t: Track): number {
	return Math.hypot(t.x2 - t.x1, t.y2 - t.y1);
}

export function distance(a: { x: number; y: number }, b: { x: number; y: number }): number {
	return Math.hypot(a.x - b.x, a.y - b.y);
}

export function ipc2221(width: number, thickness: number, external: boolean, rise = 10): number {
	const area = (width / 0.0254) * (thickness / 0.0254);
	return (external ? 0.048 : 0.024) * rise ** 0.44 * area ** 0.725;
}
