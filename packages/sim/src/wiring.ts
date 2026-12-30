import type { Brick, BrickLibrary, BrickPart, SimDevice } from '@jlc-magpie/bricks';
import type { Component, Pin } from '@jlc-magpie/model';
import { PIN_LIMITS, pinTrouble } from './chips';
import { isMcu32, mcu32Of } from './mcu32-chips';

export interface Wiring {
	/** 认出来的主控 */
	mcu?: { ref: string; model: string; name: string; part?: string; clock?: number };
	devices: SimDevice[];
	problems: string[];
}

const PASSIVE = /^(?:[RCL]|FB)\d/i;

function pinMatches(pattern: string, pin: Pin): boolean {
	return pattern.replace(/^\?/, '').split('|').some(alt => alt === pin.number || alt.toLowerCase() === pin.name.trim().toLowerCase());
}

/** 这只脚在积木里叫什么网络 */
function brickNet(part: BrickPart, pin: Pin): string | undefined {
	for (const [pattern, net] of Object.entries(part.pins)) {
		if (pinMatches(pattern, pin))
			return net;
	}
	return undefined;
}

/** 积木的主料：第一颗不是阻容感的 */
function mainPart(brick: Brick): BrickPart | undefined {
	return brick.parts.find(p => !PASSIVE.test(p.key)) ?? brick.parts[0];
}

function arduinoPin(name: string): number | undefined {
	const port = /(?:^|[^A-Z])P([BCD])([0-7])(?!\d)/i.exec(name);
	if (port) {
		const bit = Number(port[2]);
		const at = port[1]!.toUpperCase();
		if (at === 'D')
			return bit;
		if (at === 'B')
			return bit <= 5 ? 8 + bit : 14 + bit;
		return bit <= 5 ? 14 + bit : undefined;
	}
	const digital = /^D(\d{1,2})(?!\d)/i.exec(name);
	if (digital && Number(digital[1]) <= 13)
		return Number(digital[1]);
	const analog = /^A([0-5])(?!\d)/i.exec(name);
	return analog ? 14 + Number(analog[1]) : undefined;
}

function portPin(name: string): number | undefined {
	const port = /(?:^|[^A-Z])P([A-F])(\d{1,2})(?!\d)/i.exec(name);
	return port && Number(port[2]) < 16 ? (port[1]!.toUpperCase().charCodeAt(0) - 65) * 16 + Number(port[2]) : undefined;
}

function clockModel(c: Component): { model: string; address: number } | undefined {
	const model = /\b(DS3231|DS1307|PCF8563)/i.exec(`${c.mpn ?? ''} ${c.description ?? ''}`)?.[1]?.toLowerCase();
	return model ? { model, address: model === 'pcf8563' ? 0x51 : 0x68 } : undefined;
}

const isGround = (net: string | undefined) => !!net && /GND|VSS/i.test(net);
const isSupply = (net: string | undefined) => !!net && /^\+?\d+V\d*(?:_|$)|^(?:VCC|VDD|VBUS|VIN|VBAT|VSYS|VM|VMOT|AVDD|DVDD|IOVDD)(?:_|$)|_(?:\d+V\d*|VCC|VDD)$/i.test(net);

/** 型号、描述里写着的能模拟的件 */
const MODELS: Array<[RegExp, string]> = [
	[/\bHC-?SR04|\bUS-?01[56]\b/i, 'hcsr04'],
	[/\b(?:SG90|MG90|MG99\d|DS3218)|\bservo\b|舵机/i, 'servo'],
	[/\bHC-?SR50[15]\b|\bAM312\b|\bSR602\b|人体(?:红外)?感应/i, 'pir'],
	[/\bDHT-?22|\bAM2302/i, 'dht22'],
	[/\bDHT-?11/i, 'dht11'],
	[/\bMPU-?60[05]0|\bGY-?521\b/i, 'mpu6050'],
	[/\bAS5600(?!L)/i, 'as5600'],
	[/\bSHT3[015]/i, 'sht3x'],
	[/\bBH1750/i, 'bh1750'],
	[/\bAHT[12][015]\b|\bDHT20\b/i, 'aht20'],
];
const ADDRESS: Record<string, [number, number?]> = { mpu6050: [0x68, 0x69], as5600: [0x36], sht3x: [0x44, 0x45], bh1750: [0x23, 0x5C], aht20: [0x38] };
const NAMES: Record<string, [string, string]> = {
	hcsr04: ['超声波测距', 'Ultrasonic distance sensor'],
	servo: ['舵机', 'Servo'],
	pir: ['人体感应', 'Motion sensor'],
	dht11: ['温湿度传感器 DHT11', 'DHT11 climate sensor'],
	dht22: ['温湿度传感器 DHT22', 'DHT22 climate sensor'],
	relay: ['继电器', 'Relay'],
	mpu6050: ['陀螺仪 MPU6050', 'MPU6050 motion sensor'],
	as5600: ['磁编码器 AS5600', 'AS5600 angle sensor'],
	sht3x: ['温湿度传感器 SHT3x', 'SHT3x climate sensor'],
	bh1750: ['光照传感器 BH1750', 'BH1750 light sensor'],
	aht20: ['温湿度传感器', 'Climate sensor'],
	tft: ['彩屏', 'Colour display'],
	knob: ['旋钮', 'Knob'],
};
const GENERIC = new Set(['servo', 'hcsr04', 'pir', 'tft']);
/** 彩屏排针上的网络名各是哪根线 */
const SCREEN: Array<[string, RegExp]> = [
	['DC', /(?:^|_)(?:DC|D_C|RS|A0)$/i],
	['SCK', /(?:^|_)(?:SCK|SCLK|CLK|SCL)$/i],
	['MOSI', /(?:^|_)(?:MOSI|SDA|SDI|DIN)$/i],
	['CS', /(?:^|_)(?:CS|NCS|CSN|SS)$/i],
	['RST', /(?:^|_)(?:RST|RES|RESET|NRST)$/i],
	['BL', /(?:^|_)(?:BL|BLK|BLC|LED|BACKLIGHT)$/i],
];

export function findWiring(components: Component[], library: BrickLibrary, locale: 'zh' | 'en' = 'zh'): Wiring {
	const zh = locale === 'zh';
	const problems: string[] = [];
	const bricks = library.all();
	// 立创编号 → 以它为主料的积木
	const byMain = new Map<string, Brick>();
	const buffers = new Map<string, { part: BrickPart; from: string; to: string }>();
	for (const brick of bricks) {
		const main = mainPart(brick);
		if (main && brick.sim && !byMain.has(main.lcsc))
			byMain.set(main.lcsc, brick);
		for (const port of Object.values(brick.ports)) {
			if (port.kind !== 'signal' || !port.follows)
				continue;
			const input = brick.ports[port.follows];
			const to = Object.values(port.nets ?? {})[0];
			const from = input?.kind === 'signal' ? Object.values(input.nets ?? {})[0] : undefined;
			const part = brick.parts.find(p => to && from && Object.values(p.pins).includes(to) && Object.values(p.pins).includes(from));
			if (part && from && to)
				buffers.set(part.lcsc, { part, from, to });
		}
	}

	const mcuBrick = (c: Component) => {
		const brick = c.lcsc ? byMain.get(c.lcsc) : undefined;
		return brick?.ports.GPIO?.kind === 'gpio-pool' ? brick : undefined;
	};
	const modelOf = (c: Component): string | undefined => {
		const fromBrick = mcuBrick(c)?.sim?.model;
		if (fromBrick)
			return fromBrick;
		const text = `${c.mpn ?? ''} ${c.description ?? ''}`;
		const esp = /ESP32[-_ ]?(S2|S3|C3|C6)(?!\d)/i.exec(text)?.[1]?.toLowerCase();
		if (esp)
			return `esp32-${esp}`;
		if (/ESP32(?![-_ ]?[SCHP]\d)/i.test(text) && c.pins.some(p => /^(?:GPIO|IO|D)\d/i.test(p.name.trim())))
			return 'esp32';
		if (/RP2350B/i.test(text))
			return 'rp2350b';
		if (/RP2350|Raspberry\s*Pi\s*Pico\s*2/i.test(text))
			return 'rp2350';
		if (/RP2040|Raspberry\s*Pi\s*Pico/i.test(text))
			return 'rp2040';
		if (/ATmega328P|Arduino[\s_-]*(?:Uno|Nano)(?![\s_-]*(?:Every|33|ESP|RP|R4|Matter))/i.test(text))
			return 'atmega328p';
		return mcu32Of(text);
	};
	const mcus = components.filter(c => modelOf(c));
	const gpioOfNet = new Map<string, number>();
	let mcu: Wiring['mcu'];
	if (mcus.length) {
		const c = mcus[0]!;
		const brick = mcuBrick(c);
		const model = modelOf(c)!;
		const pool = brick?.ports.GPIO?.kind === 'gpio-pool' ? brick.ports.GPIO.pins : [];
		const main = brick && mainPart(brick);
		for (const pin of c.pins) {
			if (!pin.net)
				continue;
			const net = main && brickNet(main, pin);
			const fromBrick = pool.find(p => p.net === net)?.gpio;
			const limits = PIN_LIMITS[model];
			const label = pin.name.trim();
			const fromName = model === 'atmega328p' ? arduinoPin(pin.name.trim()) : isMcu32(model) ? portPin(pin.name.trim()) : /(?:^|\W)(?:GPIO|IO|GP)(\d{1,2})(?!\d)/i.exec(label)?.[1] ?? (model === 'esp32' ? /^D(\d{1,2})$/i.exec(label)?.[1] : undefined) ?? label.toUpperCase().split(/[/(]/).map(n => limits?.names?.[n.trim()]).find(n => n !== undefined);
			const gpio = fromBrick ?? (fromName === undefined ? undefined : Number(fromName));
			if (gpio !== undefined && !isGround(pin.net))
				gpioOfNet.set(pin.net, gpio);
		}
		mcu = { ref: c.ref, model, name: brick?.name[zh ? 'zh' : 'en'] ?? PIN_LIMITS[model]?.name ?? c.mpn ?? model.toUpperCase(), ...c.mpn && { part: c.mpn } };
		const crystalOn = (names: RegExp) => {
			const nets = new Set(c.pins.filter(p => p.net && !isGround(p.net) && names.test(p.name)).map(p => p.net!));
			const part = components.find(k => k !== c && k.pins.some(p => p.net && nets.has(p.net)) && (k.kind === 'crystal' || k.value?.unit === 'Hz' || /MHz/i.test(`${k.mpn ?? ''} ${k.description ?? ''}`)));
			const written = part && /(\d+(?:\.\d+)?)\s*MHz/i.exec(`${part.description ?? ''} ${Object.values(part.params).join(' ')} ${part.mpn ?? ''}`)?.[1];
			return part && { part, hz: part.value?.unit === 'Hz' ? part.value.value : written ? Number(written) * 1e6 : undefined };
		};
		if (isMcu32(model)) {
			const hz = crystalOn(/OSC_?IN(?!\d*32)|(?:^|[^A-Z])PD0(?!\d)/i)?.hz;
			if (hz)
				mcu.clock = hz;
		}
		if (model === 'atmega328p') {
			const module = !/ATmega328P/i.test(`${c.mpn ?? ''} ${c.description ?? ''}`);
			const found = crystalOn(/XTAL|(?:^|[^A-Z])PB[67](?!\d)/i);
			const [crystal, hz] = [found?.part, found?.hz];
			mcu.clock = hz ?? (crystal || module ? 16e6 : 8e6);
			if (crystal && !hz)
				problems.push(zh ? `没读到晶振 ${crystal.ref} 的频率，按 16 MHz 模拟` : `The frequency of crystal ${crystal.ref} is unknown; simulated at 16 MHz`);
			if (!crystal && !module)
				problems.push(zh ? `${c.ref} 没接晶振，按内部 8 MHz 模拟：Arduino 里要选 8 MHz 的板型编译，不然延时和串口速度会差一倍` : `${c.ref} has no crystal and is simulated at its internal 8 MHz; compile for an 8 MHz board or delays and serial speed will be off by two`);
		}
		if (mcus.length > 1)
			problems.push(zh ? `板上有 ${mcus.length} 个主控，只模拟 ${c.ref}` : `${mcus.length} MCUs on the board; only ${c.ref} is simulated`);
	}

	// 一个网络上挂着哪些件的哪只脚
	const onNet = new Map<string, Array<{ c: Component; pin: Pin }>>();
	for (const c of components) {
		for (const pin of c.pins) {
			if (pin.net)
				onNet.set(pin.net, [...onNet.get(pin.net) ?? [], { c, pin }]);
		}
	}
	const traceGpio = (net: string | undefined, seen = new Set<string>()): number | undefined => {
		if (!net || seen.has(net) || isGround(net) || seen.size > 4)
			return undefined;
		seen.add(net);
		const direct = gpioOfNet.get(net);
		if (direct !== undefined)
			return direct;
		if (isSupply(net) && !/_\d+V\d*$/i.test(net))
			return undefined;
		for (const { c, pin } of onNet.get(net) ?? []) {
			if (c.kind === 'resistor' && c.pins.length === 2) {
				const other = c.pins.find(p => p !== pin)?.net;
				const found = traceGpio(other, seen);
				if (found !== undefined)
					return found;
			}
			const way = c.kind === 'ic' && /ULN2[08]03/i.test(`${c.mpn ?? ''} ${c.description ?? ''}`) ? /^(?:(\d)C|O(?:UT)?(\d)|C(\d))$/i.exec(pin.name.trim()) : null;
			if (way) {
				const n = way[1] ?? way[2] ?? way[3];
				const found = traceGpio(c.pins.find(p => [`${n}B`, `IN${n}`, `I${n}`, `B${n}`].includes(p.name.trim().toUpperCase()))?.net, seen);
				if (found !== undefined)
					return found;
			}
			if (c.kind === 'transistor' && /^[CD]\d?$/i.test(pin.name.trim())) {
				const found = traceGpio(c.pins.find(p => /^[BG]\d?$/i.test(p.name.trim()))?.net, seen);
				if (found !== undefined)
					return found;
			}
			const buffer = c.lcsc ? buffers.get(c.lcsc) : undefined;
			if (buffer && brickNet(buffer.part, pin) === buffer.to) {
				const input = c.pins.find(p => brickNet(buffer.part, p) === buffer.from)?.net;
				const found = traceGpio(input, seen);
				if (found !== undefined)
					return found;
			}
		}
		return undefined;
	};
	const name = (brick: Brick | undefined, zhName: string, enName: string) => brick?.name ?? { zh: zhName, en: enName };
	const devices: SimDevice[] = [];
	const signalOf = (c: Component, pick: (pin: Pin) => boolean = () => true) => c.pins.filter(p => pick(p) && !isSupply(p.net)).map(p => traceGpio(p.net)).find(g => g !== undefined);
	const label = (model: string, brick?: Brick) => brick?.name ?? { zh: NAMES[model]![0], en: NAMES[model]![1] };
	const loose: string[] = [];
	const unwired = (ref: string, _what: string) => loose.push(ref);

	const isStripLed = (c: Component) => byMain.get(c.lcsc ?? '')?.sim?.model === 'ws2812' || /WS2812|SK6812/i.test(`${c.mpn ?? ''} ${c.description ?? ''}`);
	const stripLeds = components.filter(isStripLed).map((c) => {
		const brick = byMain.get(c.lcsc ?? '');
		const part = brick && mainPart(brick);
		const role = (pin: Pin) => {
			const net = part && brickNet(part, pin);
			if (net)
				return net.includes('{i}') ? 'in' : net.includes('{next}') ? 'out' : undefined;
			return /^D?IN?$/i.test(pin.name.trim()) ? 'in' : /^D?OU?T?$/i.test(pin.name.trim()) ? 'out' : undefined;
		};
		return { c, brick, din: c.pins.find(p => role(p) === 'in')?.net, dout: c.pins.find(p => role(p) === 'out')?.net };
	});
	const fedBy = new Map(stripLeds.filter(l => l.dout).map(l => [l.dout!, l]));
	const heads = stripLeds.filter(l => !l.din || !fedBy.has(l.din));
	for (const head of heads) {
		const chain = [head];
		const used = new Set([head.c.ref]);
		for (let at = head; at.dout;) {
			const next = stripLeds.find(l => l.din === at.dout && !used.has(l.c.ref));
			if (!next)
				break;
			chain.push(next);
			used.add(next.c.ref);
			at = next;
		}
		const gpio = traceGpio(head.din);
		const label = chain.length > 1 ? `${head.c.ref}…${chain.at(-1)!.c.ref}` : head.c.ref;
		if (gpio === undefined) {
			unwired(label, zh ? '彩灯' : 'RGB LED');
			continue;
		}
		devices.push({ instance: label, brick: head.brick?.id ?? '', name: name(head.brick, 'WS2812 彩色灯串', 'WS2812 LED strip'), count: chain.length, model: 'ws2812', pins: { DIN: gpio }, refs: chain.map(l => l.c.ref) });
	}

	for (const c of components) {
		if (mcus.includes(c) || isStripLed(c))
			continue;
		const clock = c.kind === 'ic' ? clockModel(c) : undefined;
		if (clock) {
			const [sda, scl] = [/^SDA/i, /^SCL/i].map(re => traceGpio(c.pins.find(p => re.test(p.name.trim()))?.net));
			if (sda === undefined || scl === undefined)
				unwired(c.ref, zh ? '时钟芯片' : 'clock chip');
			else
				devices.push({ instance: c.ref, brick: '', name: { zh: `时钟芯片 ${clock.model.toUpperCase()}`, en: `${clock.model.toUpperCase()} clock chip` }, count: 1, model: clock.model, pins: { SDA: sda, SCL: scl }, address: clock.address, refs: [c.ref] });
			continue;
		}
		const text = `${c.mpn ?? ''} ${c.description ?? ''}`;
		const named = (re: RegExp) => c.pins.filter(p => re.test(p.name.trim()) || re.test(p.net ?? ''));
		const plugged = c.kind === 'connector' || c.kind === 'other';
		// 下载口和屏幕接口常用同一种排针
		if (plugged && c.pins.some(p => /(?:^|_)(?:SWDIO|SWCLK|SWDAT|SWIM|SWIO|UPDI)$/i.test(p.net ?? '')))
			continue;
		const drives = c.kind === 'ic' && /驱动|driver|controller/i.test(text);
		const trig = named(/(?:^|_)TRIG(?:GER)?$/i)[0];
		const pulse = named(/(?:^|_)ECHO$/i)[0];
		const screen = Object.fromEntries(SCREEN.map(([role, re]) => [role, (plugged ? c.pins.find(p => re.test(p.net ?? '')) : undefined) ?? c.pins.find(p => re.test(p.name.trim()))]));
		const guess = trig && pulse
			? 'hcsr04'
			: screen.DC && screen.SCK && screen.MOSI && (plugged || /ST7735|ST7789|ILI9341|GC9A01|TFT|LCD/i.test(text))
				? 'tft'
				: MODELS.find(([re, m]) => re.test(text) && !(drives && m === 'servo'))?.[1]
					?? (c.kind !== 'switch' && !drives && /继电器|\brelay\b/i.test(text) ? 'relay' : undefined)
					?? (plugged
						? ([['servo', /SERVO|舵机/i], ['pir', /(?:^|_)PIR(?:_|$)|HUMAN/i], ['dht22', /DHT22/i], ['dht11', /DHT/i], ['relay', /RELAY/i]] as Array<[string, RegExp]>).find(([, re]) => c.pins.some(p => re.test(p.net ?? '')))?.[0]
						: undefined);
		const found = byMain.get(c.lcsc ?? '');
		const brick = guess && found?.sim?.model !== guess ? bricks.find(b => b.sim?.model === guess && mainPart(b)?.lcsc === c.lcsc) : !guess && found?.sim && GENERIC.has(found.sim.model) ? undefined : found;
		const part = brick && mainPart(brick);
		const model = brick?.sim?.model ?? guess ?? (c.kind === 'switch' ? 'button' : c.kind === 'led' ? 'led' : c.pins.length >= 3 && /电位器|potentiometer/i.test(text) ? 'knob' : undefined);
		const add = (pins: Record<string, number>, more: Partial<SimDevice> = {}) => devices.push({ instance: c.ref, brick: brick?.id ?? '', name: label(model!, brick), count: 1, model: model!, pins, ...brick?.sim?.params && { params: brick.sim.params }, refs: [c.ref], ...more });
		if (model === 'hcsr04') {
			const [t, e] = [trig, pulse].map(p => traceGpio(p?.net));
			if (t === undefined || e === undefined)
				unwired(c.ref, model);
			else
				add({ TRIG: t, ECHO: e });
			continue;
		}
		if (model === 'tft') {
			const pins = Object.fromEntries(Object.entries(screen).flatMap(([role, p]) => {
				const gpio = traceGpio(p?.net);
				return gpio === undefined ? [] : [[role, gpio]];
			}));
			const driver = /ST7735|ST7789|ILI9341|GC9A01/i.exec(text)?.[0].toLowerCase();
			if (pins.DC === undefined || pins.SCK === undefined || pins.MOSI === undefined)
				unwired(c.ref, model);
			else
				add(pins, driver ? { params: { ...brick?.sim?.params, driver } } : {});
			continue;
		}
		if (model === 'servo') {
			// 一个排针上可能并排插几个舵机
			const lines = plugged ? c.pins.filter(p => /SERVO|舵机/i.test(p.net ?? '')) : [];
			const gpios = [...new Set((lines.length ? lines : c.pins.filter(p => !isSupply(p.net))).map(p => traceGpio(p.net)).filter(g => g !== undefined))];
			if (!gpios.length)
				unwired(c.ref, model);
			gpios.forEach((g, i) => add({ IO: g }, i ? { instance: `${c.ref}_${i + 1}` } : {}));
			continue;
		}
		if (model === 'pir' || model === 'dht11' || model === 'dht22') {
			const signal = signalOf(c);
			if (signal === undefined)
				unwired(c.ref, model);
			else
				add({ IO: signal });
			continue;
		}
		if (model === 'relay') {
			const signal = signalOf(c);
			if (signal === undefined) {
				unwired(c.ref, model);
				continue;
			}
			const coil = c.pins.filter(p => p.net && !isGround(p.net) && !isSupply(p.net) && traceGpio(p.net) !== undefined);
			const fed = coil.some(p => (onNet.get(p.net!) ?? []).some(o => o.c.kind === 'transistor')) && !plugged && c.pins.some(p => isGround(p.net));
			add({ IO: signal }, fed || /低电平/.test(text) ? { params: { ...brick?.sim?.params, low: true } } : {});
			continue;
		}
		if (model && ADDRESS[model] && !(brick && model === 'aht20')) {
			const line = (role: string) => traceGpio(c.pins.find(p => new RegExp(`(?:^|[^A-Z])${role}(?![A-Z])`, 'i').test(p.name.trim()))?.net);
			const [sda, scl] = [line('SDA'), line('SCL')];
			const [low, high] = ADDRESS[model]!;
			const strap = c.pins.find(p => /^(?:AD0|ADDR|A0|ADR)(?:\W|$)/i.test(p.name.trim()));
			if (sda === undefined || scl === undefined)
				unwired(c.ref, model);
			else
				add({ SDA: sda, SCL: scl }, { address: high !== undefined && isSupply(strap?.net) ? high : low });
			continue;
		}
		if (model === 'button') {
			const signal = signalOf(c);
			if (signal === undefined) {
				if (!c.pins.some(p => /BOOT|RESET|NRST|QSPI|(?:^|_)(?:RST|RUN|EN)$/i.test(p.net ?? '')))
					unwired(c.ref, zh ? '按键' : 'button');
				continue;
			}
			// 另一头接电源的，按下去是高
			const high = !c.pins.some(p => isGround(p.net)) && c.pins.some(p => isSupply(p.net));
			if (!high && !c.pins.some(p => isGround(p.net)))
				problems.push(zh ? `${c.ref}（按键）另一头没接地，按下去主控读不到变化` : `${c.ref} (button) has no side to ground, so pressing it changes nothing`);
			devices.push({ instance: c.ref, brick: brick?.id ?? '', name: name(brick, '按键', 'Button'), count: 1, model: 'button', pins: { KEY: signal }, ...high && { params: { high } }, refs: [c.ref] });
		}
		else if (model === 'buzzer' || model === 'motor' || model === 'knob') {
			const supply = new Set(Object.values(brick?.ports ?? {}).flatMap(p => (p.kind === 'power-in' ? [p.net] : [])));
			const signal = c.pins.filter(p => !isSupply(p.net) && !supply.has((part && brickNet(part, p)) ?? '')).map(p => traceGpio(p.net)).find(g => g !== undefined);
			if (signal === undefined) {
				unwired(c.ref, model);
				continue;
			}
			add({ IO: signal });
		}
		else if (model === 'led') {
			const signal = signalOf(c);
			if (signal === undefined)
				continue;
			const cathode = c.pins.find(p => /^[KC\-N]$|CATHODE|负/i.test(p.name.trim()))?.net;
			const anode = c.pins.find(p => p.net !== cathode)?.net;
			const sinks = !!cathode && !isGround(cathode) && !isSupply(cathode) && !(onNet.get(cathode) ?? []).some(o => o.c.kind === 'transistor') && traceGpio(cathode) !== undefined && (isSupply(anode) || (onNet.get(anode ?? '') ?? []).some(o => o.c.kind === 'resistor' && o.c.pins.some(p => isSupply(p.net))));
			devices.push({ instance: c.ref, brick: brick?.id ?? '', name: name(brick, 'LED 指示灯', 'LED'), count: 1, model: 'led', pins: { IO: signal }, ...(brick?.sim?.params || sinks) && { params: { ...brick?.sim?.params, ...sinks && { low: true } } }, refs: [c.ref] });
		}
		else if (model === 'ssd1306' || model === 'aht20') {
			const i2c = brick && Object.values(brick.ports).find(p => p.kind === 'signal' && p.protocol === 'i2c');
			const nets = i2c?.kind === 'signal' ? i2c.nets ?? {} : {};
			const netOf = (role: 'SDA' | 'SCL') => c.pins.find(p => part && brickNet(part, p) === nets[role])?.net;
			const sda = traceGpio(netOf('SDA'));
			const scl = traceGpio(netOf('SCL'));
			const what = model === 'ssd1306' ? (zh ? 'OLED 屏' : 'OLED') : (zh ? '温湿度传感器' : 'humidity sensor');
			if (sda === undefined || scl === undefined) {
				unwired(c.ref, what);
				continue;
			}
			const address = i2c?.kind === 'signal' ? i2c.address?.[0] : undefined;
			devices.push({ instance: c.ref, brick: brick!.id, name: brick!.name, count: 1, model, pins: { SDA: sda, SCL: scl }, ...brick!.sim?.params && { params: brick!.sim.params }, address: address ?? (model === 'ssd1306' ? 0x3C : 0x38), refs: [c.ref] });
		}
	}
	if (mcu) {
		const limits = PIN_LIMITS[mcu.model];
		const psram = /R(?:8|16)(?!\d)/i.test(mcus[0]!.mpn ?? '') && mcu.model === 'esp32-s3';
		for (const d of devices) {
			const use = d.model === 'knob' ? 'adc' : d.model === 'button' || d.model === 'pir' ? 'in' : 'out';
			for (const [role, gpio] of Object.entries(d.pins)) {
				const why = pinTrouble(limits, gpio, role === 'ECHO' ? 'in' : use, zh) ?? (psram && gpio >= 35 && gpio <= 37 ? zh ? `这个型号的 ESP32-S3 把 GPIO${gpio} 用在了片内的大内存上，不能拿来用` : `this ESP32-S3 variant uses GPIO${gpio} for its built-in PSRAM` : undefined);
				if (why)
					problems.push(zh ? `${d.instance} 接错了脚：${why}` : `${d.instance} is on the wrong pin: ${why}`);
			}
		}
		const taken = new Map<string, string>();
		for (const d of devices) {
			if (d.address === undefined)
				continue;
			const key = `${d.pins.SDA}/${d.pins.SCL}/${d.address}`;
			const first = taken.get(key);
			const hex = `0x${d.address.toString(16).toUpperCase()}`;
			if (first)
				problems.push(zh ? `${first} 和 ${d.instance} 接在同一组 I2C 上，地址都是 ${hex}，会打架：改其中一颗的地址脚，或者分到两组总线` : `${first} and ${d.instance} share an I2C bus and the address ${hex}; change one address pin or use two buses`);
			taken.set(key, first ?? d.instance);
		}
	}
	if (mcu && loose.length) {
		problems.push(zh
			? `${loose.join('、')} 没接到 ${mcu.ref} 的引脚上（可能接在别的芯片上，或者线没连），模拟时不会有反应`
			: `${loose.join(', ')} ${loose.length > 1 ? 'are' : 'is'} not wired to a pin of ${mcu.ref} (maybe to another chip, or a missing wire) and will not respond`);
	}
	if (mcu)
		devices.unshift({ instance: mcu.ref, brick: '', name: { zh: mcu.name, en: mcu.name }, count: 1, model: mcu.model, ...mcu.clock && { params: { clock: mcu.clock } }, pins: {}, refs: [mcu.ref] });
	else
		problems.push(zh ? '原理图里没找到能模拟的主控（目前支持 ESP32、ESP32-S2/S3/C3/C6、RP2040、RP2350、ATmega328P、STM32F103、STM32G030、CH32V003、CH32V203）' : 'No MCU that can be simulated (ESP32, ESP32-S2/S3/C3/C6, RP2040, RP2350, ATmega328P, STM32F103, STM32G030, CH32V003 or CH32V203 for now) in the schematic');
	return { ...mcu && { mcu }, devices, problems };
}
