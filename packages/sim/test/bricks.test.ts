import type { Component, ComponentKind } from '@jlc-magpie/model';
import type { SimEvent } from '../src';
import { builtinLibrary, planDesign } from '@jlc-magpie/bricks';
import { describe, expect, it } from 'vitest';
import { createHardware, createI2cDevices, createTft, findWiring, layoutSimBoard, mapTraceback, PIN_LIMITS, pinTrouble, prepareFirmware, PYTHON_SHIMS, runFirmware } from '../src';

const lib = builtinLibrary();
const KINDS: Array<[RegExp, ComponentKind]> = [[/^R/, 'resistor'], [/^C/, 'capacitor'], [/^J/, 'connector'], [/^Q/, 'transistor'], [/^D/, 'diode'], [/^SW/, 'switch'], [/^U/, 'ic']];

/** 拼一块板：供电、主控、要试的积木 */
function plan(mcu: string, bricks: Record<string, string>) {
	const instances = [['usb', 'power.usb-c-5v'], ['ldo', 'power.ldo-3v3'], ['mcu', mcu], ...Object.entries(bricks)].map(([id, brick]) => ({ id: id!, brick: brick! }));
	return planDesign({ instances, links: [] }, id => lib.get(id));
}

function drawn(p: ReturnType<typeof plan>): Component[] {
	return p.sheets.flatMap(sheet => sheet.parts.map((part): Component => ({
		ref: `${sheet.instance}_${part.key}`,
		kind: KINDS.find(([re]) => re.test(part.key))?.[1] ?? 'other',
		lcsc: part.lcsc,
		partClass: 'basic',
		inBom: true,
		params: {},
		pins: Object.entries(part.nets).map(([pin, net], i) => {
			const names = pin.replace('?', '').split('|');
			return { number: names.find(n => /^\d+$/.test(n)) ?? String(i + 1), name: names[0]!, net };
		}),
	})));
}

let shared: Promise<any> | undefined;
let sink: string[] = [];

const ALL = {
	lcd: 'display.tft-spi-header',
	arm: 'motor.servo-header',
	sonar: 'sensor.ultrasonic-header',
	who: 'sensor.pir-header',
	th: 'sensor.dht11',
	pump: 'interface.relay-5v',
	tilt: 'sensor.mpu6050',
	dial: 'sensor.as5600',
};

describe('外设积木', () => {
	it.each(['mcu.esp32-s3', 'mcu.rp2040-min'])('%s 上拼齐八样：方案没错，画成图再认回来接法不变', (mcu) => {
		const p = plan(mcu, ALL);
		expect(p.problems.filter(x => x.level === 'error')).toEqual([]);
		const w = findWiring(drawn(p), lib);
		expect(w.problems).toEqual([]);
		const pins = (devices: typeof w.devices) => Object.fromEntries(devices.filter(d => d.model !== p.devices.find(x => x.instance === 'mcu')!.model && d.model !== 'button')
			.map(d => [d.model, Object.entries(d.pins).map(([k, v]) => [Object.keys(d.pins).length > 1 ? k.split('.').pop() : 'IO', v]).sort()]));
		expect(Object.keys(pins(w.devices)).sort()).toEqual(['as5600', 'dht11', 'hcsr04', 'mpu6050', 'pir', 'relay', 'servo', 'tft']);
		expect(pins(w.devices)).toEqual(pins(p.devices));
	});

	it('主控自带的下载键单独起名、排在最后；板上只有它一个键时照常叫按键', () => {
		const keys = (bricks: Record<string, string>) => {
			const { devices } = findWiring(drawn(plan('mcu.esp32-s3', bricks)), lib);
			return layoutSimBoard(devices, { title: '键', locale: 'zh', firmware: '' }).parts.flatMap(x => (x.kind === 'button' ? [[x.refs?.[0], x.title]] : []));
		};
		expect(keys({ btn: 'input.button' })).toEqual([['btn_SW1', undefined], ['mcu_SW1', 'BOOT 键']]);
		expect(keys({ who: 'sensor.pir-header' })).toEqual([['mcu_SW1', undefined]]);
	});

	it('生成的程序直接能跑：彩屏有画面，每样都有反应', async () => {
		const p = plan('mcu.esp32-s3', ALL);
		const { devices } = findWiring(drawn(p), lib);
		const program = p.firmware!.micropython!;
		const board = layoutSimBoard(devices, { title: '全都有', firmware: program, locale: 'zh' });
		expect(board.notes.join()).not.toMatch(/还不会模拟|接错/);
		const out: string[] = [];
		sink = out;
		// @ts-expect-error 包里没有类型声明
		shared ??= import('@micropython/micropython-webassembly-pyscript/micropython.mjs').then(({ loadMicroPython }) => loadMicroPython({ stdout: (line: string) => sink.push(line), stderr: (line: string) => sink.push(`ERR ${line}`), heapsize: 8 * 1024 * 1024 }));
		const events: SimEvent[] = [];
		const hw = createHardware({ clock: 'virtual', until: 6000, wired: board.wired, i2c: board.i2c, createDevices: createI2cDevices, createTft, pinTrouble: (pin, use) => pinTrouble(PIN_LIMITS['esp32-s3'], pin, use, true), onEvent: e => void events.push(e) });
		const pin = (to: string) => p.assignments.find(a => a.to === to)!.gpio;
		hw.setSensor(256 + pin('sonar.ECHO'), { distance: 37 });
		hw.setSensor(256 + pin('th.DHT'), { temperature: 26, humidity: 61 });
		hw.setSensor(0x36, { angle: 120 });
		const { error } = await runFirmware(await shared, hw, program, PYTHON_SHIMS, prepareFirmware, mapTraceback);
		expect(error).toBeUndefined();
		const said = out.join('\n');
		expect(Number(/sonar ([\d.]+) cm/.exec(said)?.[1])).toBeCloseTo(37, 0);
		expect(said).toMatch(/th 26 C 61 %/);
		expect(said).toMatch(/dial 120/);
		expect(said).toMatch(/tilt \[-?0\.0\d?, -?0\.0\d?, (?:1\.0|0\.99)\d?\]/);
		expect(new Set(events.flatMap(e => (e.type === 'servo' ? [e.us] : []))).size).toBeGreaterThan(2);
		const frame = events.filter(e => e.type === 'tft').at(-1) as Extract<SimEvent, { type: 'tft' }>;
		expect([frame.width, frame.height, frame.on]).toEqual([240, 240, true]);
		// 底色铺满，中间有黄字
		expect(frame.pixels[0]).toBe(0x10C6);
		expect(frame.pixels.filter(c => c === 0xFE88).length).toBeGreaterThan(300);
	}, 60_000);
});
