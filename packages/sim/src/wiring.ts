import type { Brick, BrickLibrary, BrickPart, SimDevice } from '@jlc-magpie/bricks';
import type { Component, Pin } from '@jlc-magpie/model';

export interface Wiring {
	/** 认出来的主控 */
	mcu?: { ref: string; model: string; name: string; clock?: number };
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
		if (/ESP32-?C3/i.test(text))
			return 'esp32-c3';
		if (/RP2040|Raspberry\s*Pi\s*Pico(?!\s*2)/i.test(text))
			return 'rp2040';
		if (/ATmega328P|Arduino[\s_-]*(?:Uno|Nano)(?![\s_-]*(?:Every|33|ESP|RP|R4|Matter))/i.test(text))
			return 'atmega328p';
		if (/STM32G030F6/i.test(text))
			return 'stm32g030';
		if (/CH32V003/i.test(text))
			return 'ch32v003';
		return undefined;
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
			const fromName = model === 'atmega328p' ? arduinoPin(pin.name.trim()) : model === 'stm32g030' || model === 'ch32v003' ? portPin(pin.name.trim()) : /^(?:GPIO|IO|GP)(\d+)(?:[_/].*)?$/i.exec(pin.name.trim())?.[1];
			const gpio = fromBrick ?? (fromName === undefined ? undefined : Number(fromName));
			if (gpio !== undefined && !isGround(pin.net))
				gpioOfNet.set(pin.net, gpio);
		}
		mcu = { ref: c.ref, model, name: brick?.name[zh ? 'zh' : 'en'] ?? c.mpn ?? model.toUpperCase() };
		if (model === 'atmega328p') {
			const module = !/ATmega328P/i.test(`${c.mpn ?? ''} ${c.description ?? ''}`);
			const xtal = new Set(c.pins.filter(p => p.net && !isGround(p.net) && /XTAL|(?:^|[^A-Z])PB[67](?!\d)/i.test(p.name)).map(p => p.net!));
			const crystal = components.find(k => k !== c && k.pins.some(p => p.net && xtal.has(p.net)) && (k.kind === 'crystal' || k.value?.unit === 'Hz' || /MHz/i.test(`${k.mpn ?? ''} ${k.description ?? ''}`)));
			const written = crystal && /(\d+(?:\.\d+)?)\s*MHz/i.exec(`${crystal.description ?? ''} ${Object.values(crystal.params).join(' ')} ${crystal.mpn ?? ''}`)?.[1];
			const hz = crystal?.value?.unit === 'Hz' ? crystal.value.value : written ? Number(written) * 1e6 : undefined;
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
		for (const { c, pin } of onNet.get(net) ?? []) {
			if (c.kind === 'resistor' && c.pins.length === 2) {
				const other = c.pins.find(p => p !== pin)?.net;
				const found = traceGpio(other, seen);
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
		const brick = byMain.get(c.lcsc ?? '');
		const part = brick && mainPart(brick);
		const model = brick?.sim?.model ?? (c.kind === 'switch' ? 'button' : c.kind === 'led' ? 'led' : undefined);
		if (model === 'button') {
			const signal = c.pins.map(p => traceGpio(p.net)).find(g => g !== undefined);
			if (signal === undefined) {
				unwired(c.ref, zh ? '按键' : 'button');
				continue;
			}
			if (!c.pins.some(p => isGround(p.net)))
				problems.push(zh ? `${c.ref}（按键）另一头没接地，按下去主控读不到变化` : `${c.ref} (button) has no side to ground, so pressing it changes nothing`);
			devices.push({ instance: c.ref, brick: brick?.id ?? '', name: name(brick, '按键', 'Button'), count: 1, model: 'button', pins: { KEY: signal }, refs: [c.ref] });
		}
		else if (model === 'buzzer' || model === 'motor' || model === 'knob') {
			const supply = new Set(Object.values(brick!.ports).flatMap(p => (p.kind === 'power-in' ? [p.net] : [])));
			const signal = c.pins.filter(p => !supply.has(brickNet(part!, p) ?? '')).map(p => traceGpio(p.net)).find(g => g !== undefined);
			if (signal === undefined) {
				unwired(c.ref, model);
				continue;
			}
			devices.push({ instance: c.ref, brick: brick!.id, name: brick!.name, count: 1, model, pins: { IO: signal }, ...brick!.sim?.params && { params: brick!.sim.params }, refs: [c.ref] });
		}
		else if (model === 'led') {
			const signal = c.pins.map(p => traceGpio(p.net)).find(g => g !== undefined);
			if (signal === undefined)
				continue;
			devices.push({ instance: c.ref, brick: brick?.id ?? '', name: name(brick, 'LED 指示灯', 'LED'), count: 1, model: 'led', pins: { IO: signal }, ...brick?.sim?.params && { params: brick.sim.params }, refs: [c.ref] });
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
	if (mcu && loose.length) {
		problems.push(zh
			? `${loose.join('、')} 没接到 ${mcu.ref} 的引脚上（可能接在别的芯片上，或者线没连），模拟时不会有反应`
			: `${loose.join(', ')} ${loose.length > 1 ? 'are' : 'is'} not wired to a pin of ${mcu.ref} (maybe to another chip, or a missing wire) and will not respond`);
	}
	if (mcu)
		devices.unshift({ instance: mcu.ref, brick: '', name: { zh: mcu.name, en: mcu.name }, count: 1, model: mcu.model, ...mcu.clock && { params: { clock: mcu.clock } }, pins: {}, refs: [mcu.ref] });
	else
		problems.push(zh ? '原理图里没找到能模拟的主控（目前支持 ESP32-C3、RP2040、ATmega328P、STM32G030F6、CH32V003）' : 'No MCU that can be simulated (ESP32-C3, RP2040, ATmega328P, STM32G030F6 or CH32V003 for now) in the schematic');
	return { ...mcu && { mcu }, devices, problems };
}
