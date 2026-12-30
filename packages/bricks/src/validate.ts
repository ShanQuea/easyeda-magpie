import type { Brick, BrickCategory, BrickStatus, Port, Protocol } from './types';
import { expandParts, netUses, portNets } from './expand';

const CATEGORIES: BrickCategory[] = ['power', 'mcu', 'light', 'display', 'sensor', 'input', 'sound', 'motor', 'connector', 'interface'];
const STATUSES: BrickStatus[] = ['official', 'board-verified', 'community', 'draft'];
const PROTOCOLS: Protocol[] = ['gpio', 'pwm', 'adc', 'ws2812', 'i2c', 'uart', 'spi', 'usb'];

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isText = (v: unknown) => isObject(v) && typeof v.zh === 'string' && !!v.zh.trim() && typeof v.en === 'string' && !!v.en.trim();
const isVolts = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 60;
const isLevel = (v: unknown, key: 'ratio' | 'above') => isVolts(v) || (isObject(v) && typeof v[key] === 'number' && Number.isFinite(v[key]));

function checkPlace(b: Brick, fail: (message: string) => void) {
	const p = b.place!;
	if (!isObject(p)) {
		fail('place must be an object');
		return;
	}
	const isPart = (key: unknown) => Array.isArray(b.parts) && b.parts.some(part => part?.key === key);
	const isMm = (v: unknown) => typeof v === 'number' && v >= 0 && v <= 200;
	if (p.edge !== undefined && (!isObject(p.edge) || !Object.entries(p.edge).every(([key, how]) => isPart(key) && (how === 'plug' || how === 'near'))))
		fail('place.edge must map part keys to plug or near');
	if (p.cover !== undefined && (!isObject(p.cover) || !isPart(p.cover.part) || !isMm(p.cover.width) || !isMm(p.cover.height) || !isMm(p.cover.above)))
		fail('place.cover needs part, width, height and above in mm');
	if (p.away !== undefined && (!Array.isArray(p.away) || !p.away.every(c => CATEGORIES.includes(c))))
		fail(`place.away must list categories: ${CATEGORIES.join(', ')}`);
	if (p.reach !== undefined && typeof p.reach !== 'boolean')
		fail('place.reach must be true or false');
}

/** 返回问题清单，空的就是通过 */
export function validateBrick(value: unknown): string[] {
	const problems: string[] = [];
	const fail = (message: string) => problems.push(message);
	if (!isObject(value))
		return ['brick must be an object'];
	const b = value as unknown as Brick;
	if (typeof b.id !== 'string' || !/^[a-z]+(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/.test(b.id))
		fail('id must look like category.name, e.g. power.usb-c-5v');
	if (typeof b.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(b.version))
		fail('version must look like 1.0.0');
	if (!CATEGORIES.includes(b.category))
		fail(`category must be one of ${CATEGORIES.join(', ')}`);
	if (!STATUSES.includes(b.status))
		fail(`status must be one of ${STATUSES.join(', ')}`);
	if (!isText(b.name))
		fail('name needs zh and en');
	if (!isText(b.summary))
		fail('summary needs zh and en');
	if (b.layout !== undefined && b.layout !== 'auto' && b.layout !== 'horizontal')
		fail('layout must be auto or horizontal');
	if (b.notes !== undefined && (!Array.isArray(b.notes) || !b.notes.every(isText)))
		fail('notes must be a list of {zh, en}');
	if (b.place !== undefined)
		checkPlace(b, fail);
	if (b.sources !== undefined && (!Array.isArray(b.sources) || !b.sources.every(s => isObject(s) && typeof s.part === 'string' && typeof s.port === 'string' && Number.isInteger(s.page) && s.page > 0 && typeof s.quote === 'string' && s.quote.trim().length >= 4 && s.quote.length <= 400)))
		fail('sources must list {part, port, page, quote}; quote is copied from the manual, 4 to 400 characters');
	if (b.count !== undefined) {
		const c = b.count;
		if (!isObject(c) || ![c.min, c.default, c.max].every(n => Number.isInteger(n)) || !(c.min >= 1 && c.min <= c.default && c.default <= c.max && c.max <= 256))
			fail('count must be {min, default, max} integers with 1 ≤ min ≤ default ≤ max ≤ 256');
	}
	if (!Array.isArray(b.parts) || !b.parts.length) {
		fail('parts is empty');
		return problems;
	}
	const keys = new Set<string>();
	for (const [i, part] of b.parts.entries()) {
		const at = `parts[${i}]`;
		if (!isObject(part)) {
			fail(`${at} must be an object`);
			continue;
		}
		if (typeof part.key !== 'string' || !/^[A-Z]+\d+$/.test(part.key))
			fail(`${at}.key must look like U1 or C3`);
		else if (keys.has(part.key))
			fail(`${at}.key ${part.key} is used twice`);
		else
			keys.add(part.key);
		if (typeof part.lcsc !== 'string' || !/^C\d+$/.test(part.lcsc))
			fail(`${at}.lcsc must look like C8734`);
		if (!isText(part.role))
			fail(`${at}.role needs zh and en`);
		if (!isObject(part.pins) || !Object.keys(part.pins).length || !Object.values(part.pins).every(net => typeof net === 'string' && /^[\w{}+.-]+$/.test(net)))
			fail(`${at}.pins must map pins to net names (letters, digits, _ + - .)`);
		if (part.noConnect !== undefined && (!Array.isArray(part.noConnect) || part.noConnect.some(pin => typeof pin !== 'string' || Object.hasOwn(part.pins ?? {}, pin))))
			fail(`${at}.noConnect must list pins that are not in pins`);
		if (part.rotation !== undefined && ![0, 90, 180, 270].includes(part.rotation))
			fail(`${at}.rotation must be 0, 90, 180 or 270`);
		if (part.repeat && !b.count)
			fail(`${at} repeats but the brick has no count`);
		if (!part.repeat && isObject(part.pins) && Object.values(part.pins).some(net => /\{(?:i|next)\}/.test(net)))
			fail(`${at} uses {i} or {next} but does not repeat`);
	}
	if (b.amps !== undefined) {
		const inside = new Set(b.parts.flatMap((p: { pins?: Record<string, string> }) => Object.values(p?.pins ?? {})));
		if (!isObject(b.amps))
			fail('amps must map nets to amps, e.g. {"OUT1":2}');
		for (const [net, a] of isObject(b.amps) ? Object.entries(b.amps) : []) {
			if (!inside.has(net))
				fail(`amps.${net}: no part is wired to ${net}`);
			if (typeof a !== 'number' || !(a > 0 && a <= 20))
				fail(`amps.${net} must be amps (0–20)`);
		}
	}
	if (!isObject(b.ports) || !Object.keys(b.ports).length) {
		fail('ports is empty');
		return problems;
	}
	const ports = b.ports as Record<string, Port>;
	for (const [name, port] of Object.entries(ports)) {
		const at = `ports.${name}`;
		if (!/^[A-Z0-9][A-Z0-9_]*$/.test(name))
			fail(`${at}: port names are upper case, e.g. VIN, 3V3, I2C`);
		if (!isObject(port)) {
			fail(`${at} must be an object`);
			continue;
		}
		const supplyOk = (supply: unknown) => typeof supply === 'string' && (ports[supply]?.kind === 'power-in' || ports[supply]?.kind === 'power-out');
		switch (port.kind) {
			case 'ground':
				break;
			case 'power-in':
				if (!Array.isArray(port.voltage) || port.voltage.length !== 2 || !port.voltage.every(isVolts) || port.voltage[0] > port.voltage[1])
					fail(`${at}.voltage must be [min, max] volts`);
				if (typeof port.current !== 'number' || !(port.current >= 0 && port.current <= 20))
					fail(`${at}.current must be amps (0–20)`);
				break;
			case 'power-out':
				if (!isVolts(port.voltage) || port.voltage <= 0)
					fail(`${at}.voltage must be volts`);
				if (typeof port.current !== 'number' || !(port.current > 0 && port.current <= 20))
					fail(`${at}.current must be amps (0–20)`);
				if (port.currentMax !== undefined && !(port.currentMax >= port.current))
					fail(`${at}.currentMax must be at least current`);
				if (port.efficiency !== undefined && !(typeof port.efficiency === 'number' && port.efficiency >= 0.3 && port.efficiency <= 1 && port.from !== undefined))
					fail(`${at}.efficiency is for a switching converter with from: 0.3–1, e.g. 0.88`);
				if (port.from !== undefined && ports[port.from]?.kind !== 'power-in')
					fail(`${at}.from must name a power-in port of this brick`);
				break;
			case 'signal':
				if (!PROTOCOLS.includes(port.protocol))
					fail(`${at}.protocol must be one of ${PROTOCOLS.join(', ')}`);
				if (!['in', 'out', 'od', 'bidir'].includes(port.direction))
					fail(`${at}.direction must be in, out, od or bidir`);
				if (!isObject(port.nets) || !Object.keys(port.nets).length)
					fail(`${at}.nets must map roles to nets`);
				if (port.protocol === 'i2c' && !(isObject(port.nets) && port.nets.SDA && port.nets.SCL))
					fail(`${at}: i2c ports have SDA and SCL roles`);
				if (port.protocol === 'usb' && !(isObject(port.nets) && port.nets.DP && port.nets.DN))
					fail(`${at}: usb ports have DP and DN roles`);
				if (port.supply !== undefined && !supplyOk(port.supply))
					fail(`${at}.supply must name a power port of this brick`);
				if (port.drive !== undefined && !(isVolts(port.drive) && port.drive > 0))
					fail(`${at}.drive must be volts`);
				if ((port.vih !== undefined || port.maxInput !== undefined || ((port.direction === 'out' || port.direction === 'bidir') && port.protocol !== 'usb')) && !supplyOk(port.supply))
					fail(`${at} needs supply to know its logic level`);
				if (port.vih !== undefined && !isLevel(port.vih, 'ratio'))
					fail(`${at}.vih must be volts or {ratio}`);
				if (port.maxInput !== undefined && !isLevel(port.maxInput, 'above'))
					fail(`${at}.maxInput must be volts or {above}`);
				if (port.follows !== undefined && ports[port.follows]?.kind !== 'signal')
					fail(`${at}.follows must name a signal port of this brick`);
				if (port.address !== undefined && (!Array.isArray(port.address) || !port.address.every(a => Number.isInteger(a) && a >= 0x03 && a <= 0x77)))
					fail(`${at}.address must list 7-bit I2C addresses`);
				break;
			case 'gpio-pool':
				if (!supplyOk(port.supply))
					fail(`${at}.supply must name a power port of this brick`);
				if (!isLevel(port.vih, 'ratio') || !isLevel(port.maxInput, 'above'))
					fail(`${at} needs vih and maxInput`);
				if (!Array.isArray(port.pins) || !port.pins.length || !port.pins.every(p => isObject(p) && typeof p.net === 'string' && Number.isInteger(p.gpio)))
					fail(`${at}.pins must list {net, gpio}`);
				else if (new Set(port.pins.map(p => p.net)).size !== port.pins.length)
					fail(`${at}.pins lists a net twice`);
				else if (!port.pins.every(p => p.spi === undefined || /^(?:SCK|MOSI|MISO)\d$/.test(p.spi)))
					fail(`${at}.pins: spi must look like SCK0, MOSI0 or MISO1`);
				break;
			default:
				fail(`${at}.kind must be power-in, power-out, ground, signal or gpio-pool`);
		}
	}
	if (problems.length)
		return problems;
	const parts = expandParts(b);
	const uses = netUses(parts);
	for (const net of portNets(b)) {
		if (!uses.has(net))
			fail(`port net ${net} is not on any part pin`);
	}
	const exposed = portNets(b);
	for (const [net, n] of uses) {
		if (n < 2 && !exposed.has(net))
			fail(`net ${net} touches only one pin and is not a port: mark the pin noConnect or expose it`);
	}
	return problems;
}
