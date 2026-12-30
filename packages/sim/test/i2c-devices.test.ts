import type { SimEvent } from '../src';
import { describe, expect, it } from 'vitest';
import { createI2cDevices } from '../src';

function chip(model: string, lost = false) {
	let now = 0;
	const events: SimEvent[] = [];
	const device = [...createI2cDevices([{ address: 0x68, model }], () => now, e => events.push(e), { at: Date.UTC(2026, 11, 31, 23, 59, 58), lost }).values()][0]!;
	const write = (...bytes: number[]) => {
		device.start(false);
		bytes.forEach(device.write);
		device.stop();
	};
	return {
		device,
		events,
		write,
		wait: (ms: number) => (now += ms),
		read: (reg: number, n: number) => {
			write(reg);
			device.start(true);
			return Array.from({ length: n }, device.read);
		},
	};
}

describe('带电池的时钟芯片', () => {
	it('按 BCD 走时，跨年进位；三种芯片的寄存器各按各的排', () => {
		const ds = chip('ds3231');
		expect(ds.read(0, 7)).toEqual([0x58, 0x59, 0x23, 5, 0x31, 0x12, 0x26]);
		ds.wait(3000);
		expect(ds.read(0, 7)).toEqual([0x01, 0, 0, 6, 0x01, 0x01, 0x27]);
		expect(chip('pcf8563').read(2, 7)).toEqual([0x58, 0x59, 0x23, 0x31, 4, 0x12, 0x26]);
	});

	it('写时间一次传输收齐了才生效，还报一声；闹钟寄存器存得住', () => {
		const c = chip('ds3231');
		c.write(0, 0, 0x30, 0x07, 1, 0x15, 0x08, 0x27);
		c.wait(61_000);
		expect(c.read(0, 7)).toEqual([0x01, 0x31, 0x07, 1, 0x15, 0x08, 0x27]);
		expect(c.events).toEqual([{ type: 'clock', address: 0x68, at: Date.UTC(2027, 7, 15, 7, 30), was: Date.UTC(2026, 11, 31, 23, 59, 58) }]);
		c.write(0x07, 0x80, 0x45, 0x06);
		expect(c.read(0x07, 3)).toEqual([0x80, 0x45, 0x06]);
		expect(c.events).toHaveLength(1);
	});

	it('12 小时制、拨时间、没装过电池的标记', () => {
		const c = chip('ds3231', true);
		expect(c.read(0x0F, 1)[0]! & 0x80).toBe(0x80);
		c.write(0x0F, 0);
		expect(c.read(0x0F, 1)[0]! & 0x80).toBe(0);
		c.write(2, 0x40 | 0x20 | 0x09);
		expect(c.read(2, 1)).toEqual([0x69]);
		c.device.set({ time: 6 * 3600 });
		expect(c.read(0, 3)).toEqual([0, 0, 0x46]);
		expect(chip('ds1307', true).read(0, 1)[0]! & 0x80).toBe(0x80);
		expect(chip('pcf8563', true).read(2, 1)[0]! & 0x80).toBe(0x80);
	});
});

describe('温湿度传感器', () => {
	it('湿度拖到 100% 读出来还是满的，不会绕回 0', () => {
		const device = [...createI2cDevices([{ address: 0x38, model: 'aht20' }], () => 1000, () => {}).values()][0]!;
		const percent = (humidity: number) => {
			device.set({ humidity });
			device.start(true);
			const d = Array.from({ length: 6 }, device.read);
			return ((d[1]! << 12) | (d[2]! << 4) | (d[3]! >> 4)) / 1048576 * 100;
		};
		expect(percent(100)).toBeCloseTo(100, 2);
		expect(percent(50)).toBeCloseTo(50, 2);
		expect(percent(0)).toBe(0);
	});
});
