import type { Component, ComponentKind } from '@jlc-magpie/model';
import { builtinLibrary } from '@jlc-magpie/bricks';
import { describe, expect, it } from 'vitest';
import { findWiring, layoutSimBoard, packScene } from '../src';

function part(ref: string, kind: ComponentKind, lcsc: string | undefined, pins: Array<[string, string, string?]>, mpn?: string): Component {
	return { ref, kind, lcsc, mpn, partClass: 'basic', inBom: true, params: {}, pins: pins.map(([number, name, net]) => ({ number, name, ...net && { net } })) };
}

const netlist = [
	part('U1', 'ic', 'C2838502', [['1', 'GND', 'GND'], ['3', '3V3', '3V3'], ['12', 'IO8', 'LED_3V3'], ['13', 'IO9', 'BTN'], ['5', 'IO0', 'SDA'], ['6', 'IO1', 'SCL'], ['7', 'IO2', 'IND']]),
	part('U2', 'ic', 'C473338', [['2', 'A', 'LED_3V3'], ['4', 'Y', 'LED_5V'], ['3', 'GND', 'GND'], ['5', 'VCC', '5V']]),
	part('LED3', 'led', 'C52917434', [['1', 'DOUT'], ['2', 'GND', 'GND'], ['3', 'DIN', 'D2'], ['4', 'VDD', '5V']]),
	part('LED1', 'led', 'C52917434', [['1', 'DOUT', 'D1'], ['2', 'GND', 'GND'], ['3', 'DIN', 'LED_5V'], ['4', 'VDD', '5V']]),
	part('LED2', 'led', 'C52917434', [['1', 'DOUT', 'D2'], ['2', 'GND', 'GND'], ['3', 'DIN', 'D1'], ['4', 'VDD', '5V']]),
	part('SW1', 'switch', 'C318884', [['1', '1', 'BTN'], ['4', '4', 'GND']]),
	part('SW2', 'switch', 'C318884', [['1', '1', 'FLOAT'], ['4', '4', 'GND']]),
	part('J1', 'connector', 'C2691448', [['1', '1', 'GND'], ['2', '2', '3V3'], ['3', '3', 'SCL'], ['4', '4', 'SDA']]),
	part('R1', 'resistor', 'C11702', [['1', '1', 'IND'], ['2', '2', 'IND_A']]),
	part('D9', 'led', 'C2286', [['2', 'A', 'IND_A'], ['1', 'K', 'GND']]),
];

describe('从网表认接线', () => {
	it('顺着电平转换、串联电阻追到 GPIO，灯串按串接顺序，没接上的照实说', () => {
		const w = findWiring(netlist, builtinLibrary());
		expect(w.mcu).toMatchObject({ ref: 'U1', model: 'esp32-c3' });
		const byModel = (m: string) => w.devices.filter(d => d.model === m);
		expect(byModel('ws2812')).toEqual([expect.objectContaining({ count: 3, pins: { DIN: 8 }, refs: ['LED1', 'LED2', 'LED3'] })]);
		expect(byModel('button')).toEqual([expect.objectContaining({ pins: { KEY: 9 }, refs: ['SW1'] })]);
		expect(byModel('ssd1306')).toEqual([expect.objectContaining({ pins: { SDA: 0, SCL: 1 }, address: 0x3C, refs: ['J1'] })]);
		expect(byModel('led')).toEqual([expect.objectContaining({ pins: { IO: 2 }, refs: ['D9'] })]);
		expect(w.problems).toEqual([expect.stringMatching(/^SW2 没接到 U1 的引脚上/)]);
	});

	it('时钟芯片按型号认，AI 自己拼的积木也行；没接上的照实说', () => {
		const rtc = (sda: string) => part('U5', 'ic', 'C722467', [['2', 'VCC', '3V3'], ['5', 'GND', 'GND'], ['6', 'VBAT', 'BAT'], ['7', 'SDA', sda], ['8', 'SCL', 'SCL']], 'DS3231MZ+');
		const w = findWiring([...netlist, rtc('SDA')], builtinLibrary());
		expect(w.devices.find(d => d.model === 'ds3231')).toMatchObject({ pins: { SDA: 0, SCL: 1 }, address: 0x68, refs: ['U5'] });
		const board = layoutSimBoard(w.devices, { title: '钟', firmware: '', locale: 'zh' });
		expect(board.i2c).toContainEqual({ address: 0x68, model: 'ds3231', sda: 0, scl: 1 });
		expect(board.notes.join()).not.toContain('U5');
		expect(findWiring([...netlist, rtc('ELSE')], builtinLibrary()).problems.join()).toContain('U5');
	});

	it('认得 RP2040：芯片（GPIO26_ADC0 这种脚名）和树莓派 Pico 模块（GP2）', () => {
		const chip = netlist.map(c => (c.ref === 'U1' ? part('U1', 'ic', 'C2040', [['57', 'GND', 'GND'], ['1', 'IOVDD', '3V3'], ['11', 'GPIO8', 'LED_3V3'], ['38', 'GPIO26_ADC0', 'BTN'], ['2', 'GPIO0', 'SDA'], ['3', 'GPIO1', 'SCL'], ['4', 'GPIO2', 'IND']]) : c));
		const w = findWiring(chip, builtinLibrary());
		expect(w.mcu).toMatchObject({ ref: 'U1', model: 'rp2040' });
		expect(w.devices.find(d => d.model === 'button')?.pins).toEqual({ KEY: 26 });
		const pico = netlist.map(c => (c.ref === 'U1' ? part('U1', 'ic', undefined, [['38', 'GND', 'GND'], ['11', 'GP8', 'LED_3V3'], ['12', 'GP9', 'BTN']], 'Raspberry Pi Pico') : c));
		const p = findWiring(pico, builtinLibrary());
		expect(p.mcu?.model).toBe('rp2040');
		expect(p.devices.find(d => d.model === 'ws2812')?.pins).toEqual({ DIN: 8 });
	});

	it('认得 ATmega328P 和 Arduino Nano：脚换成 Arduino 编号，主频看晶振', () => {
		// 嘉立创符号里的脚名带着复用功能
		const pins: Array<[string, string, string?]> = [['3', 'GND', 'GND'], ['4', 'VCC', '5V'], ['1', '(PCINT19/OC2B/INT1)PD3', 'BTN'], ['12', '(PCINT0/CLKO/ICP1)PB0', 'LED_3V3'], ['27', 'PC4(ADC4/SDA/PCINT12)', 'SDA'], ['28', 'PC5(ADC5/SCL/PCINT13)', 'SCL'], ['17', 'PB5(SCK/PCINT5)', 'IND'], ['7', '(PCINT6/XTAL1/TOSC1)PB6', 'X1'], ['8', '(PCINT7/XTAL2/TOSC2)PB7', 'X2']];
		const rest = netlist.filter(c => c.ref !== 'U1');
		const crystal: Component = { ...part('Y1', 'crystal', undefined, [['1', 'OSC1', 'X1'], ['3', 'OSC2', 'X2']]), value: { value: 12e6, unit: 'Hz' } };
		const w = findWiring([part('U1', 'ic', undefined, pins, 'ATMEGA328P-AU'), crystal, ...rest], builtinLibrary());
		expect(w.mcu).toMatchObject({ model: 'atmega328p', clock: 12e6 });
		const pinsOf = (m: string) => w.devices.find(d => d.model === m)?.pins;
		expect(pinsOf('button')).toEqual({ KEY: 3 });
		expect(pinsOf('ws2812')).toEqual({ DIN: 8 });
		expect(pinsOf('ssd1306')).toEqual({ SDA: 18, SCL: 19 });
		expect(pinsOf('led')).toEqual({ IO: 13 });
		const bare = findWiring([part('U1', 'ic', undefined, pins, 'ATMEGA328P-AU'), ...rest], builtinLibrary());
		expect(bare.mcu?.clock).toBe(8e6);
		expect(bare.problems.join()).toContain('没接晶振');
		const nano = findWiring([part('U1', 'ic', undefined, [['4', 'GND', 'GND'], ['6', 'D3', 'BTN'], ['23', 'A4', 'SDA'], ['24', 'A5', 'SCL']], 'Arduino Nano'), ...rest], builtinLibrary());
		expect(nano.mcu).toMatchObject({ model: 'atmega328p', clock: 16e6 });
		expect(nano.devices.find(d => d.model === 'ssd1306')?.pins).toEqual({ SDA: 18, SCL: 19 });
	});

	it('没有主控、灯串断开都会说', () => {
		const cut = netlist.map(c => (c.ref === 'U2' ? part('U2', 'ic', 'C473338', [['2', 'A', 'NOWHERE'], ['4', 'Y', 'LED_5V']]) : c));
		expect(findWiring(cut, builtinLibrary()).problems.join()).toMatch(/LED1…LED3、SW2 没接到 U1/);
		expect(findWiring(netlist.filter(c => c.ref !== 'U1'), builtinLibrary()).problems.join()).toMatch(/没找到能模拟的主控/);
	});
});

describe('3D 场景打包', () => {
	it('板子、板上的件、要模拟的板外件留下，远处无关的件不要', async () => {
		const quad = (x0: number, y0: number, x1: number, y1: number, z: number) => [[x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z]];
		const quads = [quad(0, 0, 10, 10, 0), quad(4, 4, 6, 6, 1), quad(20, 0, 22, 2, 1), quad(80, 80, 82, 82, 1)];
		const pos = new Float32Array(quads.flat(2));
		const tris = new Uint32Array(quads.flatMap((_, q) => [4 * q, 4 * q + 1, 4 * q + 2, 4 * q, 4 * q + 2, 4 * q + 3]));
		const boardTri = new Uint8Array([1, 1, 0, 0, 0, 0, 0, 0]);
		const color = new Float32Array(8 * 3).fill(0.5);
		const scene = await packScene({
			pos,
			tris,
			color,
			boardTri,
			outline: [[0, 0], [10, 0], [10, 10], [0, 10]],
			parts: [{ ref: 'U1', box: [3.5, 3.5, 6.5, 6.5] }, { ref: 'SW1', box: [19.5, -0.5, 22.5, 2.5] }, { ref: 'J9', box: [79, 79, 83, 83] }],
			keep: ['SW1'],
		});
		expect(scene.groups.map(g => g.ref)).toEqual(['', 'U1', 'SW1']);
		expect(scene.omitted).toBe(1);
		expect(scene.indices).toBe(18);
		expect(scene.groups[1]!.box).toEqual([4, 4, 1, 6, 6, 1]);
		expect(scene.data.length).toBeGreaterThan(20);
	});
});
