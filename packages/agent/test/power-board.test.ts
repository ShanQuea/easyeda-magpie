import type { Brick } from '@jlc-magpie/bricks';
import type { PlanOverride } from '@jlc-magpie/core';
import type { Board, BoardPad, Component, CopperLayer, Snapshot } from '@jlc-magpie/model';
import { brickHash, builtinLibrary, planDesign, validateBrick } from '@jlc-magpie/bricks';
import { createAnalysisContext, resolveConfig, routingPlan, withMoves } from '@jlc-magpie/core';
import { createRouteRun } from '@jlc-magpie/router';
import { buildRouteTask, finish } from '@jlc-magpie/router/post';
import { describe, expect, it } from 'vitest';
import { shave } from '../../router/src/repair';
import { layoutBricks } from '../src';
import { coolingVias, layerRules } from '../src/board-trial';
import { wiringGaps } from '../src/brick-vet';

const LEFT = ['CPL', 'CPH', 'VCP', 'VM', 'OUT1', 'GND', 'GND', 'OUT2', 'OUT3', 'GND', 'VM', 'GND', 'GND', 'GND'];
const RIGHT = ['V3P3', 'RST', 'SLP', 'FLT', undefined, 'GND', undefined, 'EN3', 'IN3', 'EN2', 'IN2', 'EN1', 'IN1', 'GND'];

function boardOf(layers: CopperLayer[]): { board: Board; snapshot: Snapshot } {
	const parts: Array<{ ref: string; x: number; y: number; pads: Array<Omit<BoardPad, 'layer'> & { layer?: BoardPad['layer'] }> }> = [];
	const pad = (number: string, net: string | undefined, x: number, y: number, width: number, height: number, layer?: BoardPad['layer']) => ({ number, net, x, y, width, height, ...layer && { layer, drill: 1 } });
	parts.push({ ref: 'U1', x: 24, y: 20, pads: [
		...LEFT.map((net, i) => pad(String(i + 1), net, 24 - 2.9, 20 + 4.225 - i * 0.65, 1.5, 0.35)),
		...RIGHT.map((net, i) => pad(String(i + 15), net, 24 + 2.9, 20 - 4.225 + i * 0.65, 1.5, 0.35)),
		pad('29', 'GND', 24, 20, 2.8, 6),
	] });
	parts.push({ ref: 'J2', x: 4, y: 20, pads: ['OUT1', 'OUT2', 'OUT3'].map((net, i) => pad(String(i + 1), net, 4, 23.5 - i * 3.5, 1.8, 1.8, 'all')) });
	parts.push({ ref: 'J1', x: 10, y: 36, pads: [pad('1', 'VM', 10, 36, 2, 2, 'all'), pad('2', 'GND', 15, 36, 2, 2, 'all')] });
	const two = (ref: string, a: string, b: string, x: number, y: number) => parts.push({ ref, x, y, pads: [pad('1', a, x - 0.75, y, 0.8, 0.9), pad('2', b, x + 0.75, y, 0.8, 0.9)] });
	two('C1', 'VM', 'GND', 17, 28);
	two('C2', 'VM', 'GND', 17, 11);
	two('C3', 'CPL', 'CPH', 22, 28);
	two('C4', 'VCP', 'VM', 19, 26);
	two('C5', 'V3P3', 'GND', 30, 12);
	parts.push({ ref: 'U2', x: 44, y: 20, pads: ['IN1', 'EN1', 'IN2', 'EN2', 'IN3', 'EN3', 'FLT', 'SLP', 'RST', 'V3P3', 'GND'].map((net, i) => pad(String(i + 1), net, 42, 22.5 - i * 0.5, 1.4, 0.28)) });
	const board: Board = {
		outline: [0, 0, 50, 40],
		copperLayers: layers,
		copperThickness: Object.fromEntries(layers.map(l => [l, l.startsWith('inner') ? 0.0175 : 0.035])) as Board['copperThickness'],
		rules: { clearance: 0.152, edge: 0.3, hole: 0.3, holeToHole: 0.3, track: { min: 0.127, default: 0.254 }, via: { diameter: 0.61, drill: 0.305, minDiameter: 0.5, minDrill: 0.3 } } as Board['rules'],
		components: parts.map(p => ({ ref: p.ref, x: p.x, y: p.y, angle: 0, side: 'top', pads: p.pads.map(q => ({ ...q, layer: q.layer ?? 'top' })) })) as Board['components'],
		tracks: [],
		vias: [],
		pours: layers.map(layer => ({ net: 'GND', layer, bbox: [0, 0, 50, 40] as [number, number, number, number] })) as Board['pours'],
	};
	const kind = (ref: string) => (ref.startsWith('U') ? 'ic' : ref.startsWith('C') ? 'capacitor' : 'connector');
	const components = parts.map(p => ({ ref: p.ref, kind: kind(p.ref), pins: p.pads.map(q => ({ number: q.number, name: q.net ?? 'NC', net: q.net })), params: {} })) as unknown as Component[];
	return { board, snapshot: { components, nets: [], board } as unknown as Snapshot };
}

const AMPS: PlanOverride[] = [{ net: 'VM', current: 2.5 }, { net: 'OUT1', current: 2 }, { net: 'OUT2', current: 2 }, { net: 'OUT3', current: 2 }, { net: 'V3P3', current: 0.03 }];

function route(layers: CopperLayer[], routing: PlanOverride[] = AMPS) {
	const { board, snapshot } = boardOf(layers);
	const plan = routingPlan(createAnalysisContext(snapshot, resolveConfig({})), routing);
	const task = buildRouteTask(board, plan, { stitch: 'none', strategy: { nets: layerRules(board, routing) } });
	const run = createRouteRun(task);
	while (!run.done)
		run.step(500);
	return { board, plan, ...finish(board, task, plan, run.output()!) };
}

const TWO: CopperLayer[] = ['top', 'bottom'];
const FOUR: CopperLayer[] = ['top', 'inner1', 'inner2', 'bottom'];

describe('大电流的板子', () => {
	it('线宽按方案里的电流定，不按零件猜', () => {
		const { plan } = route(TWO);
		const of = (net: string) => plan.nets.find(n => n.net === net)!;
		expect(of('OUT1')).toMatchObject({ class: 'high-current' });
		expect(of('OUT1').width).toBeGreaterThan(0.7);
		expect(of('VM').width).toBeGreaterThan(of('OUT1').width);
		// 30mA 用不着粗线
		expect(of('V3P3').width).toBeCloseTo(0.254, 3);
	});

	for (const [name, layers] of [['两层', TWO], ['四层', FOUR]] as const) {
		it(`${name}：粗线进得了 0.65mm 脚距的芯片，只在脚边收窄`, () => {
			const { out, check, board } = route([...layers]);
			expect(check.open).toEqual([]);
			expect(check.violations).toEqual([]);
			expect(check.belowCurrentMinimum).toEqual([]);
			// 离芯片远的地方，相线是整宽
			const phase = out.tracks.filter(t => (t.net!).startsWith('OUT'));
			const pads = board.components.find(c => c.ref === 'U1')!.pads;
			const far = phase.filter(t => pads.every(p => Math.hypot(p.x - (t.x1 + t.x2) / 2, p.y - (t.y1 + t.y2) / 2) > 5));
			expect(far.length).toBeGreaterThan(0);
			expect(Math.min(...far.map(t => t.width))).toBeGreaterThan(0.5);
		});
	}

	it('四层：第二层整面留给地，大电流只走外面两层', () => {
		const { out } = route(FOUR);
		expect(out.tracks.filter(t => t.layer === 'inner1')).toEqual([]);
		expect(out.tracks.filter(t => /^(?:OUT|VM)/.test(t.net!) && t.layer.startsWith('inner'))).toEqual([]);
	});

	it('两层板没有分层规则', () => expect(layerRules(boardOf(TWO).board, AMPS)).toEqual({}));

	it('只给走大电流的芯片肚子底下打散热孔，全在焊盘里', () => {
		const { board } = boardOf(FOUR);
		const vias = coolingVias(board, AMPS);
		expect(vias.length).toBeGreaterThanOrEqual(4);
		expect(vias.length).toBeLessThanOrEqual(9);
		expect(vias.every(v => v.net === 'GND' && Math.abs(v.x - 24) <= 1.4 - 0.305 && Math.abs(v.y - 20) <= 3 - 0.305)).toBe(true);
		expect(coolingVias({ ...board, vias }, AMPS)).toEqual([]);
		expect(coolingVias(board, [])).toEqual([]);
		// 还放在板子外面的件不打：孔会落在外面
		const [x1, , , y2] = board.outline!;
		expect(coolingVias({ ...board, outline: [x1, y2 + 50, x1 + 20, y2 + 70] }, AMPS)).toEqual([]);
		const tracks = [{ net: 'IN1', layer: 'bottom' as const, x1: 20, y1: 20, x2: 28, y2: 20, width: 0.25 }];
		const left = coolingVias({ ...board, tracks }, AMPS);
		expect(left.length).toBeGreaterThan(0);
		expect(left.every(v => Math.abs(v.y - 20) > 0.305 + 0.125)).toBe(true);
	});

	it('四周都是脚的芯片，肚子底下那块地只打两个孔下到地层；有一面空着的靠铺铜', () => {
		const { board } = boardOf(FOUR);
		const pad = (number: string, net: string, x: number, y: number, size = 0.3) => ({ number, net, x, y, width: size, height: size, layer: 'top' as const });
		const sides = [['1', 'A', 7, 10], ['2', 'B', 13, 10], ['3', 'C', 10, 7], ['4', 'D', 10, 13]] as const;
		const chip = (count: number): Board => ({ ...board, components: [{ ref: 'U2', x: 10, y: 10, angle: 0, side: 'top', pads: [pad('49', 'GND', 10, 10, 5.6), ...sides.slice(0, count).map(([number, net, x, y]) => pad(number, net, x, y))] }] });
		const vias = coolingVias(chip(4), []);
		expect(vias).toHaveLength(2);
		expect(vias.every(v => v.net === 'GND' && Math.abs(v.x - 10) < 2.4 && Math.abs(v.y - 10) < 2.4)).toBe(true);
		expect(coolingVias(chip(3), [])).toEqual([]);
		const tvs: Board = { ...board, components: [{ ref: 'D2', x: 10, y: 10, angle: 0, side: 'top', pads: [pad('1', 'VM', 7, 10, 2.4), pad('2', 'GND', 13, 10, 2.4)] }] };
		expect(coolingVias(tvs, AMPS)).toEqual([]);
	});

	it('散热孔先打好再布线，线绕开它们', () => {
		const { board, snapshot } = boardOf(FOUR);
		const drilled = { ...board, vias: coolingVias(board, AMPS) };
		const plan = routingPlan(createAnalysisContext({ ...snapshot, board: drilled }, resolveConfig({})), AMPS);
		const task = buildRouteTask(drilled, plan, { stitch: 'none', strategy: { nets: layerRules(drilled, AMPS) } });
		const run = createRouteRun(task);
		while (!run.done)
			run.step(500);
		const { check, out } = finish(drilled, task, plan, run.output()!);
		expect(check.open).toEqual([]);
		expect(check.violations).toEqual([]);
		expect(coolingVias({ ...drilled, vias: [], tracks: out.tracks }, AMPS)).toHaveLength(drilled.vias.length);
	});
});

describe('差一丝的间距', () => {
	it('粗线只在挨着别人的那一小段削窄一点，整条线不作废；真挤的不硬削', () => {
		const { board, snapshot } = boardOf(FOUR);
		const pad = (ref: string, net: string, x: number, y: number): Board['components'][number] => ({ ref, x, y, angle: 0, side: 'top', pads: [{ number: '1', net, x, y, width: 0.8, height: 0.8, layer: 'top' }] });
		const near: Board = { ...board, components: [pad('A', 'VM', 5, 10), pad('B', 'VM', 25, 10), pad('C', 'SIG', 15, 11.1), pad('D', 'SIG', 15, 20)], tracks: [], vias: [] };
		const plan = routingPlan(createAnalysisContext({ ...snapshot, board: near }, resolveConfig({})), AMPS);
		const task = buildRouteTask(near, plan, { stitch: 'none', only: ['VM'] } as never);
		const line = (gap: number) => ({ tracks: [{ net: 'VM', layer: 'top' as const, x1: 5, y1: 10, x2: 25, y2: 10, width: 2 * (0.7 - gap) }], vias: [] });
		const { out, check } = shave(near, task, plan, line(task.clearance - 0.009));
		expect(check.violations).toEqual([]);
		expect(check.open.filter(net => net === 'VM')).toEqual([]);
		const widths = out.tracks.map(t => t.width);
		expect(Math.max(...widths) - Math.min(...widths)).toBeLessThan(0.03);
		const thin = out.tracks.filter(t => t.width === Math.min(...widths));
		expect(thin.reduce((sum, t) => sum + t.x2 - t.x1, 0)).toBeLessThan(3);
		expect(shave(near, task, plan, line(0.02)).out.tracks).toHaveLength(1);
	});
});

describe('粗线进焊盘', () => {
	it('从焊盘角上进来的粗线，补到焊盘中心那一截不鼓出焊盘：别的线看不见它，鼓出去就压上了', () => {
		const { board, snapshot } = boardOf(FOUR);
		const pad = (net: string, x: number, y: number, width: number, height: number): BoardPad => ({ number: `${net}${x}`, net, x, y, width, height, layer: 'top' });
		const part = (ref: string, ...pads: BoardPad[]): Board['components'][number] => ({ ref, x: pads[0]!.x, y: pads[0]!.y, angle: 0, side: 'top', pads });
		const fuse = pad('VM', 20, 18.3, 1.73, 1.19);
		const tight: Board = { ...board, components: [part('F1', fuse), part('J1', ...['GND', 'VM', 'SIG'].map((net, i) => pad(net, 20.4 + i * 0.5, 16, 0.3, 1.3))), part('R1', pad('SIG', 21.6, 26, 0.8, 0.8))], tracks: [], vias: [] };
		const plan = routingPlan(createAnalysisContext({ ...snapshot, board: tight }, resolveConfig({})), AMPS);
		const task = buildRouteTask(tight, plan, { stitch: 'none' });
		const run = createRouteRun(task);
		while (!run.done)
			run.step(500);
		const out = run.output()!;
		// 点到大焊盘边的距离，在里面是正的
		const room = (x: number, y: number) => Math.min(fuse.width / 2 - Math.abs(x - fuse.x), fuse.height / 2 - Math.abs(y - fuse.y));
		const inside = out.tracks.filter(t => t.net === 'VM' && room(t.x1, t.y1) > -1e-6 && room(t.x2, t.y2) > -1e-6);
		expect(inside.length).toBeGreaterThan(0);
		for (const t of inside)
			expect(t.width / 2 - Math.min(room(t.x1, t.y1), room(t.x2, t.y2))).toBeLessThanOrEqual(task.srj.minTraceWidth / 2 + 1e-6);
		// 焊盘里那截细，不算电流不够
		const { check } = finish(tight, task, plan, out);
		expect(check.open).toEqual([]);
		expect(check.violations).toEqual([]);
		expect(check.belowCurrentMinimum).toEqual([]);
	});
});

describe('四层板的过孔', () => {
	it('一根线要去第三层时接着用打好的孔，不在旁边再打一个', () => {
		const { board, snapshot } = boardOf(FOUR);
		const pad = (ref: string, x: number, y: number): Board['components'][number] => ({ ref, x, y, angle: 0, side: 'top', pads: [{ number: '1', net: 'SIG', x, y, width: 0.8, height: 0.8, layer: 'top' }] });
		const ring = (x: number, y: number, r: number, layer: CopperLayer) => [[-r, -r, r, -r], [r, -r, r, r], [r, r, -r, r], [-r, r, -r, -r]].map(([x1, y1, x2, y2]) => ({ net: 'WALL', layer, x1: x + x1!, y1: y + y1!, x2: x + x2!, y2: y + y2!, width: 0.2 }));
		const walled: Board = {
			...board,
			components: [pad('A', 10, 10), pad('B', 24, 10), pad('C', 10, 24)],
			tracks: [...ring(10, 10, 1.6, 'top'), ...ring(24, 10, 1.6, 'top'), ...ring(10, 24, 1.6, 'top'), ...ring(24, 10, 2, 'inner2'), ...ring(10, 24, 2, 'bottom')],
			vias: [],
		};
		const plan = routingPlan(createAnalysisContext({ ...snapshot, board: walled }, resolveConfig({})), []);
		const task = buildRouteTask(walled, plan, { stitch: 'none', strategy: { nets: { SIG: { layers: ['top', 'inner2', 'bottom'] } } } });
		const run = createRouteRun(task);
		while (!run.done)
			run.step(500);
		const { check, out } = finish(walled, task, plan, run.output()!);
		expect(check.open).toEqual([]);
		expect(check.violations).toEqual([]);
		expect(out.vias).toHaveLength(3);
	});
});

describe('降压电源一组', () => {
	it('芯片不钻进只放得下它自己的缝：电感和输入电容得贴着它', () => {
		const { board } = boardOf(FOUR);
		const two = (ref: string, a: string, b: string, w: number, h: number): Board['components'][number] => ({ ref, x: 0, y: 0, angle: 0, side: 'top', pads: [a, b].map((net, i) => ({ number: String(i + 1), net, x: (i ? 1 : -1) * (w / 2 - w / 6), y: 0, width: w / 3, height: h, layer: 'top' as const })) });
		const chip: Board['components'][number] = { ref: 'U1', x: 0, y: 0, angle: 0, side: 'top', pads: ['VM', 'GND', 'SW', 'BST', 'FB', 'EN'].map((net, i) => ({ number: String(i + 1), net, x: i < 3 ? -1.1 : 1.1, y: (i % 3 - 1) * 0.95, width: 1, height: 0.6, layer: 'top' as const })) };
		const block = (ref: string, x: number, y: number, w: number, h: number): Board['components'][number] => ({ ref, x, y, angle: 0, side: 'top', pads: [{ number: '1', net: ref, x: 0, y: 0, width: w, height: h, layer: 'top' }] });
		const walls = [block('W1', 14, 34, 24, 9), block('W2', 14, 19.5, 24, 9), block('W3', 14, 8, 24, 9)];
		const plug = two('J1', 'VM', 'GND', 3, 3);
		const full: Board = { ...board, outline: [0, 0, 50, 40], components: [chip, two('L1', 'SW', '5V', 7, 6.6), two('C1', 'VM', 'GND', 2.4, 1.4), two('C2', 'VM', 'GND', 2.4, 1.4), two('C3', '5V', 'GND', 2.4, 1.4), plug, ...walls] };
		const parts = new Map([
			['buck', [{ key: 'U1', ref: 'U1' }, { key: 'L1', ref: 'L1' }, { key: 'C1', ref: 'C1' }, { key: 'C2', ref: 'C2' }, { key: 'C3', ref: 'C3' }]],
			['plug', [{ key: 'X1', ref: 'J1' }]],
			...walls.map(w => [w.ref, [{ key: 'X1', ref: w.ref }]] as [string, Array<{ key: string; ref: string }>]),
		]);
		const roles = new Map(['buck', 'plug', ...walls.map(w => w.ref)].map(id => [id, { category: id === 'buck' ? 'power' as const : 'connector' as const }]));
		const hold = new Map([{ ref: 'J1', x: 4, y: 26.7, angle: 0 }, ...walls.map(w => ({ ref: w.ref, x: w.x, y: w.y, angle: 0 }))].map(r => [r.ref, r]));
		const layout = layoutBricks(full, parts, roles, [[0, 0], [50, 0], [50, 40], [0, 40]], { hold, heavy: ['VM', '5V', 'SW'] });
		expect(layout.unplaced).toEqual([]);
		const at = (ref: string) => layout.requests.find(r => r.ref === ref)!;
		const far = (ref: string) => Math.hypot(at(ref).x - at('U1').x, at(ref).y - at('U1').y);
		expect(far('L1')).toBeLessThan(8);
		expect(Math.min(far('C1'), far('C2'))).toBeLessThan(5);
	});
});

describe('电机驱动芯片的出线', () => {
	it('控制脚朝着主控，正前方留一条过道：一堵上，那几根线怎么布都差一两根', () => {
		const { board } = boardOf(FOUR);
		const row = (nets: string[], x: number, y: number, dx: number, dy: number, w: number, h: number, from: number) => nets.map((net, i) => ({ number: String(from + i), net, x: x + (i - (nets.length - 1) / 2) * dx, y: y + (i - (nets.length - 1) / 2) * dy, width: w, height: h, layer: 'top' as const }));
		const PWM = ['AH', 'BH', 'CH', 'AL', 'BL', 'CL'];
		const chip = (ref: string, pads: BoardPad[]): Board['components'][number] => ({ ref, x: 0, y: 0, angle: 0, side: 'top', pads });
		const quiet = (n: number, from: number) => Array.from({ length: n }, (_, i) => `NC${from + i}`);
		const drv = chip('U2', [...row(PWM, -3, 0, 0, 0.6, 1, 0.3, 1), ...row(['MA', 'MB', 'MC'], 3, 0, 0, 1.2, 1, 0.6, 7), ...row(['VM', 'VM', 'GND', 'CP', 'GND', 'BUCK'], 0, 3, 0.6, 0, 0.3, 1, 10), ...row(['VM', 'GND', 'GND', 'GND', 'VM', 'GND'], 0, -3, 0.6, 0, 0.3, 1, 16)]);
		const mcu = chip('U1', [...row(PWM, 4, 0, 0, 0.8, 1.2, 0.4, 1), ...row([...quiet(6, 0)], -4, 0, 0, 0.8, 1.2, 0.4, 7), ...row(quiet(6, 6), 0, 4, 0.8, 0, 0.4, 1.2, 13), ...row(quiet(6, 12), 0, -4, 0.8, 0, 0.4, 1.2, 19)]);
		const two = (ref: string, a: string, b: string, w: number, h: number) => chip(ref, [a, b].map((net, i) => ({ number: String(i + 1), net, x: (i ? 1 : -1) * w / 3, y: 0, width: w / 3, height: h, layer: 'top' as const })));
		const filler = Array.from({ length: 56 }, (_, i) => two(`R${i + 1}`, `NC${i % 18}`, 'GND', 1.8, 0.9));
		const group = [two('L1', 'BUCK', 'VB', 5, 5), two('C1', 'VM', 'GND', 2, 1.2), two('C2', 'VM', 'GND', 6, 3), two('C3', 'CP', 'VM', 1.8, 0.9)];
		const full: Board = { ...board, components: [mcu, drv, ...group, chip('J1', row(['MA', 'MB', 'MC'], 0, 0, 0, 2.5, 2, 1.8, 1)), ...filler] };
		const parts = new Map([
			['mcu', [{ key: 'U1', ref: 'U1' }, ...filler.map(c => ({ key: c.ref, ref: c.ref }))]],
			['drv', [{ key: 'U1', ref: 'U2' }, ...group.map(c => ({ key: c.ref, ref: c.ref }))]],
			['out', [{ key: 'J1', ref: 'J1' }]],
		]);
		const roles = new Map([['mcu', { category: 'mcu' as const }], ['drv', { category: 'motor' as const }], ['out', { category: 'connector' as const }]]);
		for (const size of [50, 62]) {
			const ring = Array.from({ length: 48 }, (_, i): [number, number] => [size / 2 + size / 2 * Math.cos(i * Math.PI / 24), size / 2 + size / 2 * Math.sin(i * Math.PI / 24)]);
			const layout = layoutBricks(full, parts, roles, ring, { heavy: ['VM', 'MA', 'MB', 'MC'] });
			expect(layout.unplaced).toEqual([]);
			const placed = withMoves(full, layout.requests.map(r => ({ ...r, angle: r.angle ?? 0 }))).components;
			const [u1, u2] = ['U1', 'U2'].map(ref => placed.find(c => c.ref === ref)!);
			const pins = u2!.pads.filter(p => PWM.includes(p.net!));
			const centre = (list: Array<{ x: number; y: number }>) => [list.reduce((s, p) => s + p.x, 0) / list.length, list.reduce((s, p) => s + p.y, 0) / list.length] as const;
			const [mid, face, target] = [centre(u2!.pads), centre(pins), centre(u1!.pads.filter(p => PWM.includes(p.net!)))];
			const way = [face[0] - mid[0], face[1] - mid[1]].map(v => (Math.abs(v) > 1 ? Math.sign(v) : 0));
			expect(way[0]! * (target[0] - mid[0]) + way[1]! * (target[1] - mid[1])).toBeGreaterThan(0);
			const ahead = placed.filter(c => c.ref !== 'U2').flatMap(c => c.pads.filter(q => pins.some((p) => {
				const depth = (q.x - p.x) * way[0]! + (q.y - p.y) * way[1]! - 0.5 - (way[0] ? q.width : q.height) / 2;
				const side = Math.abs((q.x - p.x) * way[1]!) + Math.abs((q.y - p.y) * way[0]!) - (way[0] ? q.height : q.width) / 2;
				return depth > -0.5 && depth < 2.4 && side < 0.1;
			})).map(() => c.ref));
			expect(ahead).toEqual([]);
		}
	});
});

describe('旋钮板的正中间', () => {
	it('磁传感器点名放中间就在正中，主控让开：它要对着电机转轴上的磁铁', () => {
		const chip = (ref: string, w: number, h: number, nets: string[]): Board['components'][number] => ({ ref, x: 0, y: 0, angle: 0, side: 'top', pads: nets.map((net, i) => ({ number: String(i + 1), net, x: -w / 2 + 0.5 + i * 1.3, y: (i % 2 ? 1 : -1) * (h / 2 - 0.4), width: 0.6, height: 0.7, layer: 'top' as const })) });
		const { board } = boardOf(FOUR);
		const knob: Board = { ...board, components: [chip('U1', 16, 13, ['3V3', 'GND', 'SDA', 'SCL', 'PWM']), chip('U2', 5, 6, ['3V3', 'GND', 'SDA', 'SCL']), chip('U3', 10, 7, ['VM', 'GND', 'PWM']), chip('C1', 1.6, 1, ['3V3', 'GND'])] };
		const ring = Array.from({ length: 48 }, (_, i): [number, number] => [33 + 33 * Math.cos(i * Math.PI / 24), 33 + 33 * Math.sin(i * Math.PI / 24)]);
		const parts = new Map([['mcu', [{ key: 'U1', ref: 'U1' }]], ['angle', [{ key: 'U1', ref: 'U2' }, { key: 'C1', ref: 'C1' }]], ['drv', [{ key: 'U1', ref: 'U3' }]]]);
		const roles = new Map([['mcu', { category: 'mcu' as const }], ['angle', { category: 'sensor' as const }], ['drv', { category: 'motor' as const }]]);
		const layout = layoutBricks(knob, parts, roles, ring, { spots: { angle: 'center' }, title: { aspect: 4, height: 8, min: 3 } });
		expect(layout.unplaced).toEqual([]);
		const at = layout.requests.find(r => r.ref === 'U2')!;
		expect(Math.hypot(at.x - 33, at.y - 33)).toBeLessThan(0.8);
		const cap = layout.requests.find(r => r.ref === 'C1')!;
		expect(Math.hypot(cap.x - at.x, cap.y - at.y)).toBeLessThan(6);
		expect(layout.quiet).toBeUndefined();
		const { quiet, requests } = layoutBricks(knob, parts, roles, ring, { spots: { angle: 'center' }, heavy: ['VM'] });
		expect(quiet).toHaveLength(1);
		expect(quiet![0]!.nets).toEqual(['VM']);
		const [x1, y1, x2, y2] = quiet![0]!.box;
		const pads = (ref: string) => withMoves(knob, requests.map(r => ({ ...r, angle: r.angle ?? 0 }))).components.find(c => c.ref === ref)!.pads;
		for (const p of pads('U2'))
			expect(Math.min(p.x - p.width / 2 - x1, x2 - p.x - p.width / 2, p.y - p.height / 2 - y1, y2 - p.y - p.height / 2)).toBeGreaterThan(2.9);
		for (const p of pads('U3'))
			expect(p.x > x1 && p.x < x2 && p.y > y1 && p.y < y2).toBe(false);
	});
});

describe('积木写明大电流', () => {
	const text = (zh: string) => ({ zh, en: zh });
	const driver: Brick = {
		id: 'motor.three-phase',
		version: '0.1.0',
		category: 'motor',
		status: 'draft',
		name: text('三相驱动'),
		summary: text('推动无刷电机'),
		parts: [
			{ key: 'U1', lcsc: 'C1', role: text('驱动'), pins: { VM: 'VM', OUT1: 'A', GND: 'GND' } },
			{ key: 'C1', lcsc: 'C2', role: text('去耦'), pins: { 1: 'VM', 2: 'GND' } },
			{ key: 'J1', lcsc: 'C3', role: text('接电机'), pins: { 1: 'A' } },
		],
		ports: { VM: { kind: 'power-in', net: 'VM', voltage: [4.5, 12], current: 2 }, GND: { kind: 'ground', net: 'GND' } },
	};
	const table = new Map([['C1', [{ number: '1', name: 'VM' }, { number: '2', name: 'OUT1' }, { number: '3', name: 'GND' }]]]);

	it('没写多少安就提出来，写了就放行', () => {
		expect(wiringGaps(driver, table).join()).toMatch(/A carry the motor/);
		expect(wiringGaps({ ...driver, amps: { A: 2 } }, table)).toEqual([]);
	});

	it('降压芯片按功率折算输入电流，没写效率就提出来', () => {
		const buck: Brick = {
			...driver,
			id: 'power.buck',
			category: 'power',
			parts: [
				{ key: 'U1', lcsc: 'C9', role: text('降压'), pins: { VIN: 'VIN', SW: 'SW', GND: 'GND', FB: 'OUT' } },
				{ key: 'C1', lcsc: 'C2', role: text('输入电容'), pins: { 1: 'VIN', 2: 'GND' } },
				{ key: 'L1', lcsc: 'C3', role: text('电感'), pins: { 1: 'SW', 2: 'OUT' } },
			],
			amps: { SW: 2 },
			ports: { VIN: { kind: 'power-in', net: 'VIN', voltage: [4.5, 17], current: 0.001 }, OUT: { kind: 'power-out', net: 'OUT', voltage: 5, current: 2, from: 'VIN', rail: 'V5' }, GND: { kind: 'ground', net: 'GND' } },
		};
		const pins = new Map([['C9', [{ number: '1', name: 'VIN' }, { number: '2', name: 'SW' }, { number: '3', name: 'GND' }, { number: '4', name: 'FB' }]]]);
		const real = { ...buck, ports: { ...buck.ports, OUT: { ...buck.ports.OUT, efficiency: 0.9 } } } as Brick;
		expect(wiringGaps(buck, pins).join()).toMatch(/efficiency/);
		expect(wiringGaps(real, pins)).toEqual([]);
		const pd: Brick = { ...driver, id: 'power.pd', category: 'power', parts: [{ key: 'J1', lcsc: 'C3', role: text('座'), pins: { 1: 'V12', 2: 'GND' } }], ports: { OUT: { kind: 'power-out', net: 'V12', voltage: 12, current: 3, rail: 'V12' }, GND: { kind: 'ground', net: 'GND' } } };
		const load: Brick = { ...driver, id: 'light.load', category: 'light', parts: [{ key: 'R1', lcsc: 'C2', role: text('负载'), pins: { 1: 'V', 2: 'GND' } }], ports: { V: { kind: 'power-in', net: 'V', voltage: [4.5, 5.5], current: 1.8 }, GND: { kind: 'ground', net: 'GND' } } };
		const currents = (brick: Brick) => planDesign({ instances: [{ id: 'pd', brick: pd.id }, { id: 'buck', brick: brick.id }, { id: 'load', brick: load.id }], links: [{ from: 'pd.OUT', to: 'buck.VIN' }, { from: 'buck.OUT', to: 'load.V' }] }, id => [pd, brick, load].find(b => b.id === id)).currents;
		expect(currents(buck).V12).toBeCloseTo(1.8, 1);
		expect(currents(real).V12).toBeCloseTo(1.8 * 5 / 12 / 0.9, 1);
		expect(currents(real)).toMatchObject({ V5: 1.8, BUCK_SW: 2 });
		expect(validateBrick({ ...real, ports: { ...real.ports, OUT: { ...real.ports.OUT, efficiency: 88 } } }).join()).toMatch(/efficiency/);
	});

	it('写了不存在的线、离谱的数，挡住', () => {
		expect(validateBrick({ ...driver, amps: { A: 2 } })).toEqual([]);
		expect(validateBrick({ ...driver, amps: { B: 2 } }).join()).toMatch(/no part is wired/);
		expect(validateBrick({ ...driver, amps: { A: 90 } }).join()).toMatch(/amps/);
	});

	it('方案把它换成图上的网络名，电流改了证据作废，没写的老积木指纹不变', async () => {
		const usb = builtinLibrary().get('power.usb-c-5v')!;
		const own = { ...driver, amps: { A: 2 } };
		const plan = planDesign({ instances: [{ id: 'usb', brick: usb.id }, { id: 'drv', brick: own.id }] }, id => (id === own.id ? own : builtinLibrary().get(id)));
		expect(plan.currents).toMatchObject({ DRV_A: 2, VBUS: 2 });
		expect(await brickHash(own)).not.toBe(await brickHash(driver));
		expect(await brickHash({ ...driver, amps: undefined })).toBe(await brickHash(driver));
	});
});
