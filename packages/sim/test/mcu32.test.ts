import type { Mcu32, SimEvent } from '../src';
import { readFileSync } from 'node:fs';
import * as lib from 'rp2040js';
import { describe, expect, it } from 'vitest';
import { createI2cDevices as createDevices, createCortexM3, createMcu32, createPinDevices, createRv32, createTft, MCU32, mcu32Of, readMcu32Firmware } from '../src';

const file = (name: string) => new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
const text = (s: string) => new TextEncoder().encode(s);

function boot(chip: Mcu32, name: string, pins: { button: number; strips: number[]; sda: number; scl: number } = { button: 16, strips: [], sda: 23, scl: 22 }) {
	const image = readMcu32Firmware(file(name), name, true, MCU32[chip]);
	if ('error' in image)
		throw new Error(image.error);
	const events: SimEvent[] = [];
	const state = { out: '' };
	const mcu = createMcu32(lib, image, {
		buttons: [pins.button],
		strips: pins.strips,
		i2c: [{ address: 0x3C, model: 'ssd1306', sda: pins.sda, scl: pins.scl }, { address: 0x38, model: 'aht20', sda: pins.sda, scl: pins.scl }],
		onEvent: (e) => {
			if (e.type === 'uart')
				state.out += e.text;
			else
				events.push(e);
		},
	}, { spec: MCU32[chip], createDevices, createRv32, createCortexM3 });
	return { mcu, events, state, until: (what: string) => {
		for (let i = 0; i < 100 && !state.out.includes(what); i++)
			mcu.run(10, 5000);
		return state.out;
	} };
}

describe('读 STM32、CH32 固件', () => {
	it('认得自己的，不是这颗芯片的说清楚为什么', () => {
		expect(readMcu32Firmware(file('g030-demo.hex'), 'a.hex', true, MCU32.stm32g030)).toMatchObject({ chip: 'stm32g030', format: 'hex' });
		expect(readMcu32Firmware(file('ch32v003-demo.hex'), 'a.hex', true, MCU32.ch32v003)).toMatchObject({ chip: 'ch32v003', format: 'hex' });
		expect(readMcu32Firmware(file('ch32v003-demo.hex'), 'a.hex', true, MCU32.stm32g030)).toEqual({ error: expect.stringContaining('别的芯片') });
		expect(readMcu32Firmware(file('g030-demo.hex'), 'a.hex', true, MCU32.ch32v003)).toEqual({ error: expect.stringContaining('ARM') });
		expect(readMcu32Firmware(file('uno-demo.hex'), 'a.hex', true, MCU32.stm32g030)).toHaveProperty('error');
		expect(readMcu32Firmware(text('hello'), 'x.txt', true, MCU32.ch32v003)).toEqual({ error: expect.stringContaining('认不出') });
		const big = new Uint8Array(64);
		new DataView(big.buffer).setUint32(0, 0x20005000, true);
		new DataView(big.buffer).setUint32(4, 0x08000101, true);
		expect(readMcu32Firmware(big, 'f103.bin', true, MCU32.stm32g030)).toEqual({ error: expect.stringContaining('内存更大') });
	});
});

describe('stm32G030（ST 官方 HAL 编的固件）', () => {
	it('时钟、串口、PWM、DMA 灯串、翻转引脚灯串、I2C、ADC、按键中断都对', () => {
		const { mcu, events, state, until } = boot('stm32g030', 'g030-demo.hex', { button: 0, strips: [7, 5], sda: 23, scl: 22 });
		mcu.setSensor(0x38, { temperature: 30 });
		mcu.setAdc(1, 32768);
		expect(until('ready').split('\n').slice(0, 5)).toEqual(['hello g030', '64', '1', '299', '2048']);
		expect(events).toContainEqual({ type: 'neopixel', pin: 7, colors: [[40, 0, 0], [0, 40, 0], [0, 0, 40]] });
		expect(events).toContainEqual({ type: 'neopixel', pin: 5, colors: [[2, 1, 3]] });
		expect(events).toContainEqual({ type: 'pwm', pin: 6, freq: 1000, duty: 0.25 });
		const oled = events.filter(e => e.type === 'oled').at(-1) as Extract<SimEvent, { type: 'oled' }>;
		expect(oled.data.slice(0, 20)).toBe('ffffffffffffffff0000');
		expect(state.out).not.toContain('pressed');
		mcu.press(0, true);
		mcu.send('x');
		expect(until('got')).toContain('pressed 1');
	});
});

describe('cH32V003（ch32fun 编的固件）', () => {
	it('rV32EC 指令、调试口 printf、系统定时器中断、PWM、DMA 灯串、屏幕、ADC、按键中断都对', () => {
		const { mcu, events, until } = boot('ch32v003', 'ch32v003-demo.hex', { button: 50, strips: [38], sda: 33, scl: 34 });
		mcu.setAdc(2, 32768);
		const lines = until('ready').split('\n');
		expect(lines.slice(0, 3)).toEqual(['hello v003', 'oled 0', 'adc 512']);
		// 中断里数的毫秒和延时函数对得上
		expect(Number(/100ms = (\d+)/.exec(lines[3]!)?.[1])).toBeCloseTo(100, -1);
		expect(events).toContainEqual({ type: 'neopixel', pin: 38, colors: [[0, 0, 40], [0, 40, 0], [40, 0, 0]] });
		expect(events).toContainEqual({ type: 'pwm', pin: 52, freq: 1000, duty: 0.25 });
		const oled = events.filter(e => e.type === 'oled').at(-1) as Extract<SimEvent, { type: 'oled' }>;
		expect(oled.data.slice(0, 20)).toBe('ffffffffffffffff0000');
		mcu.press(50, true);
		expect(until('pressed')).toContain('pressed 1');
	});

	it('接在不是 I2C 的脚上的屏幕够不着', () => {
		const { mcu, events } = boot('ch32v003', 'ch32v003-demo.hex', { button: 50, strips: [], sda: 48, scl: 47 });
		mcu.run(200, 5000);
		expect(events.some(e => e.type === 'oled' && /[1-9a-f]/.test(e.data))).toBe(false);
	});
});

describe.each([
	{ chip: 'stm32f103' as const, name: 'f103', mhz: '72', adc: '511', duty: 0.251 },
	{ chip: 'ch32v203' as const, name: 'ch32v203', mhz: '144', adc: '2048', duty: 0.016 },
])('$name（Arduino 编的固件）', ({ chip, name, mhz, adc, duty }) => {
	it('时钟、乘除法、浮点、模拟读写、I2C 收发、延时、按键中断、串口都对', () => {
		const { mcu, events, state, until } = boot(chip, `${name}-demo.hex`);
		mcu.setSensor(0x38, { temperature: 30 });
		mcu.setAdc(1, 32768);
		expect(until('ready').trim().split(/\r?\n/)).toEqual([
			'hello',
			mhz,
			...['2793967749', '1311942330', '-13871', '-48', '428571431', '2', '-13871.539', '1414.2136', '-109876'],
			`adc ${adc}`,
			...['i2c 38', 'i2c 3C', 'temp 30.0', 'got 1', 'got 2', 'got 3', 'ms 100'],
			expect.stringMatching(/^us (?:99|100)$/),
			'ready',
		]);
		expect(events).toContainEqual({ type: 'pwm', pin: 6, freq: 1000, duty });
		expect(state.out).not.toContain('pressed');
		mcu.press(16, true);
		expect(until('pressed 1')).toContain('pressed 1');
		mcu.send('x');
		expect(until('got x')).toContain('got x');
	});

	it('随机运算和电脑上算的一样', () => {
		expect(boot(chip, `${name}-arith.hex`).until('!').split('\n')).toEqual(['ace189e5', '495dfe79', 'ad758dbe', '!']);
	});
});

it('sTM32F103：位带、中断嵌套、SVC、BASEPRI、切换栈、DMA 发灯串', () => {
	const { events, until } = boot('stm32f103', 'f103-core.hex', { button: 16, strips: [6], sda: 23, scl: 22 });
	expect(until('end').trim().split('\n')).toEqual(['512', '1', '4096', '123', '123', '3', '5', '5', 'end']);
	expect(events).toContainEqual({ type: 'neopixel', pin: 6, colors: [[0, 40, 5]] });
});

it('干等的时候不一条条地跑', () => {
	const { mcu } = boot('stm32f103', 'f103-demo.hex');
	mcu.run(1000, 5000);
	const before = mcu.instructions();
	mcu.run(1000, 5000);
	expect(mcu.instructions() - before).toBeLessThan(1e6);
});

it('按型号认芯片', () => {
	const cases = { 'STM32F103C8T6': 'stm32f103', 'STM32F103CBT6': 'stm32f103xb', 'STM32F103C6T6': undefined, 'STM32F103VET6': undefined, 'STM32G030F6P6TR': 'stm32g030', 'STM32G030K8T6': 'stm32g030x8', 'STM32G030C8T6': 'stm32g030x8', 'CH32V203C8T6': 'ch32v203', 'CH32V203G6U6': 'ch32v203x6', 'CH32V003J4M6': 'ch32v003', 'CH32V307VCT6': undefined };
	expect(Object.fromEntries(Object.keys(cases).map(k => [k, mcu32Of(k)]))).toEqual(cases);
});

it('sTM32G030 上的超声波、DHT11、舵机、彩屏、人体感应、继电器', () => {
	const image = readMcu32Firmware(file('g030-parts.hex'), 'parts.hex', true, MCU32.stm32g030);
	if ('error' in image)
		throw new Error(image.error);
	const events: SimEvent[] = [];
	let out = '';
	const mcu = createMcu32(lib, image, {
		wired: { highs: [11], echoes: [{ trig: 16, echo: 17 }], dhts: [{ pin: 0, model: 'dht11' }], servos: [6], screens: [{ id: 'LCD', dc: 1, cs: 4, sck: 5, mosi: 7 }] },
		kit: { createPinDevices, createTft },
		onEvent: e => void (e.type === 'uart' ? out += e.text : events.push(e)),
	}, { spec: MCU32.stm32g030, createDevices, createRv32 });
	mcu.setSensor(256 + 17, { distance: 42 });
	mcu.setSensor(256, { temperature: 23, humidity: 58 });
	const until = (lines: number) => {
		for (let i = 0; i < 60 && out.split('\n').length <= lines; i++)
			mcu.run(20, 5000);
	};
	const servo = () => events.filter(e => e.type === 'servo').at(-1);
	until(1);
	expect(servo()).toMatchObject({ pin: 6, hz: 50, us: 1000 });
	const frame = events.filter(e => e.type === 'tft').at(-1) as Extract<SimEvent, { type: 'tft' }>;
	expect([frame.on, frame.pixels[0], frame.pixels[240 * 20 - 1], frame.pixels[240 * 20]]).toEqual([true, 0x07E0, 0x07E0, 0]);
	mcu.press(11, true);
	until(2);
	mcu.run(40, 5000);
	const rows = out.trim().split('\n').map(line => line.split(' ').map(Number));
	expect(Math.abs(rows[0]![0]! - 42)).toBeLessThanOrEqual(1);
	expect(rows[0]!.slice(1)).toEqual([23, 58, 1, 0]);
	expect(rows[1]!.slice(1)).toEqual([23, 58, 1, 1]);
	expect(events).toContainEqual({ type: 'pin', pin: 12, value: 1 });
	expect(servo()).toMatchObject({ us: 2000 });
}, 30_000);
