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

	const clock = (body: { boot?: string; stop?: string; fire?: string; set?: string } = {}) => job(`import machine, ssd1306, time
i2c = machine.I2C(0, sda=machine.Pin(0), scl=machine.Pin(1))
oled = ssd1306.SSD1306_I2C(128, 64, i2c)
key = machine.Pin(5, machine.Pin.IN, machine.Pin.PULL_UP)
buz = machine.PWM(machine.Pin(7), freq=880, duty_u16=0)
bcd = lambda n: (n // 10 << 4) | n % 10
num = lambda b: (b >> 4) * 10 + (b & 15)
${body.boot ?? 'if i2c.readfrom_mem(0x68, 0x0f, 1)[0] & 0x80:\n    i2c.writeto_mem(0x68, 0, bytes([0, 0, bcd(12), 4, bcd(4), 3, bcd(26)]))\n    i2c.writeto_mem(0x68, 0x0f, b\'\\x00\')'}
ringing = False
done = None
was = 1
held = 0
while True:
    s, m, h, _, d = (num(b) for b in i2c.readfrom_mem(0x68, 0, 5))
    if h == 7 and m == 30 ${body.fire ?? 'and done != d'}:
        ringing = True
    now = key.value()
    if was and not now and ringing:
        ringing = False
        ${body.stop ?? 'done = d'}
    held = 0 if now else held + 1
    if held == 100:
        ${body.set ?? 'i2c.writeto_mem(0x68, 1, bytes([bcd(m), bcd((h + 1) % 24)]))'}
    was = now
    buz.duty_u16(20000 if ringing else 0)
    oled.fill(0)
    oled.text('%02d:%02d:%02d' % (h, m, s), 0, 0)
    oled.text('ALARM 07:30', 0, 20)
    oled.show()
    time.sleep_ms(20)
`, { knobs: [], lights: false, buzzers: [7], i2c: [{ address: 0x3C, model: 'ssd1306' }, { address: 0x68, model: 'ds3231' }] });

	it('带时钟芯片的：断电、校时、闹钟都试过才放行', async () => {
		const r = await playTest(clock());
		expect(r!.problems).toEqual([]);
		expect(r!.seen).toEqual(expect.arrayContaining(['断电再上电：时钟芯片的时间没被改动', '按键能校准时间', '07:30 的闹钟到点会响', '按 按键 能停；按 按键 停掉的，第二天照样响']));
	}, 60_000);

	// 都是 AI 真写出来过的
	it('一上电就改时间、不能校时、停了又响、第二天不响，都挑得出来', async () => {
		const [reset, fixed, again, once] = await Promise.all([
			clock({ boot: 'i2c.writeto_mem(0x68, 0, bytes([0, bcd(30), bcd(7)]))' }),
			clock({ set: 'pass' }),
			clock({ stop: 'pass' }),
			clock({ stop: 'done = 1', fire: 'and done is None' }),
		].map(j => playTest(j)));
		expect(reset!.problems).toEqual([expect.stringMatching(/从 21:34 改成了 07:30/)]);
		expect(fixed!.problems).toEqual([expect.stringMatching(/改不了时间/)]);
		expect(again!.problems).toEqual([expect.stringMatching(/按哪个键都停不下来/)]);
		expect(once!.problems).toEqual([expect.stringMatching(/第二天同一时间不响了/)]);
	}, 60_000);
});
