import { describe, expect, it } from 'vitest';
import { tools, Workspace } from '../src';
import { compareWiring } from '../src/sim-tools';
import { FakeHost } from './fake-host';

const simulate = tools.find(t => t.name === 'simulate_board')!;
const lamp = {
	instances: [
		{ id: 'usb', brick: 'power.usb-c-5v' },
		{ id: 'ldo', brick: 'power.ldo-3v3' },
		{ id: 'mcu', brick: 'mcu.esp32-c3-mini' },
		{ id: 'shift', brick: 'interface.level-shift-5v' },
		{ id: 'strip', brick: 'light.ws2812-2020', count: 8 },
		{ id: 'btn', brick: 'input.button' },
		{ id: 'oled', brick: 'display.oled-i2c-header' },
	],
	links: [{ from: 'shift.OUT', to: 'strip.DIN' }],
};

/** 从模拟页里取出嵌进去的板子数据 */
function boardOf(html: string) {
	const json = html.match(/<script id="board" type="application\/json">([\s\S]*?)<\/script>/)![1]!;
	return JSON.parse(json);
}

describe('simulate_board', () => {
	it('把积木设计做成能跑的网页交给宿主', async () => {
		const host = new FakeHost([]);
		let page: { html: string; title: string } | undefined;
		host.simRuntime = async () => ({ mjs: 'export const loadMicroPython = 1;', wasm: 'AGFzbQ==' });
		host.showSimulation = async (html, title) => {
			page = { html, title };
			return { shown: true };
		};
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const out = await simulate.run(ctx, { ...lamp, title: '小夜灯' }) as Record<string, any>;
		expect(out.shown).toBe(true);
		expect(out.board).toMatch(/sketch, laid out automatically/);
		expect(out.wiring).toMatch(/brick plan/);
		expect(out.needsInternet).toBeUndefined();
		expect(page!.title).toBe('小夜灯');
		const board = boardOf(page!.html);
		expect(board.parts.map((p: { kind: string }) => p.kind).sort()).toEqual(['button', 'mcu', 'oled', 'ws2812']);
		expect(board.parts.find((p: { kind: string }) => p.kind === 'ws2812').leds).toHaveLength(8);
		expect(board.i2c).toEqual([{ address: 0x3C, model: 'ssd1306', sda: expect.any(Number), scl: expect.any(Number) }]);
		expect(board.firmware).toContain('neopixel.NeoPixel');
		expect(out.program).toMatch(/skeleton.*NOT a program of yours/);
		expect(board.notes.join()).toMatch(/usb.*ldo.*shift/);
		const script = page!.html.match(/<script type="module">([\s\S]*?)<\/script>/)![1]!;
		// eslint-disable-next-line no-new-func
		expect(() => new Function(script)).not.toThrow();
		expect(page!.html).toContain('AGFzbQ==');
	});

	it('先自己玩一遍：有毛病不给用户看，同一段程序再给一次才放行', async () => {
		const host = new FakeHost([]);
		let shows = 0;
		host.showSimulation = async () => ({ shown: !!++shows });
		const jobs: unknown[] = [];
		host.playTest = async (job) => {
			jobs.push(job);
			return job.firmware === 'good' ? { ok: true, problems: [], seen: ['reacts'] } : { ok: false, problems: ['too dim'], seen: [] };
		};
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		expect(await simulate.run(ctx, { ...lamp, firmware: 'bad' })).toMatchObject({ shown: false, problems: ['too dim'] });
		expect(shows).toBe(0);
		expect(jobs[0]).toMatchObject({ lights: true, buttons: [{ pin: expect.any(Number) }], i2c: [{ address: 0x3C }] });
		expect(await simulate.run(ctx, { ...lamp, firmware: 'bad' })).toMatchObject({ shown: true, playtest: { problems: ['too dim'] } });
		expect(await simulate.run(ctx, { ...lamp, firmware: 'good' })).toMatchObject({ shown: true, playtest: { seen: ['reacts'] } });
		host.playTest = async () => {
			throw new Error('worker died');
		};
		expect(await simulate.run(ctx, { ...lamp, firmware: 'other' })).toMatchObject({ shown: true });
	});

	it('自己改的程序照样跑；没有运行时就走 CDN；有错的设计不出页面', async () => {
		const host = new FakeHost([]);
		let html = '';
		host.showSimulation = async (h) => {
			html = h;
			return { shown: true };
		};
		const ctx = { workspace: new Workspace(host), locale: 'en' as const };
		const out = await simulate.run(ctx, { ...lamp, firmware: 'print("hi")' }) as Record<string, any>;
		expect(out.needsInternet).toBeTruthy();
		expect(boardOf(html).firmware).toBe('print("hi")');
		expect(html).toContain('"runtime" type="application/json">null');
		const bad = await simulate.run(ctx, { instances: [{ id: 'mcu', brick: 'mcu.esp32-c3-mini' }, { id: 'strip', brick: 'light.ws2812-2020', count: 8 }] }) as Record<string, any>;
		expect(bad.shown).toBe(false);
		expect(bad.problems.length).toBeGreaterThan(0);
	});

	it('arduino 板子：本机编得过就直接跑，编不过把报错交回来，MicroPython 程序不收', async () => {
		const host = new FakeHost([]);
		let html = '';
		host.simRuntime = async () => ({ mjs: 'MICROPYTHON_GLUE', wasm: 'AGFzbQ==', avr: 'export const CPU = 1;' });
		host.showSimulation = async (h) => {
			html = h;
			return { shown: true };
		};
		const uno = { instances: [{ id: 'usb', brick: 'power.usb-c-5v' }, { id: 'mcu', brick: 'mcu.atmega328p-uno' }, { id: 'led', brick: 'light.led' }] };
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		let sketch = '';
		host.compileProgram = async (s, chip) => {
			sketch = s;
			expect(chip.model).toBe('atmega328p');
			return { hex: 'OjAwMDAwMDAxRkY=' };
		};
		const out = await simulate.run(ctx, uno) as Record<string, any>;
		expect(sketch).toContain('void setup()');
		expect(out.program).toMatch(/; compiled on this computer/);
		expect(out.simulated.join()).toMatch(/led D\d/);
		expect(boardOf(html)).toMatchObject({ chip: 'atmega328p', compiled: { data: 'OjAwMDAwMDAxRkY=' } });
		expect(html).toContain('export const CPU');
		expect(html).not.toContain('MICROPYTHON_GLUE');
		const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)![1]!;
		// eslint-disable-next-line no-new-func
		expect(() => new Function(script)).not.toThrow();

		host.compileProgram = async () => ({ error: 'Adafruit_NeoPixel.h: No such file' });
		const failed = await simulate.run(ctx, uno) as Record<string, any>;
		expect(failed.compileError).toContain('NeoPixel');
		expect(failed.program).toMatch(/waits for a compiled/);
		expect(boardOf(html).compiled).toBeUndefined();

		await expect(simulate.run(ctx, { ...uno, firmware: 'print("hi")' })).rejects.toThrow('setup 和 loop');

		const asked: string[] = [];
		const how: unknown[] = [];
		let installed = false;
		let answer = false;
		host.confirm = async (lines, options) => {
			asked.push(lines.join('\n'));
			how.push(options);
			return answer;
		};
		host.compileProgram = async () => (installed ? { hex: 'OjAwMDAwMDAxRkY=' } : { missing: 'avr', label: 'Arduino', download: 50, disk: 250 });
		host.installBuildTools = async (core) => {
			installed = core === 'avr';
		};
		const skipped = await simulate.run(ctx, uno) as Record<string, any>;
		expect(skipped).toMatchObject({ shown: true, program: expect.stringMatching(/no build tools/), tell: expect.stringContaining('先不装「Arduino 扩展」') });
		await simulate.run(ctx, uno);
		expect(asked).toHaveLength(1);
		expect(asked[0]).toMatch(/50 MB[\s\S]*不装也行/);
		// 自动模式也得问
		expect(how[0]).toMatchObject({ always: true, yes: '装上，接着试玩', no: '先不装' });
		await simulate.run(ctx, { ...uno, install_tools: true });
		expect(asked).toHaveLength(2);
		answer = true;
		expect((await simulate.run({ workspace: new Workspace(host), locale: 'zh' as const }, uno) as Record<string, any>).program).toMatch(/; compiled on this computer/);
	});
});

describe('程序的引脚和板上的对一遍', () => {
	const device = (instance: string, model: string, pins: Record<string, number>, refs?: string[]) => ({ instance, brick: '', name: { zh: instance, en: instance }, count: 1, model, pins, ...refs && { refs } });

	it('名字叫法不同、同类的件顺序不同，接对了就不报', () => {
		const planned = [device('buz', 'buzzer', { IN: 5 }), device('knob', 'knob', { OUT: 0 }), device('lux', 'knob', { OUT: 1 }), device('oled', 'ssd1306', { 'I2C.SDA': 3, 'I2C.SCL': 4 })];
		const actual = [device('a', 'buzzer', { IO: 5 }, ['BUZZER1']), device('b', 'knob', { IO: 1 }, ['R6']), device('c', 'knob', { IO: 0 }, ['R8']), device('d', 'ssd1306', { SDA: 3, SCL: 4 }, ['H1'])];
		expect(compareWiring(planned, actual, true)).toEqual([]);
	});

	it('真接错了、SDA 和 SCL 对调了照样报', () => {
		expect(compareWiring([device('btn', 'button', { KEY: 6 })], [device('x', 'button', { IO: 7 }, ['SW2'])], true)[0]).toContain('SW2');
		expect(compareWiring([device('oled', 'ssd1306', { 'I2C.SDA': 3, 'I2C.SCL': 4 })], [device('d', 'ssd1306', { SDA: 4, SCL: 3 }, ['H1'])], true)).toHaveLength(1);
		expect(compareWiring([device('knob', 'knob', { OUT: 0 })], [], true)[0]).toContain('没找到');
	});
});
