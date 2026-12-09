// 器件库搜索和原位换料
import type { PartCandidate, PartQuery } from '@jlc-magpie/agent';
import type { PartClass } from '@jlc-magpie/model';
import { comparePartCandidates, partLifecycle } from '@jlc-magpie/agent';
import { locate } from './locate';
import { partIn, waitForNetlist } from './netlist';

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

export async function deviceByLcsc(lcsc: string): Promise<ILIB_DeviceSearchItem | undefined> {
	const system = await eda.lib_LibrariesList.getSystemLibraryUuid();
	const found = (await eda.lib_Device.search(lcsc)).filter(d => d.otherProperty?.['Supplier Part'] === lcsc);
	const fallback = await eda.lib_Device.getByLcscIds(lcsc, undefined, false);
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
	let created: ISCH_PrimitiveComponent | undefined;
	for (const turn of [0, 180]) {
		const placed = await eda.sch_PrimitiveComponent.create(
			device,
			old.getState_X(),
			old.getState_Y(),
			undefined,
			(old.getState_Rotation() + turn) % 360,
			old.getState_Mirror(),
			old.getState_AddIntoBom(),
			old.getState_AddIntoPcb(),
		);
		if (!placed)
			throw new Error(`放置 ${lcsc} 失败`);
		if (samePins(before, await pinPositions(placed.getState_PrimitiveId()))) {
			created = placed;
			break;
		}
		await eda.sch_PrimitiveComponent.delete(placed);
	}
	if (!created)
		throw new Error(`${lcsc} 的符号引脚位置和 ${ref} 对不上，为免断线没有替换，请手动换`);

	const uniqueId = old.getState_UniqueId();
	await eda.sch_PrimitiveComponent.delete(old);
	await eda.sch_PrimitiveComponent.modify(created, { designator: ref, ...uniqueId && { uniqueId } });
	await waitForNetlist(n => partIn(n, ref)?.props['Supplier Part'] === lcsc);
}

async function pinPositions(primitiveId: string): Promise<Map<string, [number, number]>> {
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
