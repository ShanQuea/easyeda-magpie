import type { SimEvent } from '../src';
import { describe, expect, it } from 'vitest';
import { createHardware, createI2cDevices, createTft, mapTraceback, PIN_LIMITS, pinTrouble, prepareFirmware, PYTHON_SHIMS, runFirmware } from '../src';

let shared: Promise<any> | undefined;
let sink: string[] = [];

/** 在虚拟时钟上跑一段固件 */
async function run(source: string, options: { until?: number; chip?: string; wired?: Parameters<typeof createHardware>[0]['wired']; i2c?: Array<{ address: number; model: string }>; script?: (hw: ReturnType<typeof createHardware>) => void }) {
	const out: string[] = [];
	const events: SimEvent[] = [];
	sink = out;
	// @ts-expect-error 包里没有类型声明
	shared ??= import('@micropython/micropython-webassembly-pyscript/micropython.mjs').then(({ loadMicroPython }) => loadMicroPython({ stdout: (line: string) => sink.push(line), stderr: (line: string) => sink.push(`ERR ${line}`) }));
	const mp = await shared;
	const limits = options.chip ? PIN_LIMITS[options.chip] : undefined;
	const hw = createHardware({ clock: 'virtual', until: options.until ?? 5000, wired: options.wired, i2c: options.i2c, createDevices: createI2cDevices, createTft, adcBase: limits?.adcBase, pinTrouble: (pin, use) => pinTrouble(limits, pin, use, true), onEvent: e => events.push(e) });
	options.script?.(hw);
	const result = await runFirmware(mp, hw, source, PYTHON_SHIMS, prepareFirmware, mapTraceback);
	return { result, out, events };
}

const of = <T extends SimEvent['type']>(events: SimEvent[], type: T) => events.filter(e => e.type === type) as Array<Extract<SimEvent, { type: T }>>;

describe('主控的脚', () => {
	it('不存在的脚、只能输入的脚、不能读模拟量的脚，程序里用了就报错', async () => {
		const fails = async (chip: string, line: string) => (await run(`from machine import Pin, ADC, PWM\n${line}\n`, { chip })).result.error ?? '';
		expect(await fails('esp32-s3', 'Pin(22, Pin.OUT)')).toMatch(/ValueError: ESP32-S3 没有 GPIO22/);
		expect(await fails('esp32', 'Pin(34, Pin.OUT)')).toMatch(/GPIO34 只能当输入/);
		expect(await fails('esp32', 'PWM(Pin(35))')).toMatch(/GPIO35 只能当输入/);
		expect(await fails('esp32', 'Pin(6, Pin.OUT)')).toMatch(/闪存/);
		expect(await fails('esp32-c6', 'ADC(Pin(9))')).toMatch(/GPIO 0–6/);
		expect(await fails('esp32-s3', 'ADC(Pin(4))\nPin(48, Pin.OUT)\nPin(0, Pin.IN, Pin.PULL_UP)')).toBe('');
		expect(await fails('esp32', 'ADC(Pin(34))\nPin(39, Pin.IN)')).toBe('');
	}, 60_000);

	it('rP2040 的 ADC(0) 就是 GPIO26', async () => {
		const { out } = await run('from machine import ADC\nprint(ADC(0).read_u16(), ADC(27).read_u16())\n', { chip: 'rp2040', script: (hw) => {
			hw.setAdc(26, 111);
			hw.setAdc(27, 222);
		} });
		expect(out).toEqual(['111 222']);
	}, 60_000);
});

describe('按时序说话的外设', () => {
	const sonar = (cm: number) => ({ wired: { echoes: [{ trig: 5, echo: 18 }] }, script: (hw: ReturnType<typeof createHardware>) => hw.setSensor(256 + 18, { distance: cm }) });
	const head = 'from machine import Pin, time_pulse_us\nimport time\ntrig = Pin(5, Pin.OUT)\necho = Pin(18, Pin.IN)\ndef fire():\n    trig.value(1)\n    time.sleep_us(10)\n    trig.value(0)\n';

	it('超声波：time_pulse_us、自己掐表、用中断，量出来都对', async () => {
		for (const cm of [4, 57, 380]) {
			const pulse = await run(`${head}for _ in range(3):\n    fire()\n    print(time_pulse_us(echo, 1, 30000) / 58.3)\n    time.sleep_ms(60)\n`, sonar(cm));
			expect(pulse.result, pulse.out.join('\n')).toEqual({ ok: true });
			expect(pulse.out).toHaveLength(3);
			pulse.out.forEach(line => expect(Math.abs(Number(line) - cm)).toBeLessThan(0.2));
			const loop = await run(`${head}def measure():\n    fire()\n    while echo.value() == 0:\n        a = time.ticks_us()\n    while echo.value() == 1:\n        b = time.ticks_us()\n    return time.ticks_diff(b, a) / 58.3\nprint(measure())\ntime.sleep_ms(60)\nprint(measure())\n`, sonar(cm));
			expect(loop.result, loop.out.join('\n')).toEqual({ ok: true });
			loop.out.forEach(line => expect(Math.abs(Number(line) - cm)).toBeLessThan(cm * 0.03 + 0.5));
			const irq = await run(`${head}a = 0\ndef on_echo(p):\n    global a\n    if p.value():\n        a = time.ticks_us()\n    else:\n        print(time.ticks_diff(time.ticks_us(), a) / 58.3)\necho.irq(on_echo, Pin.IRQ_RISING | Pin.IRQ_FALLING)\nfire()\ntime.sleep_ms(60)\n`, sonar(cm));
			expect(irq.result, irq.out.join('\n')).toEqual({ ok: true });
			expect(irq.out).toHaveLength(1);
		}
		// 太远：超时
		expect((await run(`${head}fire()\nprint(time_pulse_us(echo, 1, 5000))\nprint(time_pulse_us(echo, 1, 5000))\n`, sonar(300))).out).toEqual(['-1', '-2']);
	}, 60_000);

	it('dHT11、DHT22：读数对；脚写错了和真的一样 ETIMEDOUT', async () => {
		const program = (type: string, pin: number) => `import dht, machine\nd = dht.${type}(machine.Pin(${pin}))\nd.measure()\nprint(d.temperature(), d.humidity())\n`;
		const at = (model: 'dht11' | 'dht22', temperature: number) => ({ wired: { dhts: [{ pin: 4, model }] }, script: (hw: ReturnType<typeof createHardware>) => hw.setSensor(260, { temperature, humidity: 61 }) });
		expect((await run(program('DHT11', 4), at('dht11', 27))).out).toEqual(['27 61']);
		const [t, h] = (await run(program('DHT22', 4), at('dht22', -3.5))).out[0]!.split(' ').map(Number);
		expect([t, h]).toEqual([expect.closeTo(-3.5), expect.closeTo(61)]);
		expect((await run(program('DHT11', 5), at('dht11', 27))).result.error).toMatch(/ETIMEDOUT/);
	}, 60_000);

	it('舵机：脉宽和频率；人体感应：有人才是高', async () => {
		const { events, out } = await run('from machine import Pin, PWM\nimport time\ns = PWM(Pin(2), freq=50)\ns.duty_ns(1500000)\npir = Pin(3, Pin.IN)\nprint(pir.value())\ntime.sleep_ms(200)\nprint(pir.value())\n', { wired: { servos: [2], highs: [3] }, script: hw => hw.at(100, () => hw.press(3, true)) });
		expect(of(events, 'servo').at(-1)).toMatchObject({ pin: 2, hz: 50, us: expect.closeTo(1500, -1) });
		expect(events.filter(e => e.type === 'pwm')).toEqual([]);
		expect(out).toEqual(['0', '1']);
	}, 60_000);
});

describe('i2C 上新加的几颗', () => {
	it('mPU6050：不叫醒读出来是 0；倾角、转速对得上', async () => {
		const i2c = [{ address: 0x68, model: 'mpu6050' }];
		const head = 'import machine, struct, time\ni2c = machine.I2C(0, scl=machine.Pin(9), sda=machine.Pin(8))\nread = lambda: struct.unpack(">7h", i2c.readfrom_mem(0x68, 0x3B, 14))\n';
		expect((await run(`${head}print(i2c.readfrom_mem(0x68, 0x75, 1)[0], read()[2])\n`, { i2c })).out).toEqual(['104 0']);
		const { out } = await run(`${head}i2c.writeto_mem(0x68, 0x6B, b"\\x00")\ntime.sleep_ms(1000)\nx, y, z, t, gx, gy, gz = read()\nprint(x, y, z, gx)\nturn = 0\nfor _ in range(300):\n    time.sleep_ms(5)\n    turn += read()[4] / 131 * 0.005\nprint(turn)\n`, { i2c, script: (hw) => {
			hw.setSensor(0x68, { tiltX: 30 });
			hw.at(1200, () => hw.setSensor(0x68, { tiltX: 50 }));
		} });
		const [x, y, z, gx] = out[0]!.split(' ').map(Number);
		expect([x! / 16384, y! / 16384, z! / 16384]).toEqual([expect.closeTo(0, 1), expect.closeTo(0.5, 2), expect.closeTo(0.866, 2)]);
		expect(Math.abs(gx!)).toBeLessThan(40);
		// 把转速积起来正好是转过的角度
		expect(Number(out[1])).toBeGreaterThan(19);
		expect(Number(out[1])).toBeLessThan(21.5);
	}, 60_000);

	it('磁编码器、SHT30、BH1750 按手册读', async () => {
		const { out, result } = await run([
			'import machine',
			'i2c = machine.I2C(0, scl=machine.Pin(9), sda=machine.Pin(8))',
			'a = i2c.readfrom_mem(0x36, 0x0C, 2)',
			'print((a[0] << 8 | a[1]) * 360 / 4096, i2c.readfrom_mem(0x36, 0x0B, 1)[0] & 0x20)',
			'i2c.writeto(0x44, b"\\x24\\x00")',
			'd = i2c.readfrom(0x44, 6)',
			'print((d[0] << 8 | d[1]) * 175 / 65535 - 45, (d[3] << 8 | d[4]) * 100 / 65535)',
			'i2c.writeto(0x23, b"\\x10")',
			'b = i2c.readfrom(0x23, 2)',
			'print((b[0] << 8 | b[1]) / 1.2)',
		].join('\n'), { i2c: [{ address: 0x36, model: 'as5600' }, { address: 0x44, model: 'sht3x' }, { address: 0x23, model: 'bh1750' }], script: (hw) => {
			hw.setSensor(0x36, { angle: 450 });
			hw.setSensor(0x44, { temperature: -8.5, humidity: 33 });
			hw.setSensor(0x23, { lux: 850 });
		} });
		expect(result, out.join('\n')).toEqual({ ok: true });
		const [angle, sht, lux] = out.map(line => line.split(' ').map(Number));
		expect(angle).toEqual([expect.closeTo(90, 0), 32]);
		expect(sht).toEqual([expect.closeTo(-8.5, 1), expect.closeTo(33, 1)]);
		expect(lux![0]).toBeCloseTo(850, 0);
	}, 60_000);
});

function DRIVER(madctl: number) {
	return `import framebuf, time
from machine import Pin, SPI, Timer
class Screen(framebuf.FrameBuffer):
    def __init__(self, spi, w, h, dc, rst, cs):
        self.spi, self.w, self.h = spi, w, h
        self.dc, self.rst, self.cs = Pin(dc, Pin.OUT), Pin(rst, Pin.OUT), Pin(cs, Pin.OUT, value=1)
        self.buf = bytearray(w * h * 2)
        super().__init__(self.buf, w, h, framebuf.RGB565)
        self.init()
    def init(self):
        self.rst.value(0)
        time.sleep_ms(20)
        self.rst.value(1)
        time.sleep_ms(120)
        for c, d in ((0x11, b''), (0x3A, b'\\x55'), (0x36, bytes([${madctl}])), (0x21, b''), (0x29, b'')):
            self.cmd(c, d)
    def cmd(self, c, d=b''):
        self.cs.value(0)
        self.dc.value(0)
        self.spi.write(bytes([c]))
        self.dc.value(1)
        if d:
            self.spi.write(d)
        self.cs.value(1)
    def show(self):
        self.cmd(0x2A, bytes([0, 0, (self.w - 1) >> 8, (self.w - 1) & 255]))
        self.cmd(0x2B, bytes([0, 0, (self.h - 1) >> 8, (self.h - 1) & 255]))
        self.cmd(0x2C, self.buf)
swap = lambda c: (c >> 8) | (c & 255) << 8
`;
}

describe('彩屏', () => {
	const wiring = { id: 'LCD1', dc: 7, cs: 6, rst: 5, sck: 12, mosi: 11 };
	const draw = (madctl: number, w = 240, h = 240) => `${DRIVER(madctl)}
tim = Timer(0)
tim.init(period=1000, callback=lambda t: None)
lcd = Screen(SPI(1, 40000000, sck=Pin(12), mosi=Pin(11)), ${w}, ${h}, 7, 5, 6)
lcd.fill(swap(0x001F))
lcd.fill_rect(0, 0, 40, 10, swap(0xF800))
lcd.show()
time.sleep_ms(50)
`;

	it('程序自己写的驱动直接能亮：颜色、位置对，尺寸看程序往多大地方画', async () => {
		const { result, out, events } = await run(draw(0, 240, 240), { chip: 'esp32-s3', wired: { screens: [wiring] } });
		expect(result, out.join('\n')).toEqual({ ok: true });
		const frame = of(events, 'tft').at(-1)!;
		expect(frame).toMatchObject({ id: 'LCD1', width: 240, height: 240, on: true });
		expect([frame.pixels[0], frame.pixels[39], frame.pixels[40], frame.pixels[240 * 10]]).toEqual([0xF800, 0xF800, 0x001F, 0x001F]);
	}, 60_000);

	it('横过来画、方向位翻错、显存偏移、脚接错，都和真屏一样', async () => {
		const frame = async (madctl: number, screen: object, w?: number, h?: number) => of((await run(draw(madctl, w, h), { wired: { screens: [{ ...wiring, ...screen }] } })).events, 'tft').at(-1)!;
		// 横屏：320×240，左上角还是红的
		const wide = await frame(0x60, { model: 'st7789', width: 240, height: 320 }, 320, 240);
		expect([wide.width, wide.height, wide.pixels[0], wide.pixels[100]]).toEqual([320, 240, 0xF800, 0x001F]);
		// 只翻一个方向位：镜像，红块跑到右边
		const mirrored = await frame(0x40, { model: 'st7789', width: 240, height: 240 });
		expect([mirrored.pixels[0], mirrored.pixels[239]]).toEqual([0x001F, 0xF800]);
		const small = await frame(0, { model: 'st7789', width: 135, height: 240, dx: 52, dy: 40 }, 240, 240);
		expect([small.width, small.height, small.pixels[0]]).toEqual([135, 240, 0x001F]);
		// 时钟脚和板上不一样：屏幕收不到
		const dark = await frame(0, { sck: 13 });
		expect(dark?.on ?? false).toBe(false);
	}, 60_000);
});

describe('改写程序', () => {
	it('类里带延时、子类、数组里的对象、重名但不用等的方法', async () => {
		const { result, out } = await run([
			'import time',
			'class Fast:',
			'    def go(self):',
			'        return "fast"',
			'class Base:',
			'    def __init__(self, n):',
			'        time.sleep_ms(5)',
			'        self.n = n',
			'    def go(self, more=(1, 2)):',
			'        time.sleep_ms(5)',
			'        return self.n + sum(more)',
			'class Child(Base):',
			'    def __init__(self):',
			'        super().__init__(40)',
			'class Plain(Base):',
			'    pass',
			'items = [Child(), Plain(7), Fast()]',
			'print(items[0].go(), items[1].go((1,)), items[2].go().upper())',
		].join('\n'), {});
		expect(result, out.join('\n')).toEqual({ ok: true });
		expect(out).toEqual(['43 8 FAST']);
	}, 60_000);
});
