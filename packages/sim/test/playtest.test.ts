import type { PlayJob } from '../src';
import { builtinLibrary, planDesign } from '@jlc-magpie/bricks';
import { describe, expect, it } from 'vitest';
import { layoutSimBoard } from '../src';
import { playTest } from '../src/node';

const job = (firmware: string, more: Partial<PlayJob> = {}): PlayJob => ({ firmware, buttons: [{ pin: 5, name: '按键' }], knobs: [{ pin: 0, name: '感光' }], i2c: [], lights: true, zh: true, ...more });
const head = 'import machine, neopixel, time\nstrip = neopixel.NeoPixel(machine.Pin(6), 2)\nbtn = machine.Pin(5, machine.Pin.IN, machine.Pin.PULL_UP)\nldr = machine.ADC(machine.Pin(0))\nidx = 0\n';

describe('给人玩之前先自己玩一遍', () => {
	it('挑得出快按没反应、太暗、临界乱闪', async () => {
		const r = await playTest(job(`${head}COLORS = [(255, 140, 50), (40, 160, 255)]
last = 0
while True:
    if btn.value() == 0:
        if time.ticks_diff(time.ticks_ms(), last) > 250:
            idx = (idx + 1) % 2
            last = time.ticks_ms()
    else:
        last = time.ticks_ms()
    on = ldr.read_u16() < 20000
    for i in range(2):
        strip[i] = tuple(int(c * 5 / 255) for c in COLORS[idx]) if on else (0, 0, 0)
    strip.write()
    time.sleep_ms(40)
`));
		expect(r!.ok).toBe(false);
		expect(r!.problems.join('\n')).toMatch(/快按一下[\s\S]*两个不同的门槛[\s\S]*几乎看不见/);
	}, 60_000);

	it('写对的程序放行，说得出看到了什么', async () => {
		const r = await playTest(job(`${head}was = 1
dark = False
while True:
    now = btn.value()
    if was and not now:
        idx = (idx + 1) % 2
    was = now
    v = ldr.read_u16()
    if v < 16000:
        dark = True
    elif v > 26000:
        dark = False
    strip.fill(((60, 30, 10), (0, 40, 60))[idx] if dark else (0, 0, 0))
    strip.write()
    time.sleep_ms(20)
`, { buttons: [{ pin: 9, name: 'BOOT' }, { pin: 5, name: '按键' }] }));
		expect(r).toMatchObject({ ok: true, problems: [] });
		expect(r!.seen).toContain('按 BOOT 没有任何反应');
		expect(r!.seen.join('\n')).toMatch(/快按一下 按键：有反应[\s\S]*最低时灯亮，最高时灯灭[\s\S]*24%/);
	}, 60_000);

	it('报错带行号；一直不停的动画也能看出按键有没有用', async () => {
		expect((await playTest(job('import machine\nx = 1\ny = x + nope\n')))!.problems[0]).toMatch(/line 3[\s\S]*nope/);
		const anim = await playTest(job(`${head}n = 0\nwhile True:\n    n = (n + 5) % 200\n    strip.fill((n, 20, 0))\n    strip.write()\n    btn.value()\n    time.sleep_ms(20)\n`, { knobs: [] }));
		expect(anim!.problems).toEqual(['按 按键 没有任何反应']);
	}, 60_000);

	it('积木自己生成的程序过得了这一关', async () => {
		const lib = builtinLibrary();
		const plan = planDesign({ instances: ['power.usb-c-5v', 'power.ldo-3v3', 'mcu.esp32-c3-mini', 'interface.level-shift-5v', 'light.ws2812-2020', 'input.button', 'sensor.light'].map(brick => ({ id: brick.split('.')[1]!.replace(/\W/g, '_'), brick, ...brick.startsWith('light.ws') && { count: 6 } })), links: [{ from: 'level_shift_5v.OUT', to: 'ws2812_2020.DIN' }] }, id => lib.get(id));
		expect(plan.problems.filter(p => p.level === 'error')).toEqual([]);
		expect(layoutSimBoard(plan.devices, { title: '灯', firmware: '', locale: 'zh' }).parts.find(p => p.kind === 'knob')).toMatchObject({ title: '感光', light: true });
		const pin = (model: string) => Object.values(plan.devices.find(d => d.model === model)!.pins)[0]!;
		const r = await playTest(job(plan.firmware!.micropython!, { buttons: [{ pin: pin('button'), name: '按键' }], knobs: [{ pin: pin('knob'), name: '感光' }] }));
		expect(r).toMatchObject({ ok: true, problems: [] });
	}, 60_000);
});
