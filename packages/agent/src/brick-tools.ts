import type { Brick, BrickCategory, DesignInput, DesignPlan, PlanProblem, Port, SheetBlock } from '@jlc-magpie/bricks';
import type { Snapshot } from '@jlc-magpie/model';
import type { BlockDraft } from './host';
import type { Tool, ToolContext } from './tools';
import type { Workspace } from './workspace';
import { builtinLibrary, planDesign } from '@jlc-magpie/bricks';
import { resolveBlockPins } from './block-tools';
import { brickFrom, libraryOf, reloadLibrary } from './brick-library';
import { stockGate } from './stock';
import { draw, requireMethod } from './tools';

const CATEGORIES: BrickCategory[] = ['power', 'mcu', 'light', 'display', 'sensor', 'input', 'sound', 'motor', 'connector', 'interface'];

export const designSchema = {
	instances: { type: 'array', items: { type: 'object' }, description: 'Bricks to use: [{id, brick, count?, title?}]. id is your short lower-case name for this copy (usb, ldo, mcu, strip, btn), brick is a brick id from find_bricks, count sets how many units a repeatable brick has (LEDs in a chain).' },
	links: { type: 'array', items: { type: 'object' }, description: 'Optional connections [{from, to}] between "id.PORT" endpoints. Leave out what is unambiguous: grounds are always joined, each power input is fed by the only supply in its voltage range (bricks that talk to the MCU prefer the MCU rail), signals go to the only MCU, and two USB ports pair up. Write "mcu.IO5" to request a specific MCU pin.' },
};

export function lang(ctx: ToolContext) {
	return ctx.locale === 'zh' ? 'zh' : 'en';
}

export function parseDesign(input: Record<string, unknown>): DesignInput {
	if (!Array.isArray(input.instances) || !input.instances.length)
		throw new Error('instances is empty: list the bricks to use, e.g. [{id:"usb", brick:"power.usb-c-5v"}]');
	const instances = (input.instances as Array<Record<string, unknown>>).map((i, n) => {
		if (!i || typeof i !== 'object')
			throw new Error(`instances[${n}] must be {id, brick}`);
		return {
			id: String(i.id ?? '').trim(),
			brick: String(i.brick ?? '').trim(),
			...i.count !== undefined && { count: Number(i.count) },
			...typeof i.title === 'string' && i.title.trim() && { title: i.title.trim() },
		};
	});
	if (input.links !== undefined && !Array.isArray(input.links))
		throw new Error('links must be a list of {from, to}');
	const links = ((input.links ?? []) as Array<Record<string, unknown>>).map((l, n) => {
		if (!l || typeof l !== 'object' || typeof l.from !== 'string' || typeof l.to !== 'string')
			throw new Error(`links[${n}] must be {from: "id.PORT", to: "id.PORT"}`);
		return { from: l.from.trim(), to: l.to.trim() };
	});
	return { instances, links };
}

function portSummary(brick: Brick, l: 'zh' | 'en'): Record<string, string> {
	return Object.fromEntries(Object.entries(brick.ports).map(([name, p]) => {
		const label = 'label' in p && p.label ? ` (${p.label[l]})` : '';
		switch (p.kind) {
			case 'power-in': return [name, `power in ${p.voltage[0]}–${p.voltage[1]} V, ${p.current} A${p.perUnit ? ' per unit' : ''}${p.optional ? ', optional' : ''}${label}`];
			case 'power-out': return [name, `power out ${p.voltage} V, ${p.current} A${p.currentMax ? ` (up to ${p.currentMax} A)` : ''}${label}`];
			case 'ground': return [name, 'ground'];
			case 'signal': return [name, `${p.protocol} ${p.direction} [${Object.keys(p.nets).join('/')}]${p.address ? ` addr ${p.address.map(a => `0x${a.toString(16)}`).join('/')}` : ''}${p.optional ? ', optional' : ''}${label}`];
			case 'gpio-pool': return [name, `MCU pins: ${p.pins.map(pin => pin.net).join(', ')}${p.anyPin?.length ? ` (any pin can do ${p.anyPin.join('/')})` : ''}`];
		}
		return [name, ''];
	}));
}

function problemsOut(problems: PlanProblem[], l: 'zh' | 'en') {
	return problems.map(p => ({ level: p.level, code: p.code, message: p.message[l], ...p.fix && { fix: p.fix[l] }, at: p.at }));
}

function planOut(plan: DesignPlan, l: 'zh' | 'en') {
	return {
		ok: plan.ok,
		problems: problemsOut(plan.problems, l),
		...plan.added.length && { added: plan.added.map(a => ({ id: a.id, brick: a.brick, reason: a.reason[l] })) },
		autoLinks: plan.autoLinks.map(a => `${a.from} ↔ ${a.to} (${a.reason[l]})`),
		mcuPins: plan.assignments.map(a => `${a.mcu}.${a.pin} (GPIO${a.gpio}) → ${a.to} [${a.net}]`),
		rails: plan.rails.map(r => `${r.net} ${r.voltage} V from ${r.source}: load up to ${r.load} A of ${r.capacity} A${r.capacityMax ? ` (${r.capacityMax} A with a strong supply)` : ''}`),
		sheets: plan.sheets.map(s => ({ title: s.title, brick: s.brick, parts: s.parts.length, interfaces: s.interfaces })),
		bom: plan.bom.map(b => `${b.lcsc}${b.value ? ` ${b.value}` : ''} ×${b.qty}`),
	};
}

export function pickPin(ref: string, pins: Array<{ number: string; name: string }> | undefined): string | undefined {
	const optional = ref.startsWith('?');
	const alternatives = ref.replace(/^\?/, '').split('|').map(s => s.trim()).filter(Boolean);
	if (!pins)
		return optional ? undefined : alternatives[0];
	for (const alt of alternatives) {
		if (pins.some(p => p.number === alt) || pins.some(p => p.name.trim().toLowerCase() === alt.toLowerCase()))
			return alt;
	}
	return undefined;
}

export function railKey(net: string): string {
	return net.trim().toUpperCase().replace(/^\+/, '').replace(/^(\d+)\.(\d+)V$/, '$1V$2');
}

export function adoptRailNames(plan: DesignPlan, existing: Iterable<string>): Array<[string, string]> {
	const byKey = new Map<string, string>();
	for (const net of existing) {
		if (!byKey.has(railKey(net)))
			byKey.set(railKey(net), net);
	}
	const renames = new Map<string, string>();
	for (const rail of [...plan.rails.map(r => r.net), 'GND']) {
		const found = byKey.get(railKey(rail));
		if (found && found !== rail)
			renames.set(rail, found);
	}
	if (!renames.size)
		return [];
	for (const sheet of plan.sheets) {
		for (const part of sheet.parts) {
			for (const [pin, net] of Object.entries(part.nets)) {
				const to = renames.get(net);
				if (to)
					part.nets[pin] = to;
			}
		}
	}
	for (const rail of plan.rails)
		rail.net = renames.get(rail.net) ?? rail.net;
	return [...renames];
}

export async function pinTables(ctx: ToolContext, lcscs: string[]): Promise<Map<string, Array<{ number: string; name: string }> | undefined>> {
	const host = ctx.workspace.host;
	const tables = new Map<string, Array<{ number: string; name: string }> | undefined>();
	await Promise.all([...new Set(lcscs)].map(async (lcsc) => {
		const pins = host.partPins && host.supports?.('partPins') !== false
			? await host.partPins(lcsc).then(p => p.length ? p : undefined).catch(() => undefined)
			: undefined;
		tables.set(lcsc, pins);
	}));
	return tables;
}

export async function checkParts(ctx: ToolContext, bricks: Array<Brick | string>): Promise<Array<{ id: string; status?: Brick['status']; ok: boolean; problems?: string[]; info?: string[]; resolved?: string[] }>> {
	const lcscs = [...new Set(bricks.flatMap(b => typeof b === 'string' ? [] : b.parts.map(p => p.lcsc)))];
	const [tables, found] = await Promise.all([
		pinTables(ctx, lcscs),
		Promise.all(lcscs.map(async lcsc => [lcsc, (await ctx.workspace.host.searchParts({ lcsc, limit: 1 }).catch(() => []))[0]] as const)),
	]);
	const parts = new Map(found);
	return bricks.map((brick) => {
		if (typeof brick === 'string')
			return { id: brick, ok: false, problems: ['no such brick'] };
		const problems: string[] = [];
		const info: string[] = [];
		const resolved: string[] = [];
		for (const part of brick.parts) {
			const candidate = parts.get(part.lcsc);
			const pins = tables.get(part.lcsc);
			if (!candidate)
				problems.push(`${part.key} ${part.lcsc}: not found in the library`);
			else if (candidate.stock !== undefined && candidate.stock <= 0)
				info.push(`${part.key} ${part.lcsc} ${candidate.mpn ?? ''}: no assembly stock now; the user is asked whether to keep it when it is drawn`);
			if (!pins) {
				problems.push(`${part.key} ${part.lcsc}: could not read symbol pins`);
				continue;
			}
			const used = new Set<string>();
			const matched: string[] = [];
			for (const ref of [...Object.keys(part.pins), ...part.noConnect ?? []]) {
				const pin = pickPin(ref, pins);
				if (!pin && !ref.startsWith('?'))
					problems.push(`${part.key} ${part.lcsc}: no pin matches "${ref}"`);
				if (!pin)
					continue;
				const hits = pins.filter(p => p.number === pin || p.name.trim().toLowerCase() === pin.toLowerCase());
				hits.forEach(p => used.add(p.number));
				matched.push(`${ref}→${hits.map(p => `${p.number}(${p.name})`).join('/')}${part.pins[ref] ? ` =${part.pins[ref]}` : ' nc'}`);
			}
			resolved.push(`${part.key} ${part.lcsc}: ${matched.join(', ')}`);
			const loose = pins.filter(p => !used.has(p.number) && !/^(?:n\/?c|dnc|-+)$/i.test(p.name.trim()));
			if (loose.length)
				info.push(`${part.key} ${part.lcsc}: pins not used by the brick: ${loose.map(p => `${p.number}(${p.name})`).join(', ')}`);
			if (problems.length)
				info.push(`${part.key} ${part.lcsc} symbol pins: ${pins.map(p => `${p.number}(${p.name})`).join(', ')}`);
		}
		return { id: brick.id, status: brick.status, ok: !problems.length, ...problems.length && { problems }, ...info.length && { info }, resolved };
	});
}

export interface DrawnPart { key: string; unit?: number; ref: string; lcsc?: string }
const drawnRefs = new WeakMap<Workspace, Map<string, DrawnPart[]>>();

function rememberRefs(workspace: Workspace, sheet: SheetBlock, refs: string[]) {
	const map = drawnRefs.get(workspace) ?? new Map<string, DrawnPart[]>();
	map.set(sheet.instance, sheet.parts.flatMap((part, i) => (refs[i] ? [{ key: part.key, ...part.unit !== undefined && { unit: part.unit }, ref: refs[i]!, lcsc: part.lcsc }] : [])));
	drawnRefs.set(workspace, map);
}

export function brickRefs(workspace: Workspace): Map<string, DrawnPart[]> {
	return drawnRefs.get(workspace) ?? new Map();
}

export function restoreBrickRefs(workspace: Workspace, refs: Iterable<[string, DrawnPart[]]>): void {
	drawnRefs.set(workspace, new Map(refs));
}

export function matchBrickRefs(workspace: Workspace, components: Array<{ ref: string; lcsc?: string }>): string[] {
	const map = brickRefs(workspace);
	const byRef = new Map(components.map(c => [c.ref, c]));
	const right = (part: DrawnPart) => {
		const c = byRef.get(part.ref);
		return !!c && (!part.lcsc || !c.lcsc || c.lcsc === part.lcsc);
	};
	const claimed = new Set([...map.values()].flat().filter(right).map(p => p.ref));
	const lost: string[] = [];
	for (const part of [...map.values()].flat()) {
		if (right(part))
			continue;
		const same = components.filter(c => part.lcsc && c.lcsc === part.lcsc && !claimed.has(c.ref));
		if (same.length === 1) {
			part.ref = same[0]!.ref;
			claimed.add(part.ref);
		}
		else {
			lost.push(part.ref);
		}
	}
	return lost;
}

export function settleKnown(workspace: Workspace, plan: DesignPlan, lookup: (id: string) => Brick | undefined): string[] {
	const brickOf = new Map(plan.sheets.map(s => [s.instance, s.brick]));
	const nets = new Set<string>();
	for (const a of plan.assignments) {
		const [inst, name] = a.to.split('.');
		const port = lookup(brickOf.get(inst!) ?? '')?.ports[name!];
		if (port?.kind === 'signal' && port.protocol === 'i2c' && port.pullups)
			nets.add(a.net);
	}
	const known = (workspace.report?.findings ?? []).filter(f => f.ruleId === 'PU-001' && f.nets.length > 0 && f.nets.every(net => nets.has(net)));
	for (const f of known)
		workspace.assumptions.ignore = { ...workspace.assumptions.ignore, [f.fingerprint]: 'the plugged-in module has its own pull-ups' };
	return known.map(f => f.fingerprint);
}

export function unitGroups(sheet: SheetBlock, refs: string[]): string[][] {
	const groups = new Map<number, string[]>();
	sheet.parts.forEach((part, i) => {
		if (part.unit !== undefined && refs[i])
			groups.set(part.unit, [...groups.get(part.unit) ?? [], refs[i]]);
	});
	return [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([, group]) => group);
}

function toDraft(sheet: SheetBlock, tables: Map<string, Array<{ number: string; name: string }> | undefined>, problems: string[]): BlockDraft {
	return {
		title: sheet.title,
		...sheet.layout && { layout: sheet.layout },
		parts: sheet.parts.map((part) => {
			const pins = tables.get(part.lcsc);
			const nets: Record<string, string> = {};
			for (const [ref, net] of Object.entries(part.nets)) {
				const pin = pickPin(ref, pins);
				if (pin)
					nets[pin] = net;
				else if (!ref.startsWith('?'))
					problems.push(`${sheet.brick} ${part.lcsc}: no pin matches "${ref}"${pins ? `; symbol pins: ${pins.map(p => `${p.number}(${p.name})`).join(', ')}` : ''}`);
			}
			const noConnect = (part.noConnect ?? []).flatMap(ref => pickPin(ref, pins) ?? []).filter(pin => !Object.hasOwn(nets, pin));
			return {
				lcsc: part.lcsc,
				nets,
				...noConnect.length && { noConnect: [...new Set(noConnect)] },
				...part.placement && { placement: part.placement },
				...part.rotation !== undefined && { rotation: part.rotation },
			};
		}),
		...sheet.interfaces.length && { interfaces: sheet.interfaces },
	};
}

/** 某块积木不在图上了 */
export function forgetBrick(workspace: Workspace, instance: string): void {
	drawnRefs.get(workspace)?.delete(instance);
}

interface Seat { instance: string; /** 图上挂得出名字的网络 */ named: Set<string>; parts: Array<{ key: string; unit?: number; lcsc: string; nets: Record<string, string> }> }

const refNumber = (ref: string) => Number(/\d+$/.exec(ref)?.[0] ?? 0);

function fitOf(c: Snapshot['components'][number], lcsc: string, nets: Record<string, string>, named: Set<string>): number | undefined {
	if (c.lcsc !== lcsc)
		return undefined;
	let exact = 0;
	for (const [pin, net] of Object.entries(nets)) {
		const pins = c.pins.filter(p => p.number === pin || p.name.trim().toLowerCase() === pin.toLowerCase());
		if (!pins.length || !pins.every(p => (named.has(net) ? p.net === net : !!p.net && !named.has(p.net))))
			return undefined;
		exact += pins.every(p => p.net === net) ? 1 : 0;
	}
	return exact;
}

function seatsOf(plan: DesignPlan, tables: Map<string, Array<{ number: string; name: string }> | undefined>): Seat[] {
	return plan.sheets.map(sheet => ({
		instance: sheet.instance,
		named: new Set([...sheet.interfaces, ...plan.rails.map(r => r.net), 'GND']),
		parts: toDraft(sheet, tables, []).parts.map(({ lcsc, nets }, i) => ({ key: sheet.parts[i]!.key, unit: sheet.parts[i]!.unit, lcsc, nets })),
	}));
}

export function reseat(seats: Seat[], components: Snapshot['components'], before: Map<string, DrawnPart[]>): void {
	const free = new Map(components.map(c => [c.ref, c]));
	const wants = [...before].flatMap(([instance, list]) => {
		const seat = seats.find(s => s.instance === instance);
		return list.map(part => ({ part, named: seat?.named, want: seat?.parts.find(p => p.key === part.key && p.unit === part.unit) }));
	});
	const left = new Set(wants);
	const pass = (score: (w: typeof wants[number], c: Snapshot['components'][number], exact: number | undefined) => boolean) => {
		for (const w of [...left]) {
			const { part, named, want } = w;
			const found = [...free.values()]
				.map(c => ({ c, exact: want && fitOf(c, want.lcsc, want.nets, named!) }))
				.filter(({ c, exact }) => score(w, c, exact))
				.sort((a, b) => (b.exact ?? -1) - (a.exact ?? -1) || Number(b.c.ref === part.ref) - Number(a.c.ref === part.ref) || refNumber(a.c.ref) - refNumber(b.c.ref))[0];
			if (!found)
				continue;
			part.ref = found.c.ref;
			free.delete(part.ref);
			left.delete(w);
		}
	};
	const all = (w: typeof wants[number], exact: number | undefined) => !!w.want && exact === Object.keys(w.want.nets).length;
	pass((w, c, exact) => c.ref === w.part.ref && all(w, exact));
	pass((w, _, exact) => all(w, exact));
	pass((w, c, exact) => c.ref === w.part.ref && exact !== undefined);
	pass((_, __, exact) => exact !== undefined);
	pass((w, c) => c.ref === w.part.ref && (!w.part.lcsc || !c.lcsc || c.lcsc === w.part.lcsc));
	for (const { part } of left) {
		const same = [...free.values()].filter(c => part.lcsc && c.lcsc === part.lcsc);
		part.ref = same.length === 1 ? same[0]!.ref : '';
		free.delete(part.ref);
	}
}

export function brokenLinks(seats: Seat[], components: Snapshot['components'], drawn: Map<string, DrawnPart[]>): string[] {
	const byRef = new Map(components.map(c => [c.ref, c]));
	return seats.flatMap(({ instance, named, parts }) => {
		const nets = new Map<string, Map<string, string>>();
		for (const { key, unit, nets: want } of parts) {
			const c = byRef.get(drawn.get(instance)?.find(d => d.key === key && d.unit === unit)?.ref ?? '');
			for (const [pin, net] of Object.entries(want)) {
				if (named.has(net))
					continue;
				for (const p of c?.pins.filter(p => p.number === pin || p.name.trim().toLowerCase() === pin.toLowerCase()) ?? [])
					nets.set(net, (nets.get(net) ?? new Map()).set(`${c!.ref}.${p.number}`, p.net ?? ''));
			}
		}
		const apart = [...nets].filter(([, pins]) => new Set(pins.values()).size > 1).map(([net, pins]) => `${instance}: ${[...pins].map(([pin, real]) => `${pin} (${real || 'open'})`).join(', ')} belong on one net, ${net}`);
		const first = new Map<string, string>();
		const joined = [...nets].flatMap(([net, pins]) => {
			const real = [...pins.values()][0];
			if (!real)
				return [];
			const other = first.get(real);
			first.set(real, other ?? net);
			return other ? [`${instance}: ${other} and ${net} are joined (${real}) but must be separate`] : [];
		});
		return [...apart, ...joined];
	});
}

export function seatParts(seats: Seat[], components: Snapshot['components'], before: Map<string, DrawnPart[]> = new Map()): { map: Map<string, DrawnPart[]>; free: string[] } {
	const free = new Map(components.map(c => [c.ref, c]));
	const map = new Map<string, DrawnPart[]>();
	for (const { instance, named, parts } of seats) {
		const mine: DrawnPart[] = [];
		for (const { key, unit, lcsc, nets } of parts) {
			const last = before.get(instance)?.find(d => d.key === key && d.unit === unit)?.ref;
			const fits = [...free.values()].flatMap((c) => {
				const exact = fitOf(c, lcsc, nets, named);
				return exact === undefined ? [] : [{ ref: c.ref, exact }];
			});
			const [found] = fits.sort((a, b) => b.exact - a.exact || Number(b.ref === last) - Number(a.ref === last) || refNumber(a.ref) - refNumber(b.ref));
			if (!found)
				break;
			free.delete(found.ref);
			mine.push({ key, ...unit !== undefined && { unit }, ref: found.ref, lcsc });
		}
		if (mine.length === parts.length)
			map.set(instance, mine);
		else
			mine.forEach(p => free.set(p.ref, components.find(c => c.ref === p.ref)!));
	}
	return { map, free: [...free.keys()] };
}

export async function adoptDrawn(ctx: ToolContext, design: DesignInput): Promise<string[]> {
	const { workspace } = ctx;
	const { snapshot } = await workspace.current();
	if (!snapshot.components.length)
		return [];
	const library = await libraryOf(ctx);
	const plan = planDesign(design, id => library.get(id), workspace.brickPins);
	adoptRailNames(plan, snapshot.components.flatMap(c => c.pins.flatMap(p => p.net ? [p.net] : [])));
	const tables = await pinTables(ctx, plan.sheets.flatMap(s => s.parts.map(p => p.lcsc)));
	const { map, free } = seatParts(seatsOf(plan, tables), snapshot.components, brickRefs(workspace));
	if (!free.length)
		drawnRefs.set(workspace, map);
	return free;
}

/** 画好的积木里头有没有连错 */
export async function checkLinks(ctx: ToolContext, design: DesignInput): Promise<string[]> {
	const { workspace } = ctx;
	const { snapshot } = await workspace.current();
	const library = await libraryOf(ctx);
	const plan = planDesign(design, id => library.get(id), workspace.brickPins);
	const tables = await pinTables(ctx, plan.sheets.flatMap(s => s.parts.map(p => p.lcsc)));
	return brokenLinks(seatsOf(plan, tables), snapshot.components, brickRefs(workspace));
}

export interface CircuitDiff {
	/** 要（重新）画的积木 */
	draw: string[];
	/** 要从图上删掉的积木（重画的也先删） */
	remove: string[];
	/** 只差几只脚的，就地改 */
	pins: Array<{ instance: string; ref: string; pin: string; from?: string; to?: string }>;
}

const PIN_EDITS = 6;

export async function compareCircuit(ctx: ToolContext, design: DesignInput): Promise<CircuitDiff> {
	const { workspace } = ctx;
	const library = await libraryOf(ctx);
	const plan = planDesign(design, id => library.get(id), workspace.brickPins);
	const { snapshot } = await workspace.current();
	adoptRailNames(plan, snapshot.components.flatMap(c => c.pins.flatMap(p => p.net ? [p.net] : [])));
	const map = brickRefs(workspace);
	const byRef = new Map(snapshot.components.map(c => [c.ref, c]));
	const tables = await pinTables(ctx, plan.sheets.flatMap(s => s.parts.map(p => p.lcsc)));
	reseat(seatsOf(plan, tables), snapshot.components, map);
	const diff: CircuitDiff = { draw: [], remove: [...map.keys()].filter(id => !plan.sheets.some(s => s.instance === id)), pins: [] };
	const isAuto = (net: string | undefined) => !net || net.startsWith('$');
	for (const sheet of plan.sheets) {
		const drawn = map.get(sheet.instance);
		if (!drawn) {
			diff.draw.push(sheet.instance);
			continue;
		}
		const same = drawn.length === sheet.parts.length && sheet.parts.every((p, i) => {
			const d = drawn[i]!;
			return d.key === p.key && d.unit === p.unit && (!d.lcsc || d.lcsc === p.lcsc) && byRef.has(d.ref);
		});
		const named = new Set([...sheet.interfaces, ...plan.rails.map(r => r.net), 'GND']);
		const edits: CircuitDiff['pins'] = [];
		let rewire = false;
		if (same) {
			toDraft(sheet, tables, []).parts.forEach((part, i) => {
				const ref = drawn[i]!.ref;
				const want = new Map<string, string>();
				for (const [pin, net] of Object.entries(part.nets)) {
					for (const p of byRef.get(ref)!.pins) {
						if (p.number === pin || p.name.trim().toLowerCase() === pin.toLowerCase())
							want.set(p.number, net);
					}
				}
				for (const p of byRef.get(ref)!.pins) {
					const to = want.get(p.number);
					if (to === undefined ? isAuto(p.net) : to === p.net || (!named.has(to) && p.net))
						continue;
					rewire ||= !!p.net && isAuto(p.net);
					edits.push({ instance: sheet.instance, ref, pin: p.number, ...!isAuto(p.net) && { from: p.net }, ...to !== undefined && { to } });
				}
			});
		}
		if (!same || rewire || edits.length > PIN_EDITS) {
			diff.remove.push(sheet.instance);
			diff.draw.push(sheet.instance);
		}
		else {
			diff.pins.push(...edits);
		}
	}
	return diff;
}

export const brickTools: Tool[] = [
	{
		name: 'find_bricks',
		group: 'bricks',
		description: 'Search the circuit brick library. A brick is a small verified circuit (USB-C 5 V input, 3.3 V regulator, ESP32-C3 MCU, WS2812 LED chain, button, OLED header, sensors…) with fixed parts and pins and a few electrical ports. Building a new board from bricks is the most reliable path, especially for beginners: you pick bricks and say which ports connect; plan_bricks checks voltages, current, logic levels and I2C addresses and assigns MCU pins. The user\'s own bricks (saved with save_brick or received from others, always marked draft) are listed too. Call with no text to list everything.',
		input: {
			type: 'object',
			properties: {
				text: { type: 'string', description: 'Plain words in any language, e.g. "彩灯", "temperature", "wifi"' },
				category: { type: 'string', enum: CATEGORIES, description: 'Optional category filter' },
			},
		},
		async run(ctx, input) {
			const l = lang(ctx);
			const category = CATEGORIES.includes(input.category as BrickCategory) ? input.category as BrickCategory : undefined;
			const library = await reloadLibrary(ctx);
			const found = library.find({ text: typeof input.text === 'string' ? input.text : undefined, category });
			return {
				bricks: found.map(b => ({
					id: b.id,
					name: b.name[l],
					summary: b.summary[l],
					category: b.category,
					status: b.status,
					...b.count && { count: b.count },
					ports: portSummary(b, l),
				})),
				...library.rejected.size && { notLoaded: Object.fromEntries([...library.rejected].map(([name, why]) => [name, why.slice(0, 5)])) },
				...found.filter(b => b.category === 'mcu').length > 1 && { mcuChoice: 'Unless the user names a chip, take mcu.esp32-c3-mini: programmed over USB-C, crystal and flash inside the module, fewest parts to place and route. Take mcu.esp32-s3 when its 10 pins run out, e.g. with a colour display' },
				...found.some(b => b.status === 'draft') && { note: 'draft bricks have LCSC codes checked but symbol pins not yet confirmed; draw_bricks resolves pins against the library and refuses on a mismatch, and verify_bricks reports them up front.' },
			};
		},
	},
	{
		name: 'get_brick',
		group: 'bricks',
		description: 'Full definition of one brick: parts with roles, pins, ports, notes for layout and use, and its program snippets.',
		input: { type: 'object', properties: { id: { type: 'string', description: 'Brick id, e.g. light.ws2812-2020' } }, required: ['id'] },
		async run(ctx, input) {
			const brick = (await libraryOf(ctx)).get(String(input.id ?? '').trim());
			if (!brick)
				throw new Error(`No brick ${String(input.id)}; use find_bricks`);
			return brick;
		},
	},
	{
		name: 'plan_bricks',
		group: 'bricks',
		description: 'Check a brick design without drawing: wires what is unambiguous, assigns MCU pins, adds missing I2C pull-ups, and reports problems in plain words with a fix (supply voltage out of range, more current than the supply gives, a 3.3 V signal too weak for a 5 V part, a 5 V signal that would hurt a 3.3 V pin, I2C address clashes, unconnected inputs). Also returns the power budget, BOM and a program skeleton (MicroPython, or an Arduino sketch for an ATmega328P). Resolve every error, then call draw_bricks with the same instances and links.',
		input: { type: 'object', properties: designSchema, required: ['instances'] },
		async run(ctx, input) {
			const l = lang(ctx);
			const library = await libraryOf(ctx);
			const plan = planDesign(parseDesign(input), id => library.get(id), ctx.workspace.brickPins);
			return {
				...planOut(plan, l),
				...plan.firmware && { firmware: plan.firmware.arduino ?? plan.firmware.micropython },
			};
		},
	},
	{
		name: 'draw_bricks',
		group: 'bricks',
		write: true,
		description: 'Only for when the user wants just a schematic: make_board draws the schematic itself and goes on to the finished PCB, so for a board call make_board and not this. Draws a checked brick design on the schematic (the user confirms once): every brick becomes one numbered function block with its parts laid out, power/ground symbols and net labels on the links between bricks. Pins are resolved against the EasyEDA library first; out-of-stock parts are raised before anything is drawn. Run plan_bricks first; this refuses while the plan has errors. Afterwards run check_schematic and review_design, then update_pcb. A repeated brick (LED strip) reports units: [[LED, its capacitor], ...] in chain order, ready for place_along_outline.',
		input: { type: 'object', properties: { ...designSchema, only: { type: 'array', items: { type: 'string' }, description: 'Only draw the blocks of these instance ids, e.g. ["strip"] after that block failed; pass the full design so nets and MCU pins come out the same as the blocks already on the sheet' } }, required: ['instances'] },
		async run(ctx, input) {
			requireMethod(ctx, 'drawBlock');
			const l = lang(ctx);
			const library = await libraryOf(ctx);
			const plan = planDesign(parseDesign(input), id => library.get(id), ctx.workspace.brickPins);
			if (!plan.ok)
				return { applied: false, reason: 'The brick plan has errors; fix them (see plan_bricks) and call again.', problems: problemsOut(plan.problems, l) };
			const only = Array.isArray(input.only) && input.only.length ? new Set((input.only as unknown[]).map(String)) : undefined;
			const sheets = only ? plan.sheets.filter(s => only.has(s.instance)) : plan.sheets;
			if (!sheets.length)
				throw new Error(`only matches no block; instances with blocks: ${plan.sheets.map(s => s.instance).join(', ')}`);
			const { snapshot } = await ctx.workspace.current();
			const renamed = adoptRailNames(plan, snapshot.components.flatMap(c => c.pins.flatMap(p => p.net ? [p.net] : [])));
			const lcscs = [...new Set(sheets.flatMap(s => s.parts.map(p => p.lcsc)))];
			const { blocked } = await stockGate(ctx, lcscs, 'draw');
			if (blocked)
				return blocked;
			const tables = await pinTables(ctx, lcscs);
			const pinProblems: string[] = [];
			const drafts = sheets.map(sheet => toDraft(sheet, tables, pinProblems));
			if (pinProblems.length)
				return { applied: false, reason: 'Nothing was drawn: some brick pins do not match the library symbols. The brick needs fixing (report it to the user), or draw that function with draw_block.', pinProblems };
			for (const draft of drafts)
				await resolveBlockPins(ctx, draft.parts, tables);
			const zh = l === 'zh';
			const lines = [
				zh ? `用积木画原理图：${drafts.length} 个功能块，${drafts.reduce((n, d) => n + d.parts.length, 0)} 个器件` : `Draw the brick design: ${drafts.length} blocks, ${drafts.reduce((n, d) => n + d.parts.length, 0)} parts`,
				...sheets.map(s => `${s.title}${s.interfaces.length ? ` · ${s.interfaces.join(', ')}` : ''}`),
				...plan.assignments.length ? [zh ? `主控引脚：${plan.assignments.map(a => `${a.pin}→${a.to}`).join('，')}` : `MCU pins: ${plan.assignments.map(a => `${a.pin}→${a.to}`).join(', ')}`] : [],
				...plan.problems.filter(p => p.level === 'warning').map(p => `⚠ ${p.message[l]}`),
				...renamed.length ? [zh ? `沿用图上已有的电源网络名：${renamed.map(([a, b]) => `${a}→${b}`).join('，')}` : `Reusing rail names already on the sheet: ${renamed.map(([a, b]) => `${a}→${b}`).join(', ')}`] : [],
			];
			const drawn: Array<{ title: string; refs: string[]; page?: string; units?: string[][] }> = [];
			let failure: { title: string; error: string } | undefined;
			const result = await draw(ctx, 'drawBlock', lines, async () => {
				for (const [index, draft] of drafts.entries()) {
					try {
						const out = await ctx.workspace.host.drawBlock!(draft);
						const units = unitGroups(sheets[index]!, out.refs);
						drawn.push({ title: draft.title, refs: out.refs, ...out.page && { page: out.page }, ...units.length && { units } });
						rememberRefs(ctx.workspace, sheets[index]!, out.refs);
						ctx.onProgress?.(zh ? `已画 ${draft.title}` : `Drew ${draft.title}`);
					}
					catch (error) {
						failure = { title: draft.title, error: error instanceof Error ? error.message : String(error) };
						break;
					}
				}
			});
			if (!result.applied)
				return result;
			const known = settleKnown(ctx.workspace, plan, id => library.get(id));
			return {
				...result,
				...known.length && { fine: 'I2C pull-ups are on the plugged-in module, so a PU-001 warning about them is a false alarm: add no resistors' },
				...!failure && { next: 'For the PCB call make_board with the same instances and links: it finds these blocks on the sheet and does placement, routing and checks. Do not place or route them by hand.' },
				drawn: drawn.map(d => ({ title: d.title, refs: d.refs.join(', '), ...d.page && { page: d.page }, ...d.units && { units: d.units } })),
				...failure && { failed: failure, next: `The blocks before it are on the sheet. Fix the cause, then call draw_bricks again with the same design and only: [${JSON.stringify(sheets.slice(drawn.length).map(s => s.instance)).slice(1, -1)}] to draw the rest.` },
				mcuPins: planOut(plan, l).mcuPins,
				...plan.firmware && { firmware: plan.firmware.arduino ?? plan.firmware.micropython },
				notes: [...new Set(sheets.flatMap(s => library.get(s.brick)?.notes?.map(n => `${s.title}: ${n[l]}`) ?? []))],
			};
		},
	},
	{
		name: 'verify_bricks',
		group: 'bricks',
		description: 'Check bricks against the live EasyEDA/JLC library: each LCSC part exists and is in stock, and every pin a brick uses matches the part\'s schematic symbol. For brick maintainers and before drawing draft bricks. Read-only.',
		input: {
			type: 'object',
			properties: { ids: { type: 'array', items: { type: 'string' }, description: 'Brick ids; default all' } },
		},
		async run(ctx, input) {
			requireMethod(ctx, 'partPins');
			const library = await libraryOf(ctx);
			const ids = Array.isArray(input.ids) && input.ids.length ? (input.ids as string[]) : library.all().map(b => b.id);
			const bricks = ids.map(id => library.get(id) ?? id);
			return { bricks: await checkParts(ctx, bricks) };
		},
	},
	{
		name: 'save_brick',
		group: 'bricks',
		write: true,
		description: 'Turn a working circuit on the schematic into a reusable brick in the user\'s own library, so other boards can use it with plan_bricks and draw_bricks, and the file can be shared. Offer it when the user says a block works well or wants to reuse or share it. Parts, LCSC numbers and wiring are copied from the sheet; you give the electrical ports, from the datasheets, never guessed: every net that leaves the block needs one. Port nets are the net names on the sheet. Port shapes: {"kind":"power-in","net":"+5V","voltage":[4.5,5.5],"current":0.2}; {"kind":"power-out","net":"+3V3","voltage":3.3,"current":0.5,"from":"VIN"}; {"kind":"ground","net":"GND"}; {"kind":"signal","protocol":"gpio|pwm|adc|ws2812|i2c|uart|spi|usb","direction":"in|out|od|bidir","nets":{"IO":"BUZZ"},"supply":"VCC","vih":{"ratio":0.7},"maxInput":{"above":0.3},"address":[56]} (i2c roles SDA and SCL, usb roles DP and DN). See get_brick for real examples.',
		input: {
			type: 'object',
			properties: {
				refs: { type: 'array', items: { type: 'string' }, description: 'Every part of the block, e.g. ["U3","C7","R4"]' },
				id: { type: 'string', description: 'category.name in lower case, e.g. sound.buzzer-active' },
				category: { type: 'string', enum: CATEGORIES },
				name: { type: 'object', description: '{zh, en}' },
				summary: { type: 'object', description: '{zh, en}: one sentence a beginner understands' },
				ports: { type: 'object', description: 'Upper-case port name to port, e.g. {"VCC": {...}, "GND": {...}, "IO": {...}}' },
				roles: { type: 'object', description: 'Optional: what each part does, by reference: {"R4": {zh, en}}' },
				notes: { type: 'array', items: { type: 'object' }, description: 'Optional layout and usage notes [{zh, en}]' },
				tags: { type: 'array', items: { type: 'string' } },
				author: { type: 'string', description: 'Only a name the user asked to put on it' },
				replace: { type: 'boolean', description: 'Overwrite the user\'s own brick with the same id' },
			},
			required: ['refs', 'id', 'category', 'name', 'summary', 'ports'],
		},
		async run(ctx, input) {
			requireMethod(ctx, 'saveBrick');
			const refs = Array.isArray(input.refs) ? [...new Set(input.refs.map(String))] : [];
			if (!refs.length)
				throw new Error('refs is empty: list the parts of the block');
			const ports = input.ports as Record<string, Port>;
			if (!ports || typeof ports !== 'object' || Array.isArray(ports))
				throw new Error('ports must map port names to ports');
			const id = String(input.id ?? '').trim();
			const library = await reloadLibrary(ctx);
			if (builtinLibrary().get(id))
				throw new Error(`${id} is a built-in brick; choose another id`);
			if (library.get(id) && input.replace !== true)
				throw new Error(`The user already has a brick ${id}; choose another id, or replace: true after asking`);
			const { snapshot } = await ctx.workspace.current();
			const { brick, missingPorts, problems } = brickFrom(snapshot.components, refs, {
				id,
				category: input.category as BrickCategory,
				name: input.name as Brick['name'],
				summary: input.summary as Brick['summary'],
				ports,
				...input.roles && typeof input.roles === 'object' ? { roles: input.roles as Record<string, Brick['name']> } : {},
				...Array.isArray(input.notes) && { notes: input.notes as Brick['name'][] },
				...Array.isArray(input.tags) && { tags: input.tags.map(String) },
				...typeof input.author === 'string' && input.author.trim() ? { author: input.author.trim() } : {},
			});
			if (missingPorts.length || problems.length) {
				return {
					saved: false,
					...missingPorts.length && { missingPorts, reason: 'These nets leave the block (or are ground) and have no port. Add one for each, or add the parts they go to to refs.' },
					...problems.length && { problems },
				};
			}
			const l = lang(ctx);
			let path: string | undefined;
			const result = await draw(ctx, 'saveBrick', [
				l === 'zh' ? `存成积木「${brick.name.zh}」（${brick.id}）：${brick.parts.length} 个器件` : `Save as brick "${brick.name.en}" (${brick.id}): ${brick.parts.length} parts`,
				...Object.entries(portSummary(brick, l)).map(([name, text]) => `${name}: ${text}`),
			], async () => {
				({ path } = await ctx.workspace.host.saveBrick!(brick.id, `${JSON.stringify(brick, null, '\t')}\n`));
			});
			if (!result.applied)
				return { saved: false, ...result };
			await reloadLibrary(ctx);
			return {
				saved: true,
				id: brick.id,
				...path && { path },
				ports: portSummary(brick, l),
				next: `Run check_brick with id "${brick.id}": it lists what is still missing, such as the manual lines to quote; pass those as sources. Then it can be used in plan_bricks.`,
				share: 'To share it, send the file: anyone who puts it in the same folder of their computer gets the brick. It stays marked as an unverified draft there.',
			};
		},
	},
];
