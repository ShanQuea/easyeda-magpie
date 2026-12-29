import type { Brick, BrickCategory, BrickPart, BrickSource, BrickStanding, DesignInput, MachineProof, Port, VetGate } from '@jlc-magpie/bricks';
import type { Tool, ToolContext } from './tools';
import { brickHash, builtinLibrary, standingOf, validateBrick } from '@jlc-magpie/bricks';
import { libraryOf, reloadLibrary } from './brick-library';
import { checkParts, lang, pickPin, pinTables } from './brick-tools';
import { normalizeQuote, pageCells, quoteInCells } from './documents';
import { requireMethod } from './tools';

function numbersIn(text: string): Set<number> {
	const out = new Set<number>();
	for (const [, hex] of text.matchAll(/(?:0x)?([\da-f]{2})\s*h\b|0x([\da-f]{1,4})\b/gi))
		hex && out.add(Number.parseInt(hex, 16));
	for (const [, hex] of text.matchAll(/0x([\da-f]{1,4})\b/gi))
		out.add(Number.parseInt(hex!, 16));
	for (const [bits] of text.matchAll(/\b[01]{7,8}\b/g))
		out.add(Number.parseInt(bits, 2));
	for (const [bits] of text.matchAll(/\b[01](?:[\s|]+[01]){6,7}\b/g))
		out.add(Number.parseInt(bits.replace(/[\s|]/g, ''), 2));
	for (const [n] of text.matchAll(/\d+(?:\.\d+)?/g))
		out.add(Number(n));
	return out;
}

const near = (all: Set<number>, want: number) => [...all].some(n => Math.abs(n - want) < 1e-6);

export function numbersMissing(port: Port, quotes: string[]): string[] {
	const seen = numbersIn(quotes.join('\n'));
	if (port.kind === 'power-in')
		return port.voltage.filter(v => v > 0 && !near(seen, v)).map(v => `${v} V`);
	if (port.kind === 'power-out')
		return near(seen, port.voltage) ? [] : [`${port.voltage} V`];
	if (port.kind === 'signal' && port.address?.length) {
		const found = port.address.some(a => near(seen, a) || near(seen, a * 2) || near(seen, a * 2 + 1));
		return found ? [] : [`address 0x${port.address[0]!.toString(16)}`];
	}
	return [];
}

const needsAddress = (p: Port) => p.kind === 'signal' && p.protocol === 'i2c' && p.direction !== 'out' && !p.follows;

export function portsToProve(brick: Brick): string[] {
	if (!brick.parts.some(p => /^U\d/.test(p.key)))
		return [];
	return Object.entries(brick.ports).filter(([, p]) => p.kind === 'power-in' || p.kind === 'power-out' || needsAddress(p)).map(([name]) => name);
}

type PinTables = Map<string, Array<{ number: string; name: string }> | undefined>;
const GROUND = /^(?:[ADP]?GND|VSS|EP)$/i;
/** 电机驱动、开关电源的功率输出脚 */
const HEAVY = /^(?:[AB]?OUT[ABCUVW\d][+-]?|OUT[+-]|[UVW]OUT|PH(?:ASE)?[_-]?[ABCUVW\d]?|SW\d?|LX\d?|S[ABC]|M[OT][A-D]?\d?[+-]?)$/i;
const SUPPLY = /^(?:[AD]?V(?:DD|CC)(?:IO|[AD\d])?|VIN|V\+|VS|VBAT|VSUP(?:PLY)?)$/i;

export function wiringGaps(brick: Brick, tables: PinTables): string[] {
	const gaps: string[] = [];
	const nets = (p: BrickPart) => [...new Set(Object.values(p.pins))];
	const grounds = new Set(Object.values(brick.ports).flatMap(p => (p.kind === 'ground' ? [p.net] : [])));
	const isGround = (net: string) => grounds.has(net) || GROUND.test(net);
	const caps = brick.parts.filter(p => /^C\d/.test(p.key)).map(nets);
	const toGround = (net: string) => caps.filter(c => c.includes(net) && c.some(isGround)).length;
	const waived = (port: string, words: RegExp) => (brick.sources ?? []).some(s => s.port.toUpperCase() === port.toUpperCase() && words.test(s.quote));
	for (const part of brick.parts.filter(p => /^U\d/.test(p.key))) {
		const table = tables.get(part.lcsc);
		const supplies = new Set<string>();
		for (const [ref, net] of Object.entries(part.pins)) {
			const pin = pickPin(ref, table);
			const names = [ref, ...(table ?? []).filter(p => p.number === pin || p.name === pin).map(p => p.name)].flatMap(n => n.replace(/^\?/, '').split('|'));
			if (!isGround(net) && names.some(n => SUPPLY.test(n.trim())))
				supplies.add(net);
		}
		for (const net of supplies) {
			if (!toGround(net) && !waived(net, /capacit|decoupl|bypass|电容|去耦|旁路/i))
				gaps.push(`${part.key}: its supply net ${net} has no capacitor to ground. Add the decoupling capacitor the manual asks for (usually 100 nF, C1525), wired to ${net} and ground`);
		}
	}
	if (brick.category === 'motor' || brick.category === 'power') {
		const known = new Set([...Object.keys(brick.amps ?? {}), ...Object.values(brick.ports).flatMap(p => (p.kind === 'power-in' || p.kind === 'power-out' ? [p.net] : []))]);
		const heavy = new Set<string>();
		let switches = false;
		for (const part of brick.parts.filter(p => /^U\d/.test(p.key))) {
			const table = tables.get(part.lcsc);
			for (const [ref, net] of Object.entries(part.pins)) {
				const pin = pickPin(ref, table);
				const names = [ref, ...(table ?? []).filter(p => p.number === pin || p.name === pin).map(p => p.name)].flatMap(n => n.split('|'));
				switches ||= names.some(n => /^(?:SW|LX)\d?$/i.test(n.trim()));
				if (!isGround(net) && !known.has(net) && names.some(n => HEAVY.test(n.trim())))
					heavy.add(net);
			}
		}
		for (const [name, p] of Object.entries(brick.ports)) {
			if (p.kind === 'power-out' && p.from && p.efficiency === undefined && switches)
				gaps.push(`${name}: this is a switching converter, so add its efficiency at this voltage from the manual, e.g. "efficiency": 0.88; without it the input is counted as if it were a linear regulator`);
		}
		if (heavy.size)
			gaps.push(`${[...heavy].join(', ')} carry the motor or switching current: say how much in amps, e.g. {"${[...heavy][0]}": 1.5}, so the tracks are made wide enough`);
	}
	for (const part of brick.parts.filter(p => /^[XY]\d/.test(p.key))) {
		const bare = nets(part).filter(net => !isGround(net) && !toGround(net));
		if (bare.length && !waived('XTAL', /integrat|internal|on-chip|built-in|内置|内部|集成/i))
			gaps.push(`${part.key}: ${bare.join(' and ')} have no load capacitors. Add them, or if the manual says they are inside the chip add a source {port: "XTAL"} quoting that line`);
	}
	return gaps;
}

/** 抄的原文真的在那一页上吗 */
export async function checkSources(ctx: ToolContext, brick: Brick): Promise<{ problems: string[]; found: string[] }> {
	const { host } = ctx.workspace;
	const problems: string[] = [];
	const found: string[] = [];
	const good = new Map<string, string[]>();
	const texts = new Map<string, Array<{ page: number; text: string; cells: string[] }> | string>();
	const textOf = async (lcsc: string) => {
		if (!texts.has(lcsc)) {
			const part = (await host.searchParts({ lcsc, limit: 1 }).catch(() => []))[0];
			if (!part?.datasheet || !host.extractDatasheet || host.supports?.('extractDatasheet') === false) {
				texts.set(lcsc, 'the library has no manual for it');
			}
			else {
				const doc = await host.extractDatasheet(part.datasheet, false, { indexOnly: true, fullText: true }).catch((error: unknown) => String(error instanceof Error ? error.message : error));
				texts.set(lcsc, typeof doc === 'string' ? doc : (doc.fullText ?? []).map(p => ({ page: p.page, text: normalizeQuote(p.text), cells: pageCells(p.text) })));
			}
		}
		return texts.get(lcsc)!;
	};
	for (const s of brick.sources ?? []) {
		const part = brick.parts.find(p => p.key === s.part);
		if (!part) {
			problems.push(`sources: no part ${s.part} in this brick`);
			continue;
		}
		const pages = await textOf(part.lcsc);
		if (typeof pages === 'string') {
			problems.push(`${s.part} ${part.lcsc}: ${pages}, so "${s.quote.slice(0, 40)}" cannot be checked`);
			continue;
		}
		const quote = normalizeQuote(s.quote);
		const where = pages.filter(p => p.text.includes(quote) || quoteInCells(p.cells, quote)).map(p => p.page);
		if (!where.length) {
			problems.push(`${s.port}: "${s.quote.slice(0, 60)}" is not in the manual of ${s.part}; copy the words exactly as get_component_guidance returned them`);
			continue;
		}
		if (!where.includes(s.page))
			s.page = where[0]!;
		good.set(s.port, [...good.get(s.port) ?? [], s.quote]);
		found.push(`${s.port}: p.${s.page} "${s.quote.slice(0, 80)}"`);
	}
	for (const name of portsToProve(brick)) {
		const port = brick.ports[name]!;
		if (needsAddress(port) && !(port.kind === 'signal' && port.address?.length)) {
			problems.push(`${name}: give the chip's 7-bit I2C address (address: [n], for D0h/D1h write 104) and quote the line that states it; without it two chips with the same address on one bus would go unnoticed`);
			continue;
		}
		const quotes = good.get(name);
		if (!quotes) {
			problems.push(`${name}: no source. Find the line in the manual with get_component_guidance and add {part, port: "${name}", page, quote}`);
			continue;
		}
		const missing = numbersMissing(port, quotes);
		if (missing.length)
			problems.push(`${name}: the quoted lines do not show ${missing.join(', ')}. Quote the line that does, or correct the port to what the manual says`);
	}
	return { problems, found };
}

async function prove(ctx: ToolContext, brick: Brick, gate: VetGate, ok: boolean, notes: string[]): Promise<void> {
	const { host } = ctx.workspace;
	if (!host.saveProof || host.supports?.('saveProof') === false)
		return;
	const proof: MachineProof = { kind: 'machine', hash: await brickHash(brick), gate, ok, notes: notes.slice(0, 12).map(n => n.slice(0, 300)), at: new Date().toISOString() };
	await host.saveProof(brick.id, proof).catch(() => undefined);
}

export async function vetBrick(ctx: ToolContext, brick: Brick): Promise<{ ok: boolean; problems: string[]; pins: string[]; sources: string[] }> {
	const structure = validateBrick(brick);
	await prove(ctx, brick, 'structure', !structure.length, structure);
	if (structure.length)
		return { ok: false, problems: structure, pins: [], sources: [] };
	const [[parts], manual, tables] = await Promise.all([checkParts(ctx, [brick]), checkSources(ctx, brick), pinTables(ctx, brick.parts.map(p => p.lcsc))]);
	const wrong = [...parts!.problems ?? [], ...wiringGaps(brick, tables)];
	await prove(ctx, brick, 'parts', !wrong.length, wrong.length ? wrong : parts!.resolved ?? []);
	await prove(ctx, brick, 'manual', !manual.problems.length, manual.problems.length ? manual.problems : manual.found);
	return { ok: !wrong.length && !manual.problems.length, problems: [...wrong, ...manual.problems], pins: [...parts!.resolved ?? [], ...parts!.info ?? []], sources: manual.found };
}

export async function proveOnBoard(ctx: ToolContext, design: DesignInput, size: string): Promise<string[]> {
	const library = await libraryOf(ctx);
	const mine = [...new Set(design.instances.map(i => i.brick))].filter(id => !builtinLibrary().get(id));
	const up: string[] = [];
	for (const id of mine) {
		const brick = library.get(id);
		if (!brick)
			continue;
		await prove(ctx, brick, 'board', true, [`drawn on a ${size} board with ${design.instances.length} bricks, all connected, no rule errors`]);
		up.push(id);
	}
	if (up.length)
		await reloadLibrary(ctx);
	return up;
}

export async function standing(ctx: ToolContext, brick: Brick): Promise<BrickStanding> {
	const { host } = ctx.workspace;
	const proofs = host.brickProofs && host.supports?.('brickProofs') !== false ? await host.brickProofs(brick.id).catch(() => []) : [];
	return standingOf(await brickHash(brick), proofs);
}

const text = (description: string) => ({ type: 'string', description });

export const vetTools: Tool[] = [
	{
		name: 'new_brick',
		group: 'bricks',
		write: true,
		description: 'Make a brick for a part no brick covers, straight from its manual, without drawing anything first. Do this instead of giving up or drawing the part by hand: search_parts for an in-stock part, get_component_guidance for its supply range, pin table, application circuit and I2C address, then call this with the parts, wiring and ports. You decide the circuit; the tool checks what can be checked: every pin against the library symbol, stock, floating nets, a decoupling capacitor on every chip supply, load capacitors on every crystal, and that each quoted line really stands in the manual and shows the numbers you gave. It answers with the symbol\'s real pin names when something does not match, so fix and call again. The brick is kept in the user\'s library as a draft and works in plan_bricks and make_board at once. Port shapes: {"kind":"power-in","net":"VDD","voltage":[1.8,5.5],"current":0.001}; {"kind":"power-out","net":"OUT","voltage":3.3,"current":0.5,"from":"VIN"} (a switching converter adds "efficiency":0.88 from its manual, so its input current is worked out from power; the port current of VIN is then only what the chip itself uses); a driver output that switches its own supply (motor driver, load switch) is {"kind":"power-out","net":"OUT1","voltage":5,"current":1,"from":"VM"}, with a quoted line that shows that supply voltage; {"kind":"ground","net":"GND"}; {"kind":"signal","protocol":"gpio|pwm|adc|ws2812|i2c|uart|spi|usb","direction":"in|out|od|bidir","nets":{"IO":"INT"},"supply":"VDD","vih":{"ratio":0.7},"maxInput":{"above":0.3},"address":[81],"optional":true}; i2c nets are {"SDA":"SDA","SCL":"SCL"}. Current is in amps. Do not put I2C pull-ups inside: the board adds one pair.',
		input: {
			type: 'object',
			properties: {
				id: text('category.name in lower case, e.g. sensor.pcf8563'),
				category: { type: 'string', enum: ['power', 'mcu', 'light', 'display', 'sensor', 'input', 'sound', 'motor', 'connector', 'interface'] },
				name: { type: 'object', description: '{zh, en}' },
				summary: { type: 'object', description: '{zh, en}: one sentence a beginner understands' },
				parts: { type: 'array', items: { type: 'object' }, description: '[{key:"U1", lcsc:"C7440", role:{zh,en}, value?, pins:{"VDD":"VDD","8":"VDD"}, noConnect?:["CLKOUT"]}]. Pins by number or symbol name to a net name inside the brick; include decoupling capacitors, crystals, battery holders and pull-ups the manual asks for. Chips are U, capacitors C, resistors R, connectors J, crystals X' },
				ports: { type: 'object', description: 'Upper-case port name to port; every net that leaves the brick needs one' },
				sources: { type: 'array', items: { type: 'object' }, description: '[{part:"U1", port:"VDD", page:5, quote:"..."}]: for each power port and I2C address, the line of the manual that states it, copied word for word' },
				notes: { type: 'array', items: { type: 'object' }, description: 'Optional usage notes [{zh, en}]' },
				tags: { type: 'array', items: { type: 'string' } },
				amps: { type: 'object', description: 'Nets inside the brick that carry real current, with the most amps each: motor outputs, switch nodes, both ends of a sense resistor, e.g. {"OUTA":2,"OUTB":2,"SW":1.5}. Tracks are made wide enough for it. Power ports already state their current' },
				place: { type: 'object', description: 'Optional: {"edge":{"J1":"plug"},"away":["power","light"],"reach":true}' },
				replace: { type: 'boolean', description: 'Overwrite the user\'s own brick with this id, e.g. to correct it' },
			},
			required: ['id', 'category', 'name', 'summary', 'parts', 'ports'],
		},
		async run(ctx, input) {
			requireMethod(ctx, 'saveBrick');
			requireMethod(ctx, 'partPins');
			const l = lang(ctx);
			const id = String(input.id ?? '').trim();
			const library = await reloadLibrary(ctx);
			if (builtinLibrary().get(id))
				throw new Error(`${id} is a built-in brick; use it, or choose another id`);
			if (library.get(id) && input.replace !== true)
				throw new Error(`There already is a brick ${id} in the user's library: use it, or pass replace: true to correct it`);
			const brick: Brick = {
				id,
				version: '0.1.0',
				category: input.category as BrickCategory,
				status: 'draft',
				name: input.name as Brick['name'],
				summary: input.summary as Brick['summary'],
				...Array.isArray(input.tags) && { tags: input.tags.map(String) },
				parts: (Array.isArray(input.parts) ? input.parts : []) as BrickPart[],
				ports: input.ports as Record<string, Port>,
				...input.amps && typeof input.amps === 'object' && !Array.isArray(input.amps) && Object.keys(input.amps).length ? { amps: input.amps as Record<string, number> } : {},
				...Array.isArray(input.sources) && { sources: input.sources as BrickSource[] },
				...Array.isArray(input.notes) && { notes: input.notes as Brick['name'][] },
				...input.place && typeof input.place === 'object' ? { place: input.place as Brick['place'] } : {},
			};
			ctx.onProgress?.(l === 'zh' ? '核对料号、引脚和手册原文' : 'Checking parts, pins and quotes');
			const vet = await vetBrick(ctx, brick);
			if (!vet.ok)
				return { saved: false, problems: vet.problems, ...vet.pins.length && { pins: vet.pins }, next: 'Fix these and call new_brick again with the whole brick.' };
			const { host } = ctx.workspace;
			if (!ctx.workspace.batchApproved && !await host.confirm([
				l === 'zh' ? `新积木「${brick.name.zh}」（${brick.id}）：${brick.parts.length} 个零件，存进你的积木库` : `New brick "${brick.name.en}" (${brick.id}): ${brick.parts.length} parts, saved to your library`,
				...vet.sources,
			])) {
				return { saved: false, reason: 'User declined' };
			}
			await host.saveBrick!(brick.id, `${JSON.stringify(brick, null, '\t')}\n`);
			await reloadLibrary(ctx);
			const now = await standing(ctx, brick);
			return {
				saved: true,
				id: brick.id,
				pins: vet.pins,
				sources: vet.sources,
				level: now.level,
				toNextLevel: now.next,
				next: 'Read pins once: does each symbol pin carry the net the manual wants? Then use it in plan_bricks and make_board like any brick. Tell the user it follows the manual but nobody has built it yet.',
			};
		},
	},
	{
		name: 'check_brick',
		group: 'bricks',
		description: 'How far a brick can be trusted: re-checks structure, part numbers, pins and manual quotes, and tells its level (draft, community: passed every automatic check, board-verified: built by at least two people, official) with what is still missing for the next one. The level comes from evidence tied to the exact circuit: any change starts again. A brick saved from a drawn sheet has no manual quotes yet: read the manual with get_component_guidance and pass them as sources; the ones that check out are kept in the brick.',
		input: { type: 'object', properties: { id: text('Brick id'), sources: { type: 'array', items: { type: 'object' }, description: 'Missing manual quotes for one of the user\'s own bricks, as in new_brick: [{part, port, page, quote}], copied word for word' } }, required: ['id'] },
		async run(ctx, input) {
			const id = String(input.id ?? '').trim();
			const brick = (await reloadLibrary(ctx)).get(id);
			if (!brick)
				throw new Error(`No brick ${id}`);
			if (builtinLibrary().get(id))
				return { id, level: brick.status, builtin: true, note: brick.status === 'community' ? 'Parts and pins were checked against the library; no one has reported a real board yet.' : undefined };
			const extra = Array.isArray(input.sources) ? input.sources as BrickSource[] : [];
			if (extra.length)
				brick.sources = [...(brick.sources ?? []).filter(s => !extra.some(e => e.port === s.port && e.part === s.part)), ...extra];
			const vet = await vetBrick(ctx, brick);
			if (extra.length && vet.ok) {
				requireMethod(ctx, 'saveBrick');
				await ctx.workspace.host.saveBrick!(brick.id, `${JSON.stringify({ ...brick, status: 'draft' }, null, '\t')}\n`);
			}
			const now = await standing(ctx, brick);
			await reloadLibrary(ctx);
			return { id, level: now.level, ...now.withdrawn && { withdrawn: true }, builds: now.builds, failures: now.failures, toNextLevel: now.next, ...vet.problems.length && { problems: vet.problems }, sources: vet.sources };
		},
	},
];
