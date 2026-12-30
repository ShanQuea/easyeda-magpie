import type { SimDevice } from '@jlc-magpie/bricks';
import { describe, expect, it } from 'vitest';
import { buildSimPage, layoutSimBoard, renewSimPage } from '../src';

const devices: SimDevice[] = [
	{ instance: 'mcu', brick: 'mcu.esp32-c3-mini', name: { zh: 'ESP32-C3 主控', en: 'ESP32-C3 MCU' }, count: 1, model: 'esp32-c3', pins: {} },
	{ instance: 'strip', brick: 'light.ws2812-2020', name: { zh: '灯串', en: 'LED strip' }, count: 12, model: 'ws2812', pins: { DIN: 8 } },
	{ instance: 'btn', brick: 'input.button', name: { zh: '按键', en: 'Button' }, count: 1, model: 'button', pins: { KEY: 9 } },
	{ instance: 'th', brick: 'sensor.aht20', name: { zh: '温湿度', en: 'Humidity' }, count: 1, model: 'aht20', pins: {}, address: 0x38 },
];

describe('模拟页', () => {
	it('自动排版：灯串沿板边一圈，其余都在板内', () => {
		const board = layoutSimBoard(devices, { title: 'demo', firmware: 'pass', locale: 'zh' });
		const strip = board.parts.find(p => p.kind === 'ws2812')!;
		expect(strip.kind === 'ws2812' && strip.leds).toHaveLength(12);
		const xs = board.outline.map(p => p[0]);
		const ys = board.outline.map(p => p[1]);
		for (const part of board.parts) {
			const points = part.kind === 'ws2812' ? part.leds : [part.at];
			for (const [x, y] of points) {
				expect(x).toBeGreaterThan(Math.min(...xs));
				expect(x).toBeLessThan(Math.max(...xs));
				expect(y).toBeGreaterThan(Math.min(...ys));
				expect(y).toBeLessThan(Math.max(...ys));
			}
		}
		expect(board.i2c).toEqual([{ address: 0x38, model: 'aht20' }]);
	});

	it('pCB 上的位置优先；固件里的 </script> 不会截断页面', () => {
		const leds = Array.from({ length: 12 }, (_, i): [number, number] => [5 + i, 5]);
		const board = layoutSimBoard(devices, { title: 'a<b', firmware: 'print("</script>")', locale: 'en', outline: [[0, 0], [40, 0], [40, 30], [0, 30]], placed: { strip: leds, btn: [[20, 20]] } });
		expect(board.parts.find(p => p.id === 'btn')).toMatchObject({ at: [20, 20] });
		const html = buildSimPage(board);
		expect(html).toContain('<title>a&lt;b');
		expect(html.match(/<\/script>/g)).toHaveLength(3);
		const json = html.match(/<script id="board" type="application\/json">([\s\S]*?)<\/script>/)![1]!;
		expect(JSON.parse(json).firmware).toBe('print("</script>")');
	});

	it('以前存的试玩页换成现在的界面，板子、程序、运行库都还在', () => {
		const board = layoutSimBoard(devices, { title: '旧的', firmware: 'print(1)', locale: 'zh' });
		const now = buildSimPage(board, { mjs: 'export const m = "</script>"', wasm: 'AAAA' });
		const old = now.replace(/<style>[\s\S]*?<\/style>/, '<style>.old{}</style>');
		expect(old).not.toBe(now);
		expect(renewSimPage(old)).toBe(now);
		expect(renewSimPage('<p>别的页面</p>')).toBe('<p>别的页面</p>');
	});

	it('rP2040 的板子才带芯片模拟和 bootrom，I2C 带上接的脚', () => {
		const rp: SimDevice[] = [
			{ ...devices[0]!, instance: 'U1', brick: 'mcu.rp2040-min', model: 'rp2040' },
			{ instance: 'oled', brick: 'display.oled-i2c-header', name: { zh: '屏幕', en: 'OLED' }, count: 1, model: 'ssd1306', pins: { 'I2C.SDA': 0, 'I2C.SCL': 1 }, address: 0x3C },
		];
		const board = layoutSimBoard(rp, { title: 'rp', firmware: 'pass', locale: 'zh' });
		expect(board.chip).toBe('rp2040');
		expect(board.i2c).toEqual([{ address: 0x3C, model: 'ssd1306', sda: 0, scl: 1 }]);
		const runtime = { mjs: 'm', wasm: 'w', rp2040: 'export const Simulator = 1;' };
		const html = buildSimPage(board, runtime);
		expect(html).toContain('const createRp2040 = (');
		expect(html).toContain('export const Simulator');
		const esp = buildSimPage(layoutSimBoard(devices, { title: 'esp', firmware: 'pass', locale: 'zh' }), runtime);
		expect(esp).not.toContain('const createRp2040 = (');
		expect(esp).not.toContain('export const Simulator');
	});
});
