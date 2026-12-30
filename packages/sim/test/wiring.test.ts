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

describe('更多主控和外设', () => {
	const mcu = (mpn: string, pins: Array<[string, string]>) => part('U1', 'ic', undefined, [['1', 'GND', 'GND'], ...pins.map(([name, net], i): [string, string, string] => [String(i + 2), name, net])], mpn);
	const button = part('SW1', 'switch', undefined, [['1', '1', 'KEY'], ['3', '3', 'GND']]);
	const wire = (...parts: Component[]) => findWiring(parts, builtinLibrary());
	const found = (w: ReturnType<typeof wire>) => Object.fromEntries(w.devices.slice(1).map(d => [d.instance, [d.model, d.pins]]));

	it('eSP32 一家和 Pico 2 都认得，脚名各写各的也行', () => {
		for (const [mpn, name, model, gpio] of [
			['ESP32-S3-WROOM-1U-N16R8', 'IO12', 'esp32-s3', 12],
			['ESP32-S3-WROOM-1-N8', 'TXD0', 'esp32-s3', 43],
			['ESP32-WROOM-32E-N4', 'SENSOR_VP', 'esp32', 36],
			['ESP32 DevKit V1', 'D13', 'esp32', 13],
			['ESP32-C6-WROOM-1-N8', 'RXD0', 'esp32-c6', 17],
			['ESP32-S2-WROOM', 'IO33', 'esp32-s2', 33],
			['ESP32-C3-MINI-1', 'IO9', 'esp32-c3', 9],
			['Raspberry Pi Pico 2', 'GP15', 'rp2350', 15],
			['Raspberry Pi Pico W', 'GP15', 'rp2040', 15],
		] as const) {
			const w = wire(mcu(mpn, [[name, 'KEY'], ['IO5', 'SPARE']]), button);
			expect([mpn, w.mcu?.model, w.devices[1]?.pins.KEY]).toEqual([mpn, model, gpio]);
		}
		expect(wire(part('U9', 'ic', undefined, [['1', 'TXD', 'KEY']], 'CH340C 适合 ESP32 下载'), button).mcu).toBeUndefined();
		expect(wire(mcu('ESP32-C5', [['IO1', 'KEY']]), button).mcu).toBeUndefined();
	});

	it('用错脚、地址撞车，还没跑程序就说', () => {
		const led = part('D1', 'led', undefined, [['1', 'K', 'GND'], ['2', 'A', 'OUT']]);
		expect(wire(mcu('ESP32-WROOM-32E', [['IO34', 'OUT']]), led).problems).toEqual([expect.stringMatching(/D1 接错了脚：ESP32 的 GPIO34 只能当输入/)]);
		expect(wire(mcu('ESP32-WROOM-32E', [['IO34', 'KEY']]), button).problems).toEqual([]);
		expect(wire(mcu('ESP32-S3-WROOM-1-N16R8', [['IO36', 'OUT']]), led).problems.join()).toMatch(/GPIO36 用在了片内的大内存上/);
		expect(wire(mcu('ESP32-S3-WROOM-1-N8', [['IO36', 'OUT']]), led).problems).toEqual([]);
		const bus = [['IO8', 'SDA'], ['IO9', 'SCL']] as Array<[string, string]>;
		const gyro = (ad0: string) => part('U2', 'ic', undefined, [['1', 'VCC', '3V3'], ['2', 'SDA', 'SDA'], ['3', 'SCL', 'SCL'], ['4', 'AD0', ad0], ['5', 'GND', 'GND']], 'MPU-6050');
		const clock = part('U3', 'ic', undefined, [['1', 'VCC', '3V3'], ['2', 'SDA', 'SDA'], ['3', 'SCL', 'SCL'], ['5', 'GND', 'GND']], 'DS3231MZ+');
		expect(wire(mcu('ESP32-S3-WROOM-1', bus), gyro('GND'), clock).problems).toEqual([expect.stringMatching(/U2 和 U3 .*0x68，会打架/)]);
		const moved = wire(mcu('ESP32-S3-WROOM-1', bus), gyro('3V3'), clock);
		expect(moved.problems).toEqual([]);
		expect(moved.devices.find(d => d.model === 'mpu6050')?.address).toBe(0x69);
	});

	it('下载口和屏幕接口是同一种排针，不当成没接上的屏幕', () => {
		const swd = part('H1', 'connector', 'C2691448', [['1', '1', '3V3'], ['2', '2', 'MCU_SWDIO'], ['3', '3', 'MCU_SWCLK'], ['4', '4', 'GND']]);
		const w = wire(mcu('STM32F103C8T6', [['PB6', 'SCL'], ['PB7', 'SDA']]), swd);
		expect(w.problems).toEqual([]);
		expect(found(w)).toEqual({});
	});

	it('插在排针上的模块看网络名：彩屏、舵机、超声波、人体感应、DHT', () => {
		const header = (ref: string, ...nets: string[]) => part(ref, 'connector', undefined, nets.map((n, i): [string, string, string] => [String(i + 1), String(i + 1), n]));
		const w = wire(
			mcu('ESP32-WROOM-32E', [['IO18', 'LCD_SCK'], ['IO23', 'LCD_MOSI'], ['IO2', 'LCD_DC'], ['IO4', 'LCD_RST'], ['IO13', 'ARM_SERVO'], ['IO12', 'SERVO2'], ['IO14', 'SONAR_TRIG'], ['IO27', 'ECHO_3V'], ['IO26', 'DHT_DATA'], ['IO25', 'PIR_OUT'], ['IO22', 'UART_TX']]),
			header('J1', 'GND', '3V3', 'LCD_SCK', 'LCD_MOSI', 'LCD_RST', 'LCD_DC', 'GND', '3V3'),
			header('J2', 'ARM_SERVO', '5V', 'GND', 'SERVO2', '5V', 'GND'),
			header('J3', '5V', 'SONAR_TRIG', 'SONAR_ECHO', 'GND'),
			// 回波是 5V 的，分压以后才进主控
			part('R1', 'resistor', undefined, [['1', '1', 'SONAR_ECHO'], ['2', '2', 'ECHO_3V']]),
			part('R2', 'resistor', undefined, [['1', '1', 'ECHO_3V'], ['2', '2', 'GND']]),
			header('J4', '3V3', 'DHT_DATA', 'GND'),
			part('R3', 'resistor', undefined, [['1', '1', '3V3'], ['2', '2', 'DHT_DATA']]),
			header('J5', '5V', 'PIR_OUT', 'GND'),
			header('J6', 'UART_TX', '3V3', 'GND'),
		);
		expect(w.problems).toEqual([]);
		expect(found(w)).toEqual({
			J1: ['tft', { SCK: 18, MOSI: 23, DC: 2, RST: 4 }],
			J2: ['servo', { IO: 13 }],
			J2_2: ['servo', { IO: 12 }],
			J3: ['hcsr04', { TRIG: 14, ECHO: 27 }],
			J4: ['dht11', { IO: 26 }],
			J5: ['pir', { IO: 25 }],
		});
		const board = layoutSimBoard(w.devices, { title: '什么都有', firmware: '', locale: 'zh' });
		expect(board.wired).toEqual({ highs: [25], echoes: [{ trig: 14, echo: 27 }], dhts: [{ pin: 26, model: 'dht11' }], servos: [13, 12], screens: [{ id: 'J1', dc: 2, sck: 18, mosi: 23, rst: 4 }] });
		expect(board.limits?.name).toBe('ESP32');
		expect(board.parts.find(p => p.id === 'J3')).toMatchObject({ kind: 'sensor', address: 256 + 27, title: '超声波测距', sliders: [{ key: 'distance' }] });
	});

	it('高低电平不搞反：继电器走三极管、ULN2003，接电源的按键，拉低才亮的灯', () => {
		const u = mcu('ESP32-S3-WROOM-1', [['IO4', 'RLY'], ['IO5', 'RLY2'], ['IO6', 'KEY'], ['IO7', 'LED_K']]);
		const coil = (ref: string, net: string) => part(ref, 'other', undefined, [['1', '1', '5V'], ['2', '2', net], ['3', 'COM', 'L'], ['4', 'NO', 'L1']], 'SRD-05VDC-SL-C 继电器');
		const w = wire(
			u,
			coil('K1', 'COIL1'),
			part('Q1', 'transistor', undefined, [['1', 'B', 'QB'], ['2', 'E', 'GND'], ['3', 'C', 'COIL1']]),
			part('R1', 'resistor', undefined, [['1', '1', 'RLY'], ['2', '2', 'QB']]),
			coil('K2', 'COIL2'),
			part('U4', 'ic', undefined, [['1', '1B', 'RLY2'], ['16', '1C', 'COIL2'], ['8', 'E', 'GND'], ['9', 'COM', '5V']], 'ULN2003A 继电器驱动'),
			part('SW1', 'switch', undefined, [['1', '1', 'KEY'], ['3', '3', '3V3']]),
			part('R2', 'resistor', undefined, [['1', '1', 'KEY'], ['2', '2', 'GND']]),
			part('D1', 'led', undefined, [['1', 'K', 'LED_K'], ['2', 'A', 'LED_A']]),
			part('R3', 'resistor', undefined, [['1', '1', '3V3'], ['2', '2', 'LED_A']]),
			// 位号叫 K 的按键不是继电器
			part('K3', 'switch', undefined, [['1', '1', 'KEY'], ['3', '3', 'GND']]),
		);
		expect(w.problems).toEqual([]);
		expect(found(w)).toEqual({ K1: ['relay', { IO: 4 }], K2: ['relay', { IO: 5 }], SW1: ['button', { KEY: 6 }], K3: ['button', { KEY: 6 }], D1: ['led', { IO: 7 }] });
		const board = layoutSimBoard(w.devices, { title: '', firmware: '', locale: 'zh' });
		expect(board.parts.find(p => p.id === 'SW1')).toMatchObject({ high: true });
		expect(board.parts.find(p => p.id === 'D1')).toMatchObject({ low: true });
		expect(board.parts.find(p => p.id === 'K1')).not.toHaveProperty('low');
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
