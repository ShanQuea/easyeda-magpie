import type { Mcu32, SimEvent } from '../src';
import { readFileSync } from 'node:fs';
import * as lib from 'rp2040js';
import { describe, expect, it } from 'vitest';
import { createI2cDevices, createMcu32, createRv32, readMcu32Firmware } from '../src';

const file = (name: string) => new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
const text = (s: string) => new TextEncoder().encode(s);

function boot(chip: Mcu32, name: string, pins: { button: number; strips: number[]; sda: number; scl: number }) {
	const image = readMcu32Firmware(file(name), name, true, chip);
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
	}, createI2cDevices, createRv32);
	return { mcu, events, state, until: (what: string) => {
		for (let i = 0; i < 100 && !state.out.includes(what); i++)
			mcu.run(10, 5000);
		return state.out;
	} };
}

describe('读 STM32、CH32 固件', () => {
	it('认得自己的，不是这颗芯片的说清楚为什么', () => {
		expect(readMcu32Firmware(file('g030-demo.hex'), 'a.hex', true, 'stm32g030')).toMatchObject({ chip: 'stm32g030', format: 'hex' });
		expect(readMcu32Firmware(file('ch32v003-demo.hex'), 'a.hex', true, 'ch32v003')).toMatchObject({ chip: 'ch32v003', format: 'hex' });
		expect(readMcu32Firmware(file('ch32v003-demo.hex'), 'a.hex', true, 'stm32g030')).toEqual({ error: expect.stringContaining('别的芯片') });
		expect(readMcu32Firmware(file('g030-demo.hex'), 'a.hex', true, 'ch32v003')).toEqual({ error: expect.stringContaining('ARM') });
		expect(readMcu32Firmware(file('uno-demo.hex'), 'a.hex', true, 'stm32g030')).toHaveProperty('error');
		expect(readMcu32Firmware(text('hello'), 'x.txt', true, 'ch32v003')).toEqual({ error: expect.stringContaining('认不出') });
		const big = new Uint8Array(64);
		new DataView(big.buffer).setUint32(0, 0x20005000, true);
		new DataView(big.buffer).setUint32(4, 0x08000101, true);
		expect(readMcu32Firmware(big, 'f103.bin', true, 'stm32g030')).toEqual({ error: expect.stringContaining('内存更大') });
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
