import type { DesignInput, SimDevice } from './plan';
import type { PresetShape } from './shape';
import type { Text } from './types';

export type GiftEffect = 'breathe' | 'rainbow' | 'candle' | 'twinkle' | 'heartbeat' | 'chase';

export const GIFT_EFFECTS: Record<GiftEffect, Text> = {
	breathe: { zh: '呼吸灯：慢慢亮、慢慢暗', en: 'breathing: slowly fades in and out' },
	rainbow: { zh: '彩虹：颜色一圈圈流动', en: 'rainbow: colours flow round the board' },
	candle: { zh: '烛光：暖黄色轻轻跳动', en: 'candle: warm flickering light' },
	twinkle: { zh: '星光：一颗一颗闪', en: 'twinkle: lights sparkle one by one' },
	heartbeat: { zh: '心跳：咚咚、咚咚地亮', en: 'heartbeat: pulses in pairs' },
	chase: { zh: '跑马灯：一个亮点绕着跑', en: 'chase: one bright dot runs round' },
};

export const BOARD_COLORS = ['green', 'red', 'blue', 'black', 'white', 'yellow', 'purple'] as const;
export type BoardColor = typeof BOARD_COLORS[number];

export interface GiftTemplate {
	id: string;
	name: Text;
	/** 适合送给谁、什么场合 */
	occasion: Text;
	shape: PresetShape;
	/** mm */
	width: number;
	height?: number;
	leds: number;
	effect: GiftEffect;
	color: [number, number, number];
	mask: BoardColor;
	/** 按住按键放生日歌 */
	sound?: boolean;
	/** 丝印默认写什么 */
	text: Text;
}

export const GIFT_TEMPLATES: GiftTemplate[] = [
	{ id: 'heart-lamp', name: { zh: '爱心灯', en: 'Heart lamp' }, occasion: { zh: '送对象、送妈妈、纪念日', en: 'a partner, mum, an anniversary' }, shape: 'heart', width: 66, leds: 10, effect: 'heartbeat', color: [255, 30, 60], mask: 'red', text: { zh: '爱你', en: 'LOVE YOU' } },
	{ id: 'birthday-card', name: { zh: '会唱歌的生日牌', en: 'Singing birthday card' }, occasion: { zh: '生日', en: 'a birthday' }, shape: 'rounded-rect', width: 80, height: 54, leds: 10, effect: 'candle', color: [255, 120, 20], mask: 'purple', sound: true, text: { zh: '生日快乐', en: 'HAPPY BIRTHDAY' } },
	{ id: 'cat-lamp', name: { zh: '猫猫灯', en: 'Cat lamp' }, occasion: { zh: '送喜欢猫的朋友、摆桌上', en: 'a cat lover, a desk' }, shape: 'cat', width: 66, leds: 10, effect: 'rainbow', color: [120, 60, 255], mask: 'black', text: { zh: '喵', en: 'MEOW' } },
	{ id: 'star-night-light', name: { zh: '星星小夜灯', en: 'Star night light' }, occasion: { zh: '送小朋友、放床头', en: 'a child, a bedside' }, shape: 'star', width: 84, leds: 10, effect: 'twinkle', color: [255, 200, 90], mask: 'blue', text: { zh: '晚安', en: 'GOOD NIGHT' } },
	{ id: 'cloud-lamp', name: { zh: '云朵灯', en: 'Cloud lamp' }, occasion: { zh: '桌面摆件、氛围灯', en: 'a desk ornament, mood light' }, shape: 'cloud', width: 80, leds: 10, effect: 'breathe', color: [60, 150, 255], mask: 'white', text: { zh: '今天也要开心', en: 'HAVE A NICE DAY' } },
	{ id: 'name-plate', name: { zh: '名字灯牌', en: 'Name plate' }, occasion: { zh: '工位、宿舍、开业、毕业', en: 'an office desk, a dorm, a graduation' }, shape: 'rounded-rect', width: 90, height: 45, leds: 12, effect: 'chase', color: [40, 220, 160], mask: 'green', text: { zh: '我的名字', en: 'MY NAME' } },
];

export const giftTemplate = (id: string) => GIFT_TEMPLATES.find(g => g.id === id);

export function giftDesign(options: { leds: number; sound?: boolean }): DesignInput {
	return {
		instances: [
			{ id: 'usb', brick: 'power.usb-c-5v' },
			{ id: 'ldo', brick: 'power.ldo-3v3' },
			{ id: 'mcu', brick: 'mcu.esp32-c3-mini' },
			{ id: 'shift', brick: 'interface.level-shift-5v' },
			{ id: 'strip', brick: 'light.ws2812-2020', count: options.leds },
			{ id: 'btn', brick: 'input.button' },
			...options.sound ? [{ id: 'buzzer', brick: 'sound.buzzer' }] : [],
		],
		links: [{ from: 'shift.OUT', to: 'strip.DIN' }],
	};
}

const BIRTHDAY = [[392, 0.75], [392, 0.25], [440, 1], [392, 1], [523, 1], [494, 2], [392, 0.75], [392, 0.25], [440, 1], [392, 1], [587, 1], [523, 2], [392, 0.75], [392, 0.25], [784, 1], [659, 1], [523, 1], [494, 1], [440, 2], [698, 0.75], [698, 0.25], [659, 1], [523, 1], [587, 1], [523, 2]];

const PAINT: Record<GiftEffect, string> = {
	breathe: 'def paint_breathe(ms):\n    fill(COLOR, (1 - math.cos(ms / 4000 * 2 * math.pi)) / 2)',
	rainbow: 'def paint_rainbow(ms):\n    for i in range(N):\n        put(i, wheel(ms // 12 + i * 255 // N), 1)',
	candle: 'def paint_candle(ms):\n    for i in range(N):\n        flame[i] += (random.random() - flame[i]) * 0.25\n        put(i, (255, 110, 15), 0.45 + 0.55 * flame[i])',
	twinkle: 'def paint_twinkle(ms):\n    for i in range(N):\n        flame[i] *= 0.93\n    if random.random() < 0.18:\n        flame[random.randrange(N)] = 1\n    for i in range(N):\n        put(i, COLOR, 0.08 + 0.92 * flame[i])',
	heartbeat: 'def paint_heartbeat(ms):\n    t = ms % 1100\n    beat = max(0, 1 - abs(t - 120) / 120, 0.7 - abs(t - 380) / 170)\n    fill(COLOR, 0.12 + 0.88 * beat)',
	chase: 'def paint_chase(ms):\n    head = ms / 90 % N\n    for i in range(N):\n        behind = (head - i) % N\n        put(i, COLOR, max(0.05, 1 - behind / 4))',
};

export function giftProgram(options: { name: string; effect: GiftEffect; color: [number, number, number]; devices: SimDevice[]; locale: 'zh' | 'en' }): string {
	const zh = options.locale === 'zh';
	const find = (model: string) => options.devices.find(d => d.model === model);
	const strip = find('ws2812');
	const pin = strip?.pins.DIN;
	if (!strip || pin === undefined)
		throw new Error('The gift design has no LED strip wired to the MCU');
	const button = find('button')?.pins.KEY;
	const buzzer = Object.values(find('buzzer')?.pins ?? {})[0];
	const order = [options.effect, ...(Object.keys(PAINT) as GiftEffect[]).filter(e => e !== options.effect)];
	const c = (a: string, b: string) => (zh ? a : b);
	return [
		`# ${options.name.replace(/[\r\n]+/g, ' ')}`,
		c('# 灯光：', '# Lights: ') + order.map(e => GIFT_EFFECTS[e][options.locale].split(/[：:]/)[0]).join(c('、', ', ')),
		...button !== undefined ? [buzzer !== undefined ? c('# 短按换灯光，长按放生日歌', '# Short press: next light effect. Long press: play Happy Birthday') : c('# 按一下按键换一种灯光', '# Press the button for the next light effect')] : [],
		'import machine',
		'import math',
		'import neopixel',
		'import random',
		'import time',
		'',
		`N = ${strip.count}`,
		`COLOR = (${options.color.join(', ')})`,
		`BRIGHT = 0.22  ${c('# 总亮度：别超过 0.3，电脑 USB 口才带得动', '# overall brightness: keep it under 0.3 for a computer USB port')}`,
		`lights = neopixel.NeoPixel(machine.Pin(${pin}), N)`,
		...button !== undefined ? [`button = machine.Pin(${button}, machine.Pin.IN, machine.Pin.PULL_UP)`] : [],
		...buzzer !== undefined ? [`buzzer = machine.PWM(machine.Pin(${buzzer}), freq=1000, duty_u16=0)`, `SONG = [${BIRTHDAY.map(([f, b]) => `(${f}, ${b})`).join(', ')}]`] : [],
		'flame = [0.5] * N',
		'',
		'',
		'def put(i, color, level):',
		'    k = max(0, min(1, level)) * BRIGHT',
		'    lights[i] = (int(color[0] * k), int(color[1] * k), int(color[2] * k))',
		'',
		'',
		'def fill(color, level):',
		'    for i in range(N):',
		'        put(i, color, level)',
		'',
		'',
		'def wheel(h):',
		'    h = h % 255',
		'    if h < 85:',
		'        return (255 - h * 3, h * 3, 0)',
		'    if h < 170:',
		'        h -= 85',
		'        return (0, 255 - h * 3, h * 3)',
		'    h -= 170',
		'    return (h * 3, 0, 255 - h * 3)',
		...order.flatMap(e => ['', '', PAINT[e]]),
		...buzzer !== undefined
			? [
					'',
					'',
					'def sing():',
					'    for k, (freq, beats) in enumerate(SONG):',
					'        fill(wheel(k * 31), 1)',
					'        lights.write()',
					'        buzzer.freq(freq)',
					'        buzzer.duty_u16(32768)',
					'        time.sleep_ms(int(beats * 420))',
					'        buzzer.duty_u16(0)',
					'        time.sleep_ms(40)',
				]
			: [],
		'',
		'',
		`EFFECTS = [${order.map(e => `paint_${e}`).join(', ')}]`,
		'now = 0',
		...button !== undefined ? ['held = 0'] : [],
		'while True:',
		'    EFFECTS[now](time.ticks_ms())',
		'    lights.write()',
		...button !== undefined
			? [
					'    if button.value() == 0:',
					'        held += 1',
					...buzzer !== undefined ? ['        if held == 25:', '            sing()'] : [],
					'    else:',
					`        if ${buzzer !== undefined ? '2 <= held < 25' : 'held >= 2'}:`,
					'            now = (now + 1) % len(EFFECTS)',
					'            print(EFFECTS[now].__name__)',
					'        held = 0',
				]
			: [],
		'    time.sleep_ms(20)',
		'',
	].join('\n');
}
