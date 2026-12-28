import { describe, expect, it } from 'vitest';
import { parseSchematicFromProject, schematicBlocks, symbolPins } from './easyeda-schematic';
import { parseJlcNetlist } from './jlc-netlist';

let ticket = 0;
const row = (type: string, id: string, data: unknown) => `${JSON.stringify({ type, ticket: ++ticket, id })}||${JSON.stringify(data)}|`;
const head = (docType: string, uuid: string) => `${JSON.stringify({ type: 'DOCHEAD', ticket: 1 })}||${JSON.stringify({ docType, uuid })}|`;

const symbols = [
	head('SYMBOL', 'symR'),
	row('META', 'META', { title: 'R', docType: 2 }),
	row('PART', 'R.1', { title: 'R.1' }),
	row('PIN', 'p1', { partId: 'R.1', x: -20, y: 0, length: 10, rotation: 0 }),
	row('ATTR', 'p1n', { partId: 'R.1', parentId: 'p1', key: 'Pin Name', value: 'A' }),
	row('ATTR', 'p1m', { partId: 'R.1', parentId: 'p1', key: 'Pin Number', value: '1' }),
	row('PIN', 'p2', { partId: 'R.1', x: 20, y: 0, length: 10, rotation: 180 }),
	row('ATTR', 'p2n', { partId: 'R.1', parentId: 'p2', key: 'Pin Name', value: 'B' }),
	row('ATTR', 'p2m', { partId: 'R.1', parentId: 'p2', key: 'Pin Number', value: '2' }),
	head('SYMBOL', 'symGnd'),
	row('META', 'META', { title: 'GND', docType: 18 }),
	row('PART', 'g.1', { title: '' }),
	row('PIN', 'gp', { partId: 'g.1', x: 0, y: 0, length: 5, rotation: 90 }),
	head('DEVICE', 'devR'),
	row('META', 'META', { title: 'RC0603', attributes: { 'Supplier Part': 'C25804', 'Value': '10kΩ', 'Name': '={Value}', 'Footprint': 'fp1', 'JLCPCB Part Class': 'Basic Part' } }),
	head('DEVICE', 'devGnd'),
	row('META', 'META', { title: 'GND', attributes: { 'Global Net Name': 'GND', 'Name': 'GND' } }),
	head('FOOTPRINT', 'fp1'),
	row('META', 'META', { title: 'R0603' }),
];

function part(id: string, ref: string, x: number, y: number, extra: { rotation?: number; isMirror?: boolean } = {}) {
	return [
		row('COMPONENT', id, { partId: 'R.1', x, y, rotation: extra.rotation ?? 0, isMirror: extra.isMirror ?? false, attrs: {} }),
		row('ATTR', `${id}s`, { parentId: id, key: 'Symbol', value: 'symR' }),
		row('ATTR', `${id}d`, { parentId: id, key: 'Device', value: 'devR' }),
		row('ATTR', `${id}r`, { parentId: id, key: 'Designator', value: ref }),
		row('ATTR', `${id}u`, { parentId: id, key: 'Unique ID', value: `gge${id}` }),
		row('ATTR', `${id}f`, { parentId: id, key: 'Footprint', value: null }),
	];
}

function gnd(id: string, x: number, y: number) {
	return [
		row('COMPONENT', id, { partId: 'g.1', x, y, rotation: 0, isMirror: false, attrs: {} }),
		row('ATTR', `${id}s`, { parentId: id, key: 'Symbol', value: 'symGnd' }),
		row('ATTR', `${id}d`, { parentId: id, key: 'Device', value: 'devGnd' }),
		row('ATTR', `${id}n`, { parentId: id, key: 'Name', value: 'GND' }),
	];
}

function wire(id: string, points: Array<[number, number]>, net?: string) {
	const rows = [row('WIRE', id, { zIndex: 1 })];
	if (net !== undefined)
		rows.push(row('ATTR', `${id}net`, { parentId: id, key: 'NET', value: net }));
	for (let i = 1; i < points.length; i++) {
		const [[startX, startY], [endX, endY]] = [points[i - 1]!, points[i]!];
		rows.push(row('LINE', `${id}l${i}`, { lineGroup: id, startX, startY, endX, endY }));
	}
	return rows;
}

const project = [
	...symbols,
	head('BOARD', 'b1'),
	row('META', 'META', { title: 'Main' }),
	head('SCH', 'sch1'),
	row('META', 'META', { title: 'Schematic1', board: 'b1' }),
	head('SCH_PAGE', 'pg1'),
	row('META', 'META', { title: 'P1', schematic: 'sch1', zIndex: 1 }),
	...part('1', 'R1', 100, 0),
	...part('2', 'R2', 200, 0),
	...wire('w1', [[120, 0], [180, 0]]),
	...part('3', 'R3', 150, 80, { rotation: 90 }),
	...wire('w2', [[150, 0], [150, 30], [150, 60]]),
	// R3.1 只接一根命名导线
	...wire('w3', [[150, 100], [150, 140]], 'SIG'),
	// R1.1 接 GND 标识
	...gnd('g1', 80, 0),
	...part('5', 'R5', 300, 0, { isMirror: true }),
	...part('6', 'R6', 400, 0),
	...wire('w4', [[320, 0], [380, 0]]),
	head('SCH_PAGE', 'pg2'),
	row('META', 'META', { title: 'P2', schematic: 'sch1', zIndex: 2 }),
	...part('4', 'R4', 0, 0),
	...gnd('g2', -20, 0),
].join('\n');

describe('原理图日志 → 网表', () => {
	const netlist = parseSchematicFromProject(project);
	const pin = (ref: string, no: string) => Object.values(netlist.components).find(c => c.props.Designator === ref)?.pinInfoMap?.[no];

	it('只收器件，网络标识不算', () => {
		expect(Object.values(netlist.components).map(c => c.props.Designator).sort()).toEqual(['R1', 'R2', 'R3', 'R4', 'R5', 'R6']);
		expect(Object.keys(netlist.components)).toContain('gge1');
	});

	it('导线端点落在引脚上就连通', () => {
		expect(pin('R1', '2')!.net).toBeTruthy();
		expect(pin('R2', '1')!.net).toBe(pin('R1', '2')!.net);
		expect(pin('R1', '2')).toMatchObject({ name: 'B', number: '2' });
	});

	it('导线端点落在另一根导线中段（T 形）也连通，旋转后的引脚位置对得上', () => {
		expect(pin('R3', '2')!.net).toBe(pin('R1', '2')!.net);
	});

	it('导线上的 NET 名就是网络名', () => {
		expect(pin('R3', '1')!.net).toBe('SIG');
	});

	it('同名网络标识跨页相连', () => {
		expect(pin('R1', '1')!.net).toBe('GND');
		expect(pin('R4', '1')!.net).toBe('GND');
	});

	it('镜像器件的引脚换边', () => {
		expect(pin('R5', '1')!.net).toBeTruthy();
		expect(pin('R5', '1')!.net).toBe(pin('R6', '1')!.net);
		expect(pin('R5', '2')!.net).toBe('');
	});

	it('什么都没接的引脚 net 为空', () => {
		expect(pin('R6', '2')!.net).toBe('');
		expect(pin('R2', '2')!.net).toBe('');
	});

	it('器件属性打底，null 跟随器件；能直接交给 parseJlcNetlist', () => {
		const r1 = Object.values(netlist.components).find(c => c.props.Designator === 'R1')!;
		expect(r1.props).toMatchObject({ 'Supplier Part': 'C25804', 'Footprint': 'fp1', 'FootprintName': 'R0603', 'DeviceName': 'RC0603', 'Unique ID': 'gge1' });
		const snap = parseJlcNetlist(netlist);
		expect(snap.components.find(c => c.ref === 'R1')).toMatchObject({ lcsc: 'C25804', partClass: 'basic', kind: 'resistor' });
	});

	it('按板子名挑原理图', () => {
		expect(Object.keys(parseSchematicFromProject(project, 'Main').components)).toHaveLength(6);
		expect(Object.keys(parseSchematicFromProject(project, '不存在').components)).toHaveLength(6);
	});

	it('网络短接符把两个名字不同的网络并成一个', () => {
		const shorted = parseSchematicFromProject([
			...symbols,
			head('SYMBOL', 'symShort'),
			row('META', 'META', { title: 'Short-Symbol', docType: 22 }),
			row('PART', 's.1', { title: '' }),
			row('PIN', 'sp1', { partId: 's.1', x: -10, y: 0, length: 5, rotation: 0 }),
			row('PIN', 'sp2', { partId: 's.1', x: 10, y: 0, length: 5, rotation: 180 }),
			head('SCH', 'sch1'),
			row('META', 'META', { title: 'S' }),
			head('SCH_PAGE', 'pg1'),
			row('META', 'META', { title: 'P1', schematic: 'sch1', zIndex: 1 }),
			...part('7', 'R7', 0, 200),
			...part('8', 'R8', 100, 200),
			row('COMPONENT', 'sh', { partId: 's.1', x: 50, y: 200, rotation: 0, isMirror: false, attrs: {} }),
			row('ATTR', 'shs', { parentId: 'sh', key: 'Symbol', value: 'symShort' }),
			...wire('w5', [[20, 200], [40, 200]], 'NA'),
			...wire('w6', [[60, 200], [80, 200]], 'NB'),
		].join('\n'));
		const net = (ref: string, no: string) => Object.values(shorted.components).find(c => c.props.Designator === ref)?.pinInfoMap?.[no]?.net;
		expect(net('R7', '2')).toBeTruthy();
		expect(net('R7', '2')).toBe(net('R8', '1'));
		expect(Object.values(shorted.components).map(c => c.props.Designator).sort()).toEqual(['R7', 'R8']);
	});

	it('导线 id 只在本页唯一，不同页同 id 的导线不能并到一起', () => {
		const twoPages = parseSchematicFromProject([
			...symbols,
			head('SCH', 'sch1'),
			row('META', 'META', { title: 'S' }),
			head('SCH_PAGE', 'pg1'),
			row('META', 'META', { title: 'P1', schematic: 'sch1', zIndex: 1 }),
			...part('1', 'R1', 100, 0),
			...wire('w1', [[120, 0], [160, 0]], 'NA'),
			head('SCH_PAGE', 'pg2'),
			row('META', 'META', { title: 'P2', schematic: 'sch1', zIndex: 2 }),
			...part('2', 'R2', 100, 0),
			...wire('w1', [[120, 0], [160, 0]], 'NB'),
		].join('\n'));
		const net = (ref: string) => Object.values(twoPages.components).find(c => c.props.Designator === ref)?.pinInfoMap?.['2']?.net;
		expect([net('R1'), net('R2')]).toEqual(['NA', 'NB']);
	});
});

describe('原理图分块', () => {
	const text = (id: string, value: string, x: number, y: number) => row('TEXT', id, { x, y, value, fontSize: 20 });
	const framed = [
		...symbols,
		head('SCH', 'sch1'),
		row('META', 'META', { title: 'Schematic1' }),
		head('SCH_PAGE', 'pg1'),
		row('META', 'META', { title: 'P1', schematic: 'sch1', zIndex: 1 }),
		row('RECT', 'f1', { dotX1: 0, dotY1: 0, dotX2: 200, dotY2: -200 }),
		text('t1', '电源', 10, 0),
		row('POLY', 'f2', { points: [{ x: 210, y: 0 }, { x: 410, y: 0 }, { x: 410, y: -200 }, { x: 210, y: -200 }], closed: true }),
		text('t2', '主控', 220, -20),
		// 框外只写了标题的一块，和一条备注
		text('t3', '接口', 600, -20),
		text('t4', '注意，这里的电容耐压要 25V 以上', 190, -120),
		...part('1', 'R1', 180, -150),
		...part('2', 'R2', 230, -150),
		...part('3', 'R3', 650, -100),
		...part('4', 'R4', 100, -100),
	].join('\n');

	it('器件归到同一个框里的标题，框外的归最近的标题，备注不算块', () => {
		const blocks = schematicBlocks(framed);
		expect(blocks).toEqual([
			{ title: '电源', page: 1, refs: ['R1', 'R4'] },
			{ title: '主控', page: 1, refs: ['R2'] },
			{ title: '接口', page: 1, refs: ['R3'] },
		]);
	});

	it('磁盘上的工程没带原理图目录，靠页自己记的归属也读得出来', () => {
		const pages = framed.split('\n').filter(line => line !== head('SCH', 'sch1') && !line.includes('Schematic1')).join('\n');
		expect(pages).not.toBe(framed);
		expect(schematicBlocks(pages)).toEqual(schematicBlocks(framed));
	});

	it('没写标题的原理图没有分块', () => {
		expect(schematicBlocks(project)).toEqual([]);
	});
});

describe('符号引脚表', () => {
	it('读出每个引脚的编号和名字', () => {
		expect(symbolPins(symbols.slice(0, 9).join('\n'))).toEqual([{ number: '1', name: 'A' }, { number: '2', name: 'B' }]);
	});
});
