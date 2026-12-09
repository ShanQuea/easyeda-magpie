import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { compareRef, parseJlcNetlist, SourceError } from './jlc-netlist';

const demo = readFileSync(new URL('../../../fixtures/demo-board.netlist.json', import.meta.url), 'utf8');

describe('parseJlcNetlist', () => {
	const snapshot = parseJlcNetlist(demo, 'demo');
	const get = (ref: string) => snapshot.components.find(c => c.ref === ref)!;

	it('读出来源信息并按位号排序', () => {
		expect(snapshot.source).toEqual({ tool: 'jlceda', format: 'jlceda-netlist@2.0.0', projectId: 'magpie-demo', boardName: 'demo' });
		const refs = snapshot.components.map(c => c.ref);
		expect(refs).toEqual([...refs].sort(compareRef));
		expect(refs.indexOf('C2')).toBeLessThan(refs.indexOf('C10'));
	});

	it('解析器件主值、库分类和引脚', () => {
		expect(get('R1')).toMatchObject({ kind: 'resistor', value: { value: 53600, unit: 'Ω' }, lcsc: 'C23074', partClass: 'extended', footprint: '0603' });
		expect(get('C5')).toMatchObject({ kind: 'capacitor', value: { unit: 'F' }, partClass: 'basic' });
		expect(get('U1').pins.find(p => p.name === 'FB')?.net).toBe('FB5');
	});

	it('按前缀和参数识别器件类型', () => {
		expect(get('FB1').kind).toBe('ferrite');
		expect(get('U3').kind).toBe('ic');
		expect(get('J1').kind).toBe('connector');
		expect(get('SW1').kind).toBe('switch');
	});

	it('工具字段不进 params，器件参数保留', () => {
		expect(get('U1').params).not.toHaveProperty('Unique ID');
		expect(get('U1').params['Voltage - Supply']).toBe('4.5V~60V');
	});

	it('缺 C 号时为 undefined', () => {
		expect(get('SW1').lcsc).toBeUndefined();
		expect(get('SW1').partClass).toBe('unknown');
	});

	it('封装 UUID 为空算没封装，没有这个字段就不下结论', () => {
		const one = (props: Record<string, string>) => parseJlcNetlist(JSON.stringify({ components: { a: { props: { Designator: 'C11', ...props } } } })).components[0]!;
		expect(one({ 'Footprint': '', 'Convert to PCB': 'yes' })).toMatchObject({ hasFootprint: false, inPcb: true });
		expect(one({ Footprint: '8c3ec952bce177cb' }).hasFootprint).toBe(true);
		expect(one({}).hasFootprint).toBeUndefined();
		expect(one({ 'Convert to PCB': 'no' }).inPcb).toBe(false);
	});

	it('位号起得不对的连接器按库数据认出来，插在排母上的模块还是芯片', () => {
		const kind = (props: Record<string, string>) => parseJlcNetlist(JSON.stringify({ components: { a: { props } } })).components[0]!.kind;
		expect(kind({ 'Designator': 'USBC1', 'Connector Type': 'Type-C' })).toBe('connector');
		expect(kind({ Designator: 'USBC2', FootprintName: 'USB-C_SMD-TYPE-C-31-M-12' })).toBe('connector');
		expect(kind({ Designator: 'U4', FootprintName: 'HDR-TH_4P-P2.54-V-C4' })).toBe('connector');
		expect(kind({ Designator: 'U1', FootprintName: 'CONN-TH_ESP32-S3-DEVKITC-1U-N8' })).toBe('ic');
	});

	it('非网表输入给出明确错误', () => {
		expect(() => parseJlcNetlist('{"foo":1}')).toThrow(SourceError);
		expect(() => parseJlcNetlist('not json')).toThrow(/不是合法 JSON/);
	});
});
