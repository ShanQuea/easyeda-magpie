import type { Workspace } from '@jlc-magpie/agent';
import type { Snapshot } from '@jlc-magpie/model';
import type { BoardView, ViewPart } from '../shared/types';
import { builtinLibrary } from '@jlc-magpie/bricks';
import { bodyOf } from '@jlc-magpie/core';
import { formatQuantity } from '@jlc-magpie/model';
import { describePart } from './plain';

const r2 = (v: number) => Math.round(v * 100) / 100;

/** 积木实例表：位号属于哪块积木的哪个件 */
export type PartBricks = Map<string, { brick: string; key: string }>;

function guessBricks(snapshot: Snapshot): PartBricks {
	const by = new Map<string, Array<{ brick: string; key: string }>>();
	for (const brick of builtinLibrary().all()) {
		for (const part of brick.parts)
			by.set(part.lcsc, [...by.get(part.lcsc) ?? [], { brick: brick.id, key: part.key }]);
	}
	const out: PartBricks = new Map();
	for (const c of snapshot.components) {
		const hits = c.lcsc ? by.get(c.lcsc) : undefined;
		if (hits?.length === 1)
			out.set(c.ref, hits[0]!);
	}
	return out;
}

export function wordsOn(made: Workspace['made']): BoardView['words'] {
	const spec = made?.spec as { title?: string; author?: string } | undefined;
	return ([[spec?.title, made?.layout.title], [spec?.author, made?.layout.small]] as const).flatMap(([text, at]) => (text && at ? [[text, r2(at.x), r2(at.y), r2(at.width), r2(at.height)]] : []));
}

export function boardView(snapshot: Snapshot, bricks?: PartBricks): BoardView {
	const library = builtinLibrary();
	const known = bricks?.size ? bricks : guessBricks(snapshot);
	const board = snapshot.board;
	const o = board?.outline ?? [0, 0, 0, 0];
	const placed = new Map(board?.components.map(c => [c.ref, c]) ?? []);
	const parts = snapshot.components.map((c): ViewPart => {
		const from = known.get(c.ref);
		const brick = from && library.get(from.brick);
		const part = describePart({ ...c, valueText: c.value && formatQuantity(c.value) }, brick && { brick, key: from.key });
		const at = placed.get(c.ref);
		if (!at)
			return part;
		const b = bodyOf(at);
		return {
			...part,
			box: [r2(b[0] - o[0]), r2(b[1] - o[1]), r2(b[2] - o[0]), r2(b[3] - o[1])],
			side: at.side,
			pads: at.pads.map(p => [r2(p.x - o[0]), r2(p.y - o[1]), r2(p.width), r2(p.height)]),
		};
	});
	const size: [number, number] = [r2(o[2] - o[0]), r2(o[3] - o[1])];
	const shape = board?.outlineShape?.length ? board.outlineShape.map(([x, y]): [number, number] => [r2(x - o[0]), r2(y - o[1])]) : [[0, 0], [size[0], 0], size, [0, size[1]]] as Array<[number, number]>;
	return {
		size,
		outline: shape,
		parts,
		tracks: board?.tracks.map(t => [r2(t.x1 - o[0]), r2(t.y1 - o[1]), r2(t.x2 - o[0]), r2(t.y2 - o[1]), r2(t.width), t.layer === 'bottom' ? 1 : t.layer === 'top' ? 0 : 2]) ?? [],
		vias: board?.vias.map(v => [r2(v.x - o[0]), r2(v.y - o[1]), r2(v.diameter)]) ?? [],
	};
}
