import type { BoardComponent, Snapshot } from '@jlc-magpie/model';
import type { LayoutOptions, LayoutPlan } from '../src';
import type { Rand } from './random';
import { describe, expect, it } from 'vitest';
import { bodyOf, createAnalysisContext, hpwl, planLayout, resolveConfig, withMoves } from '../src';
import { BoardBuilder, SnapshotBuilder } from './builder';
import { forAll } from './random';

type Box = [number, number, number, number];
const SIGNALS = ['A', 'B', 'C', 'D', 'E'];
const RAILS = ['+3V3', '+5V'];

interface Case { snapshot: Snapshot; options: LayoutOptions }

function dual(n: number, span: number): Record<string, [number, number]> {
	const half = Math.ceil(n / 2);
	return Object.fromEntries(Array.from({ length: n }, (_, i) => {
		const left = i < half;
		const k = left ? i : i - half;
		return [String(i + 1), [left ? -span : span, (half - 1) * 0.635 - k * 1.27]];
	}));
}

function within(a: Box, o: Box, eps = 1e-6): boolean {
	return a[0] >= o[0] - eps && a[1] >= o[1] - eps && a[2] <= o[2] + eps && a[3] <= o[3] + eps;
}

function makeCase(r: Rand, size: number): Case {
	const s = new SnapshotBuilder();
	const parts: Array<{ ref: string; pads?: Record<string, [number, number]>; body?: number }> = [];
	const ics = r.int(0, Math.min(2, 1 + Math.floor(size / 3)));
	for (let i = 1; i <= ics; i++) {
		const n = r.pick([3, 4, 6, 8]);
		const pins: Record<string, string> = { VCC: r.pick(RAILS), GND: 'GND' };
		for (let k = 2; k < n; k++)
			pins[`IO${k}`] = r.pick(SIGNALS);
		s.ic(`U${i}`, pins);
		parts.push({ ref: `U${i}`, pads: dual(n, r.pick([2, 2.5, 3])), ...r.bool(0.4) && { body: r.pick([1, 1.5]) } });
	}
	const passives = 1 + r.int(0, size);
	for (let i = 1; i <= passives; i++) {
		if (r.bool(0.45)) {
			s.c(`C${i}`, r.pick(['100nF', '1uF', '10uF']), r.pick(RAILS), 'GND');
			parts.push({ ref: `C${i}` });
		}
		else {
			s.r(`R${i}`, '10k', r.pick([...SIGNALS, ...RAILS]), r.pick([...SIGNALS, 'GND']));
			parts.push({ ref: `R${i}` });
		}
	}
	if (r.bool(0.5)) {
		const n = r.int(2, 4);
		s.part('connector', 'J1', Array.from({ length: n }, () => r.pick([...SIGNALS, 'GND', ...RAILS])));
		parts.push({ ref: 'J1', pads: Object.fromEntries(Array.from({ length: n }, (_, i) => [String(i + 1), [0, (i - (n - 1) / 2) * 2.54]])) });
	}
	const snapshot = s.build();
	// 板框不一定在原点，面积从挤到宽松都有
	const need = parts.reduce((sum, p) => sum + (p.pads ? 30 : 4), 0);
	const roomy = r.float(0.4, 5);
	const w = Math.max(6, Math.round(Math.sqrt(need * roomy) * r.float(0.7, 1.4)));
	const h = Math.max(6, Math.round(need * roomy / w));
	const [ox, oy] = [r.snap(-50, 50, 1), r.snap(-50, 50, 1)];
	const b = new BoardBuilder(snapshot).outline(ox, oy, ox + w, oy + h);
	const inside: string[] = [];
	parts.forEach((p, i) => {
		if (r.bool(0.3)) {
			inside.push(p.ref);
			b.place(p.ref, ox + r.snap(4, Math.max(4, w - 4), 0.5), oy + r.snap(4, Math.max(4, h - 4), 0.5), p.pads);
		}
		else {
			b.place(p.ref, ox + w + 20 + i * 9, oy + h / 2, p.pads);
		}
	});
	const built = b.build();
	for (const p of parts) {
		const c = built.board!.components.find(x => x.ref === p.ref)!;
		if (p.body)
			c.body = [c.x - 3 - p.body, c.y - 3, c.x + 3 + p.body, c.y + 3];
		if (r.bool(0.3))
			c.label = { text: p.ref, size: r.pick([0.8, 1]), angle: 0 };
	}
	const outline = built.board!.outline!;
	const keepable = inside.filter(ref => within(bodyOf(built.board!.components.find(c => c.ref === ref)!), outline));
	const options: LayoutOptions = {
		...r.bool(0.3) && { all: true },
		...keepable.length && r.bool(0.5) && { keep: keepable.filter(() => r.bool()) },
		...r.bool(0.5) && { gap: r.pick([0.2, 0.5, 1]) },
		...r.bool(0.3) && { tidy: false },
		...r.bool(0.15) && { doubleSided: true },
		...parts.some(p => p.ref === 'J1') && r.bool(0.3) && { edges: { J1: r.pick(['left', 'right', 'top', 'bottom'] as const) } },
	};
	return { snapshot: built, options };
}

const ctxOf = (s: Snapshot) => createAnalysisContext(s, resolveConfig());
const sep = (a: Box, b: Box) => Math.max(b[0] - a[2], a[0] - b[2], b[1] - a[3], a[1] - b[3]);

function show(c: Case) {
	return {
		options: c.options,
		outline: c.snapshot.board!.outline,
		parts: c.snapshot.board!.components.map(p => ({ ref: p.ref, x: p.x, y: p.y, body: p.body, pads: p.pads.map(q => [q.number, q.net, +(q.x - p.x).toFixed(3), +(q.y - p.y).toFixed(3)]) })),
		nets: c.snapshot.components.map(p => `${p.ref}:${p.pins.map(q => q.net).join(',')}`),
	};
}

function invariants({ snapshot, options }: Case, plan: LayoutPlan) {
	const board = snapshot.board!;
	const outline = board.outline!;
	const gap = options.gap ?? 0.5;
	const after = withMoves(board, plan.moves);
	const moved = new Set(plan.moves.map(m => m.ref));
	const lost = new Set(plan.unplaced.map(u => u.ref));
	const fixed = new Set(plan.fixed);
	const isPlug = (ref: string) => snapshot.components.find(c => c.ref === ref)?.kind === 'connector';

	expect(moved.size, 'moves 里有重复').toBe(plan.moves.length);
	for (const c of board.components.filter(c => c.pads.length)) {
		const n = Number(moved.has(c.ref)) + Number(fixed.has(c.ref)) + Number(lost.has(c.ref));
		expect(n, `${c.ref} 在 moves/fixed/unplaced 里出现 ${n} 次`).toBe(1);
	}
	for (const ref of options.keep ?? [])
		expect(moved.has(ref), `keep 的 ${ref} 被挪了`).toBe(false);
	for (const m of plan.moves) {
		expect(m.angle, `${m.ref} 角度没规范`).toBeGreaterThanOrEqual(0);
		expect(m.angle).toBeLessThan(360);
	}
	// 不动的件原样
	for (const c of board.components.filter(c => !moved.has(c.ref)))
		expect(after.components.find(x => x.ref === c.ref)).toEqual(c);

	const parts = after.components.filter(c => c.pads.length && !lost.has(c.ref));
	for (const c of parts.filter(c => moved.has(c.ref))) {
		if (isPlug(c.ref)) {
			for (const p of c.pads)
				expect(within([p.x - p.width / 2, p.y - p.height / 2, p.x + p.width / 2, p.y + p.height / 2], outline, 2e-3), `${c.ref}.${p.number} 出板框`).toBe(true);
		}
		else {
			expect(within(bodyOf(c), outline, 2e-3), `${c.ref} 出板框 ${JSON.stringify(bodyOf(c))}`).toBe(true);
		}
	}
	for (const [i, a] of parts.entries()) {
		for (const b of parts.slice(i + 1)) {
			if (!moved.has(a.ref) && !moved.has(b.ref))
				continue;
			const through = (c: BoardComponent) => c.pads.some(p => p.layer === 'all');
			if (a.side !== b.side && !through(a) && !through(b))
				continue;
			expect(sep(bodyOf(a), bodyOf(b)), `${a.ref}/${b.ref} 间隙不够`).toBeGreaterThanOrEqual(gap - 2e-3);
		}
	}
	// 底层的件焊盘都翻到底层
	for (const c of after.components.filter(c => c.side === 'bottom'))
		expect(c.pads.every(p => p.layer === 'bottom' || p.layer === 'all'), `${c.ref} 翻面后焊盘层不对`).toBe(true);
	// 报的线长就是摆完的板子的线长
	const ground = ctxOf(snapshot).get('topology').isGround;
	expect(plan.wirelength.after).toBeCloseTo(Math.round(hpwl(after.components.filter(c => c.pads.length), ground) * 1000) / 1000, 2);
}

describe('性质：整板布局 planLayout', () => {
	it('不撞、不出框、keep 不动、每个件有交代、线长报得对', () => {
		forAll(makeCase, (c) => {
			invariants(c, planLayout(ctxOf(c.snapshot), c.options));
		}, { cases: 100, seed: 101, minSize: 1, maxSize: 8, shrinkTries: 10, show });
	}, 30_000);

	it('同样的输入同样的结果（不依赖 Map/Set 顺序之外的东西）', () => {
		forAll(makeCase, (c) => {
			const a = planLayout(ctxOf(c.snapshot), c.options);
			const b = planLayout(ctxOf(structuredClone(c.snapshot)), structuredClone(c.options));
			expect(b).toEqual(a);
		}, { cases: 30, seed: 202, minSize: 1, maxSize: 6, shrinkTries: 5, show });
	}, 30_000);

	it('不改输入的板子：plan 只给 moves，写回交给宿主', () => {
		forAll(makeCase, (c) => {
			const copy = structuredClone(c.snapshot);
			planLayout(ctxOf(c.snapshot), c.options);
			expect(c.snapshot).toEqual(copy);
		}, { cases: 40, seed: 303, minSize: 1, maxSize: 6, shrinkTries: 5, show });
	}, 30_000);

	it('板里堆叠的件被拆开', () => {
		forAll((r, size) => {
			const c = makeCase(r, size);
			const board = c.snapshot.board!;
			const [x0, y0, x1, y1] = board.outline!;
			const cx = (x0 + x1) / 2;
			const cy = (y0 + y1) / 2;
			// 全部堆到板子正中，同一个点
			c.snapshot.board = withMoves(board, board.components.map(p => ({ ref: p.ref, x: cx, y: cy, angle: p.angle })));
			return { ...c, options: { gap: c.options.gap } };
		}, (c) => {
			const plan = planLayout(ctxOf(c.snapshot), c.options);
			invariants(c, plan);
			if (c.snapshot.board!.components.length > 1)
				expect(plan.fixed).toEqual([]);
		}, { cases: 40, seed: 404, minSize: 1, maxSize: 6, shrinkTries: 5, show });
	}, 30_000);
});

describe('性质：withMoves 坐标变换', () => {
	function part(r: Rand): BoardComponent {
		const x = r.snap(-20, 20, 0.1);
		const y = r.snap(-20, 20, 0.1);
		const n = r.int(1, 5);
		const pads = Array.from({ length: n }, (_, i) => ({
			number: String(i + 1),
			x: x + r.snap(-3, 3, 0.05),
			y: y + r.snap(-3, 3, 0.05),
			width: r.snap(0.2, 2, 0.05),
			height: r.snap(0.2, 2, 0.05),
			layer: r.pick(['top', 'all'] as const),
			net: r.pick(['A', 'B']),
			...r.bool(0.3) && { polygon: [[x, y], [x + 1, y], [x, y + 1]] as Array<[number, number]> },
		}));
		return {
			ref: 'X1',
			x,
			y,
			angle: r.pick([0, 90, 180, 270, r.snap(0, 359, 1)]),
			side: 'top',
			pads,
			...r.bool() && { body: [x - 2, y - 1, x + 2, y + 1] as Box },
			...r.bool(0.3) && { holes: [[x - 0.5, y - 0.5, x + 0.5, y + 0.5]] as Box[] },
		};
	}
	const board = (c: BoardComponent) => ({ copperLayers: ['top', 'bottom'], copperThickness: {}, components: [c], tracks: [], vias: [], pours: [] });
	const close = (a: BoardComponent, b: BoardComponent, eps = 1e-6) => {
		expect(a.x).toBeCloseTo(b.x, 6);
		expect(a.y).toBeCloseTo(b.y, 6);
		for (const [i, p] of a.pads.entries()) {
			const q = b.pads[i]!;
			expect(Math.abs(p.x - q.x) + Math.abs(p.y - q.y), `焊盘 ${p.number} 位置`).toBeLessThan(eps);
			expect(Math.abs(p.width - q.width) + Math.abs(p.height - q.height), `焊盘 ${p.number} 尺寸`).toBeLessThan(eps);
			expect(p.layer).toBe(q.layer);
		}
	};
	const quarter = (a: number) => Math.abs(a % 90) < 1e-9;

	it('挪到原位原角度是恒等', () => {
		forAll(part, (c) => {
			const out = withMoves(board(c), [{ ref: c.ref, x: c.x, y: c.y, angle: c.angle }]).components[0]!;
			close(out, c, 1e-9);
			if (c.body)
				expect(out.body!.map((v, i) => Math.abs(v - c.body![i]!)).every(d => d < 1e-9)).toBe(true);
		}, { cases: 200, seed: 501 });
	});

	it('平移加转 90° 的倍数再转回来，焊盘、本体、孔都还原', () => {
		forAll(r => ({ c: part(r), x: r.snap(-30, 30, 0.1), y: r.snap(-30, 30, 0.1), a: r.pick([0, 90, 180, 270]) }), ({ c, x, y, a }) => {
			if (!quarter(c.angle))
				return;
			const there = withMoves(board(c), [{ ref: c.ref, x, y, angle: (c.angle + a) % 360 }]);
			const back = withMoves(there, [{ ref: c.ref, x: c.x, y: c.y, angle: c.angle }]).components[0]!;
			close(back, c);
			if (c.holes)
				expect(back.holes![0]!.map((v, i) => Math.abs(v - c.holes![0]![i]!)).every(d => d < 1e-6)).toBe(true);
		}, { cases: 200, seed: 502 });
	});

	it('翻到底层再翻回顶层还原，翻面不改焊盘尺寸、只换层（55f47e5 双面布局）', () => {
		forAll(part, (c) => {
			if (!quarter(c.angle))
				return;
			const down = withMoves(board(c), [{ ref: c.ref, x: c.x, y: c.y, angle: c.angle, side: 'bottom' }]).components[0]!;
			expect(down.side).toBe('bottom');
			for (const [i, p] of down.pads.entries())
				expect(p.layer).toBe(c.pads[i]!.layer === 'all' ? 'all' : 'bottom');
			const up = withMoves({ ...board(c), components: [down] }, [{ ref: c.ref, x: c.x, y: c.y, angle: c.angle, side: 'top' }]).components[0]!;
			close(up, c);
		}, { cases: 200, seed: 503 });
	});

	it('hpwl 平移不变', () => {
		forAll(r => ({ cs: [part(r), { ...part(r), ref: 'X2' }], dx: r.snap(-50, 50, 0.5), dy: r.snap(-50, 50, 0.5) }), ({ cs, dx, dy }) => {
			const moved = withMoves({ ...board(cs[0]!), components: cs }, cs.map(c => ({ ref: c.ref, x: c.x + dx, y: c.y + dy, angle: c.angle }))).components;
			expect(hpwl(moved, () => false)).toBeCloseTo(hpwl(cs, () => false), 6);
		}, { cases: 100, seed: 504 });
	});
});
