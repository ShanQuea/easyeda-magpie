import type { DrcResult } from '@jlc-magpie/agent';
import { isConnectionError } from '@jlc-magpie/agent';
import { log, timed } from './log';
import { boardSchematic, openSchematic } from './netlist';
import { assertActivePcb, boardPcb, wakeUp } from './pcb-edit';
import { forgetProject } from './project';

const SAMPLES = 8;

export async function runDrc(reloadOnConnectionError = false): Promise<DrcResult> {
	const pcb = await boardPcb();
	if (!pcb)
		throw new Error('这个工程没有 PCB / No PCB in this project');
	if ((await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => undefined))?.uuid !== pcb)
		await timed('open pcb', eda.dmt_EditorControl.openDocument(pcb), 30_000);
	await wakeUp();
	const first = await checkPcbDrc(pcb);
	if (!hasConnectionErrors(first))
		return first;
	await assertActivePcb(pcb);
	await wakeUp(true, true);
	const refreshed = await checkPcbDrc(pcb);
	if (!hasConnectionErrors(refreshed))
		return refreshed;
	if (reloadOnConnectionError === true)
		return reloadAndCheck(pcb, refreshed);

	const page = (await boardSchematic())?.page[0]?.uuid;
	if (!page || !eda.dmt_EditorControl?.openDocument)
		return refreshed;
	await assertActivePcb(pcb);
	await timed('activate linked schematic', eda.dmt_EditorControl.openDocument(page), 30_000);
	const active = (await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid;
	if (active === pcb)
		return refreshed;
	if (active !== page)
		throw new Error('检查期间切换了文档 / The active document changed during DRC');
	await timed('reactivate PCB', eda.dmt_EditorControl.openDocument(pcb), 30_000);
	await assertActivePcb(pcb);
	await wakeUp();
	return checkPcbDrc(pcb);
}

async function reloadAndCheck(pcb: string, previous: DrcResult): Promise<DrcResult> {
	try {
		const editor = eda.dmt_EditorControl;
		const documentInfo = () => eda.dmt_SelectControl.getCurrentDocumentInfo();
		const doc = await documentInfo();
		if (doc?.uuid !== pcb || !doc.tabId || !editor?.closeDocument || !eda.pcb_Document.save)
			throw new Error('Cannot safely save and reopen the active PCB tab');
		if (!await timed('save PCB before DRC reload', eda.pcb_Document.save(), 30_000))
			throw new Error('EasyEDA did not confirm the PCB save');
		const saved = await documentInfo();
		if (saved?.tabId !== doc.tabId || saved.uuid !== pcb || saved.parentProjectUuid !== doc.parentProjectUuid)
			throw new Error('The active tab changed after saving');
		if (!await timed('close PCB tab for DRC', editor.closeDocument(doc.tabId), 30_000))
			throw new Error('EasyEDA did not confirm closing the PCB tab');
		forgetProject();
		const reopened = await timed('reopen PCB tab for DRC', editor.openDocument(pcb), 30_000);
		if (!reopened)
			throw new Error('EasyEDA could not reopen the saved PCB');
		for (let attempt = 0; attempt < 20; attempt++) {
			const current = await documentInfo();
			if (current?.tabId === reopened && current.uuid === pcb && current.parentProjectUuid === doc.parentProjectUuid) {
				await wakeUp();
				return { ...await checkPcbDrc(pcb), reload: { status: 'completed', before: previous.total } };
			}
			await new Promise(resolve => setTimeout(resolve, 250));
		}
		throw new Error('EasyEDA did not reactivate the saved PCB');
	}
	catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		log(`DRC reload: ${message}`);
		return { ...previous, reload: { status: 'failed', before: previous.total, message } };
	}
}

function hasConnectionErrors(result: DrcResult): boolean {
	return result.categories.some(category => isConnectionError(category.name));
}

async function checkPcbDrc(pcb: string): Promise<DrcResult> {
	await assertActivePcb(pcb);
	const tree = await timed('drc', eda.pcb_Drc.check(true, true, true), 5 * 60_000);
	await assertActivePcb(pcb);
	if (!Array.isArray(tree))
		throw new Error('嘉立创未返回 PCB DRC 结果 / EasyEDA returned no PCB DRC results');
	log(`drc raw: ${JSON.stringify(tree).slice(0, 3000)}`);
	return summarizeDrc(tree);
}

export async function runSchematicDrc(): Promise<DrcResult> {
	await openSchematic();
	const tree = await timed('schematic drc', eda.sch_Drc.check(true, false, true), 3 * 60_000);
	log(`sch drc raw: ${JSON.stringify(tree).slice(0, 3000)}`);
	return summarizeDrc(tree);
}

export function summarizeDrc(tree: unknown): DrcResult {
	const groups = new Map<string, { count: number; samples: string[]; spots: Array<{ ids: string[]; x?: number; y?: number }>; nets: Record<string, number>; objectIds: Set<string> }>();
	const add = (category: string, leaf: unknown) => {
		const g = groups.get(category) ?? { count: 0, samples: [], spots: [], nets: {}, objectIds: new Set<string>() };
		g.count++;
		if (g.samples.length < SAMPLES) {
			g.samples.push(describe(leaf));
			g.spots.push(spotOf(leaf));
		}
		const entry = leaf as { net?: unknown; netName?: unknown; obj1?: DrcObject; obj2?: DrcObject; objs?: unknown } | undefined;
		if (Array.isArray(entry?.objs)) {
			for (const id of entry.objs) {
				if (typeof id === 'string' && id.length && g.objectIds.size < 64)
					g.objectIds.add(id);
			}
		}
		const nets = new Set<unknown>([entry?.net, entry?.netName]);
		if (isConnectionError(category)) {
			for (const object of [entry?.obj1, entry?.obj2]) {
				nets.add(object?.net ?? object?.netName);
				if (typeof object?.suffix === 'string' && /track|via|走线|导线|过孔/i.test(object.typeName ?? ''))
					nets.add(/^\s*\(([^()]+)\)\s*:/.exec(object.suffix)?.[1]);
			}
		}
		for (const net of nets) {
			if (typeof net === 'string' && net.trim() && !Object.hasOwn(Object.prototype, net.trim()))
				g.nets[net.trim()] = (g.nets[net.trim()] ?? 0) + 1;
		}
		groups.set(category, g);
	};
	const walk = (node: unknown, category: string | undefined) => {
		if (Array.isArray(node)) {
			for (const n of node)
				walk(n, category);
			return;
		}
		if (node && typeof node === 'object') {
			const o = node as Record<string, unknown>;
			const name = [o.name, o.title, o.ruleName, o.errorType, o.type, o.label].find(v => typeof v === 'string' && v) as string | undefined;
			const children = [o.children, o.list, o.errors, o.items, o.subItems, o.data].find(Array.isArray) as unknown[] | undefined;
			const connectionName = [name, o.errorObjType].find((value): value is string => typeof value === 'string' && isConnectionError(value));
			const group = category && isConnectionError(category) ? category : connectionName ?? category ?? name ?? 'other';
			if (children) {
				walk(children, group);
				return;
			}
			add(group, node);
			return;
		}
		if (node !== undefined && node !== null)
			add(category ?? 'other', node);
	};
	walk(tree, undefined);
	const categories = [...groups].map(([name, g]) => ({
		name,
		count: g.count,
		samples: g.samples,
		...Object.keys(g.nets).length && { nets: g.nets },
		...g.spots.some(s => s.ids.length || s.x !== undefined) && { spots: g.spots },
		...g.objectIds.size && { objectIds: [...g.objectIds] },
	}));
	return { passed: !categories.length, total: categories.reduce((s, c) => s + c.count, 0), categories };
}

/** PCB 画布坐标的单位是 10mil */
const CANVAS_MM = 0.254;

function spotOf(leaf: unknown): { ids: string[]; x?: number; y?: number } {
	const e = leaf as { obj1?: unknown; objs?: unknown; pos?: { x?: unknown; y?: unknown } } | undefined;
	const ids = Array.isArray(e?.objs) ? e.objs.filter((id): id is string => typeof id === 'string' && !!id) : [];
	return { ids, ...e?.obj1 !== undefined && typeof e.pos?.x === 'number' && typeof e.pos.y === 'number' && { x: e.pos.x * CANVAS_MM, y: e.pos.y * CANVAS_MM } };
}

interface DrcObject { typeName?: string; suffix?: string; net?: unknown; netName?: unknown }

function describe(leaf: unknown): string {
	const e = leaf as { errorObjType?: string; obj1?: { typeName?: string; suffix?: string }; obj2?: { typeName?: string; suffix?: string }; layer?: string; explanation?: { param?: Record<string, string> }; pos?: { x: number; y: number } };
	if (e && typeof e === 'object' && e.obj1) {
		const obj = (o?: { typeName?: string; suffix?: string }) => o ? `${o.typeName ?? ''}${o.suffix ?? ''}`.trim() : '';
		const p = e.explanation?.param;
		const measured = p?.minDistance ? ` ${p.minDistance}${p.shouldBe ? `, should be ${p.shouldBe}` : ''}` : '';
		const at = e.pos ? ` at (${e.pos.x.toFixed(1)}, ${e.pos.y.toFixed(1)})` : '';
		return `${e.errorObjType ?? ''}: ${obj(e.obj1)}${e.obj2 ? ` - ${obj(e.obj2)}` : ''}${measured}${e.layer ? ` on ${e.layer}` : ''}${at}`;
	}
	const text = typeof leaf === 'string' ? leaf : JSON.stringify(leaf);
	return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}
