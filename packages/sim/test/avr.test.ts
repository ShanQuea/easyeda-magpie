import type { SimEvent } from '../src';
import { readFileSync } from 'node:fs';
import * as lib from 'avr8js';
import { describe, expect, it } from 'vitest';
import { createAvr, createI2cDevices, readAvrFirmware } from '../src';

const demo = new Uint8Array(readFileSync(new URL('./fixtures/uno-demo.hex', import.meta.url)));
const text = (s: string) => new TextEncoder().encode(s);
/** 拼一行 HEX，算好校验 */
function record(address: number, type: number, data: number[]) {
	const rec = [data.length, address >> 8, address & 255, type, ...data];
	return `:${[...rec, -rec.reduce((a, b) => a + b, 0) & 255].map(b => b.toString(16).padStart(2, '0')).join('')}`;
}

describe('arduino 固件', () => {
	it('读 .hex；不对的说清楚为什么', () => {
		expect(readAvrFirmware(demo, 'demo.hex', true)).toMatchObject({ chip: 'atmega328p', format: 'hex' });
		expect(readAvrFirmware(text('hello'), 'x.uf2', true)).toEqual({ error: expect.stringContaining('不是给 Arduino') });
		expect(readAvrFirmware(text(':0100000001FF'), 'x.hex', true)).toEqual({ error: expect.stringContaining('第 1 行校验') });
		const mega = Array.from({ length: 57 }, (_, i) => record(i * 4, 0, [0x0C, 0x94, 0x72, 0x00])).join('\n');
		expect(readAvrFirmware(text(mega), 'mega.hex', true)).toEqual({ error: expect.stringContaining('Arduino Mega') });
		expect(readAvrFirmware(text(record(0x8000, 0, [1, 2])), 'big.hex', true)).toEqual({ error: expect.stringContaining('32 KB') });
		const arm = [record(0, 4, [0x08, 0x00]), record(0, 0, [1, 2, 3, 4])].join('\n');
		expect(readAvrFirmware(text(arm), 'stm32.hex', true)).toEqual({ error: expect.stringContaining('ARM') });
	});

	it('在 ATmega328P 上跑：串口、灯、PWM、灯串、屏幕、传感器、按键、模拟输入', () => {
		const image = readAvrFirmware(demo, 'demo.hex', true);
		if ('error' in image)
			throw new Error(image.error);
		const events: SimEvent[] = [];
		let out = '';
		const chip = createAvr(lib, image, {
			buttons: [2],
			strips: [6],
			clock: 16e6,
			i2c: [{ address: 0x3C, model: 'ssd1306', sda: 18, scl: 19 }, { address: 0x38, model: 'aht20', sda: 18, scl: 19 }],
			onEvent: (e) => {
				if (e.type === 'uart')
					out += e.text;
				else
					events.push(e);
			},
		}, createI2cDevices);
		chip.setSensor(0x38, { temperature: 30, humidity: 50 });
		chip.setAdc(14, 32768);
		for (let i = 0; i < 80 && !out.includes('ready'); i++)
			chip.run(10, 5000);
		const lines = out.split(/\r?\n/);
		expect(lines.slice(0, 5)).toEqual(['hello uno', 'oled ok', '0', '30.0', '512']);
		expect(events).toContainEqual({ type: 'pin', pin: 13, value: 1 });
		expect(events).toContainEqual({ type: 'neopixel', pin: 6, colors: [[40, 0, 0], [0, 40, 0], [0, 0, 40]] });
		const pwm = events.filter(e => e.type === 'pwm' && e.pin === 9).at(-1);
		expect(pwm).toMatchObject({ duty: expect.closeTo(0.25, 1) });
		const oled = events.filter(e => e.type === 'oled').at(-1) as Extract<SimEvent, { type: 'oled' }>;
		expect(oled.data.slice(0, 20)).toBe('ffffffffffffffff0000');

		chip.press(2, true);
		chip.run(20, 5000);
		chip.press(2, false);
		chip.run(20, 5000);
		chip.send('A');
		chip.run(20, 5000);
		expect(out).toMatch(/down\r\nup\r\nB$/);
	});

	it('接在别的脚上的 I2C 设备，硬件 I2C 够不着', () => {
		const image = readAvrFirmware(demo, 'demo.hex', true);
		if ('error' in image)
			throw new Error(image.error);
		let out = '';
		const chip = createAvr(lib, image, { buttons: [], i2c: [{ address: 0x3C, model: 'ssd1306', sda: 4, scl: 5 }], onEvent: (e) => {
			if (e.type === 'uart')
				out += e.text;
		} }, createI2cDevices);
		for (let i = 0; i < 80 && !out.includes('ready'); i++)
			chip.run(10, 5000);
		expect(out.split(/\r?\n/)[2]).toBe('2');
	});
});
