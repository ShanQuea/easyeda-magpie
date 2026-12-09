import type { BoardComponent, Snapshot } from '@jlc-magpie/model';
import type { PlacementOptions } from '../src';
import type { Rand } from './random';
import { describe, expect, it } from 'vitest';
import { createAnalysisContext, planSatellites, resolveConfig, withMoves } from '../src';
import { BoardBuilder, SnapshotBuilder } from './builder';
import { forAll } from './random';

type Box = [number, number, number, number];
interface Case { snapshot: Snapshot; options: PlacementOptions }

function makeCase(r: Rand, size: number): Case {
	const rails = ['+3V3', '+1V8'].slice(0, r.int(1, 2));
	const side = 3 + r.int(0, 2);
	const names: string[] = [];
	const nets: string[] = [];
	for (let i = 0; i < side * 4; i++) {
		const role = r.int(0, 5);
		if (role === 0) {
			names.push(`VDD${i}`);
			nets.push(r.pick(rails));
		}
		else if (role === 1) {
			names.push(`GND${i}`);
			nets.push('GND');
		}
		else {
			names.push(`IO${i}`);
			nets.push(`S${i}`);
		}
	}
	const crystal = r.bool(0.4);
	if (crystal) {
		names[1] = 'XI';
		nets[1] = 'XI';
		names[2] = 'XO';
		nets[2] = 'XO';
	}
	const s = new SnapshotBuilder().ic('U1', Object.fromEntries(names.map((n, i) => [n, nets[i]!])));
	const caps = 1 + r.int(0, size);
	for (let i = 1; i <= caps; i++)
		s.c(`C${i}`, r.pick(['100nF', '1uF', '10nF']), r.pick(rails), 'GND');
	if (crystal) {
		s.part('crystal', 'Y1', ['XI', 'XO']);
		s.c('C90', '20pF', 'XI', 'GND');
		s.c('C91', '20pF', 'XO', 'GND');
	}
	const others = r.int(0, size);
	for (let i = 1; i <= others; i++)
		s.r(`R${i}`, '1k', `N${i}`, `M${i}`);
	const snapshot = s.build();
	const pitch = r.pick([0.5, 0.65, 1]);
	const half = (side - 1) * pitch / 2 + r.pick([1, 1.5, 2]);
	const pads: Record<string, [number, number]> = {};
	for (let i = 0; i < side * 4; i++) {
		const edge = Math.floor(i / side);
		const k = (i % side) * pitch - (side - 1) * pitch / 2;
		pads[String(i + 1)] = edge === 0 ? [-half, -k] : edge === 1 ? [k, -half] : edge === 2 ? [half, k] : [-k, half];
	}
	const w = r.snap(14, 30, 1);
	const h = r.snap(14, 30, 1);
	const [ox, oy] = [r.snap(-20, 20, 1), r.snap(-20, 20, 1)];
	const b = new BoardBuilder(snapshot).outline(ox, oy, ox + w, oy + h);
	const cx = ox + r.snap(half + 2, w - half - 2, 0.5);
	const cy = oy + r.snap(half + 2, h - half - 2, 0.5);
	b.place('U1', cx, cy, pads);
	const scatter = (ref: string) => r.bool(0.6)
		? b.place(ref, ox + r.snap(1, w - 1, 0.25), oy + r.snap(1, h - 1, 0.25))
		: b.place(ref, ox + w + 5 + r.snap(0, 20, 0.5), oy + r.snap(0, h, 0.5));
	for (const c of snapshot.components) {
		if (c.ref !== 'U1')
			scatter(c.ref);
	}
	const built = b.build();
	// 晶振本体比焊盘大一圈
	const y1 = built.board!.components.find(c => c.ref === 'Y1');
	if (y1 && r.bool())
		y1.body = [y1.x - 1.6, y1.y - 0.8, y1.x + 1.6, y1.y + 0.8];
	return { snapshot: built, options: { ...r.bool() && { clearance: r.pick([0.1, 0.25, 0.5]) } } };
}

function boxOf(c: BoardComponent): Box {
	return c.body ?? [
		Math.min(...c.pads.map(p => p.x - p.width / 2)),
		Math.min(...c.pads.map(p => p.y - p.height / 2)),
		Math.max(...c.pads.map(p => p.x + p.width / 2)),
		Math.max(...c.pads.map(p => p.y + p.height / 2)),
	];
}
const sep = (a: Box, b: Box) => Math.max(b[0] - a[2], a[0] - b[2], b[1] - a[3], a[1] - b[3]);
const within = (a: Box, o: Box) => a[0] >= o[0] - 1e-6 && a[1] >= o[1] - 1e-6 && a[2] <= o[2] + 1e-6 && a[3] <= o[3] + 1e-6;
const plan = (c: Case) => planSatellites(createAnalysisContext(c.snapshot, resolveConfig()), 'U1', c.options);
function show(c: Case) {
	return {
		options: c.options,
		outline: c.snapshot.board!.outline,
		parts: c.snapshot.board!.components.map(p => ({ ref: p.ref, x: p.x, y: p.y, body: p.body, pads: p.pads.map(q => [q.number, q.net, q.x, q.y]) })),
	};
}

describe('性质：围绕芯片摆外围件 planSatellites', () => {
	it('芯片不动，摆的件在板框里、不压芯片和别的件、彼此留够间隙', () => {
		forAll(makeCase, (c) => {
			const result = plan(c);
			const board = c.snapshot.board!;
			const outline = board.outline!;
			const gap = c.options.clearance ?? 0.25;
			const refs = result.moves.map(m => m.ref);
			expect(new Set(refs).size, '同一个件摆了两次').toBe(refs.length);
			expect(refs).not.toContain('U1');
			const after = withMoves(board, result.moves);
			const moved = new Set(refs);
			const u1 = after.components.find(x => x.ref === 'U1')!;
			const chip = boxOf(u1);
			for (const m of result.moves) {
				expect(m.angle).toBeGreaterThanOrEqual(0);
				expect(m.angle).toBeLessThan(360);
				expect(Number.isFinite(m.distance)).toBe(true);
				const now = after.components.find(x => x.ref === m.ref)!;
				const box = boxOf(now);
				expect(within(box, outline), `${m.ref} 出板框`).toBe(true);
				expect(sep(box, chip), `${m.ref} 压芯片`).toBeGreaterThanOrEqual(gap - 1e-6);
				expect(m.distance).toBeGreaterThanOrEqual(0);
			}
			const still = after.components.filter(x => x.ref !== 'U1' && !moved.has(x.ref) && x.side === u1.side && within(boxOf(x), outline));
			for (const [i, m] of result.moves.entries()) {
				const a = boxOf(after.components.find(x => x.ref === m.ref)!);
				for (const o of still)
					expect(sep(a, boxOf(o)), `${m.ref} 压到原地不动的 ${o.ref}`).toBeGreaterThanOrEqual(gap - 1e-6);
				for (const n of result.moves.slice(i + 1))
					expect(sep(a, boxOf(after.components.find(x => x.ref === n.ref)!)), `${m.ref}/${n.ref} 互相压`).toBeGreaterThanOrEqual(gap - 1e-6);
			}
			// 每个外围件只有一个结论
			const all = [...refs, ...result.kept.map(k => k.ref), ...result.skipped.map(k => k.ref)];
			expect(new Set(all).size, '一个件既摆了又跳过').toBe(all.length);
		}, { cases: 200, seed: 601, minSize: 0, maxSize: 6, shrinkTries: 10, show });
	});

	it('同样的输入同样的结果，不改输入', () => {
		forAll(makeCase, (c) => {
			const copy = structuredClone(c.snapshot);
			const a = plan(c);
			expect(c.snapshot).toEqual(copy);
			expect(plan({ ...c, snapshot: copy })).toEqual(a);
		}, { cases: 60, seed: 602, minSize: 0, maxSize: 6, shrinkTries: 5, show });
	});
});
