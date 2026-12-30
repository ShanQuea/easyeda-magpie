import type { DesignInput, Pt } from '@jlc-magpie/bricks';
import type { AnalysisContext } from '@jlc-magpie/core';
import type { Board } from '@jlc-magpie/model';
import type { RouteScore, Trial } from './board-trial';
import type { PlaceRequest } from './board-view';
import type { BrickLayout, BrickLayoutOptions, BrickParts, BrickRoles, PlaceWish, Spot } from './brick-layout';
import type { DrcResult } from './host';
import type { Tool, ToolContext } from './tools';
import type { Workspace } from './workspace';
import { bbox, planDesign, PRESET_SHAPES } from '@jlc-magpie/bricks';
import { routingPlan } from '@jlc-magpie/core';
import { blockersOf, boardWith, carryOver, coolingVias, copperScore, costOf, describePlaces, FEW_LEFT, HOT_AMPS, isEarth, keepCopper, layerRules, leadOf, placedNow, raceTrials, routesClean, trialRoute } from './board-trial';
import { estimateSize, growLayout, layoutChoices, rolesOf, SPOTS } from './brick-layout';
import { libraryOf } from './brick-library';
import { adoptDrawn, brickRefs, brickTools, checkLinks, compareCircuit, designSchema, forgetBrick, lang, matchBrickRefs, parseDesign, settleKnown } from './brick-tools';
import { proveOnBoard } from './brick-vet';
import { applyPlacement, layoutTools } from './layout-tools';
import { WithImages } from './llm';
import { measureTools, sameCircuit } from './measure-tools';
import { routeTools } from './route-tools';
import { existingConnectivity, routingBoardKey } from './routing-diagnostics';
import { boardShape, currentShape, previewShape, shapeTools } from './shape-tools';
import { groupSheet, seatKey } from './sheet-groups';
import { tools } from './tools';

export type BuildStage = 'circuit' | 'pcb' | 'place' | 'trial' | 'outline' | 'text' | 'route' | 'check';
export const BUILD_STAGES: BuildStage[] = ['circuit', 'pcb', 'place', 'outline', 'text', 'route', 'check'];

export interface BoardSpec {
	design: DesignInput;
	sheet?: { amps: Record<string, number> };
	shape?: string;
	/** 不给就按零件多少估 */
	width?: number;
	height?: number;
	image?: string;
	layers?: 2 | 4;
	fixed?: boolean;
	/** 印的大字 */
	title?: string;
	/** 印的小字，作者名 */
	author?: string;
	lights?: 'ring' | 'row';
	spots?: Record<string, Spot>;
	/** 主控天线朝板边、下面不铺铜 */
	antenna?: boolean;
	/** 画完把位号摆整齐 */
	labels?: boolean;
	/** 不用通用摆法时自己给一个（礼物模板） */
	arrange?: (outline: Pt[]) => BrickLayout;
}

export interface BoardBuilt {
	/** 查错 0 处、线全通 */
	clean: boolean;
	size: [number, number];
	scale: number;
	drc?: DrcResult;
	usbSide?: string;
	warnings: string[];
	/** 这次原理图动了哪些积木 */
	redrawn: string[];
	kept?: boolean;
	/** 真布出来的线 */
	route: RouteScore;
	/** 看着空、其实有用的地方 */
	reserved: BrickLayout['keepouts'];
}

type Stages = (stage: BuildStage, state: 'active' | 'done') => void;
interface Arranged { layout: BrickLayout; outline: Pt[]; /** 板框和现在一样，不用重画 */ same?: boolean; others?: BrickLayout[] }

export class BoardBuildError extends Error {
	override name = 'BoardBuildError';
	constructor(readonly stage: BuildStage, message: string, readonly detail?: unknown) {
		super(message);
	}
}

async function call(ctx: ToolContext, stage: BuildStage, name: string, input: Record<string, unknown> = {}): Promise<any> {
	const tool = [...brickTools, ...layoutTools, ...shapeTools, ...routeTools, ...measureTools, ...tools].find(t => t.name === name);
	if (!tool)
		throw new Error(`unknown tool ${name}`);
	let value: unknown;
	try {
		value = await tool.run(ctx, input);
	}
	catch (error) {
		throw new BoardBuildError(stage, `${name}: ${(error as Error).message}`);
	}
	return value instanceof WithImages ? value.result : value;
}

/** 必须成功的那种：没应用就停下 */
async function must(ctx: ToolContext, stage: BuildStage, name: string, input: Record<string, unknown> = {}): Promise<any> {
	const value = await call(ctx, stage, name, input);
	if (value?.applied === false)
		throw new BoardBuildError(stage, `${name}: ${value.reason ?? 'not applied'}${value.status === 'out-of-stock' ? ` ${value.next}` : ''}`, value);
	return value;
}

const textUnits = (text: string) => [...text].reduce((n, c) => n + (c.codePointAt(0)! > 0x2E80 ? 1 : 0.62), 0);
export const textAspect = (text: string) => (textUnits(text) * 200 + 40) / 260;

async function syncCircuit(ctx: ToolContext, design: DesignInput): Promise<string[]> {
	const { workspace } = ctx;
	if (!brickRefs(workspace).size) {
		const loose = await adoptDrawn(ctx, design);
		if (loose.length)
			throw new BoardBuildError('circuit', `the schematic already has parts that are not from this design (${loose.slice(0, 8).join(', ')}). make_board only works on a project made of its own bricks: use a new project, or keep editing this one with the schematic and layout tools`);
	}
	if (!brickRefs(workspace).size) {
		const drawn = await must(ctx, 'circuit', 'draw_bricks', design as unknown as Record<string, unknown>);
		if (drawn.failed)
			throw new BoardBuildError('circuit', `${drawn.failed.title}: ${drawn.failed.error}`, drawn);
		return design.instances.map(i => i.id);
	}
	let diff = await compareCircuit(ctx, design);
	if (diff.draw.length && !(await adoptDrawn(ctx, design)).length)
		diff = await compareCircuit(ctx, design);
	const gone = diff.remove.flatMap(id => (brickRefs(workspace).get(id) ?? []).map(p => p.ref));
	const real = new Set((await workspace.current()).snapshot.components.map(c => c.ref));
	const refs = gone.filter(ref => real.has(ref));
	if (refs.length)
		await must(ctx, 'circuit', 'delete_parts', { refs });
	diff.remove.forEach(id => forgetBrick(workspace, id));
	for (const pin of diff.pins) {
		if (pin.from)
			await must(ctx, 'circuit', 'disconnect_pin', { ref: pin.ref, pin: pin.pin });
		if (pin.to)
			await must(ctx, 'circuit', 'connect_pin', { ref: pin.ref, pin: pin.pin, net: pin.to });
	}
	if (diff.draw.length) {
		const drawn = await must(ctx, 'circuit', 'draw_bricks', { ...design as unknown as Record<string, unknown>, only: diff.draw });
		if (drawn.failed)
			throw new BoardBuildError('circuit', `${drawn.failed.title}: ${drawn.failed.error}`, drawn);
	}
	return [...new Set([...diff.remove, ...diff.draw, ...diff.pins.map(p => p.instance)])];
}

export function wipeBox(board: Board): [number, number, number, number] {
	const [x, y, right, top] = board.outline!;
	const xs = [...board.tracks.flatMap(t => [t.x1, t.x2]), ...board.vias.map(v => v.x)].map(v => v - x);
	const ys = [...board.tracks.flatMap(t => [t.y1, t.y2]), ...board.vias.map(v => v.y)].map(v => v - y);
	const far = (list: number[], from: number, pick: (a: number, b: number) => number) => list.reduce((a, b) => pick(a, b), from);
	return [far(xs, 0, Math.min) - 5, far(ys, 0, Math.min) - 5, far(xs, right - x, Math.max) + 5, far(ys, top - y, Math.max) + 5];
}

async function wipe(ctx: ToolContext): Promise<void> {
	const { workspace } = ctx;
	const board = workspace.snapshot?.board;
	if (!board?.outline)
		return;
	const box = wipeBox(board);
	const used = board.tracks.length > 0 || board.vias.length > 0;
	if (used)
		await must(ctx, 'outline', 'delete_copper', { box });
	if (used || workspace.strategy.keepouts?.length)
		await call(ctx, 'outline', 'delete_copper', { box, keepouts: true });
	if (workspace.prints.length && workspace.host.deleteImages && workspace.host.supports?.('deleteImages') !== false) {
		await workspace.host.deleteImages(workspace.prints);
		workspace.prints = [];
	}
	workspace.strategy = {};
}

export async function sweepSameWords(workspace: Workspace): Promise<void> {
	const { host } = workspace;
	if (!host.listImages || !host.deleteImages || host.supports?.('listImages') === false || host.supports?.('deleteImages') === false)
		return;
	const all = await host.listImages().catch(() => []);
	const mine = all.find(i => i.id === workspace.prints.at(-1));
	if (!mine)
		return;
	const ratio = mine.width / mine.height;
	const old = all.filter(i => i.layer === mine.layer && !workspace.prints.includes(i.id) && Math.abs(i.width / i.height / ratio - 1) < 0.01);
	if (old.length)
		await host.deleteImages(old.map(i => i.id)).catch(() => undefined);
}

async function setLayers(ctx: ToolContext, layers: 2 | 4): Promise<void> {
	const { workspace } = ctx;
	const now = workspace.snapshot?.board?.copperLayers.length ?? 2;
	if (now === layers)
		return;
	if (!workspace.host.setCopperLayerCount || workspace.host.supports?.('setCopperLayerCount') === false)
		throw new BoardBuildError('pcb', `this EasyEDA connection cannot change the layer count (the board has ${now})`);
	if (now > layers) {
		await wipe(ctx);
		await call(ctx, 'pcb', 'delete_copper', { nets: ['GND'] }).catch(() => undefined);
	}
	const { after } = await workspace.host.setCopperLayerCount(layers);
	if (after !== layers)
		throw new BoardBuildError('pcb', `EasyEDA kept ${after} copper layers instead of ${layers}`);
	await workspace.refresh({ pcbOnly: true });
}

function planCurrents(ctx: ToolContext, currents: Record<string, number>, said: boolean): void {
	const { workspace } = ctx;
	workspace.currents = said ? currents : undefined;
	workspace.routing = [
		...workspace.routing.filter(o => !o.current),
		...Object.entries(currents).map(([net, current]) => ({ net, current })),
	];
}

async function coolDown(ctx: ToolContext, warnings: string[]): Promise<void> {
	const { workspace } = ctx;
	const { host } = workspace;
	if (!host.drawRouting || host.supports?.('drawRouting') === false)
		return;
	await workspace.refresh({ pcbOnly: true });
	const board = workspace.snapshot?.board;
	if (!board)
		return;
	const vias = coolingVias(board, workspace.routing);
	const mil = (v: number) => v / 0.0254;
	if (!vias.length)
		return;
	await host.drawRouting({ tracks: [], vias: vias.map(v => ({ net: v.net!, x: mil(v.x), y: mil(v.y), diameter: mil(v.diameter), drill: mil(v.drill) })), remove: [] }).catch(error => warnings.push(`cooling holes: ${(error as Error).message}`));
	await workspace.refresh({ pcbOnly: true });
}

/** 图上现有的功能框当成一块块积木 */
async function sheetOf(ctx: ToolContext) {
	const blocks = await ctx.workspace.sheetBlocks();
	return groupSheet((await ctx.workspace.current()).snapshot.components, blocks);
}

/** 每块积木是干什么的、怎么摆 */
async function rolesFor(ctx: ToolContext, spec: BoardSpec): Promise<{ roles: BrickRoles; plan: ReturnType<typeof planDesign>; nameOf: (id: string) => string | undefined }> {
	const library = await libraryOf(ctx);
	if (spec.sheet) {
		const { roles, names } = await sheetOf(ctx);
		return { roles, plan: { ok: true, problems: [], added: [], autoLinks: [], assignments: [], rails: [], currents: spec.sheet.amps, bom: [], sheets: [], devices: [] }, nameOf: id => names.get(id) };
	}
	const plan = planDesign(spec.design, id => library.get(id), ctx.workspace.brickPins);
	const roles = rolesOf(plan.sheets.map(s => ({ id: s.instance, brick: s.brick })), id => library.get(id));
	const brickOf = new Map(plan.sheets.map(s => [s.instance, s.brick]));
	return { roles, plan, nameOf: id => library.get(brickOf.get(id) ?? '')?.name[lang(ctx)] };
}

function layoutOptions(ctx: ToolContext, spec: BoardSpec): BrickLayoutOptions {
	const shaped = !!spec.shape && spec.shape !== 'rounded-rect';
	return {
		...spec.title && { title: { aspect: textAspect(spec.title), height: 8, min: 3 } },
		...spec.author && { small: { aspect: textAspect(spec.author), height: 3, min: 1.8 } },
		lights: spec.lights ?? (shaped ? 'ring' : 'row'),
		...spec.spots && { spots: spec.spots },
		antenna: spec.antenna ?? true,
		heavy: ctx.workspace.routing.filter(o => (o.current ?? 0) >= HOT_AMPS).map(o => o.net),
	};
}

function checkRefs(ctx: ToolContext): void {
	const { workspace } = ctx;
	const board = workspace.snapshot?.board;
	if (!board)
		throw new BoardBuildError('place', `no PCB data (${workspace.boardStatus})`);
	const missing = brickRefs(workspace).size ? matchBrickRefs(workspace, workspace.snapshot!.components) : [];
	if (missing.length)
		throw new BoardBuildError('place', `parts of the bricks are gone from the board: ${missing.join(', ')}`);
}

const EXTRA = 'own_parts';
function partsOnBoard(ctx: ToolContext, roles: BrickRoles, spec: BoardSpec): BrickParts {
	const { workspace } = ctx;
	const parts: BrickParts = spec.sheet ? groupSheet(workspace.snapshot!.components, workspace.schematicBlocks).parts : new Map(brickRefs(workspace));
	const known = new Set([...parts.values()].flat().map(p => p.ref));
	const extra = workspace.snapshot!.board!.components.filter(c => c.pads.length && !known.has(c.ref));
	if (extra.length) {
		parts.set(EXTRA, extra.map(c => ({ key: c.ref, ref: c.ref })));
		roles.set(EXTRA, { category: 'interface' });
	}
	return parts;
}

const IN_FOOTPRINT = /same footprint|同一封装|封装内/i;

export function insideFootprints(drc: DrcResult | undefined): string[] {
	const bad = drc?.categories ?? [];
	return bad.length && bad.every(c => IN_FOOTPRINT.test(c.name)) ? [...new Set(bad.flatMap(c => c.samples.flatMap(s => /\):\s*([A-Z]+\d+)_/i.exec(s)?.[1] ?? [])))] : [];
}

export function openPads(drc: DrcResult | undefined): Array<{ pad: string; net: string }> {
	const bad = (drc?.categories ?? []).filter(c => !IN_FOOTPRINT.test(c.name));
	if (!bad.length || bad.some(c => !/connection/i.test(c.name)))
		return [];
	const pads = new Map<string, string>();
	for (const c of bad) {
		// 样例没列全就不冒险
		if (c.samples.length < c.count)
			return [];
		for (const line of c.samples) {
			if (/^(?:Via|Track):/i.test(line))
				continue;
			const [, net, ref, pin] = /Pad\(([^)]*)\):\s*([^\s_]+)_(\w+)\s+at/.exec(line) ?? [];
			if (!ref)
				return [];
			pads.set(`${ref}.${pin}`, net!);
		}
	}
	return pads.size <= 6 && new Set(pads.values()).size <= 3 ? [...pads].map(([pad, net]) => ({ pad, net })) : [];
}

const REHEARSE_PARTS = 60;
const REHEARSALS = 4;
/** 每个大小除了最好的那种摆法，再备几种 */
const SPARES = 5;

/** 板名、署名印上去 */
async function printWords(ctx: ToolContext, spec: BoardSpec, layout: BrickLayout, warnings: string[]): Promise<void> {
	for (const [text, at] of [[spec.title, layout.title], [spec.author, layout.small]] as const) {
		if (!text)
			continue;
		if (!at) {
			warnings.push(`text: no room for "${text}"`);
			continue;
		}
		const printed = await call(ctx, 'text', 'add_silkscreen_image', { text, x: at.x, y: at.y, width: at.width }).catch(error => ({ applied: false, reason: (error as Error).message }));
		if (printed.applied === false || printed.placed === false)
			warnings.push(`text: ${printed.reason ?? printed.warning}`);
		else
			await sweepSameWords(ctx.workspace);
	}
}

export function onlyWordsChanged(a: BoardSpec, b: BoardSpec | undefined): boolean {
	const plain = (spec: BoardSpec) => JSON.stringify({ ...spec, title: undefined, author: undefined, spots: undefined }, (_, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1))) : v));
	return !!b && (a.title !== b.title || a.author !== b.author) && plain(a) === plain(b);
}

/** 零件一个没动、接线没变、线也都还在 */
function untouched(before: Board | undefined, now: Board, requests: PlaceRequest[]): boolean {
	if (!before?.tracks.length || now.tracks.length !== before.tracks.length || now.vias.length !== before.vias.length || !sameCircuit(before, now))
		return false;
	const was = placedNow(before);
	return requests.every((r) => {
		const at = was.get(r.ref);
		return !!at && Math.hypot(at.x - r.x, at.y - r.y) < 0.02 && ((at.angle ?? 0) - (r.angle ?? 0)) % 360 === 0;
	});
}

async function layDown(ctx: ToolContext, spec: BoardSpec, done: Arranged, rounds: number, step: <T>(stage: BuildStage, run: () => Promise<T>) => Promise<T>, warnings: string[], trial?: Trial): Promise<DrcResult | undefined> {
	const { workspace } = ctx;
	await step('outline', async () => {
		await wipe(ctx);
		if (!done.same)
			await must(ctx, 'outline', 'set_shape_outline');
		await workspace.refresh({ pcbOnly: true });
		const placed: any = await applyPlacement(ctx, workspace.snapshot!.board!, done.layout.requests, { force: true });
		if (!placed.applied)
			throw new BoardBuildError('place', placed.reason ?? 'placement was not applied', placed);
		if (placed.missing?.length)
			throw new BoardBuildError('place', `not moved: ${placed.missing.join(', ')}`);
		for (const box of done.layout.keepouts)
			await call(ctx, 'outline', 'add_keepout', { box, forbid: ['pour', 'tracks'] }).catch(error => warnings.push(`antenna: ${(error as Error).message}`));
	});
	await step('text', () => printWords(ctx, spec, done.layout, warnings));
	return await step('route', async () => {
		// 铺地、布线、查错，没过就全拆了再来
		let drc: DrcResult | undefined;
		await must(ctx, 'route', 'pour_ground');
		workspace.strategy = { ...workspace.strategy, nets: layerRules(workspace.snapshot!.board!, workspace.routing), keepouts: [...workspace.strategy.keepouts?.filter(k => !k.nets) ?? [], ...done.layout.quiet ?? []] };
		let stuck: ReturnType<typeof openPads> = [];
		for (let round = 0; round < rounds; round++) {
			if (ctx.signal?.aborted)
				throw new BoardBuildError('route', 'stopped');
			const around = round && stuck.length ? [...new Set([...stuck.map(s => s.net).filter(net => !isEarth(net)), ...blockersOf(workspace.snapshot?.board, [], 1.6, stuck.map(s => s.pad))])] : [];
			if (round && !around.length) {
				await call(ctx, 'route', 'delete_copper', { nets: ['GND'] }).catch(() => undefined);
				await call(ctx, 'route', 'pour_ground');
			}
			const back = !round && trial?.kept;
			if (!around.length && !back)
				await coolDown(ctx, warnings);
			if (!round && trial)
				await workspace.refresh({ pcbOnly: true });
			const live = workspace.snapshot?.board;
			const ready = !round && trial && live ? carryOver(trial, live) : undefined;
			if (back && !ready)
				await coolDown(ctx, warnings);
			if (ready) {
				workspace.routed = { out: ready, remove: [], nets: trial!.nets, boardKey: routingBoardKey(live!) };
			}
			else if (around.length) {
				await call(ctx, 'route', 'route_board', { allowOddAngles: true, reroute: around, stitchPads: stuck.filter(s => isEarth(s.net)).map(s => s.pad) });
			}
			else {
				await call(ctx, 'route', 'route_board', { allowOddAngles: true, ...round > 0 && { rerouteAll: true } });
			}
			let missing = workspace.routed ? [] : workspace.partialRouted?.blockedNets.filter(net => !isEarth(net)) ?? [];
			await must(ctx, 'route', 'apply_routing', { verify: false, ...!workspace.routed && { allowPartial: true } });
			for (let extra = 0; extra < 2 && missing.length && missing.length <= FEW_LEFT; extra++) {
				await workspace.refresh({ pcbOnly: true });
				const tried = await call(ctx, 'route', 'route_board', { allowOddAngles: true, reroute: [...missing, ...blockersOf(workspace.snapshot?.board, missing, extra ? 3 : 1.2)] }).catch(() => undefined);
				if (!tried)
					break;
				const left = workspace.routed ? [] : workspace.partialRouted?.blockedNets.filter(net => !isEarth(net)) ?? missing;
				if (workspace.routed || (workspace.partialRouted && left.length < missing.length)) {
					await must(ctx, 'route', 'apply_routing', { verify: false, ...!workspace.routed && { allowPartial: true } });
					missing = left;
				}
			}
			if (!back || !ready)
				await call(ctx, 'route', 'check_ground', { stitch: true }).catch(error => warnings.push(`ground: ${(error as Error).message}`));
			await workspace.refresh({ pcbOnly: true });
			drc = await call(ctx, 'route', 'run_drc');
			if (back && ready)
				break;
			if (drc?.passed || insideFootprints(drc).length)
				break;
			// 就地修过一次还不行，下一轮才整板重来
			stuck = around.length ? [] : openPads(drc);
			if (stuck.length)
				rounds++;
		}
		if (insideFootprints(drc).length)
			workspace.good = workspace.snapshot?.board;
		return drc;
	});
}

function stepper(onStage: Stages | undefined, signal: AbortSignal | undefined) {
	return async <T>(stage: BuildStage, run: () => Promise<T>): Promise<T> => {
		if (signal?.aborted)
			throw new BoardBuildError(stage, 'stopped');
		onStage?.(stage, 'active');
		const out = await run();
		onStage?.(stage, 'done');
		return out;
	};
}

const lastSpec = (ctx: ToolContext) => ctx.workspace.made?.spec as BoardSpec | undefined;

export async function buildBoard(ctx: ToolContext, asked: BoardSpec, onStage?: Stages, signal?: AbortSignal): Promise<BoardBuilt> {
	const warnings: string[] = [];
	const step = stepper(onStage, signal);
	const { workspace } = ctx;
	const spec: BoardSpec = { ...asked, layers: asked.layers ?? lastSpec(ctx)?.layers ?? 2 };
	const { roles, plan } = await rolesFor(ctx, spec);
	if (spec.sheet) {
		const named = await spotsOnSheet(ctx, spec.spots ?? {});
		const { centre: titled, axis } = await sheetOf(ctx);
		const centre = titled ?? (spec.shape === 'circle' ? axis : undefined);
		spec.spots = { ...centre && !(centre in named) && !Object.values(named).includes('center') && { [centre]: 'center' }, ...named };
	}
	const ids = new Set(roles.keys());
	const lost = Object.keys(spec.spots ?? {}).filter(id => !ids.has(id));
	if (lost.length)
		throw new BoardBuildError('place', `spots names unknown bricks: ${lost.join(', ')}; this design has ${[...ids].join(', ')}`);

	const shape = spec.shape ?? 'rounded-rect';
	const shaped = shape !== 'rounded-rect';
	const last = lastSpec(ctx);
	const keeps = !spec.arrange && !!last && (last.shape ?? 'rounded-rect') === shape && last.image === spec.image
		&& last.width === spec.width && last.height === spec.height && last.lights === spec.lights;
	const was = new Map<string, PlaceRequest>();
	if (keeps)
		await workspace.current().catch(() => undefined);
	const before = workspace.snapshot?.board;
	if (keeps && workspace.snapshot?.board?.outline) {
		const now = placedNow(workspace.snapshot.board);
		for (const [id, parts] of partsOnBoard(ctx, roles, spec))
			parts.forEach(p => now.has(p.ref) && was.set(seatKey(id, p, !!spec.sheet), now.get(p.ref)!));
	}

	const redrawn = await step('circuit', async () => (spec.sheet ? [] : syncCircuit(ctx, spec.design)));
	if (!spec.sheet)
		workspace.brickPins = Object.fromEntries(plan.assignments.map(a => [a.to, a.pin]));
	await step('pcb', async () => {
		await must(ctx, 'pcb', 'update_pcb');
		await workspace.refresh();
		if (!spec.sheet) {
			await adoptDrawn(ctx, spec.design);
			warnings.push(...(await checkLinks(ctx, spec.design)).map(text => `circuit: ${text}. Fix the wires with connect_pin / disconnect_pin and update the PCB`));
		}
		await setLayers(ctx, spec.layers!);
	});
	planCurrents(ctx, plan.currents, !!spec.sheet);

	let scale = 1;
	const amend = async (): Promise<Arranged | undefined> => {
		await workspace.refresh();
		checkRefs(ctx);
		const board = workspace.snapshot!.board!;
		if (!board.outline || !was.size)
			return undefined;
		const parts = partsOnBoard(ctx, roles, spec);
		const hold = new Map<string, PlaceRequest>();
		for (const [id, list] of parts) {
			for (const p of list) {
				const at = was.get(seatKey(id, p, !!spec.sheet));
				if (at)
					hold.set(p.ref, { ...at, ref: p.ref });
			}
		}
		const wishes = Object.entries(spec.spots ?? {}).filter(([id, spot]) => last?.spots?.[id] !== spot).flatMap(([id, side]): PlaceWish[] => {
			const ref = leadOf(board, parts, id);
			return ref ? [{ ref, side }] : [];
		});
		const now = boardShape(ctx, board);
		const [, , w, h] = bbox(now);
		for (let grown = 1; grown < 1.4; grown *= 1.05) {
			const same = grown === 1;
			if (!same) {
				if (shaped || spec.fixed)
					return undefined;
				await previewShape({ ...ctx, vision: false }, { shape, width: w * grown, height: h * grown, cornerRadius: 3 }, undefined, 3);
			}
			const outline = same ? now : currentShape(workspace) as Pt[];
			const layout = growLayout(board, parts, roles, outline, [w, h], { ...layoutOptions(ctx, spec), hold, wishes, ...workspace.made?.layout.title && last?.title === spec.title && { holdTitle: workspace.made.layout.title } });
			if (!layout.unplaced.length && (layout.title || !spec.title)) {
				scale = grown;
				return { layout, outline, same };
			}
		}
		return undefined;
	};

	let start: [number, number | undefined] | undefined;
	const arrange = async (roomier: boolean): Promise<Arranged> => {
		await workspace.refresh();
		checkRefs(ctx);
		const board = workspace.snapshot!.board!;
		const parts = partsOnBoard(ctx, roles, spec);
		if (spec.arrange && parts.has(EXTRA))
			throw new BoardBuildError('place', `the template does not know ${parts.get(EXTRA)!.map(p => p.ref).join(', ')}`);
		if (!start) {
			const guess = estimateSize(board, parts, roles, { title: !!spec.title, tight: board.components.length >= REHEARSE_PARTS && !!workspace.host.route });
			// 造型的边角用不上，估出来的要大一圈
			const width = spec.width ?? (shaped ? Math.sqrt(guess[0] * guess[1]) * 1.35 : guess[0]);
			start = [width, spec.height ?? (shaped || spec.width ? undefined : guess[1])];
			if (!shaped && start[1] === undefined)
				start[1] = Math.max(20, Math.round(guess[0] * guess[1] / width));
		}
		if (roomier)
			scale *= 1.1;
		for (; ; scale *= 1.06) {
			await previewShape({ ...ctx, vision: false }, { shape, width: start[0] * scale, ...start[1] && { height: start[1] * scale }, ...spec.image && { image: spec.image }, ...!shaped && !spec.arrange && { cornerRadius: 3 } }, undefined, 3);
			const outline = currentShape(workspace) as Pt[];
			const choices = spec.arrange ? [spec.arrange(outline)] : await layoutChoices(board, parts, roles, outline, { ...layoutOptions(ctx, spec), ...roomier && { gap: 1.1 } });
			const fits = choices.filter(l => !l.unplaced.length && (l.title || !spec.title));
			const layout = choices[0]!;
			if (fits.length) {
				return { layout: fits[0]!, outline, others: fits.slice(1, 1 + SPARES) };
			}
			if (spec.fixed || scale > 1.9) {
				const [, , w, h] = bbox(outline);
				throw new BoardBuildError('place', `no room for ${layout.unplaced.join(', ') || 'the words'} on ${w.toFixed(0)} × ${h.toFixed(0)} mm`);
			}
		}
	};

	const rehearse = async (from: Arranged): Promise<{ done: Arranged; trial?: Trial }> => {
		const won = new Map<Arranged, Arranged>();
		const tryOut = async (at: Arranged) => {
			const all = [at, ...(at.others ?? []).map((layout): Arranged => ({ ...at, layout }))];
			const best = await raceTrials(all, workspace.host.routesAtOnce?.() ?? 1, (a, race) => trialRoute(ctx, workspace.snapshot!, a.layout, a.outline, all.length > 1 ? race : undefined));
			won.set(at, best.at);
			return best.trial;
		};
		const { done, trial } = await rehearseSizes(from, tryOut, spec.fixed
			? undefined
			: async (at, { score }) => {
				const [, , w, h] = bbox(at.outline);
				warnings.push(`tight: a trial on ${w.toFixed(0)} × ${h.toFixed(0)} mm left ${score.open.join(', ') || `${score.tooClose} wires too close`}, so the board was made a little larger`);
				scale *= 1.07;
				return await arrange(false);
			});
		return { done: won.get(done) ?? done, ...trial && { trial } };
	};

	let drc: DrcResult | undefined;
	let done: Arranged;
	let kept = false;
	const tries = spec.fixed || spec.arrange ? 1 : 2;
	const afresh = 'tight: the changed board did not route cleanly with the old positions, so it was laid out afresh';
	let fresh = 0;
	for (let turn = 0; ; turn++) {
		done = await step('place', async () => {
			const amended = turn ? undefined : await amend();
			kept = !!amended;
			if (!amended)
				scale = 1;
			return amended ?? await arrange(fresh++ > 0);
		});
		if (kept && done.same && workspace.prints.length && workspace.host.deleteImages && onlyWordsChanged(spec, last) && untouched(before, workspace.snapshot!.board!, done.layout.requests)) {
			await step('text', async () => {
				await workspace.host.deleteImages!(workspace.prints);
				workspace.prints = [];
				await printWords(ctx, spec, done.layout, warnings);
			});
			drc = await step('route', () => call(ctx, 'route', 'run_drc'));
			break;
		}
		let trial: Trial | undefined;
		if (!spec.arrange && done.layout.requests.length >= REHEARSE_PARTS && workspace.host.route) {
			if (kept) {
				trial = await step('trial', () => trialRoute(ctx, workspace.snapshot!, done.layout, done.outline));
				if (trial && !routesClean(trial.score)) {
					warnings.push(afresh);
					continue;
				}
			}
			else {
				({ done, trial } = await step('trial', () => rehearse(done)));
			}
		}
		const final = fresh >= tries;
		drc = await layDown(ctx, spec, done, final ? 3 : 2, step, warnings, trial);
		if (drc?.passed || insideFootprints(drc).length || final)
			break;
		warnings.push(kept ? afresh : 'tight: the first layout did not route cleanly, so the board was made about 10% larger and laid out again');
	}
	await finishUp(ctx, spec, step, warnings);
	remember(ctx, spec, done);
	return report(ctx, done, { drc, warnings, redrawn, kept, scale });
}

function remember(ctx: ToolContext, spec: BoardSpec, done: Arranged): void {
	if (spec.arrange)
		return;
	const { requests: _requests, unplaced: _unplaced, ...layout } = done.layout;
	ctx.workspace.made = { spec, layout };
}

async function finishUp(ctx: ToolContext, spec: BoardSpec, step: <T>(stage: BuildStage, run: () => Promise<T>) => Promise<T>, warnings: string[]): Promise<void> {
	await step('check', async () => {
		if (spec.labels)
			await call(ctx, 'check', 'place_designators').catch(error => warnings.push(`designators: ${(error as Error).message}`));
		await ctx.workspace.refresh();
	});
}

function reservedOf(layout: Omit<BrickLayout, 'requests' | 'unplaced'>): BrickLayout['keepouts'] {
	const words = [layout.title, layout.small].flatMap((t): BrickLayout['keepouts'] => (t ? [[t.x - t.width / 2, t.y - t.height / 2, t.x + t.width / 2, t.y + t.height / 2]] : []));
	return [...layout.keepouts, ...layout.covers, ...words];
}

function report(ctx: ToolContext, done: Arranged, from: { drc?: DrcResult; warnings: string[]; redrawn: string[]; kept?: boolean; scale: number }): BoardBuilt {
	const [, , w, h] = bbox(done.outline);
	const { drc, warnings, redrawn, kept, scale } = from;
	const own = insideFootprints(drc);
	if (own.length)
		warnings.push(`library: EasyEDA still counts ${drc!.categories.reduce((n, c) => n + c.count, 0)} clearance errors, all inside the library footprint of ${own.join(', ')} (its own pads and slots are closer than the rule); moving or rerouting cannot change that. Tell the user, or use another part`);
	return {
		clean: !!drc?.passed || own.length > 0,
		size: [Number(w.toFixed(1)), Number(h.toFixed(1))],
		scale: Number(scale.toFixed(2)),
		...drc && { drc },
		...done.layout.plugSide && { usbSide: done.layout.plugSide },
		warnings,
		redrawn,
		...kept && { kept },
		route: copperScore(ctx.workspace.snapshot?.board ?? { tracks: [], vias: [] }),
		reserved: reservedOf(done.layout),
	};
}

const SAY: Record<BuildStage, [string, string]> = {
	circuit: ['画原理图', 'drawing the schematic'],
	pcb: ['转成电路板', 'making the PCB'],
	place: ['摆零件', 'placing parts'],
	trial: ['先试着连一遍线', 'trial routing'],
	outline: ['切外形', 'cutting the outline'],
	text: ['印字', 'printing words'],
	route: ['连线、查错', 'routing and checking'],
	check: ['收尾', 'finishing'],
};

export async function rehearseSizes<T>(from: T, tryOut: (at: T) => Promise<Trial | undefined>, roomier?: (at: T, left: Trial) => Promise<T>): Promise<{ done: T; trial?: Trial }> {
	let done = from;
	for (let i = 0; ; i++) {
		const trial = await tryOut(done);
		if (!trial || routesClean(trial.score))
			return { done, ...trial && { trial } };
		if (!roomier || i >= REHEARSALS)
			return { done };
		done = await roomier(done, trial);
	}
}

export function readBoardSpec(input: Record<string, unknown>): BoardSpec {
	const number = (key: string) => {
		if (input[key] === undefined || input[key] === null)
			return undefined;
		const v = Number(input[key]);
		if (!(v >= 15 && v <= 300))
			throw new Error(`${key} is in mm, from 15 to 300`);
		return v;
	};
	const words = (key: string, max: number) => {
		const text = typeof input[key] === 'string' ? (input[key] as string).replace(/\s+/g, ' ').trim() : '';
		if ([...text].length > max)
			throw new Error(`${key} is too long to read on a small board: keep it to ${max} characters`);
		return text || undefined;
	};
	const shape = input.shape === undefined ? undefined : String(input.shape);
	if (shape && ![...PRESET_SHAPES, 'image'].includes(shape as never))
		throw new Error(`shape must be one of ${[...PRESET_SHAPES, 'image'].join(', ')}`);
	const spots = input.spots && typeof input.spots === 'object' && !Array.isArray(input.spots) ? input.spots as Record<string, Spot> : undefined;
	const bad = Object.entries(spots ?? {}).filter(([, spot]) => !SPOTS.includes(spot));
	if (bad.length)
		throw new Error(`spots takes ${SPOTS.join(', ')}; not ${bad.map(([, s]) => String(s)).join(', ')}`);
	const layers = input.layers === undefined || input.layers === null ? undefined : Number(input.layers);
	if (layers !== undefined && layers !== 2 && layers !== 4)
		throw new Error('layers is 2 or 4');
	const sheet = input.from_sheet === true ? { amps: readAmps(input.amps) } : undefined;
	const [width, height, title, author] = [number('width'), number('height'), words('title', 24), words('author', 16)];
	return {
		design: sheet ? { instances: [] } : parseDesign(input),
		...sheet && { sheet },
		...shape && { shape },
		...width && { width },
		...height && { height },
		...typeof input.image === 'string' && { image: input.image },
		...input.fixed_size === true && { fixed: true },
		...layers && { layers },
		...title && { title },
		...author && { author },
		...(input.lights === 'ring' || input.lights === 'row') && { lights: input.lights },
		...spots && { spots },
		labels: true,
	};
}

function readAmps(value: unknown): Record<string, number> {
	if (value === undefined || value === null)
		return {};
	if (typeof value !== 'object' || Array.isArray(value))
		throw new Error('amps maps a net name to amps, e.g. {"VM": 3, "PHASE_A": 2}');
	return Object.fromEntries(Object.entries(value).map(([net, amps]) => {
		const n = Number(amps);
		if (!(n > 0 && n <= 50))
			throw new Error(`amps.${net} is in amperes, up to 50`);
		return [net, n];
	}));
}

async function spotsOnSheet(ctx: ToolContext, spots: Record<string, Spot>): Promise<Record<string, Spot>> {
	const { parts, names } = await sheetOf(ctx);
	return Object.fromEntries(Object.entries(spots).map(([name, spot]) => {
		const id = parts.has(name) ? name : [...parts].find(([, list]) => list.some(p => p.ref === name))?.[0];
		if (!id)
			throw new BoardBuildError('place', `spots takes designators on this sheet; ${name} is not one`);
		if (!parts.has(name) && parts.get(id)!.filter(p => !/^[RCL]\d/.test(p.key)).length > 1)
			throw new BoardBuildError('place', `${name} shares the block "${names.get(id)}" with other big parts: draw it as its own block, then it can be placed on its own`);
		return [id, spot];
	}));
}

function printedOf(spec: BoardSpec, warnings: string[]): { printed: string } {
	const words = [spec.title, spec.author].filter(Boolean).map(t => `"${t}"`).join(' and ');
	const lost = warnings.filter(w => w.startsWith('text:'));
	return { printed: lost.length ? `not everything: ${lost.join('; ')}` : words ? `${words} on the silkscreen` : 'no words; if the user named words for the board, call make_board again with title' };
}

export async function makeBoard(ctx: ToolContext, input: Record<string, unknown>, onStage?: (stage: BuildStage, state: 'active' | 'done') => void): Promise<unknown> {
	const l = lang(ctx);
	const spec = readBoardSpec(input);
	if (spec.sheet)
		await ctx.workspace.sheetBlocks(true);
	const { plan, roles, nameOf } = await rolesFor(ctx, spec);
	if (!plan.ok)
		return { built: false, reason: 'The brick plan has errors; fix them first', problems: plan.problems.filter(p => p.level === 'error').map(p => ({ message: p.message[l], ...p.fix && { fix: p.fix[l] } })) };
	const zh = l === 'zh';
	const count = plan.sheets.reduce((n, s) => n + s.parts.length, 0);
	if (spec.sheet && !roles.size)
		return { built: false, reason: 'The schematic is empty: draw the circuit first' };
	const lines = [
		spec.sheet ? (zh ? `把现在的原理图做成真板子：${roles.size} 组零件，摆件、布线、查错一次做完` : `Make the board from the schematic as drawn: ${roles.size} groups; placement, routing and checks in one go`) : zh ? `做成真板子：${plan.sheets.length} 块积木，${count} 个零件，画图、摆件、布线、查错一次做完` : `Make the board: ${plan.sheets.length} bricks, ${count} parts; schematic, placement, routing and checks in one go`,
		...plan.sheets.map(s => s.title),
		...spec.layers === 4 ? [zh ? '四层板：里面一整层都是地，打样一般比两层贵' : '4 layers: one inner layer is all ground; usually costs more than 2 layers'] : [],
		zh ? '这个工程里灵鹊之前摆的位置和布的线会重来' : 'Placement and routing Magpie made earlier in this project are redone',
	];
	const { workspace } = ctx;
	if (!workspace.batchApproved && !await workspace.host.confirm(lines))
		return { built: false, reason: 'User declined' };
	const before = workspace.batchApproved;
	workspace.batchApproved = true;
	let built: BoardBuilt;
	try {
		built = await buildBoard(ctx, spec, (stage, state) => {
			if (state === 'active')
				ctx.onProgress?.(SAY[stage][zh ? 0 : 1]);
			onStage?.(stage, state);
		}, ctx.signal);
	}
	catch (error) {
		if (!(error instanceof BoardBuildError))
			throw error;
		return { built: false, stage: error.stage, reason: error.message, next: 'Fix the cause (another size, shape or design) and call make_board again; what is already drawn is reused.' };
	}
	finally {
		workspace.batchApproved = before;
	}
	const { drc } = built;
	if (built.clean && !spec.sheet)
		await proveOnBoard(ctx, spec.design, `${built.size[0]} × ${built.size[1]} mm`);
	const library = await libraryOf(ctx);
	const fine = new Set(settleKnown(workspace, plan, id => library.get(id)));
	const worries = (workspace.report?.findings ?? []).filter(f => (f.severity === 'error' || f.severity === 'warning') && !fine.has(f.fingerprint)).slice(0, 8).map(f => `${f.severity} ${f.ruleId}: ${f.text[l]}`);
	const result = {
		built: true,
		clean: built.clean,
		size: `${built.size[0]} × ${built.size[1]} mm`,
		...built.scale > 1.01 && (spec.width || spec.height) && { grew: `${Math.round((built.scale - 1) * 100)}% larger than asked, so everything fits` },
		...built.usbSide && { usbSide: built.usbSide },
		...printedOf(spec, built.warnings),
		redrawn: built.redrawn,
		...built.kept && { kept: 'parts that were not in the way stayed where they were' },
		layout: workspace.snapshot?.board && describePlaces(workspace.snapshot.board, partsOnBoard(ctx, roles, spec), roles, nameOf, built.reserved),
		// 没过检查的要说清楚是哪根没通
		wires: built.clean || !workspace.snapshot?.board ? built.route : { ...built.route, open: openNets(await workspace.analysis(), workspace.snapshot.board) },
		...!built.clean && { drc: drc?.categories.map(c => ({ name: c.name, count: c.count, samples: c.samples.slice(0, 3) })) },
		...built.warnings.length && { warnings: built.warnings },
		...worries.length && { review: worries },
		mcuPins: plan.assignments.map(a => `${a.pin} → ${a.to}`),
		powerNotes: plan.problems.filter(p => p.level === 'warning').map(p => p.message[l]),
		...plan.firmware && { firmware: plan.firmware.arduino ?? plan.firmware.micropython },
		next: built.clean
			? 'The board is done and passed the checks. The placement is a rule-based first draft that knows nothing about how this thing will be used, so read layout (and the picture) like a critical designer: would a hand cover the screen while turning the knob, is a sensor beside something warm or bright, is a button hard to reach, does one wire run right across the board, is a big empty corner wasted? If something is worth improving, use adjust_board (at most 3 tries); it keeps whichever version is better. If it is already good, leave it. Put moves that belong together into one call, because each one that is applied reroutes the board. Judge every line of review against the circuit: a real gap (a chip without its decoupling capacitor) is fixed in the brick (new_brick with replace: true) before calling make_board again; a false alarm (pull-ups that are on the plugged-in module) needs nothing. Then write the program and simulate_board shows the real 3D board running it.'
			: 'Call make_board again a little larger (width and height), or fix only the listed spots.',
	};
	if (ctx.vision === false)
		return result;
	const picture = await layoutTools.find(t => t.name === 'get_layout')!.run(ctx, {}).catch(() => undefined);
	return picture instanceof WithImages ? new WithImages({ ...result, picture: 'attached below' }, picture.images) : result;
}

function openNets(analysis: AnalysisContext, board: Board): string[] {
	const topo = analysis.get('topology');
	const pads = new Map<string, number>();
	board.components.forEach(c => c.pads.forEach(p => p.net && pads.set(p.net, (pads.get(p.net) ?? 0) + 1)));
	const nets = [...pads].filter(([net, n]) => n > 1 && !topo.isGround(net)).map(([net]) => net);
	return existingConnectivity(board, routingPlan(analysis), nets).open;
}

const APPLY = ['if-better', 'always', 'never'] as const;

function readMoves(parts: BrickParts, value: unknown, board: Board): { wishes: PlaceWish[]; title?: { x: number; y: number } } {
	const refs = new Set(board.components.map(c => c.ref));
	const resolve = (name: unknown, what: string) => {
		const key = String(name ?? '').trim();
		const ref = refs.has(key) ? key : leadOf(board, parts, key);
		if (!ref)
			throw new Error(`${what} "${key}" is not on this board; bricks: ${[...parts.keys()].join(', ')}, or a designator such as ${[...refs].slice(0, 3).join(', ')}`);
		return ref;
	};
	const wishes: PlaceWish[] = [];
	let title: { x: number; y: number } | undefined;
	for (const raw of Array.isArray(value) ? value as Array<Record<string, unknown>> : []) {
		const number = (key: string) => {
			if (raw[key] === undefined || raw[key] === null)
				return undefined;
			const v = Number(raw[key]);
			if (!Number.isFinite(v))
				throw new TypeError(`${key} must be a number`);
			return v;
		};
		const [x, y, angle] = [number('x'), number('y'), number('angle')];
		if ((x === undefined) !== (y === undefined))
			throw new Error('Give x and y together');
		if (raw.part === 'title') {
			if (x === undefined || y === undefined)
				throw new Error('Moving the title needs x and y');
			title = { x, y };
			continue;
		}
		const side = raw.side === undefined ? undefined : String(raw.side) as Spot;
		if (side && !SPOTS.includes(side))
			throw new Error(`side takes ${SPOTS.join(', ')}`);
		if (x === undefined && angle === undefined && !side && !raw.near)
			throw new Error(`Say where ${String(raw.part)} should go: x and y, near, side or angle`);
		wishes.push({ ref: resolve(raw.part, 'part'), ...x !== undefined && { x, y: y! }, ...angle !== undefined && { angle }, ...raw.near !== undefined && { near: resolve(raw.near, 'near') }, ...side && { side } });
	}
	if (new Set(wishes.map(w => w.ref)).size !== wishes.length)
		throw new Error('Each part may appear only once in moves');
	return { wishes, title };
}

async function goBack(ctx: ToolContext, spec: BoardSpec, onStage?: Stages): Promise<unknown> {
	const { workspace } = ctx;
	const zh = lang(ctx) === 'zh';
	const { good } = workspace;
	if (!good?.outline)
		return { applied: false, reason: 'No version of this board has passed the checks since it was opened.' };
	await workspace.refresh();
	const board = workspace.snapshot!.board;
	if (!sameCircuit(good, board))
		return { applied: false, reason: 'The circuit has changed since that version, so its wires no longer fit. Call make_board again.' };
	const outline = boardShape(ctx, good);
	const [now, then] = [boardShape(ctx, board!), outline].map(bbox);
	if (now!.some((v, i) => Math.abs(v - then![i]!) > 0.05))
		return { applied: false, reason: 'The outline has changed since that version. Call make_board again.' };
	if (!workspace.batchApproved && !await workspace.host.confirm([zh ? '退回上一版检查全过的板子' : 'Go back to the last version that passed every check']))
		return { applied: false, reason: 'User declined' };
	const before = workspace.batchApproved;
	workspace.batchApproved = true;
	try {
		const step = stepper((stage, state) => {
			if (state === 'active')
				ctx.onProgress?.(SAY[stage][zh ? 0 : 1]);
			onStage?.(stage, state);
		}, ctx.signal);
		const had = new Set(good.pours.map(p => p.net));
		const extra = [...new Set(board!.pours.flatMap(p => (p.net && !isEarth(p.net) && !had.has(p.net) ? [p.net] : [])))];
		if (extra.length)
			await workspace.host.deleteCopper?.({ nets: extra, tracks: false, vias: false, pours: true });
		const requests = [...placedNow(good).values()];
		const warnings: string[] = [];
		const done: Arranged = { layout: { ...workspace.made!.layout, requests, unplaced: [] }, outline, same: true };
		const drc = await layDown(ctx, spec, done, 3, step, warnings, keepCopper(good, { requests }, outline));
		await finishUp(ctx, spec, step, warnings);
		const built = report(ctx, done, { drc, warnings, redrawn: [], scale: 1 });
		return { applied: true, clean: built.clean, ...!built.clean && { drc }, size: `${built.size[0]} × ${built.size[1]} mm`, ...built.route, ...warnings.length && { warnings } };
	}
	finally {
		workspace.batchApproved = before;
	}
}

export async function adjustBoard(ctx: ToolContext, input: Record<string, unknown>, onStage?: Stages): Promise<unknown> {
	const { workspace } = ctx;
	const zh = lang(ctx) === 'zh';
	const spec = lastSpec(ctx);
	if (!spec || !workspace.made)
		return { applied: false, reason: 'adjust_board tunes a board that make_board made in this project; call make_board first.' };
	if (input.back === true)
		return goBack(ctx, spec, onStage);
	const mode = input.apply === undefined ? 'if-better' : String(input.apply) as typeof APPLY[number];
	if (!APPLY.includes(mode))
		throw new Error(`apply takes ${APPLY.join(', ')}`);
	await workspace.current();
	checkRefs(ctx);
	const board = workspace.snapshot!.board!;
	if (!board.outline)
		throw new Error('The PCB has no outline yet; call make_board first');
	const { roles, nameOf, plan } = await rolesFor(ctx, spec);
	planCurrents(ctx, plan.currents, !!spec.sheet);
	const parts = partsOnBoard(ctx, roles, spec);
	const { wishes, title } = readMoves(parts, input.moves, board);
	const old = boardShape(ctx, board);
	const [, , w, h] = bbox(old);
	const size = (key: 'width' | 'height', now: number) => {
		const v = input[key] === undefined ? now : Number(input[key]);
		if (!(v >= 15 && v <= 300))
			throw new Error(`${key} is in mm, from 15 to 300`);
		return v;
	};
	const [width, height] = [size('width', w), size('height', h)];
	const same = Math.abs(width - w) < 0.05 && Math.abs(height - h) < 0.05;
	if (!same && (spec.fixed || (spec.shape && spec.shape !== 'rounded-rect')))
		throw new Error(spec.fixed ? 'The size of this board is fixed' : 'Resize a shaped board with make_board');
	if (same && !wishes.length && !title)
		throw new Error('Nothing to try: give moves, or a new width or height');
	const cut = (width: number, height: number) => previewShape({ ...ctx, vision: false }, { shape: 'rounded-rect', width, height, cornerRadius: 3 }, undefined, 3);
	if (!same)
		await cut(width, height);
	const outline = same ? old : currentShape(workspace) as Pt[];
	const hold = placedNow(board);
	const made = workspace.made.layout;
	const layout = growLayout(board, parts, roles, outline, [w, h], {
		...layoutOptions(ctx, spec),
		hold,
		wishes,
		...made.title && { holdTitle: { ...made.title, ...title } },
	});
	const now = { size: `${w.toFixed(1)} × ${h.toFixed(1)} mm`, ...copperScore(board, openNets(await workspace.analysis(), board)) };
	if (layout.unplaced.length || (spec.title && !layout.title))
		return { applied: false, reason: `no room for ${layout.unplaced.join(', ') || 'the words'} that way`, now, layout: describePlaces(board, parts, roles, nameOf, reservedOf(made)), next: 'Use one of the empty areas, move something else out of the way in the same call, or make the board a little larger.' };
	const moved = layout.requests.flatMap((r) => {
		const from = hold.get(r.ref);
		const far = from ? Math.hypot(from.x - r.x, from.y - r.y) : Infinity;
		return far > 0.05 || (from!.angle ?? 0) % 360 !== (r.angle ?? 0) % 360 ? [{ ref: r.ref, at: `(${r.x.toFixed(1)}, ${r.y.toFixed(1)}) ${r.angle ?? 0}°`, far }] : [];
	});
	if (!moved.length && same && !title)
		return { applied: false, reason: 'Nothing would move: the parts are already as close to that as they can go', now };
	ctx.onProgress?.(zh ? `试着挪 ${moved.length} 个零件，布一遍线看看` : `Trying ${moved.length} moves and routing them`);
	const trial = await trialRoute(ctx, workspace.snapshot!, layout, outline);
	const score = trial?.score;
	const tried = score && { size: `${width.toFixed(1)} × ${height.toFixed(1)} mm`, ...score };
	const compare = {
		now,
		...tried && { tried },
		moved: moved.sort((a, b) => b.far - a.far).slice(0, 12).map(m => `${m.ref} → ${m.at}`),
		...moved.length > 12 && { movedCount: moved.length },
	};
	const after = () => describePlaces(boardWith(board, layout, outline), parts, roles, nameOf, reservedOf(layout));
	if (score && !routesClean(score))
		return { applied: false, reason: `That way ${score.open.length ? `${score.open.join(', ')} cannot be connected` : `${score.tooClose} wires end up too close`}; the board was left as it is.`, ...compare, next: 'Try another position, or leave the board as it is.' };
	const smaller = width * height < w * h * 0.99;
	const better = !score || now.open.length > 0 || smaller || costOf(score) <= costOf(now);
	if (mode === 'never' || (mode === 'if-better' && !better)) {
		return {
			applied: false,
			...mode === 'if-better' && { reason: 'It would connect cleanly, but the wires get longer, so the board was left as it is.' },
			...compare,
			layout: after(),
			next: mode === 'never' ? 'Nothing was changed. Call again without apply to use it.' : 'Wire length is not everything: if this position is better for the person using the board (the user asked for it, easier to reach, away from heat or light), call again with apply: "always". Otherwise leave the board as it is.',
		};
	}
	const lines = [zh ? `调整摆放：挪 ${moved.length} 个零件${same ? '' : `，板子改成 ${width.toFixed(0)} × ${height.toFixed(0)} mm`}，线重新连一遍` : `Adjust the layout: move ${moved.length} parts${same ? '' : `, resize to ${width.toFixed(0)} × ${height.toFixed(0)} mm`}, and reroute`];
	if (!workspace.batchApproved && !await workspace.host.confirm(lines))
		return { applied: false, reason: 'User declined', ...compare };
	const before = workspace.batchApproved;
	workspace.batchApproved = true;
	const warnings: string[] = [];
	const step = stepper((stage, state) => {
		if (state === 'active')
			ctx.onProgress?.(SAY[stage][zh ? 0 : 1]);
		onStage?.(stage, state);
	}, ctx.signal);
	const asWas = keepCopper(board, { requests: [...hold.values()] }, old);
	const { good } = workspace;
	try {
		const spots = Object.fromEntries(Object.entries(spec.spots ?? {}).filter(([id]) => !wishes.some(wish => wish.ref === leadOf(board, parts, id))));
		const next: BoardSpec = { ...spec, spots, ...!same && { width, height } };
		const done: Arranged = { layout, outline, same };
		const drc = await layDown(ctx, next, done, 2, step, warnings, trial);
		const real = copperScore(workspace.snapshot!.board!);
		const worse = mode === 'if-better' && !smaller && !now.open.length && costOf(real) > costOf(now) * 1.05;
		if (!drc?.passed || worse) {
			if (!same)
				await cut(w, h);
			const back: Arranged = { layout: { ...made, requests: [...hold.values()], unplaced: [] }, outline: old, same };
			const again = await layDown(ctx, spec, back, 3, step, [], asWas);
			await finishUp(ctx, spec, step, []);
			workspace.good = good;
			return { applied: false, reason: drc?.passed ? 'On the real board the wires came out longer than before, so it was put back as it was.' : 'The checks failed on the real board that way, so it was put back as it was.', putBackClean: !!again?.passed, ...!drc?.passed && { failed: drc?.categories.map(c => ({ name: c.name, count: c.count, samples: c.samples.slice(0, 2) })) }, ...compare };
		}
		await finishUp(ctx, next, step, warnings);
		remember(ctx, { ...next, width: spec.width, height: spec.height }, done);
		const built = report(ctx, done, { drc, warnings, redrawn: [], scale: 1 });
		const live = workspace.snapshot!.board!;
		const result = { applied: true, clean: built.clean, ...printedOf(spec, warnings), before: now, after: { size: `${built.size[0]} × ${built.size[1]} mm`, ...built.route }, moved: compare.moved, layout: describePlaces(live, parts, roles, nameOf, built.reserved), ...warnings.length && { warnings } };
		if (ctx.vision === false)
			return result;
		const picture = await layoutTools.find(t => t.name === 'get_layout')!.run(ctx, {}).catch(() => undefined);
		return picture instanceof WithImages ? new WithImages({ ...result, picture: 'attached below' }, picture.images) : result;
	}
	finally {
		workspace.batchApproved = before;
	}
}

export const boardTools: Tool[] = [
	{
		name: 'make_board',
		group: 'bricks',
		write: true,
		description: 'Turn a brick design that plan_bricks accepted into a finished board in ONE call: draws the schematic (or only what changed since last time), makes the PCB, picks a size, places every part (USB at the edge facing out, antenna clear, buttons and knobs reachable, room for the plugged-in screen, light sensor away from the lights), prints words, pours ground, routes and runs DRC. Always use this instead of update_pcb, place_parts, arrange, route_board and so on for a board made of bricks: it takes a few minutes. The result says in words where everything ended up. To change the design (bigger, another shape, one more brick, other words) call it again with the whole design and the change: parts that are not in the way stay where they are. To tune positions use adjust_board. For a schematic that is not made of bricks (drawn with draw_block, or the user\'s own) pass from_sheet: true instead of instances: same placement, routing and checks.',
		input: {
			type: 'object',
			properties: {
				...designSchema,
				shape: { type: 'string', enum: [...PRESET_SHAPES, 'image'], description: 'Outline; default rounded-rect. image traces the user\'s picture' },
				image: { type: 'string', description: 'shape image: picture file path' },
				width: { type: 'number', description: 'mm. Leave out width and height unless the user gave a size: the smallest size that fits is chosen' },
				height: { type: 'number', description: 'mm' },
				layers: { type: 'number', description: 'Copper layers, 2 (default) or 4. 4 gives a whole inner layer of unbroken ground, wider room for heavy wires and shorter signals: right for motor drivers with current sensing, switching supplies next to analog parts, fast buses, or a dense board that does not route cleanly on 2. It usually costs more to make, so take 4 when the user asked for it or the circuit is one of these, and say so in one sentence. Simple boards stay at 2.' },
				fixed_size: { type: 'boolean', description: 'Only when the user said the size must not change (it has to fit a case). A size you picked yourself is a starting point: leave this out, and a board that does not route is made a few percent larger by itself' },
				title: { type: 'string', description: 'Words printed large on the board, at most 24 characters' },
				author: { type: 'string', description: 'Small signature, only a name the user asked for' },
				lights: { type: 'string', enum: ['ring', 'row'], description: 'LED chain along the edge or in rows at the top; default ring on shaped boards, row on rectangles' },
				spots: { type: 'object', description: `Only for places the user asked for: brick id (from_sheet: designator) to ${SPOTS.join(' | ')}, e.g. {"btn":"left"}` },
				from_sheet: { type: 'boolean', description: 'true: the schematic was not made of bricks (you drew it with draw_block, or it is the user\'s own). Leave out instances and links; the framed blocks on the sheet become the groups that stay together. Existing placement and routing on the PCB are redone' },
				amps: { type: 'object', description: 'With from_sheet: nets that carry more than about 0.5 A and how much, e.g. {"VM":3,"PHASE_A":2,"SW":1.5}. They get tracks wide enough and short; leave it out only when nothing on the board draws that much' },
			},
		},
		run: (ctx, input) => makeBoard(ctx, input),
	},
	{
		name: 'adjust_board',
		group: 'bricks',
		write: true,
		description: 'Improve the placement of a board make_board made. You say what should go where and why it is better for this thing; the tool fits it in (the brick\'s small parts follow, parts in the way make room, everything else stays), routes a trial copy in memory in seconds, compares it with the board as it is, and only changes the real board when the new version connects cleanly and is not worse. Use it for what fixed rules cannot know: how the thing is held and used, a sensor away from heat or light, controls in reach and not under the screen, a long wire that a swap would shorten, wasted space. Coordinates are mm from the bottom-left corner, as in layout from make_board. Also use it when the user asks to move something.',
		input: {
			type: 'object',
			properties: {
				moves: {
					type: 'array',
					description: 'Parts to move; put moves that belong together (such as a swap) in one call',
					items: {
						type: 'object',
						properties: {
							part: { type: 'string', description: 'Brick id such as "btn" (its main part, small parts follow), a designator such as "D3", or "title" for the printed words' },
							x: { type: 'number', description: 'Centre, mm; the nearest free place is used' },
							y: { type: 'number' },
							angle: { type: 'number', description: '0, 90, 180 or 270; leave out to let the wiring decide' },
							near: { type: 'string', description: 'Or: next to this brick or designator' },
							side: { type: 'string', enum: SPOTS, description: 'Or: towards this side; a plug faces out there' },
						},
						required: ['part'],
					},
				},
				width: { type: 'number', description: 'New board width in mm, e.g. to trim empty space; rounded rectangles only' },
				height: { type: 'number', description: 'New board height in mm' },
				back: { type: 'boolean', description: 'true: forget the edits since the last version that passed every check and put that version back exactly (places and copper); give nothing else' },
				apply: { type: 'string', enum: [...APPLY], description: 'if-better (default); always: the user asked for it, or it is better to use even with longer wires (it must still connect cleanly); never: only report' },
			},
		},
		run: (ctx, input) => adjustBoard(ctx, input),
	},
];
