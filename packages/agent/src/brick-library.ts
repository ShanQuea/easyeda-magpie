import type { Brick, BrickCategory, Port } from '@jlc-magpie/bricks';
import type { Component } from '@jlc-magpie/model';
import type { ToolContext } from './tools';
import type { Workspace } from './workspace';
import { brickHash, BrickLibrary, BUILTIN_FILES, builtinLibrary, standingOf, validateBrick } from '@jlc-magpie/bricks';

const loaded = new WeakMap<Workspace, Promise<BrickLibrary>>();

async function levelOf(workspace: Workspace, brick: Brick): Promise<Brick['status']> {
	const { host } = workspace;
	if (!host.brickProofs || host.supports?.('brickProofs') === false || validateBrick({ ...brick, status: 'draft' }).length)
		return 'draft';
	const proofs = await host.brickProofs(brick.id).catch(() => []);
	return proofs.length ? standingOf(await brickHash(brick), proofs).level : 'draft';
}

async function load(workspace: Workspace): Promise<BrickLibrary> {
	const { host } = workspace;
	const files = host.userBricks && host.supports?.('userBricks') !== false ? await host.userBricks().catch(() => []) : [];
	if (!files.length)
		return builtinLibrary();
	const library = new BrickLibrary(BUILTIN_FILES);
	for (const { name, brick } of files) {
		const id = (brick as Brick | undefined)?.id;
		if (id && builtinLibrary().get(id))
			library.rejected.set(name, [`${id} is a built-in brick; give yours another id`]);
		else if (id && library.get(id))
			library.rejected.set(name, [`${id} is already defined by another file`]);
		else
			library.add(brick && typeof brick === 'object' ? { ...brick, status: await levelOf(workspace, brick as Brick) } : brick, name);
	}
	return library;
}

/** 内置积木加上用户自己的 */
export function libraryOf(ctx: Pick<ToolContext, 'workspace'>): Promise<BrickLibrary> {
	let library = loaded.get(ctx.workspace);
	if (!library) {
		library = load(ctx.workspace);
		loaded.set(ctx.workspace, library);
	}
	return library;
}

export function reloadLibrary(ctx: Pick<ToolContext, 'workspace'>): Promise<BrickLibrary> {
	loaded.delete(ctx.workspace);
	return libraryOf(ctx);
}

export interface BrickDraft {
	id: string;
	category: BrickCategory;
	name: { zh: string; en: string };
	summary: { zh: string; en: string };
	ports: Record<string, Port>;
	roles?: Record<string, { zh: string; en: string }>;
	notes?: Array<{ zh: string; en: string }>;
	tags?: string[];
	author?: string;
}

const isGround = (net: string) => /^(?:[ADP]?GND|VSS)$/i.test(net);
const cleanNet = (net: string) => net.replace(/^\+/, '').replace(/[^\w.+-]/g, '_') || 'NET';
const DEFAULT_ROLE: Partial<Record<Component['kind'], { zh: string; en: string }>> = {
	resistor: { zh: '电阻', en: 'Resistor' },
	capacitor: { zh: '电容', en: 'Capacitor' },
	inductor: { zh: '电感', en: 'Inductor' },
	ferrite: { zh: '磁珠', en: 'Ferrite bead' },
	diode: { zh: '二极管', en: 'Diode' },
	led: { zh: '发光二极管', en: 'LED' },
	crystal: { zh: '晶振', en: 'Crystal' },
	switch: { zh: '按键', en: 'Button' },
	connector: { zh: '接口', en: 'Connector' },
	fuse: { zh: '保险丝', en: 'Fuse' },
	transistor: { zh: '三极管', en: 'Transistor' },
};

/** 端口里提到的积木内网络 */
function portNets(port: Port): string[] {
	if (port.kind === 'signal')
		return Object.values(port.nets ?? {});
	if (port.kind === 'gpio-pool')
		return (port.pins ?? []).map(p => p.net);
	return [port.net];
}

export function brickFrom(all: Component[], refs: string[], draft: BrickDraft): { brick: Brick; missingPorts: Array<{ net: string; pins: string[]; outside: string[] }>; problems: string[] } {
	const inside = new Set(refs);
	const chosen = refs.map((ref) => {
		const found = all.find(c => c.ref === ref);
		if (!found)
			throw new Error(`No part ${ref} on the schematic`);
		return found;
	});
	const problems = chosen.filter(c => !c.lcsc).map(c => `${c.ref} has no LCSC number, so others could not place it; replace it with a library part first`);
	const users = new Map<string, { pins: string[]; outside: string[] }>();
	for (const c of all) {
		for (const p of c.pins) {
			if (!p.net)
				continue;
			const u = users.get(p.net) ?? { pins: [], outside: [] };
			(inside.has(c.ref) ? u.pins : u.outside).push(`${c.ref}.${p.number}`);
			users.set(p.net, u);
		}
	}
	const local = new Map<string, string>();
	const taken = new Set<string>();
	for (const c of chosen) {
		for (const { net } of c.pins) {
			if (!net || local.has(net))
				continue;
			const base = isGround(net) ? net.toUpperCase() : cleanNet(net);
			let name = base;
			for (let i = 2; taken.has(name); i++)
				name = `${base}_${i}`;
			taken.add(name);
			local.set(net, name);
		}
	}
	const rename = (net: string) => local.get(net) ?? net;
	const ports = Object.fromEntries(Object.entries(draft.ports).map(([name, port]): [string, Port] => {
		if (!port || typeof port !== 'object')
			return [name, port];
		if (port.kind === 'signal' && port.nets && typeof port.nets === 'object')
			return [name, { ...port, nets: Object.fromEntries(Object.entries(port.nets).map(([role, net]) => [role, rename(net)])) }];
		if (port.kind === 'gpio-pool' && Array.isArray(port.pins))
			return [name, { ...port, pins: port.pins.map(p => ({ ...p, net: rename(p.net) })) }];
		return 'net' in port ? [name, { ...port, net: rename(port.net) }] : [name, port];
	}));
	const counters = new Map<string, number>();
	const parts = chosen.map((c) => {
		const letter = /^[A-Z]+/.exec(c.ref.toUpperCase())?.[0] ?? 'U';
		counters.set(letter, (counters.get(letter) ?? 0) + 1);
		const connected = c.pins.filter(p => p.net);
		const open = c.pins.filter(p => !p.net).map(p => p.number);
		return {
			key: `${letter}${counters.get(letter)}`,
			lcsc: c.lcsc ?? '',
			role: draft.roles?.[c.ref] ?? DEFAULT_ROLE[c.kind] ?? { zh: c.mpn ?? c.ref, en: c.mpn ?? c.ref },
			pins: Object.fromEntries(connected.map(p => [p.number, local.get(p.net!)!])),
			...open.length && { noConnect: open },
		};
	});
	const declared = new Set(Object.values(ports).flatMap(p => (p && typeof p === 'object' ? portNets(p) : [])));
	const missingPorts = [...local].flatMap(([net, name]) => {
		const u = users.get(net)!;
		return (u.outside.length || isGround(net)) && !declared.has(name) ? [{ net, pins: u.pins, outside: u.outside.slice(0, 6) }] : [];
	});
	const brick: Brick = {
		id: draft.id,
		version: '0.1.0',
		category: draft.category,
		status: 'draft',
		name: draft.name,
		summary: draft.summary,
		...draft.tags?.length && { tags: draft.tags },
		...draft.author && { author: draft.author },
		parts,
		ports,
		...draft.notes?.length && { notes: draft.notes },
	};
	return { brick, missingPorts, problems: [...problems, ...problems.length ? [] : validateBrick(brick)] };
}
