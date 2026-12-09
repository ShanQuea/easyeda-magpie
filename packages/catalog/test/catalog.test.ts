import type { Snapshot } from '@jlc-magpie/model';
import type { Transport } from '../src';
import { parseQuantity, SNAPSHOT_SCHEMA_VERSION } from '@jlc-magpie/model';
import { describe, expect, it } from 'vitest';
import { enrichSnapshot, jlcpcbCatalog, keywordOf, lcedaCatalog, withFallback } from '../src';

function item(code: string, type: string, pkg: string, stock: number, attrs: Record<string, string>, preferred = false) {
	return {
		componentCode: code,
		componentModelEn: `${code}-MPN`,
		componentLibraryType: type,
		preferredComponentFlag: preferred,
		stockCount: stock,
		componentSpecificationEn: pkg,
		componentPrices: [{ startNumber: 1, endNumber: 999, productPrice: 0.0086 }],
		attributes: Object.entries(attrs).map(([attribute_name_en, attribute_value_name]) => ({ attribute_name_en, attribute_value_name })),
	};
}

const PARTS = [
	item('C307331', 'base', '0402', 19337904, { 'Voltage Rating': '50V', 'Capacitance': '100nF', 'Temperature Coefficient': 'X7R', 'Tolerance': '±10%' }),
	item('C6119868', 'expand', '0603', 91861, { 'Voltage Rating': '16V', 'Capacitance': '22uF', 'Temperature Coefficient': 'X5R', 'Tolerance': '±20%' }),
	item('C2040', 'expand', 'LQFN-56', 300, {}, true),
];
const BASIC_22U = [
	item('C59461', 'base', '0603', 6145700, { 'Voltage Rating': '6.3V', 'Capacitance': '22uF', 'Temperature Coefficient': 'X5R', 'Tolerance': '±20%' }),
	item('C45783', 'base', '0805', 3979159, { 'Voltage Rating': '25V', 'Capacitance': '22uF', 'Temperature Coefficient': 'X5R', 'Tolerance': '±20%' }),
	item('C99', 'base', '0603', 100, { 'Voltage Rating': '10V', 'Capacitance': '2.2uF', 'Temperature Coefficient': 'X5R' }),
];

function fakeJlcpcb() {
	const bodies: Array<Record<string, unknown>> = [];
	const transport: Transport = async (_url, { body }) => {
		const req = JSON.parse(body) as { keyword: string; componentLibraryType?: string };
		bodies.push(req);
		if (req.keyword.includes('Ω'))
			return { status: 200, body: JSON.stringify({ code: 200, data: null }) };
		const list = req.componentLibraryType === 'base'
			? (req.keyword === '22uF 0603' ? BASIC_22U : [])
			: PARTS.filter(p => p.componentCode === req.keyword);
		return { status: 200, body: JSON.stringify({ code: 200, data: { componentPageInfo: { total: list.length, list } } }) };
	};
	return { catalog: jlcpcbCatalog(transport), bodies };
}

describe('jlcpcbCatalog', () => {
	it('解析库分类、库存、属性，查不到的不返回，同一个编号只查一次', async () => {
		const { catalog, bodies } = fakeJlcpcb();
		const found = await catalog.lookup(['C307331', 'C2040', 'C404', 'C307331']);
		expect(found.get('C307331')).toMatchObject({ partClass: 'basic', stock: 19337904, package: '0402', price: 0.0086, attrs: { 'Voltage Rating': '50V' } });
		expect(found.get('C2040')?.partClass).toBe('preferred');
		expect(found.has('C404')).toBe(false);
		await catalog.lookup(['C307331']);
		expect(bodies.filter(b => b.keyword === 'C307331')).toHaveLength(1);
	});

	it('接口返回 data: null 当成没结果', async () => {
		expect(await fakeJlcpcb().catalog.searchBasic('4.7kΩ 0603')).toEqual([]);
	});

	it('关键词去掉接口不认的单位符号', () => {
		expect(keywordOf(parseQuantity('4.7k', 'Ω')!)).toBe('4.7k');
		expect(keywordOf(parseQuantity('22uF', 'F')!)).toBe('22uF');
	});
});

const snapshot: Snapshot = {
	schemaVersion: SNAPSHOT_SCHEMA_VERSION,
	source: { tool: 'jlceda', format: 'test' },
	components: [
		{ ref: 'C1', kind: 'capacitor', value: parseQuantity('100nF', 'F'), lcsc: 'C307331', partClass: 'extended', footprint: 'C0402', inBom: true, params: {}, pins: [] },
		{ ref: 'C3', kind: 'capacitor', value: parseQuantity('22uF', 'F'), lcsc: 'C6119868', partClass: 'extended', footprint: 'C0603', inBom: true, params: { 'Voltage Rated': '16V' }, pins: [] },
		{ ref: 'C4', kind: 'capacitor', value: parseQuantity('22uF', 'F'), lcsc: 'C6119868', partClass: 'extended', footprint: 'C0603', inBom: true, params: {}, pins: [] },
		{ ref: 'U9', kind: 'ic', lcsc: 'C404', partClass: 'basic', inBom: true, params: {}, pins: [] },
	],
};

describe('enrichSnapshot', () => {
	it('库分类以在线为准，补上库存和参数，扩展库阻容挂上同值同封装的基础库候选', async () => {
		const { catalog, bodies } = fakeJlcpcb();
		const out = await enrichSnapshot(snapshot, catalog, new Date('2026-11-16T00:00:00Z'));
		const [c1, c3, c4, u9] = out.components;

		// 原理图里记的扩展库，现在其实是基础库
		expect(c1).toMatchObject({ partClass: 'basic', supply: { found: true, stock: 19337904 }, params: { 'Temperature Coefficient': 'X7R' } });
		expect(c1!.alternatives).toBeUndefined();

		expect(c3!.params['Voltage Rated']).toBe('16V');
		expect(c3!.alternatives!.map(a => a.lcsc)).toEqual(['C59461']);
		expect(c4!.alternatives).toEqual(c3!.alternatives);
		expect(bodies.filter(b => b.componentLibraryType === 'base')).toHaveLength(1);

		expect(u9!.supply).toEqual({ found: false });
		expect(out.catalog).toEqual({ source: 'jlcpcb.com', checkedAt: '2026-11-16T00:00:00.000Z', hasStock: true });
	});
});

function product(code: string, cls: string, pkg: string, catalogName: string, attrs: Record<string, string>) {
	return { code, 'model': `${code}-MPN`, 'standard': pkg, catalogName, 'stockNumber': '1179', 'JLCPCB Part Class': cls, 'device_info': { attributes: { 'Supplier Part': code, 'Symbol': 'x', ...attrs } } };
}

function fakeLceda() {
	const products = [
		product('C307331', 'Basic Part', '0402', '贴片电容(MLCC)', { 'Value': '100nF', 'Voltage Rating': '50V', 'Temperature Coefficient': 'X7R' }),
		product('C6119868', 'Extended Part', '0603', '贴片电容(MLCC)', { 'Value': '22uF', 'Voltage Rating': '16V', 'Temperature Coefficient': 'X5R' }),
		product('C45783', 'Basic Part', '0603', '贴片电容(MLCC)', { 'Value': '22uF', 'Voltage Rating': '25V', 'Temperature Coefficient': 'X5R' }),
	];
	const transport: Transport = async (url, { body }) => {
		if (url.includes('jlcpcb.com'))
			return { status: 403, body: '' };
		const keyword = new URLSearchParams(body).get('keyword')!;
		const list = keyword === '22uF 0603' ? products.filter(p => p.standard === '0603') : products.filter(p => p.code === keyword);
		return { status: 200, body: JSON.stringify({ code: 200, result: { productList: list } }) };
	};
	return transport;
}

describe('lcedaCatalog', () => {
	it('库分类、Value 换成容值，不带库存，只取审查要的属性', async () => {
		const found = await lcedaCatalog(fakeLceda()).lookup(['C307331']);
		expect(found.get('C307331')).toEqual({
			lcsc: 'C307331',
			mpn: 'C307331-MPN',
			manufacturer: undefined,
			partClass: 'basic',
			package: '0402',
			attrs: { 'Capacitance': '100nF', 'Voltage Rating': '50V', 'Temperature Coefficient': 'X7R' },
		});
	});

	it('jlcpcb.com 被拒就退到 lceda.cn；查不到的料不当成下架', async () => {
		const transport = fakeLceda();
		const catalog = withFallback(jlcpcbCatalog(transport), lcedaCatalog(transport));
		const out = await enrichSnapshot(snapshot, catalog, new Date('2026-11-16T00:00:00Z'));
		const [c1, c3, , u9] = out.components;
		expect(out.catalog).toMatchObject({ source: 'lceda.cn', hasStock: false });
		expect(c1).toMatchObject({ partClass: 'basic', supply: { found: true } });
		expect(c1!.supply!.stock).toBeUndefined();
		expect(c3!.alternatives!.map(a => a.lcsc)).toEqual(['C45783']);
		expect(u9!.supply).toBeUndefined();
	});
});
