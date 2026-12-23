import { describe, expect, it } from 'vitest';
import { parseBoardFromProject, parseBoardSource, pathBox, rulesOf, withLivePads } from './easyeda-board';
import { readLog } from './easyeda-log';

const row = (outer: object, data: unknown) => `${JSON.stringify(outer)}||${data === '' ? '' : JSON.stringify(data)}|`;

const project = [
	row({ type: 'DOCHEAD', ticket: 1 }, { docType: 'FOOTPRINT', uuid: 'fp0603' }),
	row({ type: 'PAD', id: 'e1', ticket: 1 }, { num: '1', layerId: 1, centerX: -30, centerY: 0, padAngle: 0, defaultPad: { padType: 'RECT', width: 40, height: 30 }, hole: null }),
	row({ type: 'PAD', id: 'e2', ticket: 1 }, { num: '2', layerId: 1, centerX: 30, centerY: 0, padAngle: 0, defaultPad: { padType: 'RECT', width: 40, height: 30 }, hole: null }),
	// 器件外形层比焊盘大一圈
	row({ type: 'POLY', id: 'b1', ticket: 1 }, { layerId: 48, width: 2, path: [-60, -40, 'L', 60, -40, 60, 40, -60, 40, -60, -40] }),
	row({ type: 'DOCHEAD', ticket: 1 }, { docType: 'PCB', uuid: 'pcb1' }),
	row({ type: 'META', id: 'META', ticket: 1 }, { title: 'PCB1' }),
	row({ type: 'LAYER', id: '["LAYER",1]', ticket: 1 }, { layerId: 1, layerType: 'TOP', use: true }),
	row({ type: 'LAYER', id: '["LAYER",2]', ticket: 1 }, { layerId: 2, layerType: 'BOTTOM', use: true }),
	row({ type: 'LAYER_PHYS', id: '["LAYER_PHYS",1]', ticket: 1 }, { thickness: 1.378, zIndex: 1000 }),
	row({ type: 'LAYER_PHYS', id: '["LAYER_PHYS",361]', ticket: 1 }, { thickness: 59.449, permittivity: 4.5, zIndex: 1001 }),
	row({ type: 'LAYER_PHYS', id: '["LAYER_PHYS",2]', ticket: 1 }, { thickness: 1.378, zIndex: 9000 }),
	row({ type: 'COMPONENT', id: 'c1', ticket: 1 }, { layerId: 1, x: 1000, y: 1000, angle: 90, attrs: { 'Unique ID': 'gge1' } }),
	row({ type: 'ATTR', id: 'c1a', ticket: 1 }, { parentId: 'c1', key: 'Designator', value: 'R1' }),
	row({ type: 'ATTR', id: 'c1b', ticket: 1 }, { parentId: 'c1', key: 'Footprint', value: 'fp0603' }),
	row({ type: 'PAD_NET', id: '["PAD_NET","c1","1","e1"]', ticket: 1 }, { padNet: '+5V' }),
	row({ type: 'PAD_NET', id: '["PAD_NET","c1","2","e2"]', ticket: 1 }, { padNet: 'LED_A' }),
	row({ type: 'LINE', id: 't1', ticket: 1 }, { netName: '+5V', layerId: 1, startX: 0, startY: 0, endX: 1000, endY: 970, width: 10 }),
	// 改过一次线宽，取 ticket 大的
	row({ type: 'LINE', id: 't1', ticket: 2 }, { netName: '+5V', layerId: 1, startX: 0, startY: 0, endX: 1000, endY: 970, width: 20 }),
	row({ type: 'LINE', id: 't2', ticket: 1 }, { netName: 'X', layerId: 1, startX: 0, startY: 0, endX: 10, endY: 0, width: 10 }),
	row({ type: 'LINE', id: 't2', ticket: 2 }, ''),
	row({ type: 'VIA', id: 'v1', ticket: 1 }, { netName: '+5V', centerX: 0, centerY: 0, holeDiameter: 12, viaDiameter: 24 }),
	row({ type: 'POLY', id: 'o1', ticket: 1 }, { layerId: 11, path: ['R', 0, 2000, 2000, 2000, 0, 0] }),
].join('\n');

describe('嘉立创工程日志', () => {
	it('uses native straight-track IDs and preserves arcs when live line data is available', () => {
		const arc = row({ type: 'ARC', id: 'arc', ticket: 1 }, { netName: '+5V', layerId: 1, startX: 100, startY: 100, endX: 150, endY: 150, width: 10 });
		const pcb = `${project}\n${arc}`;
		const live = { footprint: {}, lines: [{ id: 'e829', net: 'VBUS', layer: 1, x1: 100, y1: 0, x2: 200, y2: 0, width: 10 }] };
		const board = parseBoardSource(pcb, [], live)!;
		expect(board.tracks).toHaveLength(2);
		expect(board.tracks.find(t => t.net === 'VBUS')).toMatchObject({ id: 'e829', layer: 'top', x1: 2.54, x2: 5.08, width: 0.254 });
		expect(board.tracks.find(t => t.net === '+5V')?.id).toBeUndefined();
		expect(parseBoardSource(pcb, [], { ...live, lines: [] })!.tracks).toHaveLength(1);
		expect(parseBoardSource(pcb, [])!.tracks.some(t => t.id === 't1')).toBe(true);
	});

	it('同 id 取 ticket 大的，空载荷是删除', () => {
		const pcb = readLog(project).find(d => d.head.docType === 'PCB')!;
		const lines = pcb.records.filter(r => r.type === 'LINE');
		expect(lines).toHaveLength(1);
		expect(lines[0]!.data.width).toBe(20);
	});

	it('焊盘按器件旋转换到板上坐标，单位换成 mm', () => {
		const board = parseBoardFromProject(project)!;
		const r1 = board.components[0]!;
		expect(r1).toMatchObject({ ref: 'R1', uniqueId: 'gge1', side: 'top', angle: 90 });
		const [p1, p2] = r1.pads;
		expect(p1).toMatchObject({ number: '1', net: '+5V', layer: 'top' });
		expect(p1!.x).toBeCloseTo(25.4);
		expect(p1!.y).toBeCloseTo((1000 - 30) * 0.0254);
		expect(p1!.width).toBeCloseTo(30 * 0.0254);
		expect(p2!.net).toBe('LED_A');
	});

	it('有嘉立创给的焊盘真实位置就用它：中心、转过的宽高都换掉，多边形跟着挪', () => {
		const pads = [
			{ number: '1', net: 'A', x: 1, y: 1, width: 1, height: 0.5, layer: 'top' as const },
			{ number: '2', net: 'B', x: 2, y: 1, width: 1, height: 0.5, layer: 'top' as const, polygon: [[1.5, 0.5], [2.5, 0.5], [2.5, 1.5]] as Array<[number, number]> },
		];
		const out = withLivePads(pads, [
			{ number: '1', x: 100, y: 200, rotation: 90, shape: ['RECT', 40, 20, 0] },
			{ number: '2', x: 0, y: 0, rotation: 0, shape: ['POLYGON', []] },
		]);
		expect(out[0]).toMatchObject({ net: 'A', x: 2.54, y: 5.08 });
		expect(out[0]!.width).toBeCloseTo(20 * 0.0254);
		expect(out[0]!.height).toBeCloseTo(40 * 0.0254);
		// 多边形整体平移 (-2, -1)
		expect(out[1]!.polygon![0]![0]).toBeCloseTo(-0.5);
		expect(out[1]!.polygon![0]![1]).toBeCloseTo(-0.5);
	});

	it('斜放的矩形焊盘带上真实的四个角，外接矩形照旧；横平竖直的不带', () => {
		const pad = { number: '1', net: 'A', x: 0, y: 0, width: 1, height: 1, layer: 'top' as const };
		const [slanted] = withLivePads([pad], [{ number: '1', x: 100, y: 200, rotation: 45, shape: ['RECT', 40, 20, 0] }]);
		const p = slanted!.polygon!;
		expect(p).toHaveLength(4);
		expect(Math.hypot(p[1]![0] - p[0]![0], p[1]![1] - p[0]![1])).toBeCloseTo(40 * 0.0254);
		expect(Math.hypot(p[2]![0] - p[1]![0], p[2]![1] - p[1]![1])).toBeCloseTo(20 * 0.0254);
		expect((p[0]![0] + p[2]![0]) / 2).toBeCloseTo(slanted!.x);
		expect(Math.max(...p.map(q => q[0])) - Math.min(...p.map(q => q[0]))).toBeCloseTo(slanted!.width);
		expect(withLivePads([pad], [{ number: '1', x: 0, y: 0, rotation: 90, shape: ['RECT', 40, 20, 0] }])[0]).not.toHaveProperty('polygon');
	});

	it('异形焊盘的轮廓有的相对焊盘中心、有的是封装坐标，两种都落在焊盘上', () => {
		const square = (cx: number, cy: number) => [cx - 10, cy - 20, 'L', cx + 10, cy - 20, cx + 10, cy + 20, cx - 10, cy + 20];
		const doc = [
			row({ type: 'DOCHEAD', ticket: 1 }, { docType: 'FOOTPRINT', uuid: 'fpc' }),
			row({ type: 'PAD', id: 'e1', ticket: 1 }, { num: 'A1', layerId: 1, centerX: 120, centerY: 50, padAngle: 0, defaultPad: { padType: 'POLYGON', path: square(120, 50) }, hole: null }),
			// 相对焊盘中心：轮廓画在原点附近
			row({ type: 'PAD', id: 'e2', ticket: 1 }, { num: 'A2', layerId: 1, centerX: -120, centerY: 50, padAngle: 0, defaultPad: { padType: 'POLYGON', path: square(0, 0) }, hole: null }),
			row({ type: 'DOCHEAD', ticket: 1 }, { docType: 'PCB', uuid: 'pcb1' }),
			row({ type: 'LAYER', id: '["LAYER",1]', ticket: 1 }, { layerId: 1, layerType: 'TOP', use: true }),
			row({ type: 'COMPONENT', id: 'c1', ticket: 1 }, { layerId: 1, x: 1000, y: 1000, angle: 0 }),
			row({ type: 'ATTR', id: 'c1a', ticket: 1 }, { parentId: 'c1', key: 'Designator', value: 'J1' }),
			row({ type: 'ATTR', id: 'c1b', ticket: 1 }, { parentId: 'c1', key: 'Footprint', value: 'fpc' }),
		].join('\n');
		const pads = parseBoardFromProject(doc)!.components[0]!.pads;
		expect(pads).toHaveLength(2);
		for (const p of pads) {
			const xs = p.polygon!.map(q => q[0]);
			const ys = p.polygon!.map(q => q[1]);
			expect((Math.min(...xs) + Math.max(...xs)) / 2).toBeCloseTo(p.x);
			expect((Math.min(...ys) + Math.max(...ys)) / 2).toBeCloseTo(p.y);
			expect(p.width).toBeCloseTo(20 * 0.0254);
		}
	});

	it('没存盘的页面源码不带封装引用和焊盘网络：从器件接口读到的补上', () => {
		const lines = project.split('\n');
		const fp = lines.slice(0, 4).join('\n').replace('"fp0603"', '"head-uuid"');
		const pcb = lines.slice(4).filter(l => !l.includes('"Footprint"') && !l.includes('PAD_NET')).join('\n');
		const board = parseBoardSource(pcb, [{ footprintUuid: 'fp0603', documentSource: fp }], { footprint: { R1: 'fp0603' }, nets: { R1: { 1: '+5V', 2: 'LED_A' } } })!;
		const r1 = board.components[0]!;
		expect(r1.pads.map(p => p.net)).toEqual(['+5V', 'LED_A']);
		expect(r1.body).toBeDefined();
	});

	it('器件本体按外形层算，跟着器件转', () => {
		const c = parseBoardFromProject(project)!.components.find(c => c.ref === 'R1')!;
		expect(c.body!.map(v => Number(v.toFixed(3)))).toEqual([24.384, 23.876, 26.416, 26.924]);
	});

	it('走线、过孔、板框、叠层', () => {
		const board = parseBoardFromProject(project)!;
		expect(board.copperLayers).toEqual(['top', 'bottom']);
		expect(board.layerIds).toEqual({ top: 1, bottom: 2 });
		expect(board.copperThickness.top).toBeCloseTo(0.035, 3);
		expect(board.thickness).toBeCloseTo(1.58, 2);
		expect(board.dielectric?.height).toBeCloseTo(1.51, 2);
		expect(board.tracks[0]).toMatchObject({ net: '+5V', layer: 'top' });
		expect(board.tracks[0]!.width).toBeCloseTo(0.508);
		expect(board.vias[0]!.drill).toBeCloseTo(0.3048);
		expect(board.outline).toEqual([0, 0, 50.8, 50.8]);
	});
});

describe('板框矩形', () => {
	it('带旋转角的矩形按转过的四个角算外接框', () => {
		const b = pathBox(['R', 0, 0, 1000, 2000, 90, 0])!;
		expect(b.map(v => Math.round(v) + 0)).toEqual([0, 0, 2000, 1000]);
		expect(pathBox(['R', 0, 2000, 1000, 2000, 0, 0])!.map(v => Math.round(v) + 0)).toEqual([0, 0, 1000, 2000]);
	});
});

describe('设计规则', () => {
	const rec = (kind: string, name: string, ruleContext: object) => ({ type: 'RULE', id: JSON.stringify(['RULE', kind, name]), ticket: 1, data: { ruleState: 'DEFAULT', ruleContext } });

	it('记录写着 mm 实际是 mil，过孔给的是半径', () => {
		const { rules } = rulesOf([
			rec('SAFE', 'safeClearance', { unit: 'mm', safeSpacing: [{ layerId: 1, content: [[6], [6, 6]] }] }),
			rec('TRACK', 'trackWidth', { unit: 'mm', track: { content: [{ layerId: 1, stroMin: 5, stroDef: 10 }] } }),
			rec('RADIUS', 'viaSize', { unit: 'mm', minRadius: 9.8425, defRadius: 12.0079, minInner: 5.9055, defInner: 6.0039 }),
			rec('DIFFER_ENTAIL', 'differentialPair', { unit: 'mm', stroWidth: { content: [{ stroDef: 10 }] }, spacing: { content: [{ spacDef: 6 }] } }),
		]);
		expect(rules).toMatchObject({ clearance: 0.1524, track: { min: 0.127, default: 0.254 }, diffPair: { width: 0.254, gap: 0.1524 } });
		expect(rules!.via!.diameter).toBeCloseTo(0.61, 2);
		expect(rules!.via!.drill).toBeCloseTo(0.305, 2);
	});

	it('名字随模板变，取标着 DEFAULT 的那条，写过几次取最后一次', () => {
		const set = (name: string, state: string, v: number) => ({ ...rec('SAFE', name, { unit: 'mil', safeSpacing: [{ content: [[v]] }] }), data: { ruleState: state, ruleContext: { unit: 'mil', safeSpacing: [{ content: [[v]] }] } } });
		expect(rulesOf([set('copperThickness1oz', 'DEFAULT', 6), set('copperThickness2oz', 'NORMAL', 8), set('Plane_innerPlane', '0', 9), set('copperThickness1oz', 'DEFAULT', 5)]).rules!.clearance).toBe(0.127);
	});

	it('间距表：前 7 行铜对铜取最大，板框那行对铜，槽孔区和孔对走线取大的；孔对孔在其它间距里', () => {
		const row = (n: number, v: number) => Array.from({ length: n }, () => v);
		const content = [[4], ...[2, 3, 4, 5, 6, 7].map(n => row(n, 5.9843)), row(8, 10), [11.811, ...row(7, 6), 10, 6].slice(0, 9), [...row(7, 6), 10, 11.811, 6], [...row(7, 6), 10, ...row(3, 6)], [...row(7, 11.8), 10, ...row(3, 11.8)], [...row(7, 6.929), 10, ...row(4, 6.929)]];
		const { rules } = rulesOf([
			rec('SAFE', 'copperThickness1oz', { unit: 'mm', safeSpacing: [{ content }] }),
			rec('OTHER', 'otherClearance', { unit: 'mm', holeClearance: 11.811 }),
		]);
		expect(rules).toMatchObject({ clearance: 0.152, edge: 0.2997, hole: 0.3, holeToHole: 0.3 });
	});

	it('没有规则记录就不给', () => {
		expect(rulesOf([])).toEqual({});
	});
});
