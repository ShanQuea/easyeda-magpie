import type { RoutingPlan } from '@jlc-magpie/core';
import type { Snapshot } from '@jlc-magpie/model';
import type { RouteStrategy } from '../src';
import { createAnalysisContext, resolveConfig, routingPlan } from '@jlc-magpie/core';
import { describe, expect, it } from 'vitest';
import { BoardBuilder, SnapshotBuilder } from '../../core/test/builder';
import { buildRouteTask, checkRouting, convert, createRouteRun, faults, finish, GridRun, groundPaths, mergeRepair, octilinear, outsideObstacles, planRepair, pourConnectivity, relieve, RouteRun, sameLayerGroundBridges, segmentInShape, spansAt, tighten, withRouting } from '../src';
import { shave } from '../src/repair';
import { routingAngles } from '../src/tighten';

function board(): Snapshot {
	const s = new SnapshotBuilder()
		.ic('U1', { SW: 'SW', VIN: 'VBAT', GND: 'GND', FB: 'FB' }, { params: { 'Output Current': '2A' } })
		.part('inductor', 'L1', ['SW', '+3V3'])
		.r('R1', '10k', 'SIG', 'GND')
		.r('R2', '10k', 'SIG', '+3V3')
		.build();
	return new BoardBuilder(s)
		.outline(0, 0, 20, 10)
		.place('U1', 4, 5, { 1: [0, -1], 2: [0, 0], 3: [0, 1], 4: [1, 0] })
		.place('L1', 9, 5)
		.place('R1', 14, 3)
		.place('R2', 14, 7)
		.track('GND', 'bottom', 1, 1, 19, 1, 0.5)
		.via('GND', 2, 2)
		.build();
}

const planOf = (s: Snapshot, overrides = []): RoutingPlan => routingPlan(createAnalysisContext(s, resolveConfig({ rails: { VBAT: '12V' } })), overrides);

describe('布线器输入', () => {
	it('每条连接都带计划线宽，几个间距字段都补上，不留给布线器默认的 0.1', () => {
		const s = board();
		const plan = planOf(s);
		const { srj, clearance } = buildRouteTask(s.board!, plan);
		expect(srj.connections.length).toBeGreaterThan(0);
		for (const c of srj.connections)
			expect(c.nominalTraceWidth).toBe(plan.nets.find(n => n.net === c.name)!.width);
		expect(srj.minTraceWidth).toBeLessThanOrEqual(Math.min(...srj.connections.map(c => c.nominalTraceWidth)));
		for (const k of ['defaultObstacleMargin', 'minTraceToPadEdgeClearance', 'minPadEdgeToPadEdgeClearance', 'minViaEdgeToPadEdgeClearance', 'minViaHoleEdgeToViaHoleEdgeClearance', 'minTraceToHoleEdgeClearance'] as const)
			expect(srj[k]).toBe(clearance);
	});

	it('铺铜的地不布，它原有的线和过孔变成障碍；零尺寸焊盘给个占位尺寸并记下来', () => {
		const s = board();
		s.board!.pours.push({ net: 'GND', layer: 'bottom', bbox: [0, 0, 20, 10] });
		s.board!.components[2]!.pads[0]!.width = 0;
		const task = buildRouteTask(s.board!, planOf(s));
		expect(task.pour).toContain('GND');
		expect(task.srj.connections.map(c => c.name)).not.toContain('GND');
		expect(task.srj.obstacles.some(o => o.connectedTo[0] === 'GND' && o.layers.length === 1 && o.layers[0] === 'bottom' && o.width > 10)).toBe(true);
		expect(task.srj.obstacles.some(o => o.connectedTo[0] === 'GND' && o.layers.length === 2)).toBe(true);
		expect(task.notes.join()).toContain('1 pads with no size');
		expect(task.srj.obstacles.every(o => o.width > 0 && o.height > 0)).toBe(true);
	});

	it('开关节点的焊盘放大一圈，别的线离它远一点；紧挨着别的脚的不放大', () => {
		const s = board();
		const plan = planOf(s, [{ net: 'SW', class: 'switch-node' }] as never);
		expect(plan.noisy).toContain('SW');
		const { srj } = buildRouteTask(s.board!, plan);
		const sw = (ref: string) => {
			const pad = s.board!.components.find(c => c.ref === ref)!.pads.find(p => p.net === 'SW')!;
			return srj.obstacles.find(o => o.connectedTo[0] === 'SW' && Math.hypot(o.center.x - pad.x, o.center.y - pad.y) < 1e-6)!.width;
		};
		expect(sw('L1')).toBeCloseTo(0.8 + 2 * plan.keepAway);
		expect(sw('U1')).toBeCloseTo(0.8);
	});

	it('差分对按计划的对内间距交给布线器', () => {
		const s = board();
		const plan = planOf(s, [{ net: 'SIG', pairWith: '+3V3', width: 0.2, pairGap: 0.16, lengthTolerance: 0.3 }] as never);
		const { srj } = buildRouteTask(s.board!, plan);
		expect(srj.differentialPairs?.[0]).toMatchObject({ connectionNames: ['SIG', '+3V3'], traceGap: 0.16, lengthTolerance: 0.3 });
		expect(createRouteRun(buildRouteTask(s.board!, plan))).toBeInstanceOf(RouteRun);
	});

	it('只识别出差分对但未给间距或时序要求时，不暗中套用固定耦合参数', () => {
		const source = new SnapshotBuilder().part('connector', 'J1', ['DP', 'DN']).part('connector', 'J2', ['DP', 'DN']).build();
		const s = new BoardBuilder(source).outline(0, 0, 20, 8).place('J1', 2, 4, { 1: [0, 0.2], 2: [0, -0.2] }).place('J2', 18, 4, { 1: [0, 0.2], 2: [0, -0.2] }).build();
		const plan = planOf(s, [{ net: 'DP', pairWith: 'DN' }] as never);
		const task = buildRouteTask(s.board!, plan);
		expect(task.srj.differentialPairs).toBeUndefined();
		expect(createRouteRun(task)).toBeInstanceOf(GridRun);
		expect(task.notes.join()).toContain('pairGap or lengthTolerance is unset');
		expect(task.strategy?.order).toEqual(expect.arrayContaining(['DP', 'DN']));
	});

	it('把特殊网络和用户点名顺序传成实际布线优先级', () => {
		const s = new SnapshotBuilder().part('connector', 'J1', ['CLK', 'SIG']).part('connector', 'J2', ['CLK', 'SIG']).build();
		const b = new BoardBuilder(s).outline(0, 0, 20, 10).place('J1', 2, 5, { 1: [0, 0], 2: [0, 1] }).place('J2', 18, 5, { 1: [0, 0], 2: [0, 1] }).build();
		const plan = planOf(b, [{ net: 'CLK', class: 'clock' }] as never);
		const task = buildRouteTask(b.board!, plan, { strategy: { order: ['SIG'] } });
		expect(task.strategy?.order).toEqual(['SIG', 'CLK']);
	});
});

describe('布线结果', () => {
	it('连接名带后缀的还原成网络名，导线按相邻点连、过孔单独列', () => {
		const s = board();
		const task = buildRouteTask(s.board!, planOf(s));
		const out = convert([{ connection_name: 'SIG_mst0', route: [
			{ route_type: 'wire', x: 14, y: 3, width: 0.2, layer: 'top' },
			{ route_type: 'wire', x: 15, y: 3, width: 0.2, layer: 'top' },
			{ route_type: 'via', x: 15, y: 3, from_layer: 'top', to_layer: 'bottom' },
			{ route_type: 'wire', x: 15, y: 3, width: 0.2, layer: 'bottom' },
			{ route_type: 'wire', x: 15, y: 7, width: 0.2, layer: 'bottom' },
		] }], task);
		expect(out.tracks.map(t => [t.net, t.layer])).toEqual([['SIG', 'top'], ['SIG', 'bottom']]);
		expect(out.vias).toMatchObject([{ net: 'SIG', x: 15, y: 3, diameter: task.viaDiameter }]);
	});

	it('验收：连通、贴着别的网络、比计划窄都查得出来', () => {
		const s = board();
		const plan = planOf(s);
		const task = buildRouteTask(s.board!, plan);
		const pad = (ref: string, n: string) => s.board!.components.find(c => c.ref === ref)!.pads.find(p => p.number === n)!;
		const [a, b] = [pad('R1', '1'), pad('R2', '1')];
		const ok = checkRouting(s.board!, task, plan, { tracks: [{ net: 'SIG', layer: 'top', x1: a.x, y1: a.y, x2: b.x, y2: b.y, width: 0.1 }], vias: [] });
		expect(ok.open).not.toContain('SIG');
		expect(ok.narrow).toMatchObject([{ net: 'SIG', width: 0.1 }]);
		const bad = checkRouting(s.board!, task, plan, { tracks: [{ net: 'SIG', layer: 'top', x1: a.x, y1: a.y, x2: pad('R1', '2').x, y2: a.y, width: 0.2 }], vias: [] });
		expect(bad.violations.some(v => v.nets.includes('SIG') && v.gap < task.clearance)).toBe(true);
		expect(bad.open).toContain('SIG');
	});

	it('没接网络的焊盘也算铜，贴太近要报', () => {
		const s = board();
		const plan = planOf(s);
		const task = buildRouteTask(s.board!, plan);
		const loose = s.board!.components.find(c => c.ref === 'R1')!.pads.find(p => p.number === '2')!;
		delete loose.net;
		const near = checkRouting(s.board!, task, plan, { tracks: [{ net: 'SIG', layer: 'top', x1: loose.x, y1: loose.y - 2, x2: loose.x, y2: loose.y + 2, width: 0.2 }], vias: [] });
		expect(near.violations.map(v => v.nets)).toContainEqual(expect.arrayContaining(['SIG', 'R1.2 (no net)']));
	});
});

describe('45° 整理', () => {
	const angled = (t: { x1: number; y1: number; x2: number; y2: number }) => {
		const [ax, ay] = [Math.abs(t.x2 - t.x1), Math.abs(t.y2 - t.y1)];
		return ax < 1e-3 || ay < 1e-3 || Math.abs(ax - ay) < 1e-3;
	};

	it('任意角度的斜线折成直线加 45°，端点不变', () => {
		const s = board();
		const task = buildRouteTask(s.board!, planOf(s));
		const out = octilinear(s.board!, task, { tracks: [{ net: 'SIG', layer: 'top', x1: 12, y1: 5, x2: 16, y2: 6, width: 0.2 }], vias: [] });
		expect(out.fixed).toBe(1);
		expect(out.tracks).toHaveLength(2);
		expect(out.tracks.every(angled)).toBe(true);
		expect([out.tracks[0]!.x1, out.tracks[0]!.y1, out.tracks[1]!.x2, out.tracks[1]!.y2]).toEqual([12, 5, 16, 6]);
	});

	it('两种折法都会碰到别的网络就保留原样', () => {
		const s = board();
		const task = buildRouteTask(s.board!, planOf(s));
		s.board!.tracks.push({ net: 'X1', layer: 'top', x1: 12, y1: 6, x2: 13, y2: 6, width: 0.2 }, { net: 'X2', layer: 'top', x1: 15, y1: 5, x2: 16, y2: 5, width: 0.2 });
		const out = octilinear(s.board!, task, { tracks: [{ net: 'SIG', layer: 'top', x1: 12, y1: 5, x2: 16, y2: 6, width: 0.2 }], vias: [] });
		expect(out.kept).toBe(1);
		expect(out.tracks).toHaveLength(1);
	});
});

describe('线宽调整', () => {
	it('电源线只在障碍附近收窄，长直线两端保留目标宽度', () => {
		const source = new SnapshotBuilder().part('connector', 'J1', ['VIN']).part('connector', 'J2', ['VIN']).build();
		const input = new BoardBuilder(source).outline(0, 0, 24, 12).place('J1', 2, 6, { 1: [0, 0] }).place('J2', 22, 6, { 1: [0, 0] }).track('OTHER', 'top', 12, 6.55, 12, 7.55, 0.2).build();
		const pcb = input.board!;
		const plan = planOf(input, [{ net: 'VIN', class: 'power', width: 1.2 }] as never);
		const task = buildRouteTask(pcb, plan);
		const raw = { tracks: [{ net: 'VIN', layer: 'top', x1: 2, y1: 6, x2: 22, y2: 6, width: 0.3 }], vias: [] };
		const result = relieve(pcb, task, plan, raw);
		expect(result.tracks.map(track => track.width)).toEqual([1.2, expect.any(Number), 1.2]);
		expect(result.tracks[1]!.width).toBeLessThan(1.2);
		const check = checkRouting(pcb, task, plan, result);
		expect(check.open).toEqual([]);
		expect(check.violations).toEqual([]);
		expect(check.narrow[0]!.length).toBeLessThan(3);
		const stricter = { ...plan, nets: plan.nets.map(net => net.net === 'VIN' ? { ...net, minWidth: 1 } : net) };
		expect(checkRouting(pcb, task, stricter, result).belowCurrentMinimum).toMatchObject([{ minimum: 1, track: { net: 'VIN' } }]);
	});

	it('空旷处加宽回计划宽度，挤的地方收窄到刚好够间距，不低于最小线宽', () => {
		const s = board();
		const plan = planOf(s, [{ net: 'SIG', width: 0.6 }] as never);
		const task = buildRouteTask(s.board!, plan);
		const r2 = s.board!.components.find(c => c.ref === 'R2')!.pads[1]!;
		const out = relieve(s.board!, task, plan, { vias: [], tracks: [
			{ net: 'SIG', layer: 'top', x1: 10, y1: 9, x2: 12, y2: 9, width: plan.defaults.minWidth },
			{ net: 'SIG', layer: 'top', x1: r2.x - 2, y1: r2.y + 0.4 + task.clearance + 0.15, x2: r2.x + 2, y2: r2.y + 0.4 + task.clearance + 0.15, width: 0.6 },
		] });
		expect(out.tracks[0]!.width).toBe(0.6);
		expect(out.tracks[1]!.width).toBeLessThan(0.6);
		expect(out.tracks[1]!.width).toBeGreaterThanOrEqual(plan.defaults.minWidth);
		expect(out.narrowed).toMatchObject([{ net: 'SIG', planned: 0.6 }]);
		expect(checkRouting(s.board!, task, plan, out).violations).toEqual([]);
	});
});

describe('线宽调整：规则本来就细的网络', () => {
	it('计划比最小线宽还细（差分对规则）就按计划，放不下也不比布线器给的宽', () => {
		const s = board();
		const plan = planOf(s);
		const thin = plan.defaults.minWidth / 2;
		const p2 = { ...plan, nets: plan.nets.map(n => n.net === 'SIG' ? { ...n, width: thin } : n) };
		const task = buildRouteTask(s.board!, p2);
		const r2 = s.board!.components.find(c => c.ref === 'R2')!.pads[1]!;
		const y = r2.y + r2.height / 2 + task.clearance + thin / 2;
		const out = relieve(s.board!, task, p2, { vias: [], tracks: [{ net: 'SIG', layer: 'top', x1: r2.x - 2, y1: y, x2: r2.x + 2, y2: y, width: thin }] });
		expect(out.tracks[0]!.width).toBeCloseTo(thin, 3);
		expect(checkRouting(s.board!, task, p2, out).violations).toEqual([]);
	});
});

describe('拆线重布', () => {
	it('只拆验收不过的网络，别的新线留着当障碍，间距补上这次差的那点', () => {
		const s = board();
		const plan = planOf(s);
		const task = buildRouteTask(s.board!, plan);
		const pad = (ref: string, n: string) => s.board!.components.find(c => c.ref === ref)!.pads.find(p => p.number === n)!;
		const [a, b] = [pad('R1', '1'), pad('R2', '1')];
		const good = { net: '+3V3', layer: 'top', x1: pad('L1', '2').x, y1: pad('L1', '2').y, x2: pad('R2', '2').x, y2: pad('R2', '2').y, width: 0.2 };
		const out = { tracks: [good, { net: 'SIG', layer: 'top', x1: a.x, y1: a.y, x2: pad('R1', '2').x, y2: a.y, width: 0.2 }], vias: [] };
		const raw = checkRouting(s.board!, task, plan, out);
		const check = { ...raw, open: raw.open.filter(n => n === 'SIG'), violations: raw.violations.filter(v => v.fresh.includes('SIG')) };
		const repair = planRepair(s.board!, task, plan, out, check)!;
		expect(repair.reasons.get('SIG')).toBeDefined();
		expect(repair.task.nets).toContain('SIG');
		expect(repair.task.nets).not.toContain('+3V3');
		expect(repair.keep.tracks).toEqual([good]);
		expect(repair.task.clearance).toBeGreaterThan(task.clearance);
		// 留下的 +3V3 新线进了障碍
		const of3v3 = (t: typeof task) => t.srj.obstacles.filter(o => o.connectedTo[0] === '+3V3').length;
		expect(of3v3(repair.task)).toBeGreaterThan(of3v3(task));
		const merged = mergeRepair(repair, { tracks: [{ net: 'SIG', layer: 'top', x1: a.x, y1: a.y, x2: b.x, y2: b.y, width: 0.2 }], vias: [] });
		expect(merged.tracks).toHaveLength(2);
		const after = finish(s.board!, task, plan, merged).check;
		expect(after.open).not.toContain('SIG');
		expect(faults(check)).toBeGreaterThan(0);
	});

	it('都过了就不用重布', () => {
		const s = board();
		const plan = planOf(s);
		const task = buildRouteTask(s.board!, plan);
		const out = { tracks: [], vias: [] };
		const check = { ...checkRouting(s.board!, task, plan, out), open: [], violations: [] };
		expect(planRepair(s.board!, task, plan, out, check)).toBeUndefined();
	});
});

describe('真跑一遍', () => {
	it('小板能布完，进度走到 1，结果验收通过', () => {
		const s = board();
		const plan = planOf(s);
		const task = buildRouteTask(s.board!, plan);
		const run = createRouteRun(task);
		expect(run).toBeInstanceOf(GridRun);
		const phases = new Set<string>();
		while (!run.done)
			phases.add(run.step(1).phase);
		expect(run.error).toBeUndefined();
		expect(run.progress().progress).toBe(1);
		expect(phases.size).toBeGreaterThan(1);
		const out = relieve(s.board!, task, plan, run.output()!);
		expect(out.tracks.every(t => t.width >= plan.defaults.minWidth - 1e-9)).toBe(true);
		const c = checkRouting(s.board!, task, plan, out);
		expect(c.open).toEqual([]);
	}, 60_000);

	it('两端各一个焊盘的差分网由容量路由器成对布线', () => {
		const source = new SnapshotBuilder().part('connector', 'J1', ['DP', 'DN']).part('connector', 'J2', ['DP', 'DN']).build();
		const s = new BoardBuilder(source).outline(0, 0, 20, 8).place('J1', 2, 4, { 1: [0, 0.2], 2: [0, -0.2] }).place('J2', 18, 4, { 1: [0, 0.2], 2: [0, -0.2] }).build();
		for (const part of s.board!.components) {
			for (const pad of part.pads) {
				pad.width = 0.2;
				pad.height = 0.2;
			}
		}
		const plan = planOf(s, [{ net: 'DP', pairWith: 'DN', width: 0.2, pairGap: 0.2, lengthTolerance: 1.27 }] as never);
		const task = buildRouteTask(s.board!, plan);
		expect(task.srj.differentialPairs).toHaveLength(1);
		const run = new RouteRun(task);
		while (!run.done)
			run.step(1000);
		expect(run.error).toBeUndefined();
		const out = run.output()!;
		expect(out.tracks.length).toBeGreaterThan(0);
		expect(new Set(out.tracks.map(track => track.net))).toEqual(new Set(['DP', 'DN']));
		const routeLength = (net: string) => out.tracks.filter(track => track.net === net).reduce((sum, track) => sum + Math.hypot(track.x2 - track.x1, track.y2 - track.y1), 0);
		expect(Math.abs(routeLength('DP') - routeLength('DN'))).toBeLessThanOrEqual(1.27);
		const done = finish(s.board!, task, plan, out);
		expect(done.check.open).toEqual([]);
		expect(done.check.violations).toEqual([]);
	}, 60_000);
});

it('间距只差一丝：最细的线也能在那儿再削一小截，削到板子规则许的为止', () => {
	const s = board();
	const b = { ...s.board!, components: [], tracks: [{ net: 'OTHER', layer: 'top' as const, x1: 10, y1: 5, x2: 10.1, y2: 5, width: 0.3 }], vias: [] };
	const plan = planOf(s);
	const base = buildRouteTask(s.board!, plan);
	const task = { ...base, clearance: 0.152, srj: { ...base.srj, minTraceWidth: 0.1524 } };
	// 差 0.004mm
	const out = { tracks: [{ net: 'SIG', layer: 'top' as const, x1: 6, y1: 5.15 + 0.148 + 0.0762, x2: 14, y2: 5.15 + 0.148 + 0.0762, width: 0.1524 }], vias: [] };
	const withRule = (min: number) => shave({ ...b, rules: { ...b.rules, track: { min, default: 0.254 } } } as never, task, plan, out);
	const fixed = withRule(0.127);
	expect(fixed.check.violations).toEqual([]);
	expect(Math.min(...fixed.out.tracks.map(t => t.width))).toBeGreaterThan(0.14);
	expect(withRule(0.1524).check.violations.length).toBeGreaterThan(0);
});

/** 只有 0/45/90° 的段 */
it('怪角度的线段报出长度，焊盘口上的一小截和长斜线分得开', () => {
	const line = (x2: number, y2: number) => ({ net: 'A', layer: 'top', width: 0.2, x1: 0, y1: 0, x2, y2 });
	const lengths = routingAngles(board().board!, { tracks: [line(0.18, 0.1), line(5, 2), line(3, 3)], vias: [] }).filter(i => i.type === 'segment').map(i => i.length);
	expect(lengths).toEqual([0.21, 5.39]);
});

function octilinearOnly(tracks: Array<{ x1: number; y1: number; x2: number; y2: number }>): boolean {
	return tracks.every((t) => {
		const ax = Math.abs(t.x2 - t.x1);
		const ay = Math.abs(t.y2 - t.y1);
		return ax < 1e-6 || ay < 1e-6 || Math.abs(ax - ay) < 1e-6;
	});
}

describe('网格布线器', () => {
	it('keeps a straight route on its pad layer even when the preferred layer directions favor switching twice', () => {
		const source = new SnapshotBuilder().part('connector', 'J1', ['A']).part('connector', 'J2', ['A']).build();
		const board = new BoardBuilder(source).outline(0, 0, 31, 10).place('J1', 2, 5, { 1: [0, 0] }).place('J2', 29, 5, { 1: [0, 0] }).build().board!;
		const plan = planOf({ ...source, board });
		const task = buildRouteTask(board, plan, { strategy: { directions: { top: 'vertical', bottom: 'horizontal' } } });
		const run = new GridRun(task);
		while (!run.done)
			run.step(1000);
		const result = finish(board, task, plan, run.output()!);
		expect(result.out.vias).toEqual([]);
		expect(result.check.open).toEqual([]);
		expect(result.check.violations).toEqual([]);
		expect(result.angles).toEqual([]);
		expect(result.out.tracks).toEqual(expect.arrayContaining([expect.objectContaining({ net: 'A', layer: 'top' })]));
	});

	it('顶层有合理绕行空间时保持同层，线角和间距通过验收', () => {
		const source = new SnapshotBuilder().part('connector', 'J1', ['A']).part('connector', 'J2', ['A']).build();
		const board = new BoardBuilder(source).outline(0, 0, 24, 14).place('J1', 2, 7, { 1: [0, 0] }).place('J2', 22, 7, { 1: [0, 0] }).track('WALL', 'top', 12, 4, 12, 10, 0.3).build();
		const plan = planOf(board);
		const task = buildRouteTask(board.board!, plan);
		const run = new GridRun(task);
		while (!run.done)
			run.step(1000);
		const result = finish(board.board!, task, plan, run.output()!);
		expect(result.out.vias).toEqual([]);
		expect(result.check.open).toEqual([]);
		expect(result.check.violations).toEqual([]);
		expect(result.angles).toEqual([]);
		expect(octilinearOnly(result.out.tracks)).toBe(true);
	});

	it('别的网络的过孔挡着，挤得开就不算死路；自己的、固定的照旧离开孔距', () => {
		const source = new SnapshotBuilder().part('connector', 'J1', ['A']).part('connector', 'J2', ['A']).part('connector', 'J3', ['B']).part('connector', 'J4', ['B']).build();
		const board = new BoardBuilder(source).outline(0, 0, 24, 22).place('J1', 2, 11, { 1: [0, 0] }).place('J2', 22, 11, { 1: [0, 0] }).place('J3', 2, 2, { 1: [0, 0] }).place('J4', 6, 2, { 1: [0, 0] }).track('WALL', 'top', 12, 3, 12, 19, 0.3).via('WALL', 12, 19).build();
		const run = new GridRun(buildRouteTask(board.board!, planOf(board))) as any;
		while (!run.done)
			run.step(1000);
		const id = (net: string) => run.netNames.indexOf(net) as number;
		const via = run.routes.get(id('A')).vias[0] as number;
		const beside = (net: string, cell: number, soft: boolean) => run.viaBlocked(id(net), 0, cell, soft, 2) as number;
		expect(beside('B', via + 1, true)).toBeLessThan(Infinity);
		expect(beside('B', via + 1, false)).toBe(Infinity);
		expect(beside('A', via + 1, true)).toBe(Infinity);
		const fixed = Math.round((19 - run.y0) / run.pitch) * run.nx + Math.round((12 - run.x0) / run.pitch);
		expect(beside('B', fixed + 2, true)).toBe(Infinity);
	});

	it.each([1, 2])('同层要绕远时用 %i 个过孔缩短路线，并通过线角和间距验收', (viaCount) => {
		const source = new SnapshotBuilder().part('connector', 'J1', ['A']).part('connector', 'J2', ['A']).build();
		const drill = viaCount === 1 ? 0.3 : undefined;
		const board = new BoardBuilder(source).outline(0, 0, 24, 22).place('J1', 2, 11, { 1: [0, 0] }).place('J2', 22, 11, { 1: [0, 0] }, drill).track('WALL', 'top', 12, 3, 12, 19, 0.3).build();
		const plan = planOf(board);
		const route = (strategy?: RouteStrategy) => {
			const task = buildRouteTask(board.board!, plan, { strategy });
			const run = new GridRun(task);
			while (!run.done)
				run.step(1000);
			return finish(board.board!, task, plan, run.output()!);
		};
		const sameLayer = route({ nets: { A: { maxVias: 0 } } });
		const balanced = route();
		const length = (result: typeof balanced) => result.out.tracks.reduce((total, track) => total + Math.hypot(track.x2 - track.x1, track.y2 - track.y1), 0);
		expect(sameLayer.check.open).toEqual([]);
		expect(sameLayer.out.vias).toEqual([]);
		expect(balanced.out.vias).toHaveLength(viaCount);
		expect(length(balanced)).toBeLessThan(length(sameLayer) * 0.8);
		expect(balanced.check.open).toEqual([]);
		expect(balanced.check.violations).toEqual([]);
		expect(balanced.angles).toEqual([]);
	});

	it('电源保留全宽，绕过只允许细线直穿的障碍', () => {
		const source = new SnapshotBuilder().part('connector', 'J1', ['VIN']).part('connector', 'J2', ['VIN']).build();
		const builder = new BoardBuilder(source).outline(0, 0, 24, 16).place('J1', 2, 8, { 1: [0, 0] }).place('J2', 22, 8, { 1: [0, 0] });
		const input = builder.track('LOW', 'top', 12, 3, 12, 7.55, 0.3).track('HIGH', 'top', 12, 8.45, 12, 13, 0.3).build();
		const pcb = input.board!;
		pcb.copperLayers = ['top'];
		const plan = planOf(input, [{ net: 'VIN', class: 'power', width: 1.2 }] as never);
		const task = buildRouteTask(pcb, plan);
		const run = new GridRun(task);
		while (!run.done)
			run.step(1000);
		const done = finish(pcb, task, plan, run.output()!);
		expect(task.preferFullWidth).toContain('VIN');
		expect(done.out.tracks.length).toBeGreaterThan(0);
		expect(done.check.open).toEqual([]);
		expect(done.check.violations).toEqual([]);
		expect(done.check.narrow).toEqual([]);
		expect(done.out.tracks.some(track => Math.abs(track.y1 - 8) > 5)).toBe(true);
	});

	it('小板全部布通，只有横、竖、45° 的线，验收没有间距问题', () => {
		const s = board();
		const plan = planOf(s);
		const task = buildRouteTask(s.board!, plan);
		const run = new GridRun(task);
		while (!run.done)
			run.step(1000);
		expect(run.progress().progress).toBe(1);
		expect(run.unrouted).toEqual([]);
		const out = run.output()!;
		expect(octilinearOnly(out.tracks)).toBe(true);
		const c = checkRouting(s.board!, task, plan, out);
		expect(c.open).toEqual([]);
		expect(c.violations).toEqual([]);
		// 布线器画面里有线，界面能画预览
		expect(run.sketch().length).toBeGreaterThan(0);
	});

	it('异形板：板框多边形外面堵上，线绕着 V 形缺口走，不穿到板外', () => {
		const s = new SnapshotBuilder().r('R1', '1k', 'A', 'X').r('R2', '1k', 'A', 'Y').build();
		const b = new BoardBuilder(s).outline(0, 0, 20, 12).place('R1', 2.5, 6).place('R2', 17.5, 6).build();
		const shape: Array<[number, number]> = [[0, 0], [20, 0], [20, 12], [10, 3], [0, 12]];
		b.board!.outlineShape = shape;
		const plan = planOf(b);
		const task = buildRouteTask(b.board!, plan);
		const blocked = (x: number, y: number) => task.srj.obstacles.some(o => o.connectedTo.length === 0 && Math.abs(x - o.center.x) <= o.width / 2 && Math.abs(y - o.center.y) <= o.height / 2);
		expect(blocked(10, 8)).toBe(true);
		expect(blocked(10, 1.5)).toBe(false);
		expect(blocked(2.5, 6)).toBe(false);
		const run = new GridRun(task);
		while (!run.done)
			run.step(1000);
		expect(run.unrouted).toEqual([]);
		const done = finish(b.board!, task, plan, run.output()!);
		const a = done.out.tracks.filter(t => t.net === 'A');
		expect(a.length).toBeGreaterThan(0);
		for (const t of a)
			expect(segmentInShape([t.x1, t.y1], [t.x2, t.y2], shape, t.width / 2)).toBe(true);
	});

	it('板框外的横条：只留整条高度都在板里的那段，相邻对齐的并成一块', () => {
		const diamond: Array<[number, number]> = [[5, 0], [10, 5], [5, 10], [0, 5]];
		expect(spansAt(diamond, 5)).toEqual([[0, 10]]);
		const obstacles = outsideObstacles(diamond, [0, 0, 10, 10], ['top'], 0, 1);
		const covered = (x: number, y: number) => obstacles.some(o => Math.abs(x - o.center.x) <= o.width / 2 && Math.abs(y - o.center.y) <= o.height / 2);
		expect(covered(0.5, 0.5)).toBe(true);
		expect(covered(9.5, 9.5)).toBe(true);
		expect(covered(5, 5)).toBe(false);
		expect(covered(4.6, 0.5)).toBe(true);
		const square = outsideObstacles([[2, 2], [8, 2], [8, 8], [2, 8]], [0, 0, 10, 10], ['top'], 0, 1);
		expect(square.length).toBeLessThan(10);
	});

	it('顶层被别的网络整条挡住时打过孔从底层绕过去', () => {
		const s = new SnapshotBuilder().r('R1', '1k', 'A', 'X').r('R2', '1k', 'A', 'Y').build();
		const b = new BoardBuilder(s).outline(0, 0, 20, 10).place('R1', 4, 5).place('R2', 16, 5).track('WALL', 'top', 10, 0.2, 10, 9.8, 1).build();
		const plan = planOf(b);
		const task = buildRouteTask(b.board!, plan);
		const run = new GridRun(task);
		while (!run.done)
			run.step(1000);
		const out = run.output()!;
		expect(out.vias.filter(v => v.net === 'A').length).toBeGreaterThanOrEqual(2);
		expect(out.tracks.some(t => t.net === 'A' && t.layer === 'bottom')).toBe(true);
		expect(checkRouting(b.board!, task, plan, out).open).toEqual([]);
	});

	it('四层板搜索空的内层铜层，不只在顶底层找路', () => {
		const source = new SnapshotBuilder().part('connector', 'J1', ['SIG']).part('connector', 'J2', ['SIG']).build();
		const b = new BoardBuilder(source).outline(0, 0, 24, 14).place('J1', 2, 7, { 1: [0, 0] }, 0.3).place('J2', 22, 7, { 1: [0, 0] }, 0.3).track('WALL_TOP', 'top', 12, 0.2, 12, 13.8, 0.3).track('WALL_BOTTOM', 'bottom', 12, 0.2, 12, 13.8, 0.3).build();
		b.board!.copperLayers = ['top', 'inner1', 'inner2', 'bottom'];
		b.board!.layerIds = { top: 1, inner1: 15, inner2: 16, bottom: 2 };
		const plan = planOf(b);
		const task = buildRouteTask(b.board!, plan);
		const run = new GridRun(task);
		while (!run.done)
			run.step(1000);
		const out = run.output()!;
		expect(out.tracks.length).toBeGreaterThan(0);
		expect(out.tracks.every(track => track.layer === 'inner1' || track.layer === 'inner2')).toBe(true);
		expect(checkRouting(b.board!, task, plan, out).open).toEqual([]);
	});

	it('铺铜的地：每个贴片地焊盘拉一小段打过孔下去，过孔不压焊盘；已经缝过的不再缝', () => {
		const s = new SnapshotBuilder().c('C1', '100nF', 'A', 'GND').c('C2', '100nF', 'A', 'GND').build();
		const b = new BoardBuilder(s).outline(0, 0, 20, 10).place('C1', 5, 5).place('C2', 15, 5).build();
		b.board!.pours.push(...['top', 'bottom'].map(layer => ({ net: 'GND', layer, bbox: [0, 0, 20, 10] as [number, number, number, number] })));
		const plan = planOf(b);
		expect(buildRouteTask(b.board!, plan).stitch).toEqual([]);
		const task = buildRouteTask(b.board!, plan, { stitch: 'all' });
		expect(task.stitch.map(p => p.net)).toEqual(['GND', 'GND']);
		const run = new GridRun(task);
		while (!run.done)
			run.step(1000);
		const out = run.output()!;
		const vias = out.vias.filter(v => v.net === 'GND');
		expect(vias).toHaveLength(2);
		const pads = b.board!.components.flatMap(c => c.pads).filter(p => p.net === 'GND');
		for (const v of vias) {
			const gap = Math.min(...pads.map(p => Math.hypot(Math.max(0, Math.abs(v.x - p.x) - p.width / 2), Math.max(0, Math.abs(v.y - p.y) - p.height / 2))));
			expect(gap).toBeGreaterThanOrEqual(v.diameter / 2 - 1e-9);
		}
		expect(checkRouting(b.board!, task, plan, out).violations).toEqual([]);
		b.board!.tracks.push(...out.tracks.filter(t => t.net === 'GND'));
		b.board!.vias.push(...vias);
		expect(buildRouteTask(b.board!, plan).stitch).toEqual([]);
	});

	it('缝合孔可以一个不打，或只打指定的焊盘；只缝不布线也能跑', () => {
		const s = new SnapshotBuilder().c('C1', '100nF', 'A', 'GND').c('C2', '100nF', 'A', 'GND').build();
		const b = new BoardBuilder(s).outline(0, 0, 20, 10).place('C1', 5, 5).place('C2', 15, 5).build();
		b.board!.pours.push(...['top', 'bottom'].map(layer => ({ net: 'GND', layer, bbox: [0, 0, 20, 10] as [number, number, number, number] })));
		const plan = planOf(b);
		expect(buildRouteTask(b.board!, plan, { stitch: 'none' }).stitch).toEqual([]);
		const pad = b.board!.components[1]!.pads.find(p => p.net === 'GND')!;
		const task = buildRouteTask(b.board!, plan, { stitch: [{ net: 'GND', x: pad.x, y: pad.y, layer: pad.layer }], fixedNets: ['A'] });
		expect(task.nets).toEqual([]);
		expect(task.stitch).toHaveLength(1);
		const run = new GridRun(task);
		while (!run.done)
			run.step(1000);
		const vias = run.output()!.vias;
		expect(vias).toHaveLength(1);
		expect(Math.hypot(vias[0]!.x - pad.x, vias[0]!.y - pad.y)).toBeLessThan(3);
	});

	it('铺铜之后找没接到主铜皮的地焊盘，一块孤岛挑一个缝', () => {
		const s = new SnapshotBuilder().c('C1', '100nF', 'A', 'GND').c('C2', '100nF', 'B', 'GND').c('C3', '100nF', 'B', 'GND').r('R1', '1k', 'A', 'GND').build();
		const b = new BoardBuilder(s).outline(0, 0, 40, 20).place('C1', 5, 5).place('C2', 25, 15).place('C3', 28, 15).place('R1', 24, 5).build();
		const box = (x1: number, y1: number, x2: number, y2: number): Array<[number, number]> => [[x1, y1], [x2, y1], [x2, y2], [x1, y2]];
		const gnd = (n: string) => b.board!.components.find(c => c.ref === n)!.pads.find(p => p.net === 'GND')!;
		const r1 = gnd('R1');
		b.board!.pours.push(
			{ net: 'GND', layer: 'top', bbox: [0, 0, 40, 20], fills: [[box(0, 0, 20, 10)], [box(22, 12, 32, 18)]], spokes: [{ x1: r1.x, y1: r1.y, x2: 19.5, y2: r1.y, width: 0.25 }] },
			{ net: 'GND', layer: 'bottom', bbox: [0, 0, 40, 20], fills: [[box(0, 0, 40, 20)]] },
		);
		// 底层整块铜要靠过孔连到顶层主铜皮
		b.board!.vias.push({ net: 'GND', x: 10, y: 8, diameter: 0.6, drill: 0.3 });
		const r = pourConnectivity(b.board!, 'GND')!;
		expect(r.islands).toBe(3);
		expect(r.cut).toHaveLength(1);
		expect(r.cut[0]!.pads.sort()).toEqual([`C2.${gnd('C2').number}`, `C3.${gnd('C3').number}`]);
		expect(r.cut[0]!.stitch).toMatchObject({ net: 'GND', layer: 'top' });
		expect(r.cut[0]!.stitch!.landing).toEqual(b.board!.pours[1]!.fills);
		// 孤岛里打了过孔下到底层就连上了
		b.board!.vias.push({ net: 'GND', x: 27, y: 13, diameter: 0.6, drill: 0.3 });
		expect(pourConnectivity(b.board!, 'GND')!.cut).toEqual([]);
	});

	it('只有同层地铜的断点没有可落地的缝合孔', () => {
		const source = new SnapshotBuilder().part('connector', 'J1', ['GND']).part('connector', 'J2', ['GND']).build();
		const board = new BoardBuilder(source).outline(0, 0, 20, 10).place('J1', 2, 2, { 1: [0, 0] }).place('J2', 16, 6, { 1: [0, 0] }).build().board!;
		board.pours.push({ net: 'GND', layer: 'top', bbox: [0, 0, 8, 8], fills: [[[[0, 0], [8, 0], [8, 8], [0, 8]]]] });
		expect(pourConnectivity(board, 'GND')?.cut).toEqual([{ pads: ['J2.1'] }]);
	});

	it('proposes a rule-checked same-layer ground tie into the existing main fill', () => {
		const source = new SnapshotBuilder().part('connector', 'J1', ['GND']).part('connector', 'U8', ['GND']).build();
		const board = new BoardBuilder(source)
			.outline(0, 0, 20, 10)
			.place('J1', 4, 4, { 1: [0, 0] })
			.place('U8', 9, 4, { 1: [0, 0] })
			.build()
			.board!;
		board.pours.push({ net: 'GND', layer: 'top', bbox: [0, 0, 8, 8], fills: [[[[0, 0], [8, 0], [8, 8], [0, 8]]]] });
		board.rules = { clearance: 0.15, edge: 0.2, hole: 0.2, track: { min: 0.127, default: 0.25 }, via: { diameter: 0.6, drill: 0.3 } };

		const [candidate] = sameLayerGroundBridges(board, 'GND', 0.25, 0.15);
		expect(candidate).toMatchObject({ pads: ['U8.1'], track: { net: 'GND', layer: 'top', width: 0.25 } });
		expect(candidate!.length).toBeCloseTo(1);
		expect(pourConnectivity({ ...board, tracks: [...board.tracks, candidate!.track] }, 'GND')?.cut).toEqual([]);
	});

	it('does not propose a local ground tie through a different-net pad', () => {
		const source = new SnapshotBuilder().part('connector', 'J1', ['GND']).part('connector', 'U8', ['GND']).part('connector', 'J2', ['USB_D']).build();
		const board = new BoardBuilder(source)
			.outline(0, 0, 20, 10)
			.place('J1', 4, 4, { 1: [0, 0] })
			.place('U8', 9, 4, { 1: [0, 0] })
			.place('J2', 8.5, 4, { 1: [0, 0] })
			.build()
			.board!;
		board.pours.push({ net: 'GND', layer: 'top', bbox: [0, 0, 8, 8], fills: [[[[0, 0], [8, 0], [8, 8], [0, 8]]]] });
		board.rules = { clearance: 0.2, edge: 0.2, hole: 0.2, track: { min: 0.127, default: 0.25 }, via: { diameter: 0.6, drill: 0.3 } };

		expect(sameLayerGroundBridges(board, 'GND', 0.25, 0.2)).toEqual([]);
	});

	it('插座定位孔：拉直不切过孔边，验收也查得出离孔太近的线', () => {
		const s = new SnapshotBuilder().part('connector', 'J1', ['A']).part('connector', 'J2', ['A']).part('connector', 'J3', ['']).build();
		const { board } = new BoardBuilder(s).outline(0, 0, 20, 10).place('J1', 3, 3, { 1: [0, 0] }).place('J2', 12, 6, { 1: [0, 0] }).place('J3', 18, 9, { 1: [0, 0] }).build();
		board!.components[2]!.holes = [[7, 2.7, 7.6, 3.3]];
		board!.rules = { clearance: 0.152, hole: 0.3, track: { min: 0.127, default: 0.25 }, via: { diameter: 0.6, drill: 0.3 } };
		const plan = planOf({ ...s, board: board! });
		const task = buildRouteTask(board!, plan);
		const line = (x1: number, y1: number, x2: number, y2: number) => ({ net: 'A', layer: 'top' as const, x1, y1, x2, y2, width: 0.25 });
		const through = { tracks: [line(3, 3, 12, 3), line(12, 3, 12, 6)], vias: [] };
		expect(checkRouting(board!, task, plan, through).violations[0]?.nets).toContain('J3 hole 1');
		// 绕过孔的线拉直以后还得绕着
		const around = { tracks: [line(3, 3, 5, 3), line(5, 3, 5, 5), line(5, 5, 9, 5), line(9, 5, 9, 3), line(9, 3, 12, 3), line(12, 3, 12, 6)], vias: [] };
		expect(checkRouting(board!, task, plan, around).violations).toEqual([]);
		const out = tighten(board!, task, around);
		expect(checkRouting(board!, task, plan, out).violations).toEqual([]);
	});

	it('斜放的焊盘按真实形状算：外接矩形的角碰到铜皮不算接上', () => {
		const source = new SnapshotBuilder().part('connector', 'J1', ['GND']).part('led', 'U8', ['GND']).build();
		const { board } = new BoardBuilder(source).outline(0, 0, 20, 10).place('J1', 3, 5, { 1: [0, 0] }).place('U8', 10, 5, { 1: [0, 0] }).build();
		const [, led] = board!.components;
		Object.assign(led!, { angle: 40 });
		const side = 0.8 * (Math.cos(40 * Math.PI / 180) + Math.sin(40 * Math.PI / 180));
		Object.assign(led!.pads[0]!, { width: side, height: side });
		const corner: Array<[number, number]> = [[0, 0], [9.6, 0], [9.6, 4.6], [0, 9]];
		board!.pours.push({ net: 'GND', layer: 'top', bbox: [0, 0, 9.6, 9], fills: [[corner]] });
		expect(pourConnectivity(board!, 'GND')?.cut.map(g => g.pads)).toEqual([['U8.1']]);
		led!.angle = 0;
		expect(pourConnectivity(board!, 'GND')?.cut).toEqual([]);
	});

	it('地焊盘被别的走线围住：拐弯绕出去，绕不出去就打过孔从另一层走，都不碰别的铜', () => {
		const source = new SnapshotBuilder().part('connector', 'J1', ['GND']).part('connector', 'U8', ['GND']).part('connector', 'J2', ['SIG']).build();
		const base = new BoardBuilder(source)
			.outline(0, 0, 20, 10)
			.place('J1', 3, 5, { 1: [0, 0] })
			.place('U8', 10, 5, { 1: [0, 0] })
			.place('J2', 18, 9, { 1: [0, 0] });
		const board = base.track('SIG', 'top', 8.5, 9.5, 8.5, 3, 0.25).build().board!;
		board.rules = { clearance: 0.15, edge: 0.2, hole: 0.2, holeToHole: 0.3, track: { min: 0.127, default: 0.25 }, via: { diameter: 0.6, drill: 0.3 } };
		const rect = (x1: number, y1: number, x2: number, y2: number): Array<[number, number]> => [[x1, y1], [x2, y1], [x2, y2], [x1, y2]];
		board.pours.push({ net: 'GND', layer: 'top', bbox: [0, 0, 7, 10], fills: [[rect(0, 0, 7, 10)]] });
		const options = { width: 0.25, minWidth: 0.127, clearance: 0.15, via: { diameter: 0.6, drill: 0.3 } };
		const clear = (b: typeof board, path: ReturnType<typeof groundPaths>[number]) => {
			const task = { nets: [] } as never;
			const plan = planOf({ ...source, board: b } as Snapshot);
			return checkRouting({ ...b, tracks: b.tracks }, task, plan, { tracks: path.tracks, vias: path.vias } as never).violations;
		};
		expect(sameLayerGroundBridges(board, 'GND', 0.25, 0.15)).toEqual([]);
		const [bent] = groundPaths(board, 'GND', options);
		expect(bent).toMatchObject({ pads: ['U8.1'], vias: [] });
		expect(bent!.tracks.length).toBeGreaterThan(1);
		expect(clear(board, bent!)).toEqual([]);

		// 四面围死，只有底层有主铜皮能去
		const ring = [[8.5, 3.5, 11.5, 3.5], [11.5, 3.5, 11.5, 6.5], [11.5, 6.5, 8.5, 6.5], [8.5, 6.5, 8.5, 3.5]] as const;
		const boxed = { ...board, tracks: ring.map(([x1, y1, x2, y2]) => ({ net: 'SIG', layer: 'top', x1, y1, x2, y2, width: 0.25 })) } as typeof board;
		boxed.pours = [{ net: 'GND', layer: 'bottom', bbox: [0, 0, 20, 10], fills: [[rect(0, 0, 20, 10)]] }];
		const paths = groundPaths(boxed, 'GND', options);
		const down = paths.find(p => p.pads.includes('U8.1'));
		expect(down?.vias).toHaveLength(1);
		expect(clear(boxed, down!)).toEqual([]);
		const tied = { ...boxed, tracks: [...boxed.tracks, ...paths.flatMap(p => p.tracks)], vias: [...boxed.vias, ...paths.flatMap(p => p.vias)] };
		expect(pourConnectivity(tied, 'GND')?.cut).toEqual([]);
	});

	it('计划线宽进不了密脚就退到最小线宽布通，空旷处再加宽回去', () => {
		const s = new SnapshotBuilder().ic('U1', { 1: 'A', 2: 'B', 3: 'C' }).r('R1', '1k', 'B', 'X').build();
		const b = new BoardBuilder(s).outline(0, 0, 20, 10).place('U1', 4, 5, { 1: [0, -0.5], 2: [0, 0], 3: [0, 0.5] }).place('R1', 16, 5).build();
		const [a, mid, c] = b.board!.components[0]!.pads;
		for (const p of [a!, c!]) {
			p.width = 3;
			p.height = 0.27;
			p.x = 5;
		}
		mid!.width = 1;
		mid!.height = 0.27;
		const plan = planOf(b, [{ net: 'B', width: 0.6 }] as never);
		const task = buildRouteTask(b.board!, plan);
		const run = new GridRun(task);
		while (!run.done)
			run.step(1000);
		expect(run.unrouted).toEqual([]);
		const done = finish(b.board!, task, plan, run.output()!);
		expect(done.check.open).toEqual([]);
		expect(done.check.violations).toEqual([]);
		const widths = done.out.tracks.filter(t => t.net === 'B').map(t => t.width);
		expect(Math.min(...widths)).toBeLessThan(0.6);
		expect(Math.max(...widths)).toBeCloseTo(0.6);
	});

	it('过孔之间孔边留够孔对孔的距离，同网络的也一样', () => {
		const s = new SnapshotBuilder().ic('U1', { 1: 'X', 2: 'GND', 3: 'GND', 4: 'GND', 5: 'Y' }).build();
		const b = new BoardBuilder(s).outline(0, 0, 20, 10).place('U1', 5, 5, { 1: [0, -1], 2: [0, -0.5], 3: [0, 0], 4: [0, 0.5], 5: [0, 1] }).build();
		for (const p of b.board!.components[0]!.pads) {
			p.width = 1;
			p.height = 0.27;
		}
		b.board!.pours.push(...['top', 'bottom'].map(layer => ({ net: 'GND', layer, bbox: [0, 0, 20, 10] as [number, number, number, number] })));
		b.board!.rules = { clearance: 0.15, holeToHole: 0.3, via: { diameter: 0.6, drill: 0.3 } };
		const plan = planOf(b);
		const task = buildRouteTask(b.board!, plan, { stitch: 'all' });
		const run = new GridRun(task);
		while (!run.done)
			run.step(1000);
		const vias = run.output()!.vias;
		expect(vias).toHaveLength(3);
		for (const [i, v] of vias.entries()) {
			for (const w of vias.slice(i + 1))
				expect(Math.hypot(v.x - w.x, v.y - w.y) - v.drill).toBeGreaterThanOrEqual(0.3 - 1e-9);
		}
	});

	it('两根线抢一条只容一根的缝：换方向重来一遍后停下，留住布通的那根', () => {
		const s = new SnapshotBuilder().r('R1', '1k', 'A', 'X').r('R2', '1k', 'A', 'Y').r('R3', '1k', 'B', 'Z').r('R4', '1k', 'B', 'W').build();
		const wall = (b: BoardBuilder, layer: 'top' | 'bottom') => layer === 'top'
			? b.track('W', layer, 6, 0.2, 6, 3.45, 0.4).track('W', layer, 6, 4.55, 6, 7.8, 0.4)
			: b.track('W', layer, 6, 0.2, 6, 7.8, 0.4);
		const b = wall(wall(new BoardBuilder(s).outline(0, 0, 12, 8).place('R1', 3, 2.5).place('R2', 9, 2.5).place('R3', 3, 5.5).place('R4', 9, 5.5), 'top'), 'bottom').build();
		const plan = planOf(b);
		const task = buildRouteTask(b.board!, plan, { strategy: { directions: { top: 'horizontal', bottom: 'vertical' } } });
		const run = new GridRun(task);
		while (!run.done)
			run.step(1000);
		expect(run.unrouted).toHaveLength(1);
		const done = finish(b.board!, task, plan, run.output()!);
		expect(done.check.open).toEqual(run.unrouted);
		expect(done.check.violations).toEqual([]);
		expect((run as unknown as { retried: boolean }).retried).toBe(true);
	});

	it('被固定的铜挡死的网络不重来，别的照样布通', () => {
		const s = new SnapshotBuilder().r('R1', '1k', 'A', 'X').r('R2', '1k', 'A', 'Y').r('R3', '1k', 'B', 'Z').r('R4', '1k', 'B', 'W').build();
		const box = new BoardBuilder(s).outline(0, 0, 20, 20).place('R1', 4, 7).place('R2', 16, 7).place('R3', 4, 13).place('R4', 6, 13);
		for (const layer of ['top', 'bottom'] as const)
			box.track('W', layer, 10, 0.1, 10, 19.9, 0.4);
		const b = box.build();
		const plan = planOf(b);
		const task = buildRouteTask(b.board!, plan, { strategy: { directions: { top: 'horizontal', bottom: 'vertical' } } });
		const run = new GridRun(task);
		while (!run.done)
			run.step(1000);
		expect(run.unrouted).toEqual(['A']);
		expect((run as unknown as { retried: boolean }).retried).toBe(false);
		expect(finish(b.board!, task, plan, run.output()!).check.open).toEqual(['A']);
	});

	const cornered = (room: boolean) => {
		const s = new SnapshotBuilder().c('C1', '100nF', 'S', 'GND').r('R1', '1k', 'A', 'X').r('R2', '1k', 'Y', 'A').build();
		const b = new BoardBuilder(s).outline(0, 0, 20, 20).place('C1', 6, 10).place('R1', 9, 3).place('R2', 7, 17).build();
		const pad = b.board!.components.find(c => c.ref === 'C1')!.pads.find(p => p.net === 'GND')!;
		const [l, r, d, u] = [pad.x - pad.width / 2 - 0.35, pad.x + pad.width / 2 + 0.2, pad.y - pad.height / 2 - 0.35, pad.y + pad.height / 2 + 0.35];
		const wall = (layer: 'top' | 'bottom', x1: number, y1: number, x2: number, y2: number) => b.board!.tracks.push({ net: 'W', layer, x1, y1, x2, y2, width: 0.2 });
		wall('top', l, d, l, u);
		wall('top', l, d, r, d);
		wall('top', l, u, r, u);
		for (const y of [d, u]) {
			wall('bottom', 0.2, y, 19.8, y);
			wall('top', 0.2, y, l, y);
			if (!room)
				wall('top', r + 0.85, y, 19.8, y);
		}
		if (!room)
			wall('top', r + 0.85, d, r + 0.85, u);
		b.board!.pours.push(...['top', 'bottom'].map(layer => ({ net: 'GND', layer, bbox: [0, 0, 20, 20] as [number, number, number, number] })));
		return { b, pad };
	};

	it('定线宽时间距留一点余量，不刚好压线；差 0.001mm 也算违规，和原生 DRC 一致', () => {
		const s = new SnapshotBuilder().r('R1', '1k', 'A', 'X').r('R2', '1k', 'Y', 'A').build();
		const b = new BoardBuilder(s).outline(0, 0, 20, 10).place('R1', 5, 5).place('R2', 15, 5).build();
		const plan = planOf(b, [{ net: 'A', width: 0.6 }] as never);
		const task = buildRouteTask(b.board!, plan);
		const line = { net: 'A', layer: 'top' as const, x1: 8, y1: 2, x2: 12, y2: 2, width: 0.2 };
		b.board!.tracks.push({ net: 'W', layer: 'top', x1: 6, y1: 2.45, x2: 14, y2: 2.45, width: 0.2 });
		const widened = relieve(b.board!, task, plan, { tracks: [line], vias: [] }).tracks;
		expect(widened[0]!.width).toBeGreaterThan(0.3);
		expect(0.35 - widened[0]!.width / 2).toBeGreaterThanOrEqual(task.clearance + 0.0009);
		const near = { ...line, width: 2 * (0.35 - task.clearance + 0.0008) };
		expect(checkRouting(b.board!, task, plan, { tracks: [near], vias: [] }).violations).toHaveLength(1);
	});

	it('线把地焊盘围死、打不下孔：挤开那根线给它打孔，线绕开照样布通', () => {
		const { b, pad } = cornered(true);
		const plan = planOf(b);
		const task = buildRouteTask(b.board!, plan);
		const plainRun = new GridRun({ ...task, guard: undefined });
		while (!plainRun.done)
			plainRun.step(1000);
		expect(plainRun.output()!.vias.filter(v => v.net === 'GND')).toEqual([]);
		// A 布好以后再来打孔就晚了
		const late = buildRouteTask(withRouting(b.board!, task, plainRun.output()!), plan, { fixedNets: ['A'], stitch: [{ net: 'GND', x: pad.x, y: pad.y, layer: pad.layer }] });
		const lateRun = new GridRun(late);
		while (!lateRun.done)
			lateRun.step(1000);
		expect(lateRun.output()!.vias).toEqual([]);
		const run = new GridRun(task);
		while (!run.done)
			run.step(1000);
		const done = finish(b.board!, task, plan, run.output()!);
		const vias = done.out.vias.filter(v => v.net === 'GND');
		expect(vias).toHaveLength(1);
		expect(Math.hypot(vias[0]!.x - pad.x, vias[0]!.y - pad.y)).toBeLessThan(3);
		expect(done.check.open).toEqual([]);
		expect(done.check.violations).toEqual([]);
	});

	it('让出打孔的地方线就布不通：退回原样，宁可不打孔', () => {
		const { b } = cornered(false);
		const plan = planOf(b);
		const task = buildRouteTask(b.board!, plan);
		const run = new GridRun(task);
		while (!run.done)
			run.step(1000);
		const done = finish(b.board!, task, plan, run.output()!);
		expect(done.out.vias.filter(v => v.net === 'GND')).toEqual([]);
		expect(done.check.open).toEqual([]);
		expect(done.check.violations).toEqual([]);
	});

	it('粗线挤不过缝就绕大圈不行：缝里细着过去，空旷处再加宽回去', () => {
		const s = new SnapshotBuilder().r('R1', '1k', 'X', 'P').r('R2', '1k', 'P', 'Y').build();
		const b = new BoardBuilder(s).outline(0, 0, 20, 20).place('R1', 4, 10).place('R2', 16, 10).track('W', 'top', 10, 0.5, 10, 9.45, 0.4).track('W', 'top', 10, 10.55, 10, 19.5, 0.4).track('W', 'bottom', 10, 0.5, 10, 17, 0.4).build();
		const plan = planOf(b, [{ net: 'P', width: 0.6 }] as never);
		const task = buildRouteTask(b.board!, plan);
		const run = new GridRun(task);
		while (!run.done)
			run.step(1000);
		const done = finish(b.board!, task, plan, run.output()!);
		const p = done.out.tracks.filter(t => t.net === 'P');
		const length = p.reduce((sum, t) => sum + Math.hypot(t.x2 - t.x1, t.y2 - t.y1), 0);
		expect(length).toBeLessThan(15);
		expect(Math.max(...p.map(t => t.width))).toBeCloseTo(0.6);
		expect(done.check.violations).toEqual([]);
		expect(done.check.open).toEqual([]);
	});

	it('只窄几毫米的一小截放行，窄一长段、或者窄得太狠的照样拦', () => {
		const s = new SnapshotBuilder().r('R1', '1k', 'X', 'P').r('R2', '1k', 'P', 'Y').build();
		const b = new BoardBuilder(s).outline(0, 0, 30, 20).place('R1', 4, 10).place('R2', 26, 10).build();
		const plan = planOf(b, [{ net: 'P', current: 1.257 }] as never);
		const net = plan.nets.find(n => n.net === 'P')!;
		expect(net.neckWidth).toBeLessThan(net.minWidth!);
		const task = buildRouteTask(b.board!, plan);
		const thin = (length: number, width: number) => checkRouting(b.board!, task, plan, { tracks: [
			{ net: 'P', layer: 'top', x1: 6, y1: 5, x2: 10, y2: 5, width: net.width },
			{ net: 'P', layer: 'top', x1: 10, y1: 5, x2: 10 + length / 2, y2: 5, width },
			{ net: 'P', layer: 'top', x1: 10 + length / 2, y1: 5, x2: 10 + length, y2: 5, width },
		], vias: [] }).belowCurrentMinimum.length;
		expect(thin(4, net.neckWidth!)).toBe(0);
		expect(thin(8, net.neckWidth!)).toBe(2);
		expect(thin(4, net.neckWidth! - 0.03)).toBe(2);
	});

	it('按电流算过线宽的不收窄：宁可绕远也不从窄缝挤过去', () => {
		const s = new SnapshotBuilder().r('R1', '1k', 'X', 'P').r('R2', '1k', 'P', 'Y').build();
		const b = new BoardBuilder(s).outline(0, 0, 20, 20).place('R1', 4, 10).place('R2', 16, 10).track('W', 'top', 10, 0.5, 10, 9.45, 0.4).track('W', 'top', 10, 10.55, 10, 19.5, 0.4).track('W', 'bottom', 10, 0.5, 10, 17, 0.4).build();
		const plan = planOf(b, [{ net: 'P', width: 0.6 }] as never);
		// 假装电流算出来要 0.6mm
		plan.nets.find(n => n.net === 'P')!.minWidth = 0.6;
		const task = buildRouteTask(b.board!, plan);
		expect(task.srj.connections.find(c => c.name === 'P')!.minTraceWidth).toBe(0.6);
		const run = new GridRun(task);
		while (!run.done)
			run.step(1000);
		const done = finish(b.board!, task, plan, run.output()!);
		const p = done.out.tracks.filter(t => t.net === 'P');
		expect(Math.min(...p.map(t => t.width))).toBeGreaterThanOrEqual(0.6 - 1e-9);
		expect(done.check.open).toEqual([]);
		expect(done.check.violations).toEqual([]);
	});

	it('四面出脚的芯片：别的线不从引脚圈里横穿', () => {
		const pins: Record<string, [number, number]> = {};
		const nets: Record<string, string> = {};
		for (let i = 0; i < 4; i++) {
			pins[`L${i}`] = [-3, -1.5 + i];
			pins[`R${i}`] = [3, -1.5 + i];
			pins[`B${i}`] = [-1.5 + i, -3];
			pins[`T${i}`] = [-1.5 + i, 3];
			for (const side of 'LRBT')
				nets[`${side}${i}`] = `N${side}${i}`;
		}
		nets.L1 = 'A';
		const s = new SnapshotBuilder().ic('U1', nets).r('R1', '1k', 'A', 'Z').build();
		const b = new BoardBuilder(s).outline(0, 0, 20, 20).place('U1', 10, 10, Object.fromEntries(Object.keys(pins).map((k, i) => [String(i + 1), pins[k]!]))).place('R1', 16, 10).build();
		for (const p of b.board!.components[0]!.pads) {
			const horizontal = Math.abs(p.x - 10) > Math.abs(p.y - 10);
			p.width = horizontal ? 1 : 0.4;
			p.height = horizontal ? 0.4 : 1;
		}
		const plan = planOf(b);
		const task = buildRouteTask(b.board!, plan);
		expect(task.avoid).toHaveLength(1);
		const run = new GridRun(task);
		while (!run.done)
			run.step(1000);
		const inside = run.output()!.tracks.filter(t => t.net === 'A' && t.layer === 'top').reduce((sum, t) => {
			const mx = (t.x1 + t.x2) / 2;
			const my = (t.y1 + t.y2) / 2;
			return sum + (mx > 7.5 && mx < 12.5 && my > 7.5 && my < 12.5 ? Math.hypot(t.x2 - t.x1, t.y2 - t.y1) : 0);
		}, 0);
		expect(inside).toBeLessThan(1.5);
	});

	it('不带铜的孔谁都不许穿，按孔的间距要求绕开', () => {
		const s = new SnapshotBuilder().r('R1', '1k', 'X', 'A').r('R2', '1k', 'A', 'Y').build();
		const b = new BoardBuilder(s).outline(0, 0, 20, 10).place('R1', 4, 5).place('R2', 16, 5).build();
		b.board!.components[0]!.holes = [[9.7, 4.7, 10.3, 5.3]];
		b.board!.rules = { clearance: 0.15, hole: 0.3 };
		const plan = planOf(b);
		const task = buildRouteTask(b.board!, plan);
		const run = new GridRun(task);
		while (!run.done)
			run.step(1000);
		const out = run.output()!;
		const away = Math.min(...out.tracks.filter(t => t.net === 'A').map((t) => {
			const dx = t.x2 - t.x1;
			const dy = t.y2 - t.y1;
			const u = Math.max(0, Math.min(1, ((10 - t.x1) * dx + (5 - t.y1) * dy) / (dx * dx + dy * dy || 1)));
			return Math.hypot(10 - t.x1 - u * dx, 5 - t.y1 - u * dy) - 0.3 - t.width / 2;
		}));
		expect(away).toBeGreaterThanOrEqual(0.3 - 1e-6);
	});

	it('拉直：来回绕的锯齿换成直线，端点不动、连通不变', () => {
		const s = new SnapshotBuilder().r('R1', '1k', 'X', 'A').r('R2', '1k', 'A', 'Y').build();
		const b = new BoardBuilder(s).outline(0, 0, 20, 10).place('R1', 4, 5).place('R2', 16, 5).build();
		const plan = planOf(b);
		const task = buildRouteTask(b.board!, plan);
		const zig = [[4.8, 5], [6, 6], [7, 5], [8, 6], [9, 5], [10, 6], [11, 5], [12, 6], [13, 5], [15.2, 5]];
		const tracks = zig.slice(1).map(([x, y], i) => ({ net: 'A', layer: 'top' as const, x1: zig[i]![0]!, y1: zig[i]![1]!, x2: x!, y2: y!, width: 0.2 }));
		const out = tighten(b.board!, task, { tracks, vias: [] });
		expect(out.tracks.map(t => [t.x1, t.y1, t.x2, t.y2].join(','))).toEqual(['4.8,5,15.2,5']);
		expect(checkRouting(b.board!, task, plan, out).open).toEqual([]);
	});

	it('拉直不为了少几段拉出长斜线：横竖走不通就保留原来的台阶', () => {
		const s = new SnapshotBuilder().r('R1', '1k', 'X', 'A').r('R2', '1k', 'A', 'Y').build();
		const b = new BoardBuilder(s).outline(0, 0, 20, 12).place('R1', 4, 2).place('R2', 16, 10).track('W1', 'top', 14.5, 1, 14.5, 3.5, 0.3).track('W2', 'top', 5.5, 8.5, 5.5, 11, 0.3).build();
		const plan = planOf(b);
		const task = buildRouteTask(b.board!, plan);
		const pts = [[4.8, 2], [8, 2], [8, 6], [12, 6], [12, 10], [15.2, 10]];
		const tracks = pts.slice(1).map(([x, y], i) => ({ net: 'A', layer: 'top' as const, x1: pts[i]![0]!, y1: pts[i]![1]!, x2: x!, y2: y!, width: 0.2 }));
		const out = tighten(b.board!, task, { tracks, vias: [] });
		const slanted = out.tracks.filter(t => Math.abs(t.x2 - t.x1) > 1e-6 && Math.abs(t.y2 - t.y1) > 1e-6);
		expect(Math.max(0, ...slanted.map(t => Math.hypot(t.x2 - t.x1, t.y2 - t.y1)))).toBeLessThanOrEqual(4 * 0.2 * Math.SQRT2 + 1e-6);
		expect(checkRouting(b.board!, task, plan, out).open).toEqual([]);
	});

	it('拉直不把分叉拉断：支线搭在主线中段，那点不动', () => {
		const s = new SnapshotBuilder().r('R1', '1k', 'X', 'A').r('R2', '1k', 'A', 'Y').r('R3', '1k', 'A', 'Z').build();
		const b = new BoardBuilder(s).outline(0, 0, 20, 10).place('R1', 4, 5).place('R2', 16, 5).place('R3', 10.8, 9).build();
		const plan = planOf(b);
		const task = buildRouteTask(b.board!, plan);
		const pts = [[4.8, 5], [6.8, 7], [13.2, 7], [15.2, 5]];
		const main = pts.slice(1).map(([x, y], i) => ({ net: 'A', layer: 'top' as const, x1: pts[i]![0]!, y1: pts[i]![1]!, x2: x!, y2: y!, width: 0.2 }));
		const branch = [{ net: 'A', layer: 'top' as const, x1: 10, y1: 7, x2: 10, y2: 9, width: 0.2 }];
		const out = tighten(b.board!, task, { tracks: [...main, ...branch], vias: [] });
		expect(checkRouting(b.board!, task, plan, out).open).toEqual([]);
	});
});

describe('布线策略', () => {
	const two = (r1: [number, number], r2: [number, number]) => {
		const s = new SnapshotBuilder().r('R1', '1k', 'X', 'A').r('R2', '1k', 'A', 'Y').build();
		return new BoardBuilder(s).outline(0, 0, 20, 10).place('R1', ...r1).place('R2', ...r2);
	};
	const route = (b: Snapshot, strategy: RouteStrategy) => {
		const plan = planOf(b);
		const task = buildRouteTask(b.board!, plan, { strategy });
		const run = new GridRun(task);
		while (!run.done)
			run.step(1000);
		return { run, out: run.output()!, task, plan };
	};
	const near = (t: { x1: number; y1: number; x2: number; y2: number }, x: number, y: number) => {
		const dx = t.x2 - t.x1;
		const dy = t.y2 - t.y1;
		const u = Math.max(0, Math.min(1, ((x - t.x1) * dx + (y - t.y1) * dy) / (dx * dx + dy * dy || 1)));
		return Math.hypot(x - t.x1 - u * dx, y - t.y1 - u * dy);
	};

	it('只许走顶层、过孔上限 0：顶层被墙整条挡住就布不通，不偷偷换层', () => {
		const b = two([4, 5], [16, 5]).track('WALL', 'top', 10, 0.2, 10, 9.8, 1).build();
		expect(route(b, {}).out.vias.some(v => v.net === 'A')).toBe(true);
		expect(route(b, { nets: { A: { layers: ['top'] } } }).run.unrouted).toEqual(['A']);
		expect(route(b, { nets: { A: { maxVias: 0 } } }).run.unrouted).toEqual(['A']);
	});

	it('禁布区里没有这个网络的铜，别的网络不受影响', () => {
		const b = two([4, 5], [16, 5]).build();
		const box: [number, number, number, number] = [8, 3, 12, 7];
		const { out, task, plan } = route(b, { keepouts: [{ box, nets: ['A'] }] });
		const inBox = (t: { x1: number; y1: number; x2: number; y2: number }) => [0, 0.25, 0.5, 0.75, 1].some((u) => {
			const x = t.x1 + u * (t.x2 - t.x1);
			const y = t.y1 + u * (t.y2 - t.y1);
			return x > box[0] && x < box[2] && y > box[1] && y < box[3];
		});
		expect(out.tracks.filter(t => t.net === 'A').some(inBox)).toBe(false);
		expect(finish(b.board!, task, plan, out).out.tracks.filter(t => t.net === 'A').some(inBox)).toBe(false);
		expect(checkRouting(b.board!, task, plan, out).open).toEqual([]);
	});

	it('途经点：线经过它，两头连通，不留断头支线', () => {
		const b = two([4, 5], [16, 5]).build();
		const { out, task, plan } = route(b, { nets: { A: { waypoints: [[10, 8.5]] } } });
		const a = out.tracks.filter(t => t.net === 'A');
		expect(Math.min(...a.map(t => near(t, 10, 8.5)))).toBeLessThan(0.2);
		expect(checkRouting(b.board!, task, plan, out).open).toEqual([]);
		// 拉直之后还经过途经点
		const done = finish(b.board!, task, plan, out);
		expect(Math.min(...done.out.tracks.filter(t => t.net === 'A').map(t => near(t, 10, 8.5)))).toBeLessThan(0.2);
		const ends = a.flatMap(t => [[t.x1, t.y1], [t.x2, t.y2]] as Array<[number, number]>);
		const pads = b.board!.components.flatMap(c => c.pads);
		for (const [x, y] of ends) {
			const touching = ends.filter(([x2, y2]) => Math.hypot(x2 - x, y2 - y) < 1e-6).length;
			const onPad = pads.some(p => Math.abs(p.x - x) <= p.width / 2 && Math.abs(p.y - y) <= p.height / 2);
			expect(onPad || touching > 1).toBe(true);
		}
	});

	it('每层主方向：顶层横、底层竖时顶层竖着走的少了', () => {
		const b = two([3, 2], [17, 8]).build();
		const vertical = (o: { tracks: Array<{ layer: string; x1: number; y1: number; x2: number; y2: number }> }, layer: string) =>
			o.tracks.filter(t => t.layer === layer && Math.abs(t.x2 - t.x1) < 1e-6).reduce((sum, t) => sum + Math.abs(t.y2 - t.y1), 0);
		const free = route(b, {}).out;
		const ruled = route(b, { directions: { top: 'horizontal', bottom: 'vertical' } }).out;
		expect(vertical(ruled, 'top')).toBeLessThan(vertical(free, 'top'));
	});
});
