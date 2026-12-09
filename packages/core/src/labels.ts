import type { Board, BoardComponent } from '@jlc-magpie/model';
import { boxGap } from './analyses/geometry';
import { bodyOf, labelSize, STROKE } from './floorplan';

type Box = [number, number, number, number];

export interface LabelMove {
	ref: string;
	/** 文字中心（mm） */
	x: number;
	y: number;
	angle: number;
}

export function placeLabels(board: Board): { moves: LabelMove[]; unplaced: string[] } {
	const o = board.outline;
	const parts = board.components.filter(c => c.pads.length && c.label);
	const moves: LabelMove[] = [];
	const unplaced: string[] = [];
	const bodies = board.components.filter(c => c.body || c.pads.length).map(part => ({ part, box: bodyOf(part) }));
	const blocked = (side: BoardComponent['side']): Array<{ box: Box; owner?: BoardComponent }> => [
		...bodies.filter(entry => entry.part.side === side).map(entry => ({ box: entry.box, owner: entry.part })),
		...board.components.flatMap(c => [
			...c.holes?.map(box => ({ box })) ?? [],
			...c.pads.filter(p => p.layer === 'all' || p.layer === side).map(p => ({ box: bounds(p.x, p.y, p.width / 2, p.height / 2) })),
		]),
		...board.vias.map(v => ({ box: bounds(v.x, v.y, v.diameter / 2, v.diameter / 2) })),
	];
	const obstacles = { top: blocked('top'), bottom: blocked('bottom') };
	const area = (b: Box) => (b[2] - b[0]) * (b[3] - b[1]);
	// 大件先挑，小件好塞
	for (const c of [...parts].sort((a, b) => area(bodyOf(b)) - area(bodyOf(a)))) {
		const [w, h] = labelSize(c)!;
		const g = h * STROKE;
		const b = bodyOf(c);
		const cx = (b[0] + b[2]) / 2;
		const cy = (b[1] + b[3]) / 2;
		const box = (x: number, y: number, angle: number): Box => angle % 180 ? bounds(x, y, h / 2, w / 2) : bounds(x, y, w / 2, h / 2);
		const spots: Array<[number, number, number]> = [];
		for (const slide of [0, 0.25, -0.25, 0.45, -0.45]) {
			const sx = slide * (b[2] - b[0]);
			const sy = slide * (b[3] - b[1]);
			spots.push(
				[cx + sx, b[3] + g + h / 2, 0],
				[cx + sx, b[1] - g - h / 2, 0],
				[b[2] + g + w / 2, cy + sy, 0],
				[b[0] - g - w / 2, cy + sy, 0],
				[b[2] + g + h / 2, cy + sy, 90],
				[b[0] - g - h / 2, cy + sy, 90],
			);
		}
		const mine = obstacles[c.side];
		const ok = (r: Box, inside = false) => (!o || (r[0] >= o[0] + g && r[1] >= o[1] + g && r[2] <= o[2] - g && r[3] <= o[3] - g))
			&& !mine.some(({ box: m, owner }) => !(inside && owner === c) && r[0] < m[2] + g - 1e-6 && m[0] < r[2] + g - 1e-6
				&& r[1] < m[3] + g - 1e-6 && m[1] < r[3] + g - 1e-6);
		const byOwner = ([x, y]: [number, number, number], r: Box) => {
			const center = bounds(x, y, 0, 0);
			const ownDistance = boxGap(center, b);
			const ownGap = boxGap(r, b);
			return !bodies.some(({ part, box: other }) => part !== c && part.side === c.side
				&& (boxGap(center, other) <= ownDistance + 1e-6 || boxGap(r, other) < ownGap - 1e-6));
		};
		const spot = spots.find((candidate) => {
			const text = box(...candidate);
			return ok(text) && byOwner(candidate, text);
		}) ?? ([[cx, cy, 0], [cx, cy, 90]] as Array<[number, number, number]>).find(([x, y, a]) => {
			const r = box(x, y, a);
			return r[0] >= b[0] && r[1] >= b[1] && r[2] <= b[2] && r[3] <= b[3] && ok(r, true);
		});
		if (!spot) {
			unplaced.push(c.ref);
			continue;
		}
		const [x, y, angle] = spot;
		moves.push({ ref: c.ref, x, y, angle });
		mine.push({ box: box(x, y, angle) });
	}
	return { moves, unplaced };
}

function bounds(x: number, y: number, rx: number, ry: number): Box {
	return [x - rx, y - ry, x + rx, y + ry];
}
