import type { Component, ComponentKind } from '@jlc-magpie/model';
import { describe, expect, it } from 'vitest';
import { groupSheet } from '../src/sheet-groups';

function part(ref: string, kind: ComponentKind, pins: Record<string, string | undefined>, mpn?: string): Component {
	return { ref, kind, ...mpn && { mpn }, partClass: 'unknown', inBom: true, params: {}, pins: Object.entries(pins).map(([name, net], i) => ({ number: String(i + 1), name, ...net && { net } })) } as Component;
}
const cap = (ref: string, a: string, b = 'GND') => part(ref, 'capacitor', { 1: a, 2: b });
const lamp = (n: number, din: string, dout?: string) => part(`LED${n}`, 'led', { VDD: '5V', DOUT: dout, GND: 'GND', DIN: din }, 'WS2812C-2020');

const sheet = [
	part('USBC1', 'connector', { VBUS: 'VBUS', GND: 'GND', DP: 'DP', DN: 'DN' }),
	part('U1', 'ic', { VDD: 'VBUS', CFG1: 'CFG', PG: undefined, GND: 'GND' }, 'CH224K'),
	part('U2', 'ic', { VDD: '3V3', PA0: 'IA', PA8: 'PWM_A', SWDIO: 'SWDIO', PB6: 'SDA', PB7: 'SCL', GND: 'GND' }, 'STM32G431CBU6'),
	cap('C1', '3V3'),
	part('Q1', 'transistor', { G: 'GH_A', D: 'VBUS', S: 'PH_A' }),
	part('Q2', 'transistor', { G: 'GL_A', D: 'PH_A', S: 'SH_A' }),
	part('U3', 'ic', { VCC: '3V3', SDA: 'SDA', SCL: 'SCL', GND: 'GND' }, 'AS5600'),
	part('SW1', 'switch', { 1: 'KEY', 2: 'GND' }),
	lamp(2, 'D_IN', 'D1'),
	lamp(1, 'D1', 'D2'),
	lamp(3, 'D2'),
	cap('C11', '5V'),
	cap('C12', '5V'),
	cap('C13', '5V'),
	// 没框进任何一块的
	part('R9', 'resistor', { 1: 'KEY', 2: '3V3' }),
	part('U9', 'ic', { IN: 'D_RAW', OUT: 'D_IN', VCC: '5V', GND: 'GND' }, 'SN74LV1T34'),
];
const blocks = [
	{ title: '1. Type-C 输入与 12V 快充诱骗', refs: ['USBC1', 'U1'] },
	{ title: '5. 主控 STM32G431', refs: ['U2', 'C1'] },
	{ title: '8. 功率桥 A 相', refs: ['Q1', 'Q2'] },
	{ title: '9. 磁角度传感器 AS5600', refs: ['U3'] },
	{ title: '10. 确认按键', refs: ['SW1'] },
	{ title: '11-1. 灯环第 1-2 颗', refs: ['LED2', 'LED1', 'C11', 'C12'] },
	{ title: '11-2. 灯环第 3 颗', refs: ['LED3', 'C13'] },
];

describe('画好的图分组摆板', () => {
	const { parts, roles, names } = groupSheet(sheet, blocks);
	const find = (ref: string) => [...parts].find(([, list]) => list.some(p => p.ref === ref))![0];

	it('每个零件都分到一组，一个不漏、不重', () => {
		expect([...parts.values()].flat().map(p => p.ref).sort()).toEqual(sheet.map(c => c.ref).sort());
	});

	it('照块名和芯片认出每组是干什么的', () => {
		const role = (ref: string) => roles.get(find(ref))!.category;
		expect([role('USBC1'), role('U2'), role('Q1'), role('U3'), role('SW1'), role('LED1'), role('U9')]).toEqual(['power', 'mcu', 'motor', 'sensor', 'input', 'light', 'interface']);
		expect(names.get(find('Q1'))).toBe('8. 功率桥 A 相');
		expect(parts.get(find('USBC1'))!.find(p => p.ref === 'USBC1')!.key).toBe('J1');
	});

	it('块名写了在板心的传感器记下来，没写的不猜', () => {
		expect(groupSheet(sheet, blocks).centre).toBeUndefined();
		const next = groupSheet(sheet, blocks.map(b => (b.title.includes('AS5600') ? { ...b, title: '9. 磁角度传感器 AS5600（板心）' } : b)));
		expect(next.parts.get(next.centre!)!.map(p => p.ref)).toContain('U3');
	});

	it('单独画一框的静电保护管跟着它保护的那个插座', () => {
		const guard = part('D2', 'ic', { IO1: 'DP', IO2: 'DN', VBUS: 'VBUS', GND: 'GND' }, 'USBLC6-2SC6');
		const next = groupSheet([...sheet, guard], [...blocks, { title: '2. USB 数据线保护 (ESD)', refs: ['D2'] }]);
		const home = [...next.parts].find(([, list]) => list.some(p => p.ref === 'USBC1'))!;
		expect(home[1].map(p => p.ref)).toContain('D2');
		expect([...next.names.values()]).not.toContain('2. USB 数据线保护 (ESD)');
	});

	it('单独画一框的采样电阻各跟各的功率管，说不清跟谁的滤波电容留在原处', () => {
		const more = [
			...sheet,
			part('Q3', 'transistor', { G: 'GL_B', D: 'PH_B', S: 'SH_B' }),
			part('U8', 'ic', { 'IN+': 'SH_A', 'IN-': 'GND', 'OUT': 'IA', 'VCC': '3V3' }, 'INA240A1'),
			part('R16', 'resistor', { 1: 'SH_A', 2: 'GND' }),
			part('R17', 'resistor', { 1: 'SH_B', 2: 'GND' }),
			cap('C20', '5V'),
		];
		const next = groupSheet(more, [{ title: '电流放大', refs: ['U8'] }, ...blocks, { title: '功率桥 B 相', refs: ['Q3'] }, { title: '采样电阻与滤波', refs: ['R16', 'R17', 'C20'] }]);
		const home = (ref: string) => [...next.parts].find(([, list]) => list.some(p => p.ref === ref))![0];
		expect(home('R16')).toBe(home('Q2'));
		expect(home('R17')).toBe(home('Q3'));
		expect(next.names.get(home('C20'))).toBe('采样电阻与滤波');
		expect([...next.parts.values()].flat()).toHaveLength(more.length);
	});

	it('分几块画的灯串合成一整圈，按信号走的顺序，每颗带自己的电容', () => {
		const strip = parts.get('strip')!;
		expect(strip.filter(p => p.key === 'D1').map(p => p.ref)).toEqual(['LED2', 'LED1', 'LED3']);
		expect(strip.filter(p => p.key === 'C1').map(p => p.unit)).toEqual([1, 2, 3]);
	});

	it('没框起来的电阻跟着它接的那个件走，只接电源和地的不乱认', () => {
		expect(find('R9')).toBe(find('SW1'));
	});

	it('一个框都没有的图也能分：每颗芯片、每个插座各成一组', () => {
		const bare = groupSheet(sheet, []);
		expect([...bare.parts.values()].flat()).toHaveLength(sheet.length);
		expect(bare.parts.size).toBeGreaterThan(5);
	});
});
