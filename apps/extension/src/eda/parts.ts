// 器件库搜索和原位换料
import type { PartCandidate, PartQuery } from '@jlc-magpie/agent';
import type { PartClass } from '@jlc-magpie/model';
import type { NetlistJson } from './netlist';
import { comparePartCandidates, partLifecycle } from '@jlc-magpie/agent';
import { snapSchematic } from './block-layout';
import { locate } from './locate';
import { log } from './log';
import { modifyComponent } from './modify';
import { netlistText, partIn, waitForNetlist } from './netlist';

// ---- 搜料 ----

const PAGE_SIZE = 100;
const MAX_PAGES = 3;
export async function searchParts(q: PartQuery): Promise<PartCandidate[]> {
	const limit = q.limit ?? 10;
	let items: ILIB_DeviceSearchItem[];
	if (q.lcsc) {
		const device = await deviceByLcsc(q.lcsc);
		items = device ? [device] : [];
	}
	else if (q.mpn) {
		items = await eda.lib_Device.searchByProperties({ partNumber: q.mpn }, undefined, undefined, undefined, 5, 1);
	}
	else if (q.value || q.footprint) {
		items = await byValue(q.value, q.footprint);
	}
	else {
		items = await eda.lib_Device.search(q.keyword ?? '');
	}
	return items
		.map(toCandidate)
		.filter((c): c is PartCandidate => !!c)
		.sort(comparePartCandidates)
		.slice(0, limit);
}

async function byValue(value: string | undefined, footprint: string | undefined): Promise<ILIB_DeviceSearchItem[]> {
	const all: ILIB_DeviceSearchItem[] = [];
	for (let page = 1; page <= MAX_PAGES; page++) {
		const items = await eda.lib_Device.searchByProperties({ value, supplierFootprint: footprint }, undefined, undefined, undefined, PAGE_SIZE, page);
		all.push(...items);
		if (items.length < PAGE_SIZE || items.some(i => /basic|基础/i.test(String(i.otherProperty?.['JLCPCB Part Class'] ?? ''))))
			break;
	}
	return all;
}

function toCandidate(item: ILIB_DeviceSearchItem): PartCandidate | undefined {
	const p = item.otherProperty ?? {};
	const lcsc = String(p['Supplier Part'] ?? '');
	if (!lcsc)
		return undefined;
	const text = (k: string) => (p[k] === undefined || p[k] === '' ? undefined : String(p[k]));
	const lifecycleField = Object.entries(p).find(([key]) => /lifecycle|life.?cycle|product status|^status$|recommended|discontinued|生命周期|停产状态/i.test(key));
	const description = item.description || text('LCSC Part Name');
	const lifecycleEvidence = lifecycleField ? `${lifecycleField[0]}: ${String(lifecycleField[1])}` : undefined;
	const specs = Object.fromEntries(Object.entries(p)
		.filter(([key, value]) => typeof value === 'string' && value && /^(?:Voltage - Supply|Input Voltage|Output Voltage|Output Current|Current - Supply|Voltage Rating|Interface|Protocol|Operating Frequency|Frequency|Measurement Range|Operating Temperature|Temperature Range|Tolerance|Power\(Watts\)|RAM|Flash|Antenna Type)$/i.test(key))
		.map(([key, value]) => [key, String(value)]));
	const candidate: PartCandidate = {
		lcsc,
		mpn: text('Manufacturer Part') ?? item.name,
		manufacturer: text('Manufacturer'),
		value: text('Value'),
		footprint: text('Supplier Footprint'),
		tolerance: text('Tolerance'),
		partClass: partClass(text('JLCPCB Part Class')),
		description,
		datasheet: text('Datasheet'),
		...lifecycleEvidence && { lifecycleEvidence },
		...Object.keys(specs).length && { specs },
		...Number.isFinite(Number(p.Stock)) && { stock: Number(p.Stock) },
	};
	return { ...candidate, lifecycle: partLifecycle(candidate).status };
}

function partClass(raw: string | undefined): PartClass {
	if (!raw)
		return 'unknown';
	if (/basic|基础/i.test(raw))
		return 'basic';
	if (/preferred|优选/i.test(raw))
		return 'preferred';
	return /extended|扩展/i.test(raw) ? 'extended' : 'unknown';
}

const devices = new Map<string, Promise<ILIB_DeviceSearchItem | undefined>>();

export function deviceByLcsc(lcsc: string): Promise<ILIB_DeviceSearchItem | undefined> {
	let device = devices.get(lcsc);
	if (!device) {
		device = findDevice(lcsc);
		devices.set(lcsc, device);
		// 没找到、断网的不记，下次再查
		device.then(d => d || devices.delete(lcsc), () => devices.delete(lcsc));
	}
	return device;
}

async function findDevice(lcsc: string): Promise<ILIB_DeviceSearchItem | undefined> {
	const [system, all, fallback] = await Promise.all([
		eda.lib_LibrariesList.getSystemLibraryUuid(),
		eda.lib_Device.search(lcsc),
		eda.lib_Device.getByLcscIds(lcsc, undefined, false),
	]);
	const found = all.filter(d => d.otherProperty?.['Supplier Part'] === lcsc);
	return [...found.filter(d => d.libraryUuid === system), ...found, ...fallback ? [fallback] : []]
		.find(d => d.footprintUuid && d.otherProperty?.['Supplier Part'] === lcsc);
}

// ---- 原位换料 ----

export async function replacePart(ref: string, lcsc: string): Promise<void> {
	if (!await locate({ refs: [ref], nets: [] }))
		throw new Error(`画布上没找到 ${ref}`);
	const parts = (await eda.sch_PrimitiveComponent.getAll('part' as ESCH_PrimitiveComponentType, false))
		.filter(c => c.getState_Designator() === ref);
	const old = parts[0];
	if (!old)
		throw new Error(`画布上没找到 ${ref}`);
	if (parts.length > 1)
		throw new Error(`${ref} 是多部件器件，请手动替换`);
	const device = await deviceByLcsc(lcsc);
	if (!device)
		throw new Error(`器件库里没有带封装的 ${lcsc}`);

	const before = await pinPositions(old.getState_PrimitiveId());
	const put = async (what: ILIB_DeviceSearchItem, turn = 0, [dx, dy]: Point = [0, 0]): Promise<ISCH_PrimitiveComponent> => {
		const placed = await eda.sch_PrimitiveComponent.create(
			what,
			old.getState_X() + dx,
			old.getState_Y() + dy,
			undefined,
			(old.getState_Rotation() + turn) % 360,
			old.getState_Mirror(),
			old.getState_AddIntoBom(),
			old.getState_AddIntoPcb(),
		);
		// 接口说放好了不算数，图上真有才算
		if (!placed || !await onSheet(placed.getState_PrimitiveId()))
			throw new Error('嘉立创没把器件放到图上');
		return placed;
	};
	let best: { turn: number; plan: Bridge } | undefined;
	for (const turn of [0, 180]) {
		const placed = await put(device, turn);
		const after = await pinPositions(placed.getState_PrimitiveId());
		await eda.sch_PrimitiveComponent.delete(placed).catch(() => false);
		if (samePins(before, after)) {
			best = { turn, plan: { shift: [0, 0], wires: [] } };
			break;
		}
		const plan = bridgePins(before, after);
		if (plan && (!best || bridgeLength(plan) < bridgeLength(best.plan)))
			best = { turn, plan };
	}
	if (!best)
		throw new Error(`${lcsc} 的符号引脚和 ${ref} 对不上（脚号或排布不同），为免断线没有替换。请用 add_part 放新件、按原网络接线，再 delete_parts 删 ${ref}`);

	const { props, nets } = await wiringOf(ref);
	// 换坏了要能放回去：先确认旧料还拿得到
	const original = props['Supplier Part'] ? await deviceByLcsc(props['Supplier Part']) : undefined;
	if (!original)
		throw new Error(`器件库里找不到 ${ref} 现在用的料，换坏了放不回去，没有替换`);
	const uniqueId = old.getState_UniqueId();
	const identity = { designator: ref, ...uniqueId && { uniqueId } };
	const bridges: ISCH_PrimitiveWire[] = [];
	let created: ISCH_PrimitiveComponent | undefined;
	await eda.sch_PrimitiveComponent.delete(old);
	try {
		created = await put(device, best.turn, best.plan.shift);
		await modifyComponent(created, identity);
		for (const [a, b] of best.plan.wires) {
			if (!nets[a.number])
				continue;
			const wire = await eda.sch_PrimitiveWire.create([...a.at, ...b]);
			if (!wire)
				throw new Error('补线失败');
			bridges.push(wire);
		}
		const swapped = (n: NetlistJson) => {
			const now = partIn(n, ref);
			return now?.props['Supplier Part'] === lcsc && sameWiring(nets, now.pinInfoMap);
		};
		if (!await waitForNetlist(swapped))
			throw new Error('换完接线对不上');
	}
	catch (error) {
		const why = error instanceof Error ? error.message : String(error);
		log(`replacePart ${ref}: ${why}; putting ${props['Supplier Part']} back`);
		if (bridges.length)
			await eda.sch_PrimitiveWire.delete(bridges).catch(() => false);
		if (created)
			await eda.sch_PrimitiveComponent.delete(created).catch(() => false);
		try {
			await modifyComponent(await put(original), identity);
		}
		catch {
			throw new Error(`换料失败（${why}），而且 ${ref}（${props['Supplier Part']}）没能放回去，请撤销到换料之前`);
		}
		throw new Error(`${ref} 换成 ${lcsc} 没成功（${why}），已经放回原来那颗。要换请用 add_part 放新件、按原网络接线，再 delete_parts 删 ${ref}`);
	}
}

async function onSheet(id: string): Promise<boolean> {
	for (let i = 0; i < 6; i++) {
		if ((await eda.sch_PrimitiveComponent.getAll('part' as ESCH_PrimitiveComponentType, false)).some(c => c.getState_PrimitiveId() === id))
			return true;
		await new Promise(resolve => setTimeout(resolve, 200));
	}
	return false;
}

async function pinPositions(primitiveId: string): Promise<Map<string, Point>> {
	const pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(primitiveId) ?? [];
	return new Map(pins.map(p => [p.getState_PinNumber(), [p.getState_X(), p.getState_Y()]]));
}

function samePins(a: Map<string, [number, number]>, b: Map<string, [number, number]>): boolean {
	if (!a.size || a.size !== b.size)
		return false;
	for (const [number, [x, y]] of a) {
		const other = b.get(number);
		if (!other || Math.abs(other[0] - x) > 0.01 || Math.abs(other[1] - y) > 0.01)
			return false;
	}
	return true;
}

type Point = [number, number];

export interface Bridge { shift: Point; wires: Array<[{ number: string; at: Point }, Point]> }

export function bridgePins(before: Map<string, Point>, after: Map<string, Point>): Bridge | undefined {
	if (!before.size || before.size !== after.size || [...before.keys()].some(k => !after.has(k)))
		return undefined;
	const deltas = [...before].map(([number, [x, y]]) => {
		const [nx, ny] = after.get(number)!;
		return { number, at: [x, y] as Point, d: [x - nx, y - ny] as Point };
	});
	const shift: Point = [0, 1].map(i => snapSchematic(deltas.reduce((s, d) => s + d.d[i]!, 0) / deltas.length)) as Point;
	const wires: Bridge['wires'] = [];
	for (const { number, at, d } of deltas) {
		const r: Point = [d[0] - shift[0], d[1] - shift[1]];
		if (Math.abs(r[0]) < 0.01 && Math.abs(r[1]) < 0.01)
			continue;
		if (Math.abs(r[0]) > 0.01 && Math.abs(r[1]) > 0.01)
			return undefined;
		wires.push([{ number, at }, [at[0] - r[0], at[1] - r[1]]]);
	}
	return { shift, wires };
}

export function bridgeLength(plan: Bridge): number {
	return plan.wires.reduce((s, [{ at }, [x, y]]) => s + Math.abs(at[0] - x) + Math.abs(at[1] - y), 0);
}

async function wiringOf(ref: string): Promise<{ props: Record<string, string>; nets: Record<string, string> }> {
	const text = await netlistText();
	const part = text ? partIn(JSON.parse(text) as NetlistJson, ref) : undefined;
	if (!part)
		throw new Error(`网表里没读到 ${ref}，没有替换`);
	return { props: part.props, nets: Object.fromEntries(Object.entries(part.pinInfoMap ?? {}).map(([k, v]) => [k, v.net])) };
}

export function sameWiring(old: Record<string, string>, now: Record<string, { net: string }> | undefined): boolean {
	if (!now)
		return false;
	const renumbered = new Map<string, string>();
	for (const [pin, net] of Object.entries(old)) {
		const got = now[pin]?.net ?? '';
		if (!net.startsWith('$')) {
			if (got !== net)
				return false;
			continue;
		}
		const seen = renumbered.get(net);
		if (seen === undefined) {
			if (!got || [...renumbered.values()].includes(got) || Object.values(old).includes(got))
				return false;
			renumbered.set(net, got);
		}
		else if (seen !== got) {
			return false;
		}
	}
	return true;
}
