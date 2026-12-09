import type { Shape } from '@jlc-magpie/core';
import type { Snapshot } from '@jlc-magpie/model';
import type { Rand } from '../../core/test/random';
import type { RouteOutput, RouteTask } from '../src';
import { createAnalysisContext, gap, resolveConfig, routingPlan } from '@jlc-magpie/core';
import { describe, expect, it } from 'vitest';
import { BoardBuilder, SnapshotBuilder } from '../../core/test/builder';
import { forAll } from '../../core/test/random';
import { buildRouteTask, checkRouting, finish, GridRun, tighten } from '../src';

type Box = [number, number, number, number];
interface Case { snapshot: Snapshot; stitch: boolean }

function makeCase(r: Rand, size: number): Case {
	const cols = r.int(4, 6);
	const rows = r.int(2, 3);
	const [ox, oy] = [r.snap(-10, 10, 1), r.snap(-10, 10, 1)];
	const nets = ['A', 'B', 'C', 'D'].slice(0, r.int(2, 4));
	const count = Math.min(cols * rows - 1, 2 + size);
	const slots = r.shuffle(Array.from({ length: cols * rows }, (_, i) => i));
	const s = new SnapshotBuilder();
	for (let i = 1; i <= count; i++)
		s.r(`R${i}`, '1k', r.pick(nets), r.pick([...nets, 'GND']));
	const snapshot = s.build();
	const b = new BoardBuilder(snapshot).outline(ox, oy, ox + cols * 4 + 2, oy + rows * 4 + 2);
	const at = (slot: number) => [ox + 3 + (slot % cols) * 4, oy + 3 + Math.floor(slot / cols) * 4] as const;
	for (let i = 1; i <= count; i++) {
		const [x, y] = at(slots[i - 1]!);
		b.place(`R${i}`, x + r.pick([0, 0.5]), y + r.pick([0, 0.5]), r.bool(0.3) ? { 1: [0, -0.8], 2: [0, 0.8] } : undefined);
	}
	const built = b.build();
	const board = built.board!;
	board.rules = { clearance: r.pick([0.15, 0.2]), ...r.bool(0.4) && { hole: 0.3 }, ...r.bool(0.4) && { holeToHole: 0.3 } };
	// 空着的格子里放一个不带铜的孔
	const free = slots[count]!;
	if (r.bool(0.4)) {
		const [x, y] = at(free);
		board.components[0]!.holes = [[x - 0.4, y - 0.4, x + 0.4, y + 0.4]];
	}
	// 一堵别的网络的墙，逼出过孔
	if (r.bool(0.3)) {
		const x = ox + r.pick([1, 2, 3]) * 4 + 1;
		board.tracks.push({ net: 'WALL', layer: 'top', x1: x, y1: oy + 0.5, x2: x, y2: oy + rows * 4 + 1.5, width: 0.3 });
	}
	const stitch = r.bool(0.3);
	if (stitch)
		board.pours.push(...['top', 'bottom'].map(layer => ({ net: 'GND', layer, bbox: board.outline! })));
	return { snapshot: built, stitch };
}

const planOf = (s: Snapshot) => routingPlan(createAnalysisContext(s, resolveConfig()), []);

function route(c: Case, budget = 1e9) {
	const board = c.snapshot.board!;
	const plan = planOf(c.snapshot);
	const task = buildRouteTask(board, plan, { stitch: c.stitch ? 'all' : 'none' });
	const run = new GridRun(task);
	while (!run.done)
		run.step(budget);
	return { board, plan, task, run, out: run.output()! };
}

function show(c: Case) {
	return {
		stitch: c.stitch,
		outline: c.snapshot.board!.outline,
		rules: c.snapshot.board!.rules,
		tracks: c.snapshot.board!.tracks,
		holes: c.snapshot.board!.components.flatMap(p => p.holes ?? []),
		pads: c.snapshot.board!.components.flatMap(p => p.pads.map(q => `${p.ref}.${q.number} ${q.net} (${q.x}, ${q.y})`)),
	};
}

const capsule = (t: RouteOutput['tracks'][number]): Shape => ({ kind: 'capsule', x1: t.x1, y1: t.y1, x2: t.x2, y2: t.y2, r: t.width / 2 });

function edgeGap(out: RouteOutput, o: Box): number {
	const d = (x: number, y: number, r: number) => Math.min(x - o[0], o[2] - x, y - o[1], o[3] - y) - r;
	return Math.min(Infinity, ...out.tracks.flatMap(t => [d(t.x1, t.y1, t.width / 2), d(t.x2, t.y2, t.width / 2)]), ...out.vias.map(v => d(v.x, v.y, v.diameter / 2)));
}

function rawInvariants(c: Case, r: ReturnType<typeof route>, clearance = false) {
	const { board, plan, task, run, out } = r;
	const check = checkRouting(board, task, plan, out);
	for (const net of check.open)
		expect(run.unrouted, `${net} 没连通却没报`).toContain(net);
	if (clearance)
		expect(check.violations, '新铜离别的网络不够间距').toEqual([]);
	// 不出板框，离板边至少留间距
	expect(edgeGap(out, board.outline!), '新铜离板边太近').toBeGreaterThanOrEqual(task.clearance - 1e-6);
	for (const [i, v] of out.vias.entries()) {
		for (const w of out.vias.slice(i + 1))
			expect(Math.hypot(v.x - w.x, v.y - w.y) - (v.drill + w.drill) / 2, `过孔 (${v.x}, ${v.y}) 和 (${w.x}, ${w.y}) 孔距不够`).toBeGreaterThanOrEqual(task.holeToHole - 1e-6);
	}
	const smd = board.components.flatMap(p => p.pads).filter(p => p.layer !== 'all');
	for (const v of out.vias) {
		for (const p of smd.filter(p => p.net === v.net)) {
			const d = Math.hypot(Math.max(0, Math.abs(v.x - p.x) - p.width / 2), Math.max(0, Math.abs(v.y - p.y) - p.height / 2));
			expect(d, `过孔 (${v.x}, ${v.y}) 压在 ${v.net} 焊盘上`).toBeGreaterThanOrEqual(v.diameter / 2 - 1e-6);
		}
	}
	const holeGap = Math.max(board.rules?.hole ?? 0, task.clearance);
	for (const [x1, y1, x2, y2] of board.components.flatMap(p => p.holes ?? [])) {
		const hole: Shape = { kind: 'rect', x: (x1 + x2) / 2, y: (y1 + y2) / 2, w: x2 - x1, h: y2 - y1 };
		for (const t of out.tracks)
			expect(gap(capsule(t), hole).d, `${t.net} 的线离孔太近`).toBeGreaterThanOrEqual(holeGap - 1e-6);
		for (const v of out.vias)
			expect(gap({ kind: 'capsule', x1: v.x, y1: v.y, x2: v.x, y2: v.y, r: v.diameter / 2 }, hole).d, `${v.net} 的过孔离孔太近`).toBeGreaterThanOrEqual(holeGap - 1e-6);
	}
	return check;
}

describe('性质：网格布线器 GridRun', () => {
	it('报布通的真连上、不出板框、孔距和盘中孔都守住', () => {
		forAll(makeCase, (c) => {
			rawInvariants(c, route(c));
		}, { cases: 20, seed: 701, minSize: 0, maxSize: 8, shrinkTries: 5, show });
	}, 60_000);

	it.fails('布线器原样输出也不碰别的网络（反例：出脚拐角贴着别的网络）', () => {
		forAll(makeCase, (c) => {
			rawInvariants(c, route(c), true);
		}, { cases: 40, seed: 701, minSize: 0, maxSize: 8, shrinkTries: 2, show });
	}, 60_000);

	it.fails('最小反例：R4 左、R1 中、R2 右三个竖放电阻，B 和 C 只隔 0.166mm', () => {
		const v = { 1: [0, -0.8], 2: [0, 0.8] } as Record<string, [number, number]>;
		const s = new SnapshotBuilder().r('R1', '1k', 'C', 'B').r('R2', '1k', 'A', 'C').r('R4', '1k', 'B', 'C').build();
		const b = new BoardBuilder(s).outline(0, 0, 22, 10).place('R1', 11, 7.5, v).place('R2', 15, 7, v).place('R4', 7, 7, v).build();
		b.board!.rules = { clearance: 0.2 };
		const r = route({ snapshot: b, stitch: false });
		expect(checkRouting(r.board, r.task, r.plan, r.out).violations).toEqual([]);
	});

	it('同样的输入，每步跑 1ms 还是一次跑完，结果一样', () => {
		forAll(makeCase, (c) => {
			const once = route(c).out;
			const sliced = route(c, 1).out;
			expect(sliced).toEqual(once);
		}, { cases: 5, seed: 702, minSize: 0, maxSize: 6, shrinkTries: 3, show });
	}, 60_000);

	it('收尾（定宽、45°、拉直）不把连上的拆断，不新添间距问题', () => {
		forAll(makeCase, (c) => {
			const r = route(c);
			const raw = rawInvariants(c, r);
			const done = finish(r.board, r.task, r.plan, r.out);
			for (const net of done.check.open)
				expect(raw.open, `${net} 收尾后断了`).toContain(net);
			expect(done.check.violations, '收尾后间距不够').toEqual([]);
			expect(edgeGap(done.out, r.board.outline!), '收尾后离板边太近').toBeGreaterThanOrEqual(r.task.clearance - 1e-6);
		}, { cases: 15, seed: 703, minSize: 0, maxSize: 8, shrinkTries: 5, show });
	}, 60_000);
});

describe('性质：拉直 tighten', () => {
	function zigzag(r: Rand, size: number) {
		const diagonal = r.bool();
		const s = new SnapshotBuilder().r('R1', '1k', 'X', 'A').r('R2', '1k', 'A', 'Y').build();
		const y2 = r.snap(2, 10, 0.5);
		const b = new BoardBuilder(s).outline(0, 0, 24, 12).place('R1', 3, 2).place('R2', 21, y2).build();
		const pts: Array<[number, number]> = [[3.8, 2]];
		const n = 1 + size;
		for (let i = 1; i <= n; i++) {
			const x = 3.8 + (20.2 - 3.8) * i / (n + 1);
			const last = pts.at(-1)!;
			// 横、竖、45° 的台阶
			const kind = r.int(0, diagonal ? 2 : 1);
			const y = Math.min(11, Math.max(1, r.snap(1, 11, 0.5)));
			if (kind === 0)
				pts.push([x, last[1]], [x, y]);
			else if (kind === 1)
				pts.push([last[0], y], [x, y]);
			else
				pts.push([last[0] + Math.abs(y - last[1]), y], [Math.max(x, last[0] + Math.abs(y - last[1])), y]);
		}
		pts.push([pts.at(-1)![0], y2], [20.2, y2]);
		const clean = pts.filter((p, i) => i === 0 || p[0] !== pts[i - 1]![0] || p[1] !== pts[i - 1]![1]);
		const tracks = clean.slice(1).map((p, i) => ({ net: 'A', layer: 'top' as const, x1: clean[i]![0], y1: clean[i]![1], x2: p[0], y2: p[1], width: 0.2 }));
		return { snapshot: b, tracks, diagonal };
	}
	const slant = (ts: RouteOutput['tracks']) => ts.reduce((s, t) => s + (Math.abs(t.x2 - t.x1) > 1e-6 && Math.abs(t.y2 - t.y1) > 1e-6 ? Math.hypot(t.x2 - t.x1, t.y2 - t.y1) : 0), 0);
	const ends = (ts: RouteOutput['tracks']) => {
		const count = new Map<string, number>();
		for (const t of ts) {
			for (const k of [`${t.x1.toFixed(4)},${t.y1.toFixed(4)}`, `${t.x2.toFixed(4)},${t.y2.toFixed(4)}`])
				count.set(k, (count.get(k) ?? 0) + 1);
		}
		return [...count].filter(([, n]) => n === 1).map(([k]) => k).sort();
	};

	const chamfer = (width: number) => 4 * width * Math.SQRT2 + 1e-6;

	it('拉直后两头不动、照样连通；倒角以外的斜线总长不比原来多（213d067）；全横竖的线不变长', () => {
		forAll(zigzag, ({ snapshot, tracks, diagonal }) => {
			const plan = planOf(snapshot);
			const task: RouteTask = buildRouteTask(snapshot.board!, plan);
			const out = tighten(snapshot.board!, task, { tracks, vias: [] });
			expect(ends(out.tracks)).toEqual(ends(tracks));
			expect(checkRouting(snapshot.board!, task, plan, out).open).toEqual([]);
			expect(slant(out.tracks.filter(t => Math.hypot(t.x2 - t.x1, t.y2 - t.y1) > chamfer(t.width)))).toBeLessThanOrEqual(slant(tracks) + 1e-6);
			const len = (ts: RouteOutput['tracks']) => ts.reduce((s, t) => s + Math.hypot(t.x2 - t.x1, t.y2 - t.y1), 0);
			if (!diagonal)
				expect(len(out.tracks)).toBeLessThanOrEqual(len(tracks) + 1e-6);
		}, { cases: 150, seed: 801, minSize: 1, maxSize: 6, show: v => v.tracks.map(t => [t.x1, t.y1, t.x2, t.y2]) });
	});
});
