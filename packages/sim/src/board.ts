import type { Pt, SimDevice } from '@jlc-magpie/bricks';
import type { PinLimits } from './chips';
import type { Wired } from './pin-devices';
import type { PackedScene } from './scene';
import { bbox, inset, largestInnerCircle, presetShape, slotsAlong } from '@jlc-magpie/bricks';
import { PIN_LIMITS } from './chips';

/** 传感器的一条滑块：拖它就是改环境 */
export interface SimSlider {
	key: string;
	name: string;
	min: number;
	max: number;
	step?: number;
	value: number;
	unit: string;
	/** 两头各是什么 */
	ends?: [string, string];
	/** 能一直转的：画成转盘 */
	dial?: boolean;
}

export type SimPart
	= | { kind: 'ws2812'; id: string; label: string; pin: number; leds: Pt[]; refs?: string[] }
		| { kind: 'button'; id: string; label: string; pin: number; high?: boolean; title?: string; at: Pt; refs?: string[] }
		| { kind: 'buzzer' | 'motor' | 'knob'; id: string; label: string; title?: string; light?: boolean; pin: number; at: Pt; refs?: string[] }
		/** low：拉低才亮 */
		| { kind: 'led'; id: string; label: string; pin: number; low?: boolean; at: Pt; color: string; refs?: string[] }
		/** 人体感应：有人的时候输出高 */
		| { kind: 'pir'; id: string; label: string; title: string; pin: number; at: Pt; refs?: string[] }
		| { kind: 'servo'; id: string; label: string; title: string; pin: number; min: number; max: number; at: Pt; refs?: string[] }
		/** low：低电平吸合 */
		| { kind: 'relay'; id: string; label: string; title: string; pin: number; low?: boolean; at: Pt; refs?: string[] }
		| { kind: 'tft'; id: string; label: string; at: Pt; width?: number; height?: number; refs?: string[] }
		| { kind: 'oled'; id: string; label: string; address: number; at: Pt; width: number; height: number; refs?: string[] }
		| { kind: 'sensor'; id: string; label: string; model: string; title?: string; address: number; sliders?: SimSlider[]; at: Pt; refs?: string[] }
		/** 带电池的时钟芯片 */
		| { kind: 'clock'; id: string; label: string; model: string; address: number; at: Pt; refs?: string[] }
		| { kind: 'mcu'; id: string; label: string; model: string; at: Pt; refs?: string[] };

export interface SimBoard {
	text?: { value: string; at: [number, number]; height: number };
	title: string;
	locale: 'zh' | 'en';
	outline: Pt[];
	parts: SimPart[];
	chip?: string;
	/** 主频，Hz（AVR 看晶振） */
	clock?: number;
	/** 主控的完整型号，编译、烧录要用 */
	part?: string;
	compiled?: { name: string; data: string };
	i2c: Array<{ address: number; model: string; sda?: number; scl?: number }>;
	/** 除了 I2C 和按键，板上还接了什么 */
	wired?: Wired;
	/** 这颗主控有哪些脚、各能干什么 */
	limits?: PinLimits;
	firmware: string;
	notes: string[];
	mask?: string;
	scene?: PackedScene;
}

export interface SimLayoutOptions {
	title: string;
	firmware: string;
	locale: 'zh' | 'en';
	outline?: Pt[];
	placed?: Record<string, Pt[]>;
	/** 不模拟的积木，列在页面上 */
	skipped?: string[];
	text?: string;
	/** 嘉立创导出的 3D 板子 */
	scene?: PackedScene;
	/** 接线问题等，放在页面说明的最前面 */
	problems?: string[];
	compiled?: SimBoard['compiled'];
	/** 主控的完整型号 */
	part?: string;
}

const SIZE = { mcu: [13.2, 16.6], oled: [24, 13], button: [6, 6], led: [3, 3], sensor: [4, 4], clock: [6, 6], buzzer: [8.5, 8.5], motor: [10, 10], knob: [10, 10], pir: [8, 8], servo: [12, 12], relay: [10, 12], tft: [24, 27] } as const;

/** 各种传感器能拖什么 */
function slidersOf(model: string, zh: boolean): SimSlider[] | undefined {
	const t = (a: string, b: string) => (zh ? a : b);
	const climate: SimSlider[] = [
		{ key: 'temperature', name: t('温度', 'Temperature'), min: -10, max: 50, step: 0.5, value: 25, unit: '°C' },
		{ key: 'humidity', name: t('湿度', 'Humidity'), min: 0, max: 100, value: 50, unit: '%' },
	];
	const tilt = (key: string, name: string, ends: [string, string]): SimSlider => ({ key, name, min: -90, max: 90, value: 0, unit: '°', ends });
	return ({
		aht20: climate,
		sht3x: climate,
		dht11: [{ ...climate[0]!, min: 0, step: 1 }, { ...climate[1]!, min: 20, max: 90 }],
		dht22: climate,
		bh1750: [{ key: 'lux', name: t('光照', 'Light'), min: 0, max: 2000, step: 5, value: 300, unit: ' lx', ends: [t('暗', 'dark'), t('亮', 'bright')] }],
		hcsr04: [{ key: 'distance', name: t('前方多远', 'Distance'), min: 2, max: 400, value: 50, unit: ' cm', ends: [t('近', 'near'), t('远', 'far')] }],
		mpu6050: [tilt('tiltX', t('左右歪', 'Roll'), [t('左', 'left'), t('右', 'right')]), tilt('tiltY', t('前后歪', 'Pitch'), [t('前', 'forward'), t('后', 'back')])],
		as5600: [{ key: 'angle', name: t('转到', 'Angle'), min: 0, max: 360, value: 0, unit: '°', dial: true }],
	} as Record<string, SimSlider[]>)[model];
}

/** 要印字时主控往下让出来的高度 */
const TEXT_ROOM = 8;

function autoPlace(outline: Pt[], kinds: Array<{ id: string; kind: keyof typeof SIZE }>, ringMargin: number, down = 0): Record<string, Pt> {
	const center = largestInnerCircle(inset(outline, ringMargin) ?? outline);
	const [cx, cy] = [center.x, center.y - down];
	const at: Record<string, Pt> = {};
	const of = (kind: keyof typeof SIZE) => kinds.filter(k => k.kind === kind);
	const mcu = of('mcu');
	const oled = [...of('oled'), ...of('tft')];
	const buttons = down ? [] : of('button');
	const sides = [...down ? of('button') : [], ...of('led'), ...of('sensor'), ...of('clock'), ...of('buzzer'), ...of('motor'), ...of('knob'), ...of('pir'), ...of('servo'), ...of('relay')];
	const mcuH = mcu.length ? SIZE.mcu[1] : 0;
	mcu.forEach((k, i) => (at[k.id] = [cx + i * 16, cy]));
	oled.forEach((k, i) => (at[k.id] = [cx + (i - (oled.length - 1) / 2) * 27, cy + mcuH / 2 + 3 + SIZE[k.kind][1] / 2 + 2]));
	buttons.forEach((k, i) => (at[k.id] = [cx + (i - (buttons.length - 1) / 2) * 9, cy - mcuH / 2 - 3 - SIZE.button[1] / 2]));
	const step = sides.some(k => SIZE[k.kind][1] >= 8) ? 13 : 8;
	sides.forEach((k, i) => {
		const side = i % 2 ? -1 : 1;
		const row = Math.floor(i / 2);
		at[k.id] = [cx + side * (SIZE.mcu[0] / 2 + 8), cy + 4 - row * step];
	});
	return at;
}

function placeText(value: string, outline: Pt[], margin: number): NonNullable<SimBoard['text']> {
	const center = largestInnerCircle(inset(outline, margin) ?? outline);
	const units = [...value].reduce((n, ch) => n + (ch.codePointAt(0)! > 0x2E80 ? 1.05 : 0.62), 0);
	const y = center.y + SIZE.mcu[1] / 2 + 1;
	const safe = inset(outline, margin) ?? outline;
	const chord = (at: number): [number, number] => {
		const xs = safe.flatMap(([x1, y1], i) => {
			const [x2, y2] = safe[(i + 1) % safe.length]!;
			return (y1 > at) === (y2 > at) ? [] : [x1 + (at - y1) / (y2 - y1) * (x2 - x1)];
		}).sort((p, q) => p - q);
		const spans = xs.flatMap((x, i): Array<[number, number]> => (i % 2 ? [[xs[i - 1]!, x]] : []));
		return spans.find(([l, r]) => l <= center.x && center.x <= r) ?? spans.sort((p, q) => q[1] - q[0] - p[1] + p[0])[0] ?? [center.x - 8, center.x + 8];
	};
	const [low, high] = [chord(y - 3), chord(y + 3)];
	const [left, right] = [Math.max(low[0], high[0]), Math.min(low[1], high[1])];
	return { value, at: [(left + right) / 2, y], height: Math.max(2, Math.min(7, (right - left) / Math.max(1, units))) };
}

export function layoutSimBoard(devices: SimDevice[], options: SimLayoutOptions): SimBoard {
	const zh = options.locale === 'zh';
	const plain = (d: SimDevice) => d.name[zh ? 'zh' : 'en'].replace(/[（(].*$/, '').trim();
	const label = (d: SimDevice) => {
		if (d.refs?.length || !plain(d))
			return d.instance;
		return devices.filter(o => plain(o) === plain(d)).length > 1 ? `${plain(d)} ${d.instance}` : plain(d);
	};
	const strips = devices.filter(d => d.model === 'ws2812');
	const ledCount = strips.reduce((n, d) => n + d.count, 0);
	const notes: string[] = [...options.problems ?? []];
	const contentHeight = 13 + 16.6 + 6 + 12 + (devices.some(d => d.model === 'tft') ? 28 : 0);
	const ring = ledCount >= 6 ? ledCount * 7 / Math.PI + 6 : 0;
	const outline = options.outline ?? presetShape(ledCount >= 6 ? 'circle' : 'rounded-rect', ledCount >= 6
		? { width: Math.max(ring, contentHeight + 14) }
		: { width: Math.max(60, contentHeight + 10), height: contentHeight + 4 });
	const [, , w, h] = bbox(outline);
	const others = devices.filter(d => d.model !== 'ws2812');
	const kindOf = (d: SimDevice): keyof typeof SIZE | undefined => (d.model === 'ssd1306' ? 'oled' : slidersOf(d.model, zh) ? 'sensor' : /^(?:ds3231|ds1307|pcf8563)$/.test(d.model) ? 'clock' : d.model === 'button' ? 'button' : d.model === 'led' ? 'led' : /^(?:buzzer|motor|knob|pir|servo|relay|tft)$/.test(d.model) ? d.model as keyof typeof SIZE : /^esp32|^rp2|^atmega|^stm32|^ch32|mcu/.test(d.model) ? 'mcu' : undefined);
	const words = !options.scene && !Object.keys(options.placed ?? {}).length ? options.text?.trim() : undefined;
	const auto = autoPlace(outline, others.flatMap(d => (kindOf(d) && !options.placed?.[d.instance]?.length ? [{ id: d.instance, kind: kindOf(d)! }] : [])), ledCount >= 6 ? 6 : 2, words ? TEXT_ROOM / 2 : 0);
	const point = (d: SimDevice): Pt => options.placed?.[d.instance]?.[0] ?? auto[d.instance] ?? [w / 2, h / 2];
	const parts: SimPart[] = [];
	const i2c: SimBoard['i2c'] = [];
	const wired = { highs: [] as number[], echoes: [] as NonNullable<Wired['echoes']>, dhts: [] as NonNullable<Wired['dhts']>, servos: [] as number[], screens: [] as NonNullable<Wired['screens']> };
	const role = (d: SimDevice, name: string) => Object.entries(d.pins).find(([k]) => k === name || k.endsWith(`.${name}`))?.[1];
	const title = (d: SimDevice) => d.name[zh ? 'zh' : 'en'].replace(/[（(].*/, '').replace(/接口$|\s*(?:header|socket)$/i, '').trim();
	const uno = devices.some(d => d.model === 'atmega328p');
	const busPins = (d: SimDevice) => {
		const find = (role: string) => Object.entries(d.pins).find(([k]) => k === role || k.endsWith(`.${role}`))?.[1];
		const [sda, scl] = [find('SDA'), find('SCL')];
		return sda !== undefined && scl !== undefined ? { sda, scl } : {};
	};
	for (const d of strips) {
		const pin = d.pins.DIN;
		if (pin === undefined) {
			notes.push(zh ? `${d.instance} 没接到主控的引脚，不模拟` : `${d.instance} is not wired to the MCU and is not simulated`);
			continue;
		}
		const placed = options.placed?.[d.instance];
		const path = inset(outline, 3) ?? outline;
		const leds = placed?.length === d.count ? placed : slotsAlong(path, d.count).map((s): Pt => [s.x, s.y]);
		parts.push({ kind: 'ws2812', id: d.instance, label: label(d), pin, leds, ...d.refs && { refs: d.refs } });
	}
	for (const d of others) {
		const kind = kindOf(d);
		const only = Object.values(d.pins)[0];
		const refs = d.refs && { refs: d.refs };
		if (kind === 'mcu') {
			parts.push({ kind: 'mcu', id: d.instance, label: d.name[zh ? 'zh' : 'en'], model: d.model, at: point(d), ...d.refs && { refs: d.refs } });
		}
		else if (kind === 'button' && d.pins.KEY !== undefined) {
			parts.push({ kind: 'button', id: d.instance, label: label(d), pin: d.pins.KEY, ...d.params?.high === true && { high: true }, at: point(d), ...d.refs && { refs: d.refs } });
		}
		else if ((kind === 'buzzer' || kind === 'motor' || kind === 'knob') && Object.values(d.pins)[0] !== undefined) {
			parts.push({ kind, id: d.instance, label: label(d), title: d.name[zh ? 'zh' : 'en'].replace(/[（(].*/, '').trim(), ...d.params?.light === true && { light: true }, pin: Object.values(d.pins)[0]!, at: point(d), ...d.refs && { refs: d.refs } });
		}
		else if (kind === 'led' && Object.values(d.pins)[0] !== undefined) {
			parts.push({ kind: 'led', id: d.instance, label: label(d), pin: Object.values(d.pins)[0]!, ...d.params?.low === true && { low: true }, at: point(d), color: String(d.params?.color ?? '#ff3030'), ...d.refs && { refs: d.refs } });
		}
		else if (kind === 'oled' && d.address !== undefined) {
			parts.push({ kind: 'oled', id: d.instance, label: label(d), address: d.address, at: point(d), width: Number(d.params?.width ?? 128), height: Number(d.params?.height ?? 64), ...d.refs && { refs: d.refs } });
			i2c.push({ address: d.address, model: 'ssd1306', ...busPins(d) });
		}
		else if (kind === 'sensor' && (d.address !== undefined || only !== undefined)) {
			const echo = role(d, 'ECHO');
			const trig = role(d, 'TRIG');
			if (d.address !== undefined)
				i2c.push({ address: d.address, model: d.model, ...busPins(d) });
			else if (echo !== undefined && trig !== undefined)
				wired.echoes.push({ trig, echo });
			else if (d.model === 'dht11' || d.model === 'dht22')
				wired.dhts.push({ pin: only!, model: d.model });
			parts.push({ kind: 'sensor', id: d.instance, label: label(d), model: d.model, title: title(d), address: d.address ?? 256 + (echo ?? only!), sliders: slidersOf(d.model, zh), at: point(d), ...refs });
		}
		else if (kind === 'pir' && only !== undefined) {
			wired.highs.push(only);
			parts.push({ kind, id: d.instance, label: label(d), title: title(d), pin: only, at: point(d), ...refs });
		}
		else if (kind === 'servo' && only !== undefined) {
			wired.servos.push(only);
			parts.push({ kind, id: d.instance, label: label(d), title: title(d), pin: only, min: uno ? 544 : 500, max: uno ? 2400 : 2500, at: point(d), ...refs });
		}
		else if (kind === 'relay' && only !== undefined) {
			parts.push({ kind, id: d.instance, label: label(d), title: title(d), pin: only, ...d.params?.low === true && { low: true }, at: point(d), ...refs });
		}
		else if (kind === 'tft' && role(d, 'DC') !== undefined) {
			const p = d.params ?? {};
			const number = (key: string) => (typeof p[key] === 'number' ? { [key]: p[key] } : {});
			const size = { ...number('width'), ...number('height') };
			const wire = (key: string, name: string) => (role(d, name) === undefined ? {} : { [key]: role(d, name) });
			parts.push({ kind, id: d.instance, label: label(d), at: point(d), ...size, ...refs });
			wired.screens.push({ id: d.instance, ...typeof p.driver === 'string' && { model: p.driver }, ...size, ...number('dx'), ...number('dy'), dc: role(d, 'DC')!, ...wire('sck', 'SCK'), ...wire('mosi', 'MOSI'), ...wire('cs', 'CS'), ...wire('rst', 'RST'), ...wire('bl', 'BL') });
		}
		else if (kind === 'clock' && d.address !== undefined) {
			parts.push({ kind: 'clock', id: d.instance, label: label(d), model: d.model, address: d.address, at: point(d), ...d.refs && { refs: d.refs } });
			i2c.push({ address: d.address, model: d.model, ...busPins(d) });
		}
		else {
			notes.push(zh ? `${label(d)}：还不会模拟` : `${label(d)}: not simulated yet`);
		}
	}
	for (const p of parts) {
		if (p.kind === 'button' && p.high)
			wired.highs.push(p.pin);
	}
	if (wired.screens.length)
		notes.push(zh ? '彩屏的红蓝顺序、反色，各家模块不一样，这里不模拟：真屏上颜色不对，改驱动里 0x36 的那一位，或者 0x20 / 0x21' : 'Red/blue order and inversion differ between display modules and are not simulated; if colours are wrong on the real one, change that bit of 0x36, or 0x20 / 0x21');
	if (options.skipped?.length)
		notes.push(zh ? `不参与模拟（电源、电平转换这类）：${options.skipped.join('、')}` : `Not simulated (power, level shifting…): ${options.skipped.join(', ')}`);
	notes.push(zh ? '模拟的是程序和灯光、按键、屏幕、传感器的效果；WiFi、蓝牙、真实电压电流不在模拟范围内' : 'Simulates the program with its lights, buttons, screen and sensors; WiFi, Bluetooth and real voltages and currents are not simulated');
	const chip = parts.flatMap(p => (p.kind === 'mcu' ? [p.model] : []))[0];
	const keys = parts.flatMap(p => (p.kind === 'button' ? [p] : []));
	const boot = keys.filter(p => p.pin === PIN_LIMITS[chip ?? '']?.boot);
	if (boot.length && boot.length < keys.length) {
		for (const key of boot) {
			parts.push(...parts.splice(parts.indexOf(key), 1));
			key.title = zh ? 'BOOT 键' : 'BOOT';
		}
	}
	const extra = Object.fromEntries(Object.entries(wired).filter(([, v]) => v.length)) as Wired;
	const clock = devices.find(d => kindOf(d) === 'mcu')?.params?.clock;
	if (chip === 'atmega328p') {
		const astray = others.filter((d) => {
			const { sda, scl } = busPins(d);
			return d.address !== undefined && (sda !== 18 || scl !== 19);
		});
		if (astray.length)
			notes.unshift(zh ? `${astray.map(label).join('、')} 没接在 A4（SDA）、A5（SCL）上，Arduino 的 Wire 库用不了它` : `${astray.map(label).join(', ')}: not on A4 (SDA) and A5 (SCL), so the Arduino Wire library cannot reach it`);
	}
	return { title: options.title, locale: options.locale, outline, ...words && { text: placeText(words, outline, ledCount >= 6 ? 6 : 2) }, ...chip && { chip }, ...typeof clock === 'number' && { clock }, ...options.part && { part: options.part }, ...options.compiled && { compiled: options.compiled }, parts, i2c, ...Object.keys(extra).length && { wired: extra }, ...chip && PIN_LIMITS[chip] && { limits: PIN_LIMITS[chip] }, firmware: options.firmware, notes, ...options.scene && { scene: options.scene } };
}
