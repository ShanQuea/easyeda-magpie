import type { BlockDraft } from '@jlc-magpie/agent';
import type { PlannedPart, PlanPart, Pose } from './block-plan';
import type { NetlistJson } from './netlist';
import { symbolPins } from '@jlc-magpie/source';
import { SCHEMATIC_GRID as GRID, groundStub, labelOrientation, snapSchematic } from './block-layout';
import { conflicts, loose, nextSlot, planBlock, POWER_NET, splitCrosses } from './block-plan';
import { forgetPages, locate, openPageOf } from './locate';
import { log } from './log';
import { modifyComponent } from './modify';
import { expectDrawn, netlistText, openSchematic, partIn, refreshEmptyPage, waitForNetlist } from './netlist';
import { deviceByLcsc } from './parts';
import { removeConfirmed } from './remove';
import { resizeSheet, sheetBox, sheetReady } from './sheet';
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
			await verify(n => wiringKept(n, before, undefined, p => p.net === from ? to : p.net), `${from} 改名为 ${to}`);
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
			&& wiringKept(n, before, p => p === target), `${ref}.${pinNumber} 接到 ${net}`);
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

export function wiringKept(n: NetlistJson, before: PinNet[], skip: (pin: PinNet) => boolean = () => false, expect: (pin: PinNet) => string = pin => pin.net): boolean {
	const renumbered = new Map<string, string>();
	const used = new Set<string>();
	for (const pin of before) {
		if (skip(pin))
			continue;
		const want = expect(pin);
		const now = pinNet(n, pin);
		if (!want.startsWith('$')) {
			if (now !== want)
				return false;
			continue;
		}
		const seen = renumbered.get(want);
		if (seen === undefined) {
			if (!now.startsWith('$') || used.has(now))
				return false;
			renumbered.set(want, now);
			used.add(now);
		}
		else if (seen !== now) {
			return false;
		}
	}
	return true;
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
	let ref = await nextDesignator(created.getState_Designator());
	await modifyComponent(id, { x: spot[0], y: spot[1], designator: ref }, `挪动并编号 ${ref}`);

	const moved = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id) ?? [];
	checkGrid(moved, nets, lcsc);
	for (const [number, net] of Object.entries(nets)) {
		const pin = moved.find(p => p.getState_PinNumber() === number);
		if (!pin)
			throw new Error(`${lcsc} 没有 ${number} 号脚`);
		await attach(pin, net);
		log(`placePart: pin ${number} → ${net}`);
	}
	await verify(async (n) => {
		ref = (await designatorsOf([created.getState_PrimitiveId()]))[0] ?? ref;
		return placedPartMatches(n, ref, lcsc, nets);
	}, `${ref} 料号与接线`);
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

const measuredShapes: Shapes = new Map();

export async function drawBlock(block: BlockDraft): Promise<{ refs: string[]; outside?: boolean; page?: string; sheet?: string }> {
	let before = await pageIds();
	try {
		return await drawBlockOnce(block, async () => {
			before = await pageIds();
		});
	}
	catch (error) {
		measuredShapes.clear();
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
	const left = [
		...await removeConfirmed(eda.sch_PrimitiveWire, wires, () => eda.sch_PrimitiveWire.getAllPrimitiveId(), '导线'),
		...await removeConfirmed(eda.sch_PrimitiveComponent, parts, () => eda.sch_PrimitiveComponent.getAllPrimitiveId(undefined, false), '器件'),
		...await removeConfirmed(eda.sch_PrimitivePolygon, polygons, () => eda.sch_PrimitivePolygon.getAllPrimitiveId(), '块框'),
		...await removeConfirmed(eda.sch_PrimitiveText, texts, () => eda.sch_PrimitiveText.getAllPrimitiveId(), '文字'),
	];
	const total = parts.length + wires.length + polygons.length + texts.length;
	log(`drawBlock rollback: ${parts.length} parts, ${wires.length} wires, ${polygons.length + texts.length} frame/text${left.length ? `, ${left.length} left` : ''}`);
	if (left.length)
		throw new Error(`${left.length}/${total} 个图元删不掉`);
	await refreshEmptyPage();
	return total;
}

const shapeKey = (part: BlockDraft['parts'][number]) => [part.lcsc, part.rotation, part.placement].join('|');
const spanOf = (poses: PlanPart['poses']) => Math.max(...Object.values(poses).map(p => Math.max(p.body[2] - p.body[0], p.body[3] - p.body[1])));

async function together<T>(items: T[], limit: number, run: (item: T, i: number) => Promise<void>): Promise<void> {
	let next = 0;
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const i = next++;
			await run(items[i]!, i);
		}
	}));
}

async function drawBlockOnce(block: BlockDraft, entered: () => Promise<void>): Promise<{ refs: string[]; outside?: boolean; page?: string; sheet?: string }> {
	const pad = STUB * 2;
	const fontSize = await titleSize() ?? TITLE_SIZE;
	const head = fontSize * 2 + pad;
	const kinds = await readFlagKinds();
	const railOf = (net: string): FlagKind | undefined => powerKind(net, kinds) ?? (POWER_NET.test(net) ? 'Power' : undefined);
	const blockNets = new Set(block.parts.flatMap(p => Object.values(p.nets)));
	const wired = await readPinNets().catch(() => undefined);
	const existing = (wired ?? []).map(p => p.net).filter(net => blockNets.has(net));
	const usedRefs = wired?.map(p => p.ref);
	const interfaces = [...new Set([...existing, ...block.interfaces ?? []])];

	const shapes = measuredShapes;
	const prepare = async () => {
		const taken = await obstacles('');
		const parked = taken.length ? bounds(taken.flatMap(r => [[r[0], r[1]], [r[2], r[3]]] as Point[])) : [0, 0, 0, 0] as Rect;
		const measured: Measured[] = [];
		let mx = parked[2] + pad * 4;
		await Promise.all([...new Set(block.parts.map(p => p.lcsc))].map(deviceByLcsc));
		for (const [i, part] of block.parts.entries()) {
			const known = shapes.get(shapeKey(part));
			if (known) {
				checkPins(part, Object.values(known.poses)[0]!.pins.map(p => p.number));
				measured[i] = { part, id: '', placeholder: known.placeholder, plan: planPart(part, known), span: spanOf(known.poses) };
				continue;
			}
			const m = await measure(part, mx, parked[3], shapes);
			measured[i] = m;
			mx += m.span + pad;
		}
		const plan = planBlock({ parts: measured.map(m => m.plan), layout: block.layout, connections: block.connections, interfaces, railOf });
		const problems = conflicts(plan, block.parts.map(p => p.nets));
		if (problems.length)
			throw new Error(`「${block.title}」排出来的连线会让不同网络碰在一起：${problems.slice(0, 3).join('；')}`);
		const missed = loose(plan, block.parts.map(p => p.nets));
		if (missed.length)
			throw new Error(`「${block.title}」有脚没接上：${missed.slice(0, 3).join('；')}`);
		for (const warning of plan.warnings)
			log(`drawBlock: ${warning}`);
		const size: Point = [Math.max(plan.bounds[2] - plan.bounds[0], titleWidth(block.title, fontSize)) + pad * 2, plan.bounds[3] - plan.bounds[1] + pad + head];
		return { taken, parked, measured, plan, size };
	};

	let { taken, parked, measured, plan, size } = await prepare();
	let spot = await blockSpot(size, taken);
	let page: string | undefined;
	const clearMeasured = async () => {
		const left = await removeConfirmed(eda.sch_PrimitiveComponent, measured.flatMap(m => m.id || []), () => eda.sch_PrimitiveComponent.getAllPrimitiveId(undefined, false), '量尺寸放的器件');
		if (left.length)
			throw new Error(`换页前量尺寸放的 ${left.length} 个器件删不掉`);
	};
	if (!spot) {
		await clearMeasured();
		const same = await pageNamed(block.title);
		if (same && await enterPage(same.uuid)) {
			await sheetReady();
			await entered();
			({ taken, parked, measured, plan, size } = await prepare());
			spot = await blockSpot(size, taken);
			if (spot)
				page = same.name;
			else
				await clearMeasured();
		}
	}
	if (!spot && !page) {
		const created = await newPage(await freePageName(block.title));
		if (created) {
			await sheetReady();
			await entered();
			page = (await eda.dmt_Schematic.getSchematicPageInfo(created))?.name ?? block.title;
		}
		({ taken, parked, measured, plan, size } = await prepare());
		if (created)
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
	const rest = measured.filter(m => !m.id);
	const put = async (m: Measured) => {
		const at = plan.parts[measured.indexOf(m)]!;
		m.id = (await createPart(m.part.lcsc, shapes.get(shapeKey(m.part))!.device, ...moved([at.x, at.y]), at.rotation)).getState_PrimitiveId();
	};
	if (rest.length) {
		await Promise.all(rest.map(put));
		const real = new Set(await eda.sch_PrimitiveComponent.getAllPrimitiveId(undefined, false));
		for (const m of rest.filter(m => !real.has(m.id))) {
			log(`drawBlock: ${m.part.lcsc} was dropped, placing it again`);
			await put(m);
		}
	}
	const refs: string[] = [];
	const refOf = await designatorsFrom(usedRefs);
	measured.forEach((m, i) => refs[i] = refOf(m.placeholder));
	await together(measured, 6, (m, i) => commit(m, plan.parts[i]!, dx, dy, refs[i]!));
	const labelled = typeof eda.sch_PrimitiveAttribute?.createNetLabel === 'function';
	const named = new Map<string, string>();
	const plain: string[] = [];
	for (const wire of plan.wires) {
		const tagged = labelled && plan.labels.find(l => l.net === wire.net && wire.lines.some(line => line.some(p => p[0] === l.at[0] && p[1] === l.at[1])));
		let created: ISCH_PrimitiveWire | undefined;
		for (const group of splitCrosses(wire.lines)) {
			const lines = group.map(([a, b]) => [...moved(a), ...moved(b)]);
			created = await Promise.resolve(eda.sch_PrimitiveWire.create(lines, tagged ? undefined : wire.net)).catch((error: unknown) => {
				log(`drawBlock wire ${wire.net} ${JSON.stringify(lines)}: ${error instanceof Error ? error.message : String(error)}`);
				return undefined;
			});
			if (!created)
				break;
		}
		if (!created)
			throw new Error(`没能画出「${block.title}」里 ${wire.net} 的连线（和零件无关，是这根线的走法嘉立创不收）`);
		if (tagged)
			named.set(tagged.at.join(','), created.getState_PrimitiveId());
		else
			plain.push(created.getState_PrimitiveId());
	}
	await together(plain, 6, hideWireName);
	const putFlag = async (flag: typeof plan.flags[number]) => (await eda.sch_PrimitiveComponent.createNetFlag(flag.kind, flag.net, ...moved(flag.at), flag.rotation).catch((error: unknown) => {
		log(`drawBlock flag ${flag.kind} ${flag.net} at ${moved(flag.at).join(',')}: ${error instanceof Error ? error.message : String(error)}`);
		return undefined;
	}))?.getState_PrimitiveId();
	const seen = new Set<string>();
	const [heads, tails] = [[] as typeof plan.flags, [] as typeof plan.flags];
	for (const flag of plan.flags) {
		(seen.has(`${flag.kind} ${flag.net}`) ? tails : heads).push(flag);
		seen.add(`${flag.kind} ${flag.net}`);
	}
	for (const flag of heads) {
		if (!await putFlag(flag))
			throw new Error(`没能放 ${flag.net} 标识`);
	}
	if (tails.length) {
		const ids = await Promise.all(tails.map(putFlag));
		const real = new Set(await eda.sch_PrimitiveComponent.getAllPrimitiveId(undefined, false));
		for (const [i, flag] of tails.entries()) {
			if (!(ids[i] && real.has(ids[i])) && !await putFlag(flag))
				throw new Error(`没能放 ${flag.net} 标识`);
		}
	}
	for (const label of labelled ? plan.labels : []) {
		const wire = named.get(label.at.join(','));
		if (await netLabelAt(moved(label.at), label.net, label.direction, wire))
			continue;
		// 标签没放上就退回带名字的线
		log(`drawBlock: ${label.net} 的网络标签没放上，改用导线上的网络名`);
		if (wire && !await eda.sch_PrimitiveWire.modify(wire, { net: label.net }))
			throw new Error(`没能给 ${label.net} 标网络名`);
	}
	const frame: Rect = [origin[0], origin[1] - size[1], origin[0] + size[0], origin[1]];
	await eda.sch_PrimitivePolygon.create([frame[0], frame[3], frame[2], frame[3], frame[2], frame[1], frame[0], frame[1], frame[0], frame[3]]);
	await eda.sch_PrimitiveText.create(frame[0] + pad, frame[3] - pad, block.title, 0, null, null, fontSize, true);
	const placed = block.parts.map((part, i) => ({ ref: refs[i]!, lcsc: part.lcsc, nets: part.nets }));
	const matches = async (n: NetlistJson) => {
		const real = await designatorsOf(measured.map(m => m.id));
		for (const [i, p] of placed.entries())
			refs[i] = p.ref = real[i] ?? p.ref;
		return placed.every(p => placedPartMatches(n, p.ref, p.lcsc, p.nets));
	};
	if (!await waitForNetlist(matches)) {
		const text = await netlistText().catch(() => '');
		log(`drawBlock mismatch: netlist has ${Object.values((JSON.parse(text || '{}') as NetlistJson).components ?? {}).map(c => c.props.Designator).join(' ')}; page has ${(await eda.sch_PrimitiveComponent.getAll('part' as ESCH_PrimitiveComponentType, false)).map(c => c.getState_Designator()).join(' ')}; wanted ${refs.join(' ')}`);
		const problems = text ? netMismatches(JSON.parse(text) as NetlistJson, placed) : [];
		throw new Error(`「${block.title}」画完核对网表没对上${problems.length ? `：${problems.slice(0, 8).join('；')}${problems.length > 8 ? ` 等 ${problems.length} 处` : ''}` : '（读不到网表）'}`);
	}
	expectDrawn(matches);
	// 画完再量一次：框里没装下就如实说
	const box = await sheetBox();
	const outside = box && !insideFrame([frame], box);
	return { refs, ...outside && { outside: true }, ...page && { page }, ...grown && { sheet: grown } };
}

export async function designatorsOf(ids: string[]): Promise<Array<string | undefined>> {
	const now = new Map((await eda.sch_PrimitiveComponent.getAll('part' as ESCH_PrimitiveComponentType, false)).map(c => [c.getState_PrimitiveId(), c.getState_Designator()]));
	return ids.map(id => now.get(id) || undefined);
}

async function pageNamed(title: string): Promise<IDMT_SchematicPageItem | undefined> {
	const schematic = await eda.dmt_Schematic.getCurrentSchematicInfo().catch(() => undefined);
	const current = (await eda.dmt_Schematic.getCurrentSchematicPageInfo().catch(() => undefined))?.uuid;
	return schematic?.page.find(p => p.uuid !== current && p.name.trim().toLocaleLowerCase() === title.trim().toLocaleLowerCase());
}

async function freePageName(title: string): Promise<string> {
	const schematic = await eda.dmt_Schematic.getCurrentSchematicInfo().catch(() => undefined);
	const names = new Set(schematic?.page.map(p => p.name.trim().toLocaleLowerCase()) ?? []);
	let name = title;
	for (let n = 2; names.has(name.toLocaleLowerCase()); n++)
		name = `${title} (${n})`;
	return name;
}

/** 打开已有的一页，等它真成了当前页 */
async function enterPage(id: string): Promise<boolean> {
	await eda.dmt_EditorControl.openDocument(id);
	for (let attempt = 0; attempt < 20; attempt++) {
		if ((await eda.dmt_Schematic.getCurrentSchematicPageInfo().catch(() => undefined))?.uuid === id) {
			forgetPages();
			return true;
		}
		await delay(250);
	}
	return false;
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

/** 量过的料：器件和各个角度的外形 */
type Shapes = Map<string, { device: ILIB_DeviceSearchItem; poses: PlanPart['poses']; placeholder?: string }>;

interface Measured {
	part: BlockDraft['parts'][number];
	id: string;
	placeholder?: string;
	plan: PlanPart;
	span: number;
}

async function createPart(lcsc: string, device: ILIB_DeviceSearchItem, x: number, y: number, rotation = 0) {
	const created = await withTimeout(
		eda.sch_PrimitiveComponent.create(device, x, y, undefined, rotation, false, true, true),
		20_000,
		`嘉立创放置 ${lcsc} 超时，请看看画布上有没有多出一个位号为 ? 的器件`,
	).catch((error: unknown) => {
		throw new Error(`放置 ${lcsc} 失败：${error instanceof Error ? error.message : String(error)}`);
	});
	if (!created)
		throw new Error(`放置 ${lcsc} 失败`);
	return created;
}

function planPart(part: BlockDraft['parts'][number], shape: { poses: PlanPart['poses']; placeholder?: string }): PlanPart {
	return {
		nets: part.nets,
		poses: shape.poses,
		connector: /^(?:J|CN|CON|USB|P)$/i.test((shape.placeholder ?? '').replace(/[^A-Z]/gi, '')),
		row: part.placement === 'row',
	};
}

function checkPins(part: BlockDraft['parts'][number], numbers: string[]): void {
	const missing = [...Object.keys(part.nets), ...part.noConnect ?? []].find(number => !numbers.includes(number));
	if (missing !== undefined)
		throw new Error(`${part.lcsc} 没有 ${missing} 号脚`);
}

async function measure(part: BlockDraft['parts'][number], x: number, y: number, shapes: Shapes): Promise<Measured> {
	const key = shapeKey(part);
	x = snapSchematic(x);
	y = snapSchematic(y);
	const device = await deviceByLcsc(part.lcsc);
	if (!device)
		throw new Error(`器件库里没有带封装的 ${part.lcsc}`);
	const created = await createPart(part.lcsc, device, x, y);
	const id = created.getState_PrimitiveId();
	const pinsOf = async () => (await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id) ?? []);
	const pins = await pinsOf();
	checkPins(part, pins.map(p => p.getState_PinNumber()));
	const pose = async (): Promise<Pose> => {
		const now = (await pinsOf()).map(p => ({ number: p.getState_PinNumber(), x: snapSchematic(p.getState_X() - x), y: snapSchematic(p.getState_Y() - y), rotation: p.getState_Rotation() }));
		const box = await eda.sch_Primitive.getPrimitivesBBox([id]).catch(() => undefined);
		const points: Point[] = now.map(p => [p.x, p.y]);
		if (box)
			points.push([box.minX - x, box.minY - y], [box.maxX - x, box.maxY - y]);
		if (now.length <= 3) {
			const texts = (await eda.sch_PrimitiveAttribute.getAll(id).catch(() => [])).filter(a => a.getState_ValueVisible() || a.getState_KeyVisible());
			const words = texts.length ? await eda.sch_Primitive.getPrimitivesBBox(texts.map(a => a.getState_PrimitiveId())).catch(() => undefined) : undefined;
			if (words)
				points.push([words.minX - x, words.minY - y], [words.maxX - x, words.maxY - y]);
		}
		return { pins: now, body: bounds(points) };
	};
	const poses: PlanPart['poses'] = {};
	if (part.rotation !== undefined) {
		if (part.rotation)
			await modifyComponent(id, { rotation: part.rotation }, `旋转 ${part.lcsc}`);
		poses[part.rotation] = await pose();
	}
	else if (pins.length === 2 && part.placement !== 'row') {
		poses[0] = await pose();
		for (const rotation of [90, 180, 270] as const) {
			await modifyComponent(id, { rotation }, `旋转 ${part.lcsc}`);
			poses[rotation] = await pose();
		}
	}
	else {
		poses[0] = await pose();
	}
	const shape = { device, poses, placeholder: created.getState_Designator() };
	shapes.set(key, shape);
	return { part, id, placeholder: shape.placeholder, plan: planPart(part, shape), span: spanOf(poses) };
}

async function commit(m: Measured, placed: PlannedPart, dx: number, dy: number, ref: string): Promise<void> {
	const x = placed.x + dx;
	const y = placed.y + dy;
	await modifyComponent(m.id, { x, y, rotation: placed.rotation, designator: ref }, `把 ${m.part.lcsc} 挪到排好的位置并编号 ${ref}`);
	let pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(m.id) ?? [];
	const drift = commonDrift(pins.map(p => [p.getState_X(), p.getState_Y()]));
	if (drift) {
		log(`drawBlock: ${m.part.lcsc} symbol origin is off grid by ${drift.join(',')}`);
		await modifyComponent(m.id, { x: x - drift[0], y: y - drift[1] }, `把 ${m.part.lcsc} 的脚对到格点上`);
		pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(m.id) ?? [];
	}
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

async function netLabelAt(end: Point, net: string, rotation: number, wire?: string): Promise<boolean> {
	let attr: ISCH_PrimitiveAttribute | undefined;
	try {
		attr = await eda.sch_PrimitiveAttribute.createNetLabel(end[0], end[1], net);
	}
	catch (error) {
		log(`createNetLabel: ${error instanceof Error ? error.message : String(error)}`);
		return false;
	}
	attr ??= await findLabel(end, net, wire);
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

async function findLabel(at: Point, net: string, wire?: string): Promise<ISCH_PrimitiveAttribute | undefined> {
	const attrs = await eda.sch_PrimitiveAttribute.getAll(wire).catch(() => []);
	const named = attrs.filter(a => a.getState_Key() === 'Name' && a.getState_Value() === net);
	const near = (a: ISCH_PrimitiveAttribute) => Math.hypot((a.getState_X() ?? Infinity) - at[0], (a.getState_Y() ?? Infinity) - at[1]);
	return named.sort((a, b) => near(a) - near(b)).find(a => near(a) < 1);
}

async function hideWireName(wire: string): Promise<void> {
	const attrs = await eda.sch_PrimitiveAttribute.getAll(wire).catch(() => []);
	for (const attr of attrs.filter(a => a.getState_Key() === 'Name' && a.getState_ValueVisible() !== false))
		await eda.sch_PrimitiveAttribute.modify(attr.getState_PrimitiveId(), { valueVisible: false }).catch(() => undefined);
}

export function titleWidth(title: string, fontSize: number): number {
	return snapSchematic([...title].reduce((sum, c) => sum + (c.charCodeAt(0) > 0xFF ? 1 : 0.6), 0) * fontSize);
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

export async function verify(ready: (netlist: NetlistJson) => boolean | Promise<boolean>, what: string): Promise<void> {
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
	const canLabel = typeof eda.sch_PrimitiveAttribute?.createNetLabel === 'function';
	const candidates: Array<{ path: Point[]; flag: boolean }> = [
		{ path: ground ? groundStub(at, pin.getState_Rotation(), STUB) : [at, outward(pin, kind ? STUB : length)], flag: !!kind },
		...[length, length * 2, length * 3].map(l => ({ path: [at, outward(pin, l)], flag: false })),
	];
	const taken = await occupiedPoints(at);
	const wires = await eda.sch_PrimitiveWire.getAll();
	const choice = candidates.find(c => pathClear(c.path, c.flag, taken, wires));
	if (!choice)
		throw new Error(`${pin.getState_PinNumber()} 号脚往外引线都会碰到别的脚或导线，没有画（免得接错）。请先挪开旁边的东西，或用 draw_block 整块重画`);
	const path = choice.path;
	const end = path.at(-1)!;
	const flagged = choice.flag;
	const labelled = !flagged && canLabel;
	const wire = await eda.sch_PrimitiveWire.create(path.flat(), flagged || labelled ? undefined : net);
	if (!wire)
		throw new Error(`没能在 ${pin.getState_PinNumber()} 号脚上画线`);
	undo?.push(() => eda.sch_PrimitiveWire.delete(wire.getState_PrimitiveId()));
	if (labelled && !await netLabelAt(end, net, pin.getState_Rotation(), wire.getState_PrimitiveId())) {
		if (!await eda.sch_PrimitiveWire.modify(wire.getState_PrimitiveId(), { net }))
			throw new Error(`没能给 ${pin.getState_PinNumber()} 号脚标网络名 ${net}`);
	}
	if (flagged) {
		const rotation = ground ? 0 : (pin.getState_Rotation() + 270) % 360;
		const flag = await eda.sch_PrimitiveComponent.createNetFlag(kind!, net, ...end, rotation);
		if (!flag)
			throw new Error(`没能放 ${net} 标识`);
		undo?.push(() => eda.sch_PrimitiveComponent.delete(flag.getState_PrimitiveId()));
	}
}

async function occupiedPoints(at: Point): Promise<Point[]> {
	const points: Point[] = [];
	for (const c of await eda.sch_PrimitiveComponent.getAll(undefined, false)) {
		if (c.getState_ComponentType() === 'sheet')
			continue;
		for (const p of await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(c.getState_PrimitiveId()) ?? []) {
			points.push([p.getState_X(), p.getState_Y()]);
			if (p.getState_X() !== at[0] || p.getState_Y() !== at[1])
				points.push(outward(p, STUB));
		}
	}
	return points.filter(p => p[0] !== at[0] || p[1] !== at[1]);
}

export function pathClear(path: Point[], flag: boolean, taken: Point[], wires: ISCH_PrimitiveWire[]): boolean {
	const segs: Array<[Point, Point]> = path.slice(1).map((p, i) => [path[i]!, p]);
	const ends = wires.flatMap(w => polylines(w).flatMap(line => [[line[0]!, line[1]!], [line.at(-2)!, line.at(-1)!]] as Point[]));
	const wireSegs = wires.flatMap(w => polylines(w).flatMap((line) => {
		const out: Array<[Point, Point]> = [];
		for (let i = 0; i + 3 < line.length; i += 2)
			out.push([[line[i]!, line[i + 1]!], [line[i + 2]!, line[i + 3]!]]);
		return out;
	}));
	const start = path[0]!;
	const notStart = (p: Point) => p[0] !== start[0] || p[1] !== start[1];
	if ([...taken, ...ends].some(p => notStart(p) && segs.some(s => onSeg(p, s))))
		return false;
	// 拐点和终点落在别的线上也会接上
	if (path.slice(1).some(p => wireSegs.some(s => onSeg(p, s))))
		return false;
	if (flag) {
		const end = path.at(-1)!;
		const near = (p: Point) => Math.abs(p[0] - end[0]) <= GRID * 2 && Math.abs(p[1] - end[1]) <= GRID * 2;
		if ([...taken, ...ends].some(p => notStart(p) && near(p) && !segs.some(s => onSeg(p, s))))
			return false;
	}
	return true;
}

function onSeg([x, y]: Point, [[x1, y1], [x2, y2]]: [Point, Point]): boolean {
	const cross = (x2 - x1) * (y - y1) - (y2 - y1) * (x - x1);
	return Math.abs(cross) < 1e-6
		&& x >= Math.min(x1, x2) - 1e-6 && x <= Math.max(x1, x2) + 1e-6
		&& y >= Math.min(y1, y2) - 1e-6 && y <= Math.max(y1, y2) + 1e-6;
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

export function netMismatches(netlist: NetlistJson, parts: Array<{ ref: string; lcsc: string; nets: Record<string, string> }>): string[] {
	const wanted = new Set(parts.flatMap(p => Object.values(p.nets)));
	const problems: string[] = [];
	const merged = new Map<string, Set<string>>();
	for (const { ref, lcsc, nets } of parts) {
		const part = partIn(netlist, ref);
		if (!part) {
			problems.push(`${ref}（${lcsc}）不在网表里`);
			continue;
		}
		if (part.props['Supplier Part'] !== lcsc)
			problems.push(`${ref} 的料号是 ${part.props['Supplier Part'] ?? '空'}，要的是 ${lcsc}`);
		for (const [number, net] of Object.entries(nets)) {
			const got = part.pinInfoMap?.[number]?.net;
			if (got === net)
				continue;
			if (got && wanted.has(got) && got !== net) {
				const key = [net, got].sort().join(' 和 ');
				merged.set(key, (merged.get(key) ?? new Set()).add(`${ref}.${number}`));
			}
			else {
				problems.push(`${ref} 的 ${number} 脚要接 ${net}，实际是 ${got || '悬空'}`);
			}
		}
	}
	for (const [pair, pins] of merged)
		problems.push(`${pair} 被连成了同一个网络（涉及 ${[...pins].join('、')}）：可能是导线碰到了别的脚或导线，或者同名脚被自动连上了`);
	return problems;
}

export function commonDrift(points: Point[]): Point | undefined {
	const off = points.map(([x, y]): Point => [x - snapSchematic(x), y - snapSchematic(y)]);
	const first = off[0];
	if (!first || Math.hypot(...first) < 1e-6)
		return undefined;
	return off.every(o => Math.abs(o[0] - first[0]) < 1e-6 && Math.abs(o[1] - first[1]) < 1e-6) ? first : undefined;
}

function checkGrid(pins: ISCH_PrimitiveComponentPin[], nets: Record<string, string>, lcsc: string): void {
	const offGrid = pins.filter(pin => Object.hasOwn(nets, pin.getState_PinNumber())
		&& [pin.getState_X(), pin.getState_Y()].some(coord => Math.abs(coord - snapSchematic(coord)) > 1e-6));
	if (offGrid.length)
		throw new Error(`${lcsc} 的符号引脚 ${offGrid.map(pin => pin.getState_PinNumber()).join('、')} 不在原理图格点上，请核对库符号或换标准器件`);
}

async function nextDesignator(placeholder: string | undefined): Promise<string> {
	return (await designatorsFrom())(placeholder);
}

async function designatorsFrom(elsewhere?: string[]): Promise<(placeholder: string | undefined) => string> {
	const others = elsewhere ?? (await readPinNets().catch(() => [])).map(p => p.ref);
	const last = new Map<string, number>();
	for (const ref of [...(await eda.sch_PrimitiveComponent.getAll('part' as ESCH_PrimitiveComponentType, true)).map(c => c.getState_Designator()), ...others]) {
		const [, prefix, n] = /^([A-Z]+)(\d+)$/i.exec(ref ?? '') ?? [];
		if (prefix)
			last.set(prefix, Math.max(last.get(prefix) ?? 0, Number(n)));
	}
	return (placeholder) => {
		const prefix = (placeholder ?? 'U').replace(/[^A-Z]/gi, '') || 'U';
		last.set(prefix, (last.get(prefix) ?? 0) + 1);
		return `${prefix}${last.get(prefix)}`;
	};
}
