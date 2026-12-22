import type { SimEvent } from '../src';
import { builtinLibrary, planDesign } from '@jlc-magpie/bricks';
import { describe, expect, it } from 'vitest';
import { createHardware, mapTraceback, prepareFirmware, PYTHON_SHIMS, runFirmware } from '../src';

let shared: Promise<any> | undefined;
let sink: string[] = [];
async function micropython(out: string[]) {
	sink = out;
	// @ts-expect-error 包里没有类型声明
	shared ??= import('@micropython/micropython-webassembly-pyscript/micropython.mjs').then(({ loadMicroPython }) => loadMicroPython({ stdout: (line: string) => sink.push(line), stderr: (line: string) => sink.push(`ERR ${line}`) }));
	return shared;
}

async function run(source: string, options: { until: number; buttons?: number[]; i2c?: Array<{ address: number; model: string }>; script?: (hw: ReturnType<typeof createHardware>) => void }) {
	const out: string[] = [];
	const events: SimEvent[] = [];
	const mp = await micropython(out);
	const hw = createHardware({ clock: 'virtual', until: options.until, buttons: options.buttons, i2c: options.i2c, onEvent: e => events.push(e) });
	options.script?.(hw);
	const result = await runFirmware(mp, hw, source, PYTHON_SHIMS, prepareFirmware, mapTraceback);
	return { result, out, events, hw };
}

describe('prepareFirmware', () => {
	it('sleep 换成 await，while 里让出，用到 await 的函数变 async，顶层变量声明 global', () => {
		const { code, lineMap } = prepareFirmware([
			'import time, machine',
			'count = 0',
			'def blink(n):',
			'    global count',
			'    for i in range(n):',
			'        time.sleep_ms(100)',
			'        count += 1',
			'def twice():',
			'    blink(2)',
			'while True:',
			'    twice()',
		].join('\n'));
		expect(code).toContain('import sim_time as time, machine');
		expect(code).toContain('await time.sleep_ms(100)');
		expect(code).toContain('async def blink(n):');
		expect(code).toContain('async def twice():');
		expect(code).toContain('await blink(2)');
		expect(code).toContain('await twice()');
		expect(code).toMatch(/global (?=.*\bcount\b)(?=.*\bblink\b)(?=.*\btime\b).*/);
		expect(code).toContain('await __simt._yield()');
		const sleepLine = code.split('\n').findIndex(line => line.includes('await time.sleep_ms(100)')) + 1;
		expect(lineMap[sleepLine - 1]).toBe(6);
		expect(mapTraceback(`File "<stdin>", line ${sleepLine}, in blink`, lineMap)).toBe('File "<stdin>", line 6, in blink');
	});

	it('from time import sleep 和 utime 也认，已经有 await 的不重复加', () => {
		const { code } = prepareFirmware('from utime import sleep_ms as zz\nimport utime\nzz(5)\nutime.sleep(1)\nstrip[0] = (1, 2, 3)\n');
		expect(code).toContain('from sim_time import sleep_ms as zz');
		expect(code).toContain('import sim_time as utime');
		expect(code).toContain('await zz(5)');
		expect(code).toContain('await utime.sleep(1)');
		expect(code).not.toContain('await await');
		expect(code).not.toMatch(/global .*strip/);
	});
});

describe('在 MicroPython 里跑积木生成的固件', () => {
	it('心形灯牌：灯串转彩虹，按键有反应，温湿度和 OLED 都有', async () => {
		const lib = builtinLibrary();
		const plan = planDesign({
			instances: [
				{ id: 'usb', brick: 'power.usb-c-5v' },
				{ id: 'ldo', brick: 'power.ldo-3v3' },
				{ id: 'mcu', brick: 'mcu.esp32-c3-mini' },
				{ id: 'shift', brick: 'interface.level-shift-5v' },
				{ id: 'strip', brick: 'light.ws2812-2020', count: 12 },
				{ id: 'btn', brick: 'input.button' },
				{ id: 'oled', brick: 'display.oled-i2c-header' },
				{ id: 'th', brick: 'sensor.aht20' },
			],
			links: [{ from: 'shift.OUT', to: 'strip.DIN' }],
		}, id => lib.get(id));
		const devices = Object.fromEntries(plan.devices.map(d => [d.instance, d]));
		const stripPin = devices.strip!.pins.DIN!;
		const buttonPin = devices.btn!.pins.KEY!;
		expect(devices.oled!.address).toBe(0x3C);
		const { result, out, events } = await run(plan.firmware!.micropython!, {
			until: 2600,
			buttons: [buttonPin],
			i2c: [{ address: 0x3C, model: 'ssd1306' }, { address: 0x38, model: 'aht20' }],
			script: (hw) => {
				hw.setSensor(0x38, { temperature: 31.5, humidity: 62 });
				hw.at(500, () => hw.press(buttonPin, true));
				hw.at(560, () => hw.press(buttonPin, false));
			},
		});
		expect(result, out.join('\n')).toEqual({ ok: true });
		const frames = events.filter(e => e.type === 'neopixel') as Array<Extract<SimEvent, { type: 'neopixel' }>>;
		expect(frames.length).toBeGreaterThan(50);
		expect(frames[0]!.pin).toBe(stripPin);
		expect(frames[0]!.colors).toHaveLength(12);
		expect(frames[0]!.colors[0]).not.toEqual(frames.at(-1)!.colors[0]);
		expect(new Set(frames[0]!.colors.map(c => c.join())).size).toBeGreaterThan(6);
		expect(out.filter(line => line === 'btn pressed').length).toBeGreaterThan(0);
		expect(out.filter(line => line === 'btn pressed').length).toBeLessThan(6);
		expect(out).toContain('th 31.5 C 62.0 %');
		// 第一帧是初始化清屏，最后一帧写了字
		const oled = events.filter(e => e.type === 'oled').at(-1) as Extract<SimEvent, { type: 'oled' }>;
		expect(oled.width).toBe(128);
		expect(/[1-9a-f]/.test(oled.data.slice(0, 256))).toBe(true);
	}, 60_000);

	it('中断、定时器、全局变量、函数里 sleep 都能跑', async () => {
		const { result, out } = await run([
			'from machine import Pin, Timer',
			'import time',
			'presses = 0',
			'ticks = 0',
			'def on_press(pin):',
			'    global presses',
			'    presses += 1',
			'def on_tick(t):',
			'    global ticks',
			'    ticks += 1',
			'btn = Pin(9, Pin.IN, Pin.PULL_UP)',
			'btn.irq(handler=on_press, trigger=Pin.IRQ_FALLING)',
			'tim = Timer(0)',
			'tim.init(period=100, mode=Timer.PERIODIC, callback=on_tick)',
			'def wait(n):',
			'    for _ in range(n):',
			'        time.sleep_ms(50)',
			'wait(20)',
			'print("presses", presses, "ticks", ticks)',
		].join('\n'), {
			until: 5000,
			buttons: [9],
			script: (hw) => {
				hw.at(200, () => hw.press(9, true));
				hw.at(300, () => hw.press(9, false));
				hw.at(400, () => hw.press(9, true));
				hw.at(450, () => hw.press(9, false));
			},
		});
		expect(result, out.join('\n')).toEqual({ ok: true });
		const [, presses, , ticks] = out.find(line => line.startsWith('presses'))!.split(' ');
		expect(Number(presses)).toBe(2);
		expect(Number(ticks)).toBeGreaterThanOrEqual(9);
		expect(Number(ticks)).toBeLessThanOrEqual(11);
	}, 60_000);

	it('报错给出原固件的行号；没有 sleep 的死循环也停得下来', async () => {
		const broken = await run('import time\nx = 1\nprint(y)\n', { until: 1000 });
		expect(broken.result.ok).toBe(false);
		expect(broken.result.error).toMatch(/line 3/);
		expect(broken.result.error).toMatch(/NameError/);
		const busy = await run('n = 0\nwhile True:\n    n += 1\n', { until: 300 });
		expect(busy.result).toEqual({ ok: true });
	}, 60_000);

	it('oLED 地址对不上时和真板子一样报 OSError', async () => {
		const { result } = await run('import machine, ssd1306\ni2c = machine.SoftI2C(sda=machine.Pin(0), scl=machine.Pin(1))\noled = ssd1306.SSD1306_I2C(128, 64, i2c, addr=0x3D)\n', { until: 500, i2c: [{ address: 0x3C, model: 'ssd1306' }] });
		expect(result.ok).toBe(false);
		expect(result.error).toMatch(/OSError: \[Errno 19\] ENODEV/);
		expect(result.error).toMatch(/line 3/);
	}, 60_000);
});
