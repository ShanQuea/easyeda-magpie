import type { Board } from '@jlc-magpie/model';
import { describe, expect, it } from 'vitest';
import { bodyOf, labelSize, placeLabels } from '../src';
import { BoardBuilder, SnapshotBuilder } from './builder';

type Box = [number, number, number, number];
const hit = (a: Box, b: Box) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

function boxes(board: Board, moves: ReturnType<typeof placeLabels>['moves']): Array<{ ref: string; box: Box }> {
	return moves.map((m) => {
		const [w, h] = labelSize(board.components.find(c => c.ref === m.ref)!)!;
		const [bw, bh] = m.angle % 180 ? [h, w] : [w, h];
		return { ref: m.ref, box: [m.x - bw / 2, m.y - bh / 2, m.x + bw / 2, m.y + bh / 2] };
	});
}

describe('位号丝印', () => {
	it('放在器件上方，不压任何焊盘、器件本体和别的位号，不出板', () => {
		const s = new SnapshotBuilder().r('R1', '1k', 'A', 'B').r('R2', '1k', 'B', 'C').r('R3', '1k', 'C', 'D').build();
		const b = new BoardBuilder(s).outline(0, 0, 20, 10).place('R1', 5, 5).place('R2', 8, 5).place('R3', 11, 5).build().board!;
		for (const c of b.components)
			c.label = { text: c.ref, size: 1, angle: 0 };
		const { moves, unplaced } = placeLabels(b);
		expect(unplaced).toEqual([]);
		const placed = boxes(b, moves);
		for (const { ref, box } of placed) {
			const c = b.components.find(x => x.ref === ref)!;
			// 优先在自己正上方
			expect(box[1]).toBeGreaterThan(bodyOf(c)[3]);
			for (const o of b.components) {
				expect(hit(box, bodyOf(o))).toBe(false);
				for (const p of o.pads)
					expect(hit(box, [p.x - p.width / 2, p.y - p.height / 2, p.x + p.width / 2, p.y + p.height / 2])).toBe(false);
			}
			for (const other of placed.filter(x => x.ref !== ref))
				expect(hit(box, other.box)).toBe(false);
			expect(box[0] >= 0 && box[1] >= 0 && box[2] <= 20 && box[3] <= 10).toBe(true);
		}
	});

	it('四周都挤满：放进自己的大丝印框里；连那也放不下就报没地方', () => {
		const s = new SnapshotBuilder().r('R1', '1k', 'A', 'B').build();
		const b = new BoardBuilder(s).outline(0, 0, 6, 4).place('R1', 3, 2).build().board!;
		const r1 = b.components[0]!;
		r1.body = [0, 0, 6, 4];
		r1.pads[0]!.x = 0.8;
		r1.pads[1]!.x = 5.2;
		r1.label = { text: 'R1', size: 1, angle: 0 };
		const { moves } = placeLabels(b);
		expect(moves).toHaveLength(1);
		const [box] = boxes(b, moves);
		for (const p of r1.pads)
			expect(hit(box!.box, [p.x - p.width / 2, p.y - p.height / 2, p.x + p.width / 2, p.y + p.height / 2])).toBe(false);
		r1.label = { text: 'R1', size: 5, angle: 0 };
		expect(placeLabels(b).unplaced).toEqual(['R1']);
	});

	it('uses the owning footprint edge when the body is inferred from pads', () => {
		const s = new SnapshotBuilder().r('R1', '1k', 'A', 'B').r('R2', '1k', 'B', 'C').build();
		const board = new BoardBuilder(s).outline(0, 0, 10, 10).place('R1', 5, 5).place('R2', 5, 7).build().board!;
		const owner = board.components[0]!;
		owner.label = { text: 'R1', size: 1, angle: 0 };
		const { moves } = placeLabels(board);
		expect(moves).toHaveLength(1);
		expect(moves[0]!.x).toBeCloseTo(5);
		expect(moves[0]!.y).toBeLessThan(5);
	});
});
