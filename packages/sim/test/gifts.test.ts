import type { SimEvent } from '../src';
import { builtinLibrary, GIFT_EFFECTS, GIFT_TEMPLATES, giftDesign, giftProgram, planDesign } from '@jlc-magpie/bricks';
import { describe, expect, it } from 'vitest';
import { createHardware, mapTraceback, prepareFirmware, PYTHON_SHIMS, runFirmware } from '../src';

const library = builtinLibrary();

let shared: Promise<any> | undefined;
let sink: string[] = [];
async function micropython(out: string[]) {
	sink = out;
	// @ts-expect-error 包里没有类型声明
	shared ??= import('@micropython/micropython-webassembly-pyscript/micropython.mjs').then(({ loadMicroPython }) => loadMicroPython({ stdout: (line: string) => sink.push(line), stderr: (line: string) => sink.push(`ERR ${line}`) }));
	return shared;
}

async function play(id: string, until: number, press?: [number, number]) {
	const template = GIFT_TEMPLATES.find(g => g.id === id)!;
	const plan = planDesign(giftDesign(template), brick => library.get(brick));
	expect(plan.problems.filter(p => p.level === 'error')).toEqual([]);
	const events: SimEvent[] = [];
	const lines: string[] = [];
	const strip = plan.devices.find(d => d.model === 'ws2812')!;
	const key = plan.devices.find(d => d.model === 'button')!.pins.KEY!;
	const hw = createHardware({ clock: 'virtual', until, buttons: [key], onEvent: e => events.push(e) });
	if (press) {
		hw.at(press[0], () => hw.press(key, true));
		hw.at(press[1], () => hw.press(key, false));
	}
	const mp = await micropython(lines);
	const source = giftProgram({ name: '测试 · "引号"', effect: template.effect, color: template.color, devices: plan.devices, locale: 'zh' });
	const result = await runFirmware(mp, hw, source, PYTHON_SHIMS, prepareFirmware, mapTraceback);
	const frames = events.flatMap(e => (e.type === 'neopixel' && e.pin === strip.pins.DIN ? [e.colors] : []));
	return { template, events, frames, lines, result };
}

describe('礼物模板', () => {
	it.each(GIFT_TEMPLATES.map(g => g.id))('%s：积木没有错误，程序跑得起来，灯在变、不超亮度', async (id) => {
		const { template, frames, result } = await play(id, 2500);
		expect(result.error).toBeUndefined();
		expect(frames.length).toBeGreaterThan(20);
		expect(new Set(frames.map(f => JSON.stringify(f))).size).toBeGreaterThan(5);
		expect(frames[0]).toHaveLength(template.leds);
		expect(Math.max(...frames.flat(2))).toBeLessThanOrEqual(Math.ceil(255 * 0.3));
	});

	it('短按换下一种灯光', async () => {
		const { lines } = await play('cat-lamp', 1500, [600, 750]);
		expect(lines).toEqual(['paint_breathe']);
	});

	it('长按放生日歌，放完蜂鸣器占空比回到 0', async () => {
		const { events, lines } = await play('birthday-card', 22_000, [300, 1500]);
		const tones = events.flatMap(e => (e.type === 'pwm' && e.duty > 0.4 ? [e.freq] : []));
		expect(tones.slice(0, 6).filter((f, i, all) => f !== all[i - 1])).toEqual([392, 440, 392, 523, 494]);
		expect(events.filter(e => e.type === 'pwm').at(-1)).toMatchObject({ duty: 0 });
		expect(lines).toEqual([]);
	}, 30_000);

	it('每种灯光都有名字', () => {
		for (const g of GIFT_TEMPLATES)
			expect(GIFT_EFFECTS[g.effect]).toBeDefined();
	});
});
