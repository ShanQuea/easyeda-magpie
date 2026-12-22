import type { SimEvent } from '../src/engine';
import { readFileSync } from 'node:fs';
import * as lib from 'rp2040js';
import { describe, expect, it } from 'vitest';
import { createRp2040, readFirmware } from '../src/chip';
import { createI2cDevices } from '../src/i2c-devices';
import { RP2040_BOOTROM_B64 } from '../src/rp2040-bootrom';

const demo = new Uint8Array(readFileSync(new URL('./fixtures/rp2040-demo.uf2', import.meta.url)));

describe('编译好的固件', () => {
	it('认得出 UF2、HEX、BIN，认错了说清楚', () => {
		const uf2 = readFirmware(demo, 'demo.uf2', true);
		expect(uf2).toMatchObject({ chip: 'rp2040', format: 'uf2' });
		const image = uf2 as Exclude<typeof uf2, { error: string }>;
		const flat = new Uint8Array(image.blocks.reduce((a, b) => a + b.data.length, 0));
		image.blocks.forEach((b, i) => flat.set(b.data, i * 256));

		const record = (type: number, address: number, data: number[]) => {
			const bytes = [data.length, (address >> 8) & 255, address & 255, type, ...data];
			const sum = (-bytes.reduce((a, b) => a + b, 0)) & 255;
			return `:${[...bytes, sum].map(b => b.toString(16).padStart(2, '0').toUpperCase()).join('')}`;
		};
		const lines = [record(4, 0, [0x10, 0x00])];
		for (let at = 0; at < flat.length; at += 16)
			lines.push(record(0, at, [...flat.slice(at, at + 16)]));
		lines.push(record(1, 0, []));
		const hex = readFirmware(new TextEncoder().encode(lines.join('\r\n')), 'demo.hex', true);
		expect(hex).toMatchObject({ format: 'hex', size: flat.length });
		expect(readFirmware(flat, 'demo.bin', true)).toMatchObject({ format: 'bin', size: flat.length });

		// 别的芯片的固件
		const esp = demo.slice();
		esp.set([0x6C, 0xA0, 0x2B, 0xD4], 28);
		expect(readFirmware(esp, 'x.uf2', true)).toEqual({ error: expect.stringContaining('ESP32-C3 的固件') });
		expect(readFirmware(new Uint8Array([0xE9, 0, 0, 0]), 'x.bin', true)).toEqual({ error: expect.stringContaining('ESP32') });
		const avr = new TextEncoder().encode(`${record(0, 0, [0x0C, 0x94, 0x5C, 0x00])}\n${record(1, 0, [])}`);
		expect(readFirmware(avr, 'blink.hex', true)).toEqual({ error: expect.stringContaining('AVR') });
		expect(readFirmware(new Uint8Array([1, 2, 3]), 'x.txt', false)).toEqual({ error: expect.stringContaining('unknown file') });
	});

	it('在 RP2040 上跑：串口、点灯、PIO 灯串、I2C 屏幕、按键', () => {
		const image = readFirmware(demo, 'demo.uf2', true);
		if ('error' in image)
			throw new Error(image.error);
		const events: SimEvent[] = [];
		let text = '';
		const chip = createRp2040(lib, RP2040_BOOTROM_B64, image, {
			buttons: [9],
			strips: [3],
			i2c: [{ address: 0x3C, model: 'ssd1306', sda: 4, scl: 5 }],
			onEvent: (e) => {
				if (e.type === 'uart')
					text += e.text;
				else
					events.push(e);
			},
		}, createI2cDevices);
		for (let i = 0; i < 50 && !text.includes('ready'); i++)
			chip.run(10, 5000);
		chip.run(20, 5000);
		expect(text).toBe('hello rp2040\nready\n');
		expect(events).toContainEqual({ type: 'pin', pin: 25, value: 1 });
		expect(events).toContainEqual({ type: 'neopixel', pin: 3, colors: [[255, 0, 0], [0, 255, 0], [0, 0, 255]] });
		const oled = events.filter(e => e.type === 'oled').at(-1);
		expect(oled).toMatchObject({ on: true, width: 128, height: 64 });
		expect((oled as { data: string }).data.slice(0, 20)).toBe('ffffffffffffffff0000');

		chip.press(9, true);
		chip.run(30, 5000);
		chip.press(9, false);
		chip.run(10, 5000);
		expect(text).toContain('pressed\n');
		expect(events.filter(e => e.type === 'neopixel').at(-1)).toEqual({ type: 'neopixel', pin: 3, colors: [[64, 64, 64], [64, 64, 64], [64, 64, 64]] });
	});
});
