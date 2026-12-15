import type { BoardComponent, Snapshot } from '@jlc-magpie/model';
import type { LayoutOptions } from '../src';
import { describe, expect, it } from 'vitest';
import { bodyOf, createAnalysisContext, groupParts, planLayout, resolveConfig, turnHints, withMoves } from '../src';
import { BoardBuilder, SnapshotBuilder } from './builder';

const SOIC = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map(n => [n, [n <= 4 ? -2.5 : 2.5, n <= 4 ? 2 - (n - 1) * 1.27 : -2 + (n - 5) * 1.27]])) as Record<string, [number, number]>;
const REG = { 1: [-1, -1.5], 2: [0, -1.5], 3: [1, -1.5] } as Record<string, [number, number]>;
const HEADER = { 1: [0, -3.81], 2: [0, -1.27], 3: [0, 1.27], 4: [0, 3.81] } as Record<string, [number, number]>;

function pile(w = 40, h = 25, inside: string[] = []): Snapshot {
	const s = new SnapshotBuilder()
		.ic('U1', { VCC: '+3V3', GND: 'GND', XI: 'XI', XO: 'XO', TX: 'TX', RX: 'RX', SDA: 'SDA', SCL: 'SCL' })
		.c('C1', '100nF', '+3V3', 'GND')
		.part('crystal', 'Y1', ['XI', 'XO'])
		.c('C2', '20pF', 'XI', 'GND')
		.c('C3', '20pF', 'XO', 'GND')
		.r('R1', '4.7k', 'SDA', '+3V3')
		.r('R2', '4.7k', 'SCL', '+3V3')
		.ic('U2', { VIN: 'VIN', GND: 'GND', VOUT: '+3V3' })
		.c('C4', '10uF', 'VIN', 'GND')
		.c('C5', '10uF', '+3V3', 'GND')
		.part('connector', 'J1', ['VIN', 'GND', 'TX', 'RX'])
		.build();
	const b = new BoardBuilder(s).outline(0, 0, w, h);
	const at = (ref: string, i: number) => inside.includes(ref) ? [w / 2, h / 2] as const : [100 + i * 6, 50] as const;
	const parts: Array<[string, Record<string, [number, number]>?]> = [['U1', SOIC], ['C1'], ['Y1'], ['C2'], ['C3'], ['R1'], ['R2'], ['U2', REG], ['C4'], ['C5'], ['J1', HEADER]];
	parts.forEach(([ref, pads], i) => b.place(ref, ...at(ref, i), pads));
	return b.build();
}

const ctxOf = (s: Snapshot) => createAnalysisContext(s, resolveConfig());
function layout(s: Snapshot, o: LayoutOptions = {}) {
	const plan = planLayout(ctxOf(s), o);
	return { plan, board: withMoves(s.board!, plan.moves) };
}
const part = (cs: BoardComponent[], ref: string) => cs.find(c => c.ref === ref)!;
function center(c: BoardComponent) {
	const b = bodyOf(c);
	return { x: (b[0] + b[2]) / 2, y: (b[1] + b[3]) / 2 };
}

function overlapping(cs: BoardComponent[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < cs.length; i++) {
		for (let j = i + 1; j < cs.length; j++) {
			const [a, b] = [bodyOf(cs[i]!), bodyOf(cs[j]!)];
			if (a[0] < b[2] - 1e-6 && b[0] < a[2] - 1e-6 && a[1] < b[3] - 1e-6 && b[1] < a[3] - 1e-6)
				out.push(`${cs[i]!.ref}/${cs[j]!.ref}`);
		}
	}
	return out;
}

describe('整板布局', () => {
	it('proposes a connected bottom group and leaves the connector, regulator and fixed part on top', () => {
		const source = pile();
		const { board, plan } = layout(source, { doubleSided: true, keep: ['C4'] });

		expect(plan.unplaced).toEqual([]);
		expect(plan.moves.filter(move => move.side === 'bottom').map(move => move.ref)).toEqual(expect.arrayContaining(['U1', 'Y1', 'C1']));
		expect(['J1', 'U2', 'C4'].map(ref => part(board.components, ref).side)).toEqual(['top', 'top', 'top']);
		expect(source.board!.components.every(component => component.side === 'top')).toBe(true);
		for (const component of board.components.filter(component => component.side === 'bottom'))
			expect(component.pads.every(pad => pad.layer === 'bottom')).toBe(true);
	});

	it('同一组下拉电阻贴着芯片信号脚成排，中心线和间距一致', () => {
		const source = new SnapshotBuilder().ic('U1', { IO1: 'SIG1', IO2: 'SIG2', IO3: 'SIG3' }).r('R1', '4.7k', 'SIG1', 'GND').r('R2', '4.7k', 'SIG2', 'GND').r('R3', '4.7k', 'SIG3', 'GND').build();
		const fixture = new BoardBuilder(source).outline(0, 0, 32, 20).place('U1', 15, 19.4, { 1: [-2.8, 0], 2: [0, 0.15], 3: [3, 0.1] }).place('R1', 50, 10).place('R2', 55, 10).place('R3', 60, 10).build();
		fixture.board!.components[0]!.body = [5, 18.9, 26, 19.9];
		const { board, plan } = layout(fixture, { blocks: [{ name: 'Pull-downs', refs: ['R1', 'R2', 'R3'] }] });
		const row = ['R1', 'R2', 'R3'].map(ref => part(board.components, ref));
		const centres = row.map(center).sort((first, second) => first.x - second.x);
		expect(centres[0]!.y).toBeCloseTo(centres[2]!.y, 1);
		expect(centres[1]!.y).toBeCloseTo(centres[2]!.y, 1);
		expect(centres[1]!.x - centres[0]!.x).toBeCloseTo(centres[2]!.x - centres[1]!.x, 2);
		expect(new Set(row.map(resistor => resistor.angle)).size).toBe(1);
		expect([0, 90, 180, 270]).toContain(row[0]!.angle);
		expect(board.components[0]).toEqual(fixture.board!.components[0]);
		expect(overlapping(board.components)).toEqual([]);
		expect(plan.unplaced).toEqual([]);
	});

	it('板框外的器件全摆进板里，不重叠；接口贴板边，去耦电容贴着芯片', () => {
		const { plan, board } = layout(pile());
		expect(plan.unplaced).toEqual([]);
		expect(plan.moves).toHaveLength(11);
		const cs = board.components;
		expect(overlapping(cs)).toEqual([]);
		for (const c of cs) {
			for (const p of c.pads) {
				expect(p.x).toBeGreaterThanOrEqual(0);
				expect(p.x).toBeLessThanOrEqual(40);
				expect(p.y).toBeGreaterThanOrEqual(0);
				expect(p.y).toBeLessThanOrEqual(25);
			}
		}
		const j = part(cs, 'J1').pads;
		const edge = Math.min(...j.map(p => Math.min(p.x - p.width / 2, 40 - p.x - p.width / 2, p.y - p.height / 2, 25 - p.y - p.height / 2)));
		expect(edge).toBeLessThan(0.6);
		const vcc = part(cs, 'U1').pads.find(p => p.net === '+3V3')!;
		const c1 = part(cs, 'C1').pads.find(p => p.net === '+3V3')!;
		expect(Math.hypot(c1.x - vcc.x, c1.y - vcc.y)).toBeLessThan(3);
		expect(plan.wirelength.before).toBeUndefined();
		expect(plan.wirelength.after).toBeGreaterThan(0);
	});

	it('aI 给的分块和方位照办：电源块放左边', () => {
		const { plan, board } = layout(pile(60, 25), { blocks: [{ name: 'Power', refs: ['U2', 'C4', 'C5'], region: 'left' }] });
		expect(plan.blocks.find(b => b.name === 'Power')).toMatchObject({ refs: expect.arrayContaining(['U2', 'C4', 'C5']), region: 'left' });
		expect(center(part(board.components, 'U2')).x).toBeLessThan(20);
	});

	it('指定贴哪条边就贴哪条', () => {
		const { board } = layout(pile(), { edges: { J1: 'bottom' } });
		expect(Math.min(...part(board.components, 'J1').pads.map(p => p.y - p.height / 2))).toBeLessThan(0.6);
	});

	it('贴边的按键这类整个留在板里，只有接插件能伸出去', () => {
		const s = pile();
		// C4 当成一颗本体比焊盘大一圈的按键
		const c4 = part(s.board!.components, 'C4');
		c4.body = [c4.x - 1.5, c4.y - 1.5, c4.x + 1.5, c4.y + 1.5];
		const { board } = layout(s, { edges: { C4: 'bottom' } });
		const body = bodyOf(part(board.components, 'C4'));
		expect(body[1]).toBeGreaterThanOrEqual(0);
		expect(body[1]).toBeLessThan(0.6);
	});

	it('已经摆在板里的默认不动，all 才重摆，keep 的一直不动', () => {
		const s = pile(40, 25, ['U1']);
		expect(layout(s).plan.fixed).toEqual(['U1']);
		expect(layout(s).plan.moves.map(m => m.ref)).not.toContain('U1');
		expect(layout(s, { all: true }).plan.moves.map(m => m.ref)).toContain('U1');
		expect(layout(s, { all: true, keep: ['U1'] }).plan.moves.map(m => m.ref)).not.toContain('U1');
	});

	it('默认拆开板框内的堆叠，同时保留指定固定的器件', () => {
		const { plan, board } = layout(pile(40, 25, ['U1', 'C1']), { keep: ['U1'] });
		expect(plan.fixed).toContain('U1');
		expect(plan.moves.map(m => m.ref)).toContain('C1');
		expect(overlapping(board.components)).toEqual([]);
	});

	it('同端点的电感也按共同网络关系收成紧凑一行', () => {
		const source = new SnapshotBuilder()
			.ic('U1', { IN: 'P', RTN: 'N' })
			.part('connector', 'J1', ['P', 'N'])
			.part('inductor', 'L1', ['P', 'N'], { footprint: '0603' })
			.part('inductor', 'L2', ['P', 'N'], { footprint: '0603' })
			.build();
		const fixture = new BoardBuilder(source).outline(0, 0, 42, 24).place('U1', 5, 12, { 1: [2, 2], 2: [2, -2] }).place('J1', 37, 12, { 1: [-2, 2], 2: [-2, -2] }).place('L1', 14, 8).place('L2', 27, 16).build();
		fixture.board!.components.find(c => c.ref === 'U1')!.body = [3, 9, 7, 15];
		fixture.board!.components.find(c => c.ref === 'J1')!.body = [35, 9, 39, 15];
		const { board, plan } = layout(fixture, { all: true, keep: ['U1', 'J1'] });
		const inductors = ['L1', 'L2'].map(ref => part(board.components, ref));
		expect(Math.abs(center(inductors[0]!).y - center(inductors[1]!).y)).toBeLessThan(0.01);
		expect(plan.unplaced).toEqual([]);
		expect(overlapping(board.components)).toEqual([]);
	});

	it('板太小放不下就列出来，放了的不重叠', () => {
		const { plan, board } = layout(pile(9, 9));
		expect(plan.unplaced.length).toBeGreaterThan(0);
		const lost = new Set(plan.unplaced.map(u => u.ref));
		expect(overlapping(board.components.filter(c => !lost.has(c.ref)))).toEqual([]);
	});

	it('没有板框就直说', () => {
		const s = pile();
		s.board!.outline = undefined;
		expect(() => planLayout(ctxOf(s), {})).toThrow('outline');
	});
});

describe('自动分块', () => {
	it('芯片和接口各成一块，阻容跟连线最紧的走', () => {
		const s = pile();
		const groups = groupParts(ctxOf(s), s.board!.components, []);
		const of = (ref: string) => groups.find(g => g.refs.includes(ref))!.name;
		expect(groups.map(g => g.name)).toEqual(expect.arrayContaining(['U1', 'U2', 'J1']));
		expect(of('R1')).toBe('U1');
		expect(of('Y1')).toBe('U1');
		expect(of('C2')).toBe('U1');
		expect(of('C1')).toBe('U1');
		expect(of('C4')).toBe('U2');
	});

	it('aI 分的块优先，剩下的照常自动分', () => {
		const s = pile();
		const groups = groupParts(ctxOf(s), s.board!.components, [{ name: 'Clock', refs: ['Y1', 'C2', 'C3'] }]);
		expect(groups[0]).toMatchObject({ name: 'Clock', refs: ['Y1', 'C2', 'C3'] });
		expect(groups.find(g => g.name === 'U1')!.refs).not.toContain('Y1');
	});
});

describe('布局收拾', () => {
	it('密集功能块保留关键器件的位置，布局仍然不撞', () => {
		const { board, plan } = layout(pile(), { all: true });
		const raw = layout(pile(), { all: true, tidy: false }).board;
		for (const ref of ['C1', 'Y1', 'C2', 'C3'])
			expect(part(board.components, ref)).toEqual(part(raw.components, ref));
		expect(plan.unplaced).toEqual([]);
		for (const [i, a] of board.components.entries()) {
			for (const o of board.components.slice(i + 1)) {
				const [A, O] = [bodyOf(a), bodyOf(o)];
				expect(A[0] < O[2] && O[0] < A[2] && A[1] < O[3] && O[1] < A[3]).toBe(false);
			}
		}
	});
	it('两脚件按两头连到哪定横竖：一头连上面一头连下面就竖着', () => {
		const pad = (number: string, x: number, y: number, net: string) => ({ number, x, y, width: 0.8, height: 0.8, layer: 'top' as const, net });
		const part = (ref: string, pads: ReturnType<typeof pad>[], body: [number, number, number, number]) => ({ ref, x: 0, y: 0, angle: 0, side: 'top' as const, pads, body }) as BoardComponent;
		const components = [
			part('R1', [pad('1', -0.8, 0, 'A'), pad('2', 0.8, 0, 'B')], [-0.8, -0.4, 0.8, 0.4]),
			part('C1', [pad('1', 4.2, 0, 'GND'), pad('2', 5.8, 0, 'GND')], [4.2, -0.4, 5.8, 0.4]),
			part('U1', [pad('1', 0, 10, 'A')], [-1, 9, 1, 11]),
			part('U2', [pad('1', 0, -10, 'B')], [-1, -11, 1, -9]),
		];
		const hints = turnHints({ components } as never, net => net === 'GND');
		expect(hints).toEqual([expect.objectContaining({ ref: 'R1', from: 0, to: 270 })]);
		const tidy = (on: boolean) => turnHints(layout(pile(), { all: true, tidy: on }).board, net => net === 'GND').filter(h => h.ref !== 'J1' && !h.ref.startsWith('U')).length;
		expect(tidy(true)).toBeLessThanOrEqual(tidy(false));
	});
});

describe('withMoves 转任意角度', () => {
	it('斜着转再转回来，器件外框不会越转越大', () => {
		const part = { ref: 'D1', x: 10, y: 10, angle: 0, side: 'top', pads: [], body: [8, 9, 12, 11] } as unknown as BoardComponent;
		const board = { components: [part], copperLayers: ['top', 'bottom'], copperThickness: {}, tracks: [], vias: [], pours: [] } as any;
		const turned = withMoves(board, [{ ref: 'D1', x: 10, y: 10, angle: 30 }]);
		const at30 = bodyOf(turned.components[0]!);
		expect(at30[2] - at30[0]).toBeCloseTo(4 * Math.cos(Math.PI / 6) + 1, 6);
		expect(at30[3] - at30[1]).toBeCloseTo(2 + 2 * Math.cos(Math.PI / 6), 6);
		const back = bodyOf(withMoves(turned, [{ ref: 'D1', x: 20, y: 5, angle: 180 }]).components[0]!);
		expect(back.map(v => Number(v.toFixed(6)))).toEqual([18, 4, 22, 6]);
	});
});
