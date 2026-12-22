import type { Brick, DesignInput } from '../src';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BrickLibrary, BUILTIN_FILES, builtinLibrary, planDesign, validateBrick } from '../src';

const lib = builtinLibrary();
const lookup = (id: string) => lib.get(id);
const dir = join(import.meta.dirname, '../library');

function lamp(extra: Partial<DesignInput> = {}): DesignInput {
	return {
		instances: [
			{ id: 'usb', brick: 'power.usb-c-5v' },
			{ id: 'ldo', brick: 'power.ldo-3v3' },
			{ id: 'mcu', brick: 'mcu.esp32-c3-mini' },
			{ id: 'strip', brick: 'light.ws2812-2020', count: 12 },
			{ id: 'btn', brick: 'input.button' },
			...extra.instances ?? [],
		],
		links: extra.links ?? [],
	};
}

describe('brick library', () => {
	it('loads every file in library/ and each passes validation', () => {
		const files = readdirSync(dir).filter(f => f.endsWith('.json')).sort();
		expect(Object.keys(BUILTIN_FILES).sort()).toEqual(files);
		for (const file of files) {
			const brick = JSON.parse(readFileSync(join(dir, file), 'utf8')) as Brick;
			expect(validateBrick(brick), file).toEqual([]);
			expect(`${brick.id}.json`).toBe(file);
		}
		expect(lib.rejected.size).toBe(0);
		expect(lib.all()).toHaveLength(files.length);
	});

	it('finds bricks by plain words and category', () => {
		expect(lib.find({ text: '彩灯' })[0]?.id).toBe('light.ws2812-2020');
		expect(lib.find({ text: 'wifi' })[0]?.id).toBe('mcu.esp32-c3-mini');
		expect(lib.find({ category: 'power' }).map(b => b.id).sort()).toEqual(['power.ldo-3v3', 'power.usb-c-5v']);
		expect(lib.find({ text: 'wifi', minStatus: 'official' })).toEqual([]);
	});

	it('rejects a brick with a dangling net or a port that points nowhere', () => {
		const bad = structuredClone(lib.get('light.led')!) as Brick;
		bad.parts[0]!.pins = { 1: 'IN', 2: 'LOOSE' };
		expect(validateBrick(bad).join('\n')).toMatch(/LOOSE touches only one pin/);
		bad.ports.IO = { kind: 'signal', protocol: 'gpio', direction: 'in', nets: { IO: 'NOWHERE' } };
		expect(validateBrick(bad).join('\n')).toMatch(/port net NOWHERE is not on any part pin/);
		const library = new BrickLibrary({ 'bad.json': bad });
		expect(library.all()).toEqual([]);
		expect(library.rejected.get('bad.json')?.length).toBeGreaterThan(0);
	});
});

describe('planDesign', () => {
	it('catches a 3.3 V MCU driving 5 V WS2812 LEDs and points to the level shifter', () => {
		const plan = planDesign(lamp(), lookup);
		expect(plan.ok).toBe(false);
		const low = plan.problems.find(p => p.code === 'level-too-low');
		expect(low?.message.zh).toMatch(/3\.3V.*3\.5V/);
		expect(low?.fix?.zh).toMatch(/interface\.level-shift-5v/);
	});

	it('wires a heart lamp with the shifter: supplies, USB, pins, budget, sheets and firmware', () => {
		const plan = planDesign(lamp({
			instances: [{ id: 'shift', brick: 'interface.level-shift-5v' }],
			links: [{ from: 'shift.OUT', to: 'strip.DIN' }],
		}), lookup);
		expect(plan.problems.filter(p => p.level === 'error')).toEqual([]);
		expect(plan.ok).toBe(true);

		const auto = plan.autoLinks.map(l => `${l.from}->${l.to}`);
		expect(auto).toContain('ldo.VIN->usb.VBUS');
		expect(auto).toContain('mcu.3V3->ldo.VOUT');
		expect(auto).toContain('strip.VDD->usb.VBUS');
		expect(auto).toContain('shift.VCC->usb.VBUS');
		expect(auto.some(l => l.includes('usb.USB') && l.includes('mcu.USB'))).toBe(true);

		const vbus = plan.rails.find(r => r.net === 'VBUS')!;
		expect(vbus.load).toBeCloseTo(12 * 0.06 + 0.006 + 0.35 + 0.001, 3);
		expect(plan.problems.map(p => p.code)).toContain('needs-strong-supply');
		expect(plan.rails.find(r => r.net === '3V3')?.load).toBeCloseTo(0.35, 3);

		// 外设分到普通脚，不碰启动配置脚和串口
		const pins = plan.assignments.map(a => a.pin);
		expect(pins).toHaveLength(2);
		expect(pins.some(p => ['IO2', 'IO8', 'IO9', 'IO20', 'IO21'].includes(p))).toBe(false);

		const titles = plan.sheets.map(s => s.title);
		expect(titles[0]).toMatch(/^1\. Type-C|^1\. 5V/);
		expect(titles.findIndex(t => t.includes('ESP32'))).toBeLessThan(titles.findIndex(t => t.includes('WS2812')));

		const strip = plan.sheets.find(s => s.instance === 'strip')!;
		expect(strip.parts.filter(p => p.lcsc === 'C52917434')).toHaveLength(12);
		expect(strip.parts[0]!.nets['DIN|DI']).toBe('STRIP_DIN');
		expect(strip.parts[0]!.nets['VDD|VCC']).toBe('VBUS');
		expect(strip.parts[11]!.noConnect).toContain('DOUT|DO');
		expect(strip.interfaces).toEqual(['STRIP_DIN']);

		const mcu = plan.sheets.find(s => s.instance === 'mcu')!;
		const module = mcu.parts[0]!;
		expect(module.nets['IO19|GPIO19']).toBe('USB_DP');
		expect(module.noConnect).toContain('IO10|GPIO10');
		expect(module.nets['IO2|GPIO2']).toBe('MCU_IO2');

		expect(plan.bom.find(r => r.lcsc === 'C52917434')?.qty).toBe(12);

		const fw = plan.firmware!.micropython;
		const din = plan.assignments.find(a => a.to === 'shift.IN')!.gpio;
		expect(fw).toContain(`strip = neopixel.NeoPixel(machine.Pin(${din}), 12)`);
		expect(fw).toMatch(/btn = machine\.Pin\(\d+, machine\.Pin\.IN, machine\.Pin\.PULL_UP\)/);
		expect(fw).not.toContain('None');
		expect(fw).toContain('while True:');
	});

	it('adds I2C pull-ups when nothing on the bus has them and shares one bus', () => {
		const plan = planDesign({
			instances: [
				{ id: 'usb', brick: 'power.usb-c-5v' },
				{ id: 'ldo', brick: 'power.ldo-3v3' },
				{ id: 'mcu', brick: 'mcu.esp32-c3-mini' },
				{ id: 'th', brick: 'sensor.aht20' },
			],
		}, lookup);
		expect(plan.ok).toBe(true);
		expect(plan.added.map(a => a.brick)).toEqual(['bus.i2c-pullup']);
		expect(plan.autoLinks.find(l => l.from === 'th.VDD')?.to).toBe('ldo.VOUT');
		expect(plan.autoLinks.find(l => l.from === 'i2c_pullup.VCC')).toBeUndefined();
		const pull = plan.sheets.find(s => s.instance === 'i2c_pullup')!;
		expect(pull.parts.map(p => p.nets['1'])).toEqual(['3V3', '3V3']);
		expect(pull.parts.map(p => p.nets['2']).sort()).toEqual(['I2C_SCL', 'I2C_SDA']);
		expect(plan.firmware!.micropython).toMatch(/i2c = machine\.SoftI2C\(sda=machine\.Pin\(\d+\), scl=machine\.Pin\(\d+\)/);
	});

	it('does not add pull-ups when a module brings its own, and keeps the module on 3.3 V', () => {
		const plan = planDesign({
			instances: [
				{ id: 'usb', brick: 'power.usb-c-5v' },
				{ id: 'ldo', brick: 'power.ldo-3v3' },
				{ id: 'mcu', brick: 'mcu.esp32-c3-mini' },
				{ id: 'oled', brick: 'display.oled-i2c-header' },
				{ id: 'th', brick: 'sensor.aht20' },
			],
		}, lookup);
		expect(plan.ok).toBe(true);
		expect(plan.added).toEqual([]);
		expect(plan.autoLinks.find(l => l.from === 'oled.VCC')?.to).toBe('ldo.VOUT');
		expect(plan.assignments.filter(a => a.net.startsWith('I2C_'))).toHaveLength(4);
		expect(new Set(plan.assignments.filter(a => a.net.startsWith('I2C_')).map(a => a.pin)).size).toBe(2);
	});

	it('an ATmega328P board runs on 5 V, keeps I2C on A4/A5 and gets an Arduino sketch', () => {
		const plan = planDesign({
			instances: [
				{ id: 'usb', brick: 'power.usb-c-5v' },
				{ id: 'mcu', brick: 'mcu.atmega328p-uno' },
				{ id: 'strip', brick: 'light.ws2812-2020', count: 8 },
				{ id: 'btn', brick: 'input.button' },
				{ id: 'oled', brick: 'display.oled-i2c-header' },
				{ id: 'th', brick: 'sensor.aht20' },
			],
		}, lookup);
		expect(plan.problems.filter(p => p.level === 'error')).toEqual([]);
		const i2c = plan.assignments.filter(a => a.net.startsWith('I2C_'));
		expect(new Set(i2c.map(a => a.pin))).toEqual(new Set(['A4', 'A5']));
		expect(plan.assignments.filter(a => ['D0', 'D1', 'D11', 'D12', 'D13'].includes(a.pin))).toEqual([]);
		expect(plan.firmware?.micropython).toBeUndefined();
		const sketch = plan.firmware!.arduino!;
		expect(sketch).toContain('#include <Wire.h>');
		expect(sketch).toMatch(/Adafruit_NeoPixel strip\(8, \d+, NEO_GRB/);
		expect(sketch.match(/void setup\(\)/g)).toHaveLength(1);
		expect(sketch).not.toMatch(/\{(?:PIN|ID|COUNT)/);
	});

	it('flags a module whose own pull-ups sit on 5 V', () => {
		const plan = planDesign({
			instances: [
				{ id: 'usb', brick: 'power.usb-c-5v' },
				{ id: 'ldo', brick: 'power.ldo-3v3' },
				{ id: 'mcu', brick: 'mcu.esp32-c3-mini' },
				{ id: 'oled', brick: 'display.oled-i2c-header' },
			],
			links: [{ from: 'oled.VCC', to: 'usb.VBUS' }],
		}, lookup);
		expect(plan.ok).toBe(false);
		expect(plan.problems.find(p => p.code === 'level-too-high')?.message.zh).toMatch(/5V/);
	});

	it('reports I2C address clashes, over-current and missing MCU in plain words', () => {
		const twoSensors = planDesign({
			instances: [
				{ id: 'usb', brick: 'power.usb-c-5v' },
				{ id: 'ldo', brick: 'power.ldo-3v3' },
				{ id: 'mcu', brick: 'mcu.esp32-c3-mini' },
				{ id: 'a', brick: 'sensor.aht20' },
				{ id: 'b', brick: 'sensor.aht20' },
			],
		}, lookup);
		expect(twoSensors.problems.find(p => p.code === 'i2c-address')?.message.zh).toMatch(/0x38/);

		const design = lamp({
			instances: [{ id: 'shift', brick: 'interface.level-shift-5v' }],
			links: [{ from: 'shift.OUT', to: 'strip.DIN' }],
		});
		design.instances.find(i => i.id === 'strip')!.count = 64;
		const big = planDesign(design, lookup);
		expect(big.problems.find(p => p.code === 'over-current')?.message.zh).toMatch(/VBUS 最多给 3A/);

		const noMcu = planDesign({ instances: [{ id: 'usb', brick: 'power.usb-c-5v' }, { id: 'btn', brick: 'input.button' }] }, lookup);
		expect(noMcu.problems.find(p => p.code === 'unlinked-signal')?.message.zh).toMatch(/没有主控/);

		const unknown = planDesign({ instances: [{ id: 'x', brick: 'nope' }] }, lookup);
		expect(unknown.problems[0]?.code).toBe('unknown-brick');
	});

	it('honours a requested MCU pin and refuses to give it twice', () => {
		const plan = planDesign(lamp({
			instances: [{ id: 'shift', brick: 'interface.level-shift-5v' }, { id: 'led', brick: 'light.led' }],
			links: [{ from: 'shift.OUT', to: 'strip.DIN' }, { from: 'led.IO', to: 'mcu.IO7' }, { from: 'btn.KEY', to: 'mcu.IO7' }],
		}), lookup);
		expect(plan.problems.find(p => p.code === 'pin-taken')).toBeDefined();
		const ok = planDesign(lamp({
			instances: [{ id: 'shift', brick: 'interface.level-shift-5v' }, { id: 'led', brick: 'light.led' }],
			links: [{ from: 'shift.OUT', to: 'strip.DIN' }, { from: 'led.IO', to: 'mcu.IO7' }],
		}), lookup);
		expect(ok.ok).toBe(true);
		expect(ok.assignments.find(a => a.to === 'led.IO')?.pin).toBe('IO7');
	});
});
