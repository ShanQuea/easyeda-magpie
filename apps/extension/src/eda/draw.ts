import type { BlockDraft } from '@jlc-magpie/agent';
import type { PlannedPart, PlanPart, Pose } from './block-plan';
import type { NetlistJson } from './netlist';
import { symbolPins } from '@jlc-magpie/source';
import { SCHEMATIC_GRID as GRID, groundStub, labelOrientation, snapSchematic } from './block-layout';
import { conflicts, nextSlot, planBlock, POWER_NET, turned } from './block-plan';
import { locate, openPageOf } from './locate';
import { log } from './log';
import { netlistText, openSchematic, partIn, waitForNetlist } from './netlist';
import { deviceByLcsc } from './parts';
import { resizeSheet, sheetBox } from './sheet';
import { insideFrame, overlaps, SHEET_SIZES, sizeOf, usable } from './sheet-fit';

type Point = [number, number];
type Rect = [number, number, number, number];
type FlagKind = 'Power' | 'Ground' | 'AnalogGround' | 'ProtectGround';

/** 引出线长度，和原图里常见的短线差不多 */
const STUB = 20;
/** 图里没有文字可参照时块名的字号 */
const TITLE_SIZE = 25;
const GROUND_NET = /^(?:[ADP]?GND\w*|VSS\w*|0V|\w+_GND(?:_\w+)?)$/i;

export async function renameNet(from: string, to: string): Promise<void> {
	await openSchematic();
	const active = (await eda.dmt_Schematic.getCurrentSchematicPageInfo())?.uuid;
	const pages = await eda.dmt_Schematic.getCurrentSchematicAllSchematicPagesInfo();
	const before = await readPinNets();
	const openPage = async (uuid: string) => {
		if ((await eda.dmt_Schematic.getCurrentSchematicPageInfo())?.uuid === uuid)
			return;
		await eda.dmt_EditorControl.openDocument(uuid);
		if ((await eda.dmt_Schematic.getCurrentSchematicPageInfo())?.uuid !== uuid)
			throw new Error(`无法打开原理图页 ${uuid}`);
	};
	const edits: Array<(undo: Undo) => Promise<void>> = [];
	try {
		for (const page of pages) {
			await openPage(page.uuid);
			const ports = await eda.sch_PrimitiveComponent.getAll('netport' as ESCH_PrimitiveComponentType, false);
			if (ports.some(p => p.getState_Net() === from))
				throw new Error(`${page.name} 的 ${from} 使用了网络端口，请在编辑器统一修改端口`);
			const wires = (await eda.sch_PrimitiveWire.getAll()).filter(w => w.getState_Net() === from);
			const labels = (await netLabels()).filter(a => a.getState_Value() === from);
			const flags = (await netFlags()).filter(f => f.getState_Net() === from);
			if (!wires.length && !labels.length && !flags.length)
				continue;
			edits.push(async (undo) => {
				await openPage(page.uuid);
				const revert = (fn: () => Promise<unknown>) => undo.push(async () => {
					await openPage(page.uuid);
					return fn();
				});
				for (const label of labels) {
					const id = label.getState_PrimitiveId();
					if (!await eda.sch_PrimitiveAttribute.modify(id, { value: to }))
						throw new Error(`没能更新 ${page.name} 的网络标签 ${from}`);
					revert(() => eda.sch_PrimitiveAttribute.modify(id, { value: from }));
				}
				for (const wire of wires) {
					const id = wire.getState_PrimitiveId();
					if (!await eda.sch_PrimitiveWire.modify(id, { net: to }))
						throw new Error(`没能更新 ${page.name} 的导线 ${id}`);
					revert(() => eda.sch_PrimitiveWire.modify(id, { net: from }));
				}
				for (const flag of flags) {
					const args = [flag.getState_X(), flag.getState_Y(), flag.getState_Rotation(), flag.getState_Mirror()] as const;
					const kind = flagKind(flag);
					const create = (net: string) => eda.sch_PrimitiveComponent.createNetFlag(kind, net, ...args);
					if (!await eda.sch_PrimitiveComponent.delete(flag))
						throw new Error(`没能移除 ${page.name} 的网络标识 ${from}`);
					revert(() => create(from));
					const replacement = await create(to);
					if (!replacement)
						throw new Error(`没能放置 ${page.name} 的网络标识 ${to}`);
					revert(() => eda.sch_PrimitiveComponent.delete(replacement));
				}
			});
		}
		if (!edits.length)
			throw new Error(`没找到 ${from} 的网络标签、标识或导线`);
		await schematicEdit(async (undo) => {
			for (const edit of edits)
				await edit(undo);
			await verify(n => before.every(p => pinNet(n, p) === (p.net === from ? to : p.net)), `${from} 改名为 ${to}`);
		});
	}
	finally {
		if (active)
			await openPage(active).catch(() => {});
	}
}

export async function connectPin(ref: string, pinNumber: string, net: string): Promise<void> {
	const pin = await findPin(ref, pinNumber);
	const before = await readPinNets();
	const target = before.find(p => p.ref === ref && p.number === pinNumber);
	if (target?.net === net)
		return;
	if (target?.net && !target.net.startsWith('$'))
		throw new Error(`${ref}.${pinNumber} 已接到 ${target.net}，请先用 disconnect_pin 断开该引脚`);
	if (target?.net && before.some(p => p !== target && p.net === target.net))
		throw new Error(`${ref}.${pinNumber} 所在的 ${target.net} 还连着其他引脚，请先分离该引脚的支路`);
	await schematicEdit(async (undo) => {
		if (pin.getState_NoConnected()) {
			undo.push(async () => {
				await setNoConnect(pin, true);
				return true;
			});
			await setNoConnect(pin, false);
		}
		await attach(pin, net, STUB, undo);
		await verify(n => partIn(n, ref)?.pinInfoMap?.[pinNumber]?.net === net
			&& before.every(p => p === target || pinNet(n, p) === p.net), `${ref}.${pinNumber} 接到 ${net}`);
	});
}

async function setNoConnect(pin: ISCH_PrimitiveComponentPin, noConnected: boolean): Promise<void> {
	const changed = await eda.sch_PrimitivePin.modify(pin, { noConnected });
	if (!changed || !!changed.getState_NoConnected() !== noConnected)
		throw new Error(`没能${noConnected ? '恢复' : '移除'} ${pin.getState_PinNumber()} 号脚的非连接标识`);
}

interface PinNet { ref: string; number: string; net: string }
type Undo = Array<() => Promise<unknown>>;

async function readPinNets(): Promise<PinNet[]> {
	const text = await netlistText();
	if (!text)
		throw new Error('读不到当前原理图网表，无法核对接线');
	const n = JSON.parse(text) as NetlistJson;
	return Object.values(n.components ?? {}).flatMap((c) => {
		const ref = c.props.Designator;
		return ref ? Object.entries(c.pinInfoMap ?? {}).map(([number, pin]) => ({ ref, number, net: pin.net || '' })) : [];
	});
}

function pinNet(n: NetlistJson, pin: PinNet): string {
	return partIn(n, pin.ref)?.pinInfoMap?.[pin.number]?.net || '';
}

async function schematicEdit(run: (undo: Undo) => Promise<void>): Promise<void> {
	const undo: Undo = [];
	try {
		await run(undo);
	}
	catch (error) {
		let failed = false;
		for (const revert of undo.reverse()) {
			try {
				failed = !await revert() || failed;
			}
			catch {
				failed = true;
			}
		}
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(`${reason}${failed ? '（自动恢复不完整，请检查原理图）' : ''}`);
	}
}

export async function placePart(lcsc: string, near: string, nets: Record<string, string>): Promise<string> {
	const before = await pageIds();
	try {
		return await placePartOnce(lcsc, near, nets);
	}
	catch (error) {
		const removed = await rollback(before).catch(() => -1);
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(removed > 0 ? `${message}（放了一半的已撤掉）` : message);
	}
}

async function placePartOnce(lcsc: string, near: string, nets: Record<string, string>): Promise<string> {
	const anchor = (await partsByRef(near))[0];
	if (!anchor)
		throw new Error(await missing(near));
	const device = await deviceByLcsc(lcsc);
	if (!device)
		throw new Error(`器件库里没有带封装的 ${lcsc}`);

	await locate({ refs: [near], nets: [] });
	const ax = snapSchematic(anchor.getState_X());
	const ay = snapSchematic(anchor.getState_Y());
	log(`placePart: create ${lcsc} at ${ax},${ay}`);
	const created = await withTimeout(
		eda.sch_PrimitiveComponent.create(device, ax, ay, undefined, 0, false, true, true),
		20_000,
		`嘉立创放置 ${lcsc} 超时，请看看画布上 ${near} 附近有没有多出一个位号为 ? 的器件`,
	);
	if (!created)
		throw new Error(`放置 ${lcsc} 失败`);
	const id = created.getState_PrimitiveId();
	const pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id) ?? [];
	log(`placePart: created ${id}, ${pins.length} pins`);
	const shape = bounds(pins.flatMap(p => [[p.getState_X() - ax, p.getState_Y() - ay] as Point, outward(p, STUB * 2, -ax, -ay)]), GRID * 2);

	const taken = await obstacles(id);
	const spot = findSpace(shape, [ax, ay], taken);
	log(`placePart: ${taken.length} obstacles, spot ${spot?.join(',') ?? 'none'}`);
	if (!spot) {
		await eda.sch_PrimitiveComponent.delete(created);
		throw new Error(`${near} 附近没找到空地，请手动放`);
	}
	const ref = await nextDesignator(created.getState_Designator());
	await eda.sch_PrimitiveComponent.modify(id, { x: spot[0], y: spot[1], designator: ref });

	const moved = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id) ?? [];
	checkGrid(moved, nets, lcsc);
	for (const [number, net] of Object.entries(nets)) {
		const pin = moved.find(p => p.getState_PinNumber() === number);
		if (!pin)
			throw new Error(`${lcsc} 没有 ${number} 号脚`);
		await attach(pin, net);
		log(`placePart: pin ${number} → ${net}`);
	}
	await verify(n => placedPartMatches(n, ref, lcsc, nets), `${ref} 料号与接线`);
	return ref;
}

/** 器件库里的符号引脚，不用放到画布上 */
export async function partPins(lcsc: string): Promise<Array<{ number: string; name: string }>> {
	const device = await deviceByLcsc(lcsc);
	if (!device)
		throw new Error(`器件库里没有带封装的 ${lcsc}`);
	const symbol = await symbolOf(device);
	// 库 UUID 对不上时不带库再读一次
	const source = symbol && (await eda.lib_Symbol.getDocumentSource(symbol.uuid, symbol.library).catch(() => undefined)
		?? await eda.lib_Symbol.getDocumentSource(symbol.uuid).catch(() => undefined));
	const pins = source ? symbolPins(source) : [];
	if (pins.length)
		return pins;
	log(`partPins: ${lcsc} symbol ${symbol ? 'unreadable' : 'missing'}, probing on canvas`);
	return probePins(device, lcsc);
}

async function probePins(device: ILIB_DeviceSearchItem, lcsc: string): Promise<Array<{ number: string; name: string }>> {
	const page = await eda.dmt_Schematic.getCurrentSchematicPageInfo().catch(() => undefined);
	if (!page)
		throw new Error(`读不到 ${lcsc} 的符号，请先打开一页原理图再试（要临时放一颗读引脚）`);
	const anchor = (await eda.sch_PrimitiveComponent.getAll('part' as ESCH_PrimitiveComponentType, false))[0];
	if (anchor)
		await locate({ refs: [anchor.getState_Designator() ?? ''], nets: [] }).catch(() => false);
	const created = await withTimeout(
		eda.sch_PrimitiveComponent.create(device, anchor?.getState_X() ?? 0, anchor?.getState_Y() ?? 0, undefined, 0, false, false, false),
		20_000,
		`嘉立创加载 ${lcsc} 的库符号卡住了：这颗料的符号在当前客户端读不出来，放到图上也放不了，重试没用。换一个同规格的料号（search_parts），别让用户去删东西`,
	);
	if (!created)
		throw new Error(`读不到 ${lcsc} 的符号，放到画布上也失败了`);
	try {
		const pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(created.getState_PrimitiveId()) ?? [];
		if (!pins.length)
			throw new Error(`${lcsc} 的符号里没读到引脚`);
		return pins.map(p => ({ number: p.getState_PinNumber(), name: p.getState_PinName() || p.getState_PinNumber() }));
	}
	finally {
		await eda.sch_PrimitiveComponent.delete(created).catch(() => false);
	}
}

async function symbolOf(device: ILIB_DeviceSearchItem): Promise<{ uuid: string; library?: string } | undefined> {
	const d = device as Partial<ILIB_DeviceSearchItem>;
	if (d.symbol?.uuid)
		return { uuid: d.symbol.uuid, library: d.symbol.libraryUuid };
	if (d.symbolUuid)
		return { uuid: d.symbolUuid, library: device.libraryUuid };
	const full = await eda.lib_Device.get(device.uuid, device.libraryUuid).catch(() => undefined);
	const a = full?.association as Partial<ILIB_DeviceAssociationItem> | undefined;
	if (a?.symbol?.uuid)
		return { uuid: a.symbol.uuid, library: a.symbol.libraryUuid };
	if (a?.symbolUuid)
		return { uuid: a.symbolUuid, library: device.libraryUuid };
	return undefined;
}

export async function drawBlock(block: BlockDraft): Promise<{ refs: string[]; outside?: boolean; page?: string; sheet?: string }> {
	const before = await pageIds();
	try {
		return await drawBlockOnce(block);
	}
	catch (error) {
		const removed = await rollback(before).catch((e: unknown) => {
			log(`drawBlock rollback: ${e instanceof Error ? e.message : String(e)}`);
			return -1;
		});
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(removed < 0 ? `${message}（这次放的东西没能撤掉，请看看画布上有没有多出来的器件）` : `${message}（这次放的 ${removed} 个图元已撤掉，原理图回到画之前）`);
	}
}

type PageIds = Record<'parts' | 'wires' | 'polygons' | 'texts', Set<string>>;

/** 当前页上各类图元的编号 */
export async function pageIds(): Promise<PageIds> {
	return {
		parts: new Set(await eda.sch_PrimitiveComponent.getAllPrimitiveId(undefined, false).catch(() => [])),
		wires: new Set(await eda.sch_PrimitiveWire.getAllPrimitiveId().catch(() => [])),
		polygons: new Set(await eda.sch_PrimitivePolygon.getAllPrimitiveId().catch(() => [])),
		texts: new Set(await eda.sch_PrimitiveText.getAllPrimitiveId().catch(() => [])),
	};
}

export async function rollback(before: PageIds): Promise<number> {
	const now = await pageIds();
	const fresh = (k: keyof PageIds) => [...now[k]].filter(id => !before[k].has(id));
	const [parts, wires, polygons, texts] = [fresh('parts'), fresh('wires'), fresh('polygons'), fresh('texts')];
	if (wires.length)
		await eda.sch_PrimitiveWire.delete(wires);
	if (parts.length)
		await eda.sch_PrimitiveComponent.delete(parts);
	if (polygons.length)
		await eda.sch_PrimitivePolygon.delete(polygons);
	if (texts.length)
		await eda.sch_PrimitiveText.delete(texts);
	log(`drawBlock rollback: ${parts.length} parts, ${wires.length} wires, ${polygons.length + texts.length} frame/text`);
	return parts.length + wires.length + polygons.length + texts.length;
}

async function drawBlockOnce(block: BlockDraft): Promise<{ refs: string[]; outside?: boolean; page?: string; sheet?: string }> {
	const pad = STUB * 2;
	const fontSize = await titleSize() ?? TITLE_SIZE;
	const head = fontSize * 2 + pad;
	const kinds = await readFlagKinds();
	const railOf = (net: string): FlagKind | undefined => powerKind(net, kinds) ?? (POWER_NET.test(net) ? 'Power' : undefined);
	const blockNets = new Set(block.parts.flatMap(p => Object.values(p.nets)));
	const existing = (await readPinNets().catch(() => [])).map(p => p.net).filter(net => blockNets.has(net));
	const interfaces = [...new Set([...existing, ...block.interfaces ?? []])];

	const prepare = async () => {
		const taken = await obstacles('');
		const parked = taken.length ? bounds(taken.flatMap(r => [[r[0], r[1]], [r[2], r[3]]] as Point[])) : [0, 0, 0, 0] as Rect;
		const measured: Measured[] = [];
		let mx = parked[2] + pad * 4;
		for (const part of block.parts) {
			const m = await measure(part, mx, parked[3]);
			measured.push(m);
			mx += m.span + pad;
		}
		const plan = planBlock({ parts: measured.map(m => m.plan), layout: block.layout, connections: block.connections, interfaces, railOf });
		const problems = conflicts(plan, block.parts.map(p => p.nets));
		if (problems.length)
			throw new Error(`「${block.title}」排出来的连线会让不同网络碰在一起：${problems.slice(0, 3).join('；')}`);
		for (const warning of plan.warnings)
			log(`drawBlock: ${warning}`);
		const size: Point = [plan.bounds[2] - plan.bounds[0] + pad * 2, plan.bounds[3] - plan.bounds[1] + pad + head];
		return { taken, parked, measured, plan, size };
	};

	let { taken, parked, measured, plan, size } = await prepare();
	let spot = await blockSpot(size, taken);
	let page: string | undefined;
	if (!spot) {
		await eda.sch_PrimitiveComponent.delete(measured.map(m => m.id));
		page = await newPage(block.title);
		({ taken, parked, measured, plan, size } = await prepare());
		if (page)
			spot = await blockSpot(size, taken);
	}
	let grown: string | undefined;
	if (!spot) {
		const box = await sheetBox();
		const from = box ? SHEET_SIZES.indexOf((sizeOf(box) ?? 'A4') as typeof SHEET_SIZES[number]) : -1;
		for (const next of from < 0 ? [] : SHEET_SIZES.slice(from + 1)) {
			if (!await resizeSheet(next))
				break;
			grown = next;
			spot = await blockSpot(size, taken);
			if (spot)
				break;
		}
	}
	const sheetTop = spot ? undefined : await sheetCorner();
	const origin = spot ?? sheetTop ?? [parked[2] + pad * 4, parked[3]];

	const dx = snapSchematic(origin[0] + pad - plan.bounds[0]);
	const dy = snapSchematic(origin[1] - head - plan.bounds[3]);
	const moved = (p: Point): Point => [p[0] + dx, p[1] + dy];
	const refs: string[] = [];
	for (const [i, m] of measured.entries())
		refs[i] = await commit(m, plan.parts[i]!, dx, dy);
	const labelled = typeof eda.sch_PrimitiveAttribute?.createNetLabel === 'function';
	const named = new Map<string, string>();
	for (const wire of plan.wires) {
		const tagged = labelled && plan.labels.find(l => l.net === wire.net && wire.lines.some(line => line.some(p => p[0] === l.at[0] && p[1] === l.at[1])));
		const created = await eda.sch_PrimitiveWire.create(wire.lines.map(([a, b]) => [...moved(a), ...moved(b)]), tagged ? undefined : wire.net);
		if (!created)
			throw new Error(`没能画出「${block.title}」里 ${wire.net} 的连线`);
		if (tagged)
			named.set(tagged.at.join(','), created.getState_PrimitiveId());
	}
	for (const flag of plan.flags) {
		if (!await eda.sch_PrimitiveComponent.createNetFlag(flag.kind, flag.net, ...moved(flag.at), flag.rotation))
			throw new Error(`没能放 ${flag.net} 标识`);
	}
	for (const label of labelled ? plan.labels : []) {
		if (await netLabelAt(moved(label.at), label.net, label.direction))
			continue;
		// 标签没放上就退回带名字的线
		const wire = named.get(label.at.join(','));
		log(`drawBlock: ${label.net} 的网络标签没放上，改用导线上的网络名`);
		if (wire && !await eda.sch_PrimitiveWire.modify(wire, { net: label.net }))
			throw new Error(`没能给 ${label.net} 标网络名`);
	}
	const frame: Rect = [origin[0], origin[1] - size[1], origin[0] + size[0], origin[1]];
	await eda.sch_PrimitivePolygon.create([frame[0], frame[3], frame[2], frame[3], frame[2], frame[1], frame[0], frame[1], frame[0], frame[3]]);
	await eda.sch_PrimitiveText.create(frame[0] + pad, frame[3] - pad, block.title, 0, null, null, fontSize, true);
	await verify(n => block.parts.every((part, i) => placedPartMatches(n, refs[i]!, part.lcsc, part.nets)), `「${block.title}」料号与接线`);
	// 画完再量一次：框里没装下就如实说
	const box = await sheetBox();
	const outside = box && !insideFrame([frame], box);
	return { refs, ...outside && { outside: true }, ...page && { page: block.title }, ...grown && { sheet: grown } };
}

export async function newPage(title: string): Promise<string | undefined> {
	const schematic = await eda.dmt_Schematic.getCurrentSchematicInfo();
	const id = schematic && await eda.dmt_Schematic.createSchematicPage(schematic.uuid);
	if (!id)
		return undefined;

	try {
		let pageReady = false;
		for (let attempt = 0; attempt < 20; attempt++) {
			if (await eda.dmt_Schematic.getSchematicPageInfo(id)) {
				pageReady = true;
				break;
			}
			await delay(250);
		}
		if (!pageReady)
			throw new Error(`新图页 ${id} 创建后没有出现在原理图中`);

		let renamed = false;
		for (let attempt = 0; attempt < 3; attempt++) {
			renamed = await eda.dmt_Schematic.modifySchematicPageName(id, title).catch(() => false);
			if (renamed) {
				for (let check = 0; check < 20; check++) {
					const page = await eda.dmt_Schematic.getSchematicPageInfo(id);
					if (page?.name.toLocaleLowerCase() === title.toLocaleLowerCase())
						break;
					await delay(250);
				}
				const page = await eda.dmt_Schematic.getSchematicPageInfo(id);
				if (page?.name.toLocaleLowerCase() === title.toLocaleLowerCase())
					break;
				renamed = false;
			}
			if (attempt < 2)
				await delay(400);
		}
		if (!renamed)
			throw new Error(`新图页改名后回读仍不是「${title}」`);

		await eda.dmt_EditorControl.openDocument(id);
		for (let attempt = 0; attempt < 20; attempt++) {
			if ((await eda.dmt_Schematic.getCurrentSchematicPageInfo())?.uuid === id) {
				log(`drawBlock: new page ${title}`);
				return id;
			}
			await delay(250);
		}
		throw new Error(`新图页「${title}」已命名，但没有成功打开`);
	}
	catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const deleted = await eda.dmt_Schematic.deleteSchematicPage(id).catch(() => false);
		log(`new page ${title}: ${message}${deleted ? '; removed the unnamed page' : '; could not remove the new page'}`);
		throw new Error(`新建原理图页「${title}」失败：${message}${deleted ? '；未命名空页已清理' : '；请检查并删除刚创建的空页'}`);
	}
}

function delay(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

interface Measured {
	part: BlockDraft['parts'][number];
	id: string;
	placeholder?: string;
	plan: PlanPart;
	span: number;
}

async function measure(part: BlockDraft['parts'][number], x: number, y: number): Promise<Measured> {
	x = snapSchematic(x);
	y = snapSchematic(y);
	const device = await deviceByLcsc(part.lcsc);
	if (!device)
		throw new Error(`器件库里没有带封装的 ${part.lcsc}`);
	const created = await withTimeout(
		eda.sch_PrimitiveComponent.create(device, x, y, undefined, 0, false, true, true),
		20_000,
		`嘉立创放置 ${part.lcsc} 超时，请看看画布上有没有多出一个位号为 ? 的器件`,
	);
	if (!created)
		throw new Error(`放置 ${part.lcsc} 失败`);
	const id = created.getState_PrimitiveId();
	const pinsOf = async () => (await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id) ?? []);
	const pins = await pinsOf();
	for (const number of [...Object.keys(part.nets), ...part.noConnect ?? []]) {
		if (!pins.some(p => p.getState_PinNumber() === number))
			throw new Error(`${part.lcsc} 没有 ${number} 号脚`);
	}
	const pose = async (): Promise<Pose> => {
		const now = (await pinsOf()).map(p => ({ number: p.getState_PinNumber(), x: snapSchematic(p.getState_X() - x), y: snapSchematic(p.getState_Y() - y), rotation: p.getState_Rotation() }));
		const box = await eda.sch_Primitive.getPrimitivesBBox([id]).catch(() => undefined);
		const points: Point[] = now.map(p => [p.x, p.y]);
		if (box)
			points.push([box.minX - x, box.minY - y], [box.maxX - x, box.maxY - y]);
		return { pins: now, body: bounds(points) };
	};
	const poses: PlanPart['poses'] = {};
	if (part.rotation !== undefined) {
		if (part.rotation)
			await eda.sch_PrimitiveComponent.modify(id, { rotation: part.rotation });
		poses[part.rotation] = await pose();
	}
	else if (pins.length === 2 && part.placement !== 'row') {
		const flat = await pose();
		await eda.sch_PrimitiveComponent.modify(id, { rotation: 90 });
		const upright = await pose();
		Object.assign(poses, { 0: flat, 90: upright, 180: turned(flat), 270: turned(upright) });
	}
	else {
		poses[0] = await pose();
	}
	const placeholder = created.getState_Designator();
	const prefix = (placeholder ?? '').replace(/[^A-Z]/gi, '');
	const span = Math.max(...Object.values(poses).map(p => Math.max(p.body[2] - p.body[0], p.body[3] - p.body[1])));
	return {
		part,
		id,
		placeholder,
		plan: { nets: part.nets, poses, connector: /^(?:J|CN|CON|USB|P)$/i.test(prefix), row: part.placement === 'row' },
		span,
	};
}

async function commit(m: Measured, placed: PlannedPart, dx: number, dy: number): Promise<string> {
	const x = placed.x + dx;
	const y = placed.y + dy;
	const ref = await nextDesignator(m.placeholder);
	await eda.sch_PrimitiveComponent.modify(m.id, { x, y, rotation: placed.rotation, designator: ref });
	const pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(m.id) ?? [];
	checkGrid(pins, m.part.nets, m.part.lcsc);
	for (const want of placed.pins) {
		const pin = pins.find(p => p.getState_PinNumber() === want.number);
		if (!pin || Math.abs(pin.getState_X() - want.x - dx) > 0.01 || Math.abs(pin.getState_Y() - want.y - dy) > 0.01)
			throw new Error(`${m.part.lcsc} 转到 ${placed.rotation}° 后 ${want.number} 号脚不在预计的位置`);
	}
	const knownPins = new Map(pins.map(pin => [pin.getState_PinNumber(), pin]));
	for (const number of m.part.noConnect ?? []) {
		if (Object.hasOwn(m.part.nets, number))
			throw new Error(`${m.part.lcsc} 的 ${number} 号脚同时指定了网络和非连接`);
		const marked = await eda.sch_PrimitivePin.modify(knownPins.get(number)!, { noConnected: true });
		if (!marked?.getState_NoConnected())
			throw new Error(`没能标记 ${ref}.${number} 为非连接`);
	}
	log(`drawBlock: ${ref} (${m.part.lcsc}) at ${x},${y} ${placed.rotation}°`);
	return ref;
}

async function blockSpot(size: Point, taken: Rect[]): Promise<Point | undefined> {
	const box = await sheetBox();
	if (!box)
		return undefined;
	const { area, titleBlock } = usable(box);
	const frames = (await drawings(0, false)).filter(r => r[0] >= area[0] && r[2] <= area[2] && r[1] >= area[1] && r[3] <= area[3]);
	return nextSlot(size, frames, area, [...taken, ...await drawings(), titleBlock]) ?? freeSpot(size, taken);
}

/** 图纸框内左上角（留出边距） */
async function sheetCorner(): Promise<Point | undefined> {
	const box = await sheetBox();
	return box ? [usable(box).area[0], usable(box).area[3]] : undefined;
}

async function freeSpot(size: Point, taken: Rect[]): Promise<Point | undefined> {
	const box = await sheetBox();
	if (!box)
		return undefined;
	const { area, titleBlock } = usable(box);
	const blocked = [...taken, ...await drawings(), titleBlock];
	const step = GRID * 4;
	for (let top = area[3]; top - size[1] >= area[1]; top -= step) {
		for (let left = area[0]; left + size[0] <= area[2]; left += step) {
			const rect: Rect = [left, top - size[1], left + size[0], top];
			if (!blocked.some(b => overlaps(rect, b)))
				return [left, top];
		}
	}
	return undefined;
}

export async function drawings(padding = GRID, texts = true): Promise<Rect[]> {
	const ids = [
		...await eda.sch_PrimitivePolygon.getAllPrimitiveId().catch(() => []),
		...await eda.sch_PrimitiveRectangle.getAllPrimitiveId().catch(() => []),
		...texts ? await eda.sch_PrimitiveText.getAllPrimitiveId().catch(() => []) : [],
	];
	const rects: Rect[] = [];
	for (const id of ids) {
		const box = await eda.sch_Primitive.getPrimitivesBBox([id]).catch(() => undefined);
		if (box)
			rects.push([box.minX - padding, box.minY - padding, box.maxX + padding, box.maxY + padding]);
	}
	return rects;
}

async function netLabelAt(end: Point, net: string, rotation: number): Promise<boolean> {
	let attr: ISCH_PrimitiveAttribute | undefined;
	try {
		attr = await eda.sch_PrimitiveAttribute.createNetLabel(end[0], end[1], net);
	}
	catch (error) {
		log(`createNetLabel: ${error instanceof Error ? error.message : String(error)}`);
		return false;
	}
	if (!attr)
		return false;

	const orientation = labelOrientation(rotation);
	try {
		const modified = await eda.sch_PrimitiveAttribute.modify(attr.getState_PrimitiveId(), {
			rotation: orientation.rotation,
			alignMode: orientation.alignMode as ESCH_PrimitiveTextAlignMode,
		});
		const refreshed = modified
			? await eda.sch_PrimitiveAttribute.get(attr.getState_PrimitiveId())
			: undefined;
		if (!refreshed
			|| refreshed.getState_Rotation() !== orientation.rotation
			|| refreshed.getState_AlignMode() !== orientation.alignMode) {
			throw new Error(`网标 ${net} 的方向或对齐设置未生效`);
		}
		return true;
	}
	catch (error) {
		throw new Error(`无法沿引线方向放置网标 ${net}：${error instanceof Error ? error.message : String(error)}`);
	}
}

async function titleSize(): Promise<number | undefined> {
	const count = new Map<number, number>();
	for (const t of await eda.sch_PrimitiveText.getAll().catch(() => [])) {
		const size = t.getState_FontSize();
		if (size)
			count.set(size, (count.get(size) ?? 0) + 1);
	}
	return [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
}

// ---- 内部 ----

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(message)), ms);
		promise.then(resolve, reject).finally(() => clearTimeout(timer));
	});
}

export async function verify(ready: (netlist: NetlistJson) => boolean, what: string): Promise<void> {
	if (!await waitForNetlist(ready))
		throw new Error(`${what} 没有生效，请在画布上检查（可以 Ctrl+Z 撤销）`);
}

export async function netFlags() {
	return eda.sch_PrimitiveComponent.getAll('netflag' as ESCH_PrimitiveComponentType, false);
}

export async function netLabels() {
	return (await eda.sch_PrimitiveAttribute.getAll()).filter(a => /^(?:net|net[ _-]?(?:label|name))$/i.test(a.getState_Key()));
}

function flagKind(flag: ISCH_PrimitiveComponent): FlagKind {
	const name = flag.getState_Component()?.name ?? '';
	if (/analog/i.test(name))
		return 'AnalogGround';
	if (/protect/i.test(name))
		return 'ProtectGround';
	return /ground|gnd/i.test(name) ? 'Ground' : 'Power';
}

export async function partsByRef(ref: string) {
	const here = async () => (await eda.sch_PrimitiveComponent.getAll('part' as ESCH_PrimitiveComponentType, false))
		.filter(c => c.getState_Designator() === ref);
	const parts = await here();
	return parts.length || !await openPageOf(ref) ? parts : here();
}

export async function missing(ref: string): Promise<string> {
	const refs = [...new Set((await eda.sch_PrimitiveComponent.getAll('part' as ESCH_PrimitiveComponentType, false))
		.map(c => c.getState_Designator())
		.filter(Boolean))].sort();
	return `原理图哪一页都没有 ${ref}（当前页有：${refs.join(', ') || '没有器件'}），先用 get_component 或 review_design 核对位号`;
}

export async function findPin(ref: string, number: string): Promise<ISCH_PrimitiveComponentPin> {
	const parts = await partsByRef(ref);
	if (!parts.length)
		throw new Error(await missing(ref));
	for (const part of parts) {
		const pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(part.getState_PrimitiveId()) ?? [];
		const pin = pins.find(p => p.getState_PinNumber() === number);
		if (pin)
			return pin;
	}
	throw new Error(`${ref} 没有 ${number} 号脚`);
}

async function attach(pin: ISCH_PrimitiveComponentPin, net: string, length = STUB, undo?: Undo): Promise<void> {
	const at: Point = [pin.getState_X(), pin.getState_Y()];
	const existing = (await eda.sch_PrimitiveWire.getAll()).filter(w => touches(w, at));
	if (existing.length) {
		for (const wire of existing) {
			const id = wire.getState_PrimitiveId();
			const previous = wire.getState_Net();
			if (!await eda.sch_PrimitiveWire.modify(id, { net }))
				throw new Error(`没能修改导线 ${id}`);
			undo?.push(() => eda.sch_PrimitiveWire.modify(id, { net: previous }));
		}
		return;
	}
	const kind = powerKind(net, await readFlagKinds());
	const ground = kind !== undefined && kind !== 'Power';
	const path = ground ? groundStub(at, pin.getState_Rotation(), STUB) : [at, outward(pin, kind ? STUB : length)];
	const end = path.at(-1)!;
	const wire = await eda.sch_PrimitiveWire.create(path.flat(), kind ? undefined : net);
	if (!wire)
		throw new Error(`没能在 ${pin.getState_PinNumber()} 号脚上画线`);
	undo?.push(() => eda.sch_PrimitiveWire.delete(wire.getState_PrimitiveId()));
	if (kind) {
		const rotation = ground ? 0 : (pin.getState_Rotation() + 270) % 360;
		const flag = await eda.sch_PrimitiveComponent.createNetFlag(kind, net, ...end, rotation);
		if (!flag)
			throw new Error(`没能放 ${net} 标识`);
		undo?.push(() => eda.sch_PrimitiveComponent.delete(flag.getState_PrimitiveId()));
	}
}

async function readFlagKinds(): Promise<Map<string | undefined, FlagKind>> {
	return new Map((await netFlags()).map(flag => [flag.getState_Net(), flagKind(flag)]));
}

function powerKind(net: string, kinds: ReadonlyMap<string | undefined, FlagKind>): FlagKind | undefined {
	const kind = kinds.get(net);
	return kind !== 'Power' && kind ? kind : GROUND_NET.test(net) ? 'Ground' : kind;
}

function outward(pin: ISCH_PrimitiveComponentPin, length: number, dx = 0, dy = 0): Point {
	const r = pin.getState_Rotation() * Math.PI / 180;
	return [
		pin.getState_X() + dx + Math.round(Math.cos(r)) * length,
		pin.getState_Y() + dy + Math.round(Math.sin(r)) * length,
	];
}

export function polylines(wire: ISCH_PrimitiveWire): number[][] {
	const line = wire.getState_Line();
	return Array.isArray(line[0]) ? line as number[][] : [line as number[]];
}

function touches(wire: ISCH_PrimitiveWire, [x, y]: Point): boolean {
	return polylines(wire).some((line) => {
		for (let i = 0; i + 1 < line.length; i += 2) {
			if (line[i] === x && line[i + 1] === y)
				return true;
		}
		return false;
	});
}

function bounds(points: Point[], margin = 0): Rect {
	const xs = points.map(p => p[0]);
	const ys = points.map(p => p[1]);
	return [Math.min(...xs) - margin, Math.min(...ys) - margin, Math.max(...xs) + margin, Math.max(...ys) + margin];
}

export async function obstacles(exclude: string, padding = GRID): Promise<Rect[]> {
	const rects: Rect[] = [];
	const ids = (await eda.sch_PrimitiveComponent.getAll(undefined, false))
		.filter(c => c.getState_PrimitiveId() !== exclude && c.getState_ComponentType() !== 'sheet')
		.map(c => c.getState_PrimitiveId());
	for (const id of ids) {
		const box = await eda.sch_Primitive.getPrimitivesBBox([id]);
		if (box)
			rects.push([box.minX - padding, box.minY - padding, box.maxX + padding, box.maxY + padding]);
	}
	for (const wire of await eda.sch_PrimitiveWire.getAll()) {
		for (const line of polylines(wire)) {
			for (let i = 0; i + 3 < line.length; i += 2)
				rects.push(bounds([[line[i]!, line[i + 1]!], [line[i + 2]!, line[i + 3]!]], padding));
		}
	}
	return rects;
}

function findSpace(shape: Rect, [cx, cy]: Point, taken: Rect[]): Point | undefined {
	const step = GRID * 2;
	for (let ring = 1; ring <= 60; ring++) {
		const d = ring * step;
		for (let i = -ring; i <= ring; i++) {
			for (const [x, y] of [[cx + i * step, cy - d], [cx + i * step, cy + d], [cx - d, cy + i * step], [cx + d, cy + i * step]] as Point[]) {
				const rect: Rect = [shape[0] + x, shape[1] + y, shape[2] + x, shape[3] + y];
				if (!taken.some(t => overlaps(rect, t)))
					return [x, y];
			}
		}
	}
	return undefined;
}

function placedPartMatches(netlist: NetlistJson, ref: string, lcsc: string, nets: Record<string, string>): boolean {
	const part = partIn(netlist, ref);
	return part?.props['Supplier Part'] === lcsc
		&& Object.entries(nets).every(([number, net]) => part.pinInfoMap?.[number]?.net === net);
}

function checkGrid(pins: ISCH_PrimitiveComponentPin[], nets: Record<string, string>, lcsc: string): void {
	const offGrid = pins.filter(pin => Object.hasOwn(nets, pin.getState_PinNumber())
		&& [pin.getState_X(), pin.getState_Y()].some(coord => Math.abs(coord - snapSchematic(coord)) > 1e-6));
	if (offGrid.length)
		throw new Error(`${lcsc} 的符号引脚 ${offGrid.map(pin => pin.getState_PinNumber()).join('、')} 不在原理图格点上，请核对库符号或换标准器件`);
}

async function nextDesignator(placeholder: string | undefined): Promise<string> {
	const prefix = (placeholder ?? 'U').replace(/[^A-Z]/gi, '') || 'U';
	const others = await readPinNets().catch(() => []);
	const used = [...(await eda.sch_PrimitiveComponent.getAll('part' as ESCH_PrimitiveComponentType, true)).map(c => c.getState_Designator()), ...others.map(p => p.ref)]
		.map(ref => ref?.match(new RegExp(`^${prefix}(\\d+)$`))?.[1])
		.filter(Boolean)
		.map(Number);
	return `${prefix}${Math.max(0, ...used) + 1}`;
}
