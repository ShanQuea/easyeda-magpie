import type { Snapshot } from '@jlc-magpie/model';
import type { ManufacturingKind, PartCandidate } from './host';
import type { ConnectorRef } from './interconnect';
import type { Assembly, MfgOptions } from './manufacturing-check';
import type { PartLifecycle } from './selection';
import type { Tool, ToolContext } from './tools';
import { parseJlcNetlist } from '@jlc-magpie/source';
import { checkInterconnects } from './interconnect';
import { checkManufacturing } from './manufacturing-check';
import { decodeEdaText, fromBase64, jlcBom, jlcCpl, silkLabels, toBase64 } from './manufacturing-files';
import { findMcus, pinMap } from './pin-map';
import { needsLifecycleReview, partLifecycle } from './selection';
import { userSupplied } from './stock';

const str = (description: string) => ({ type: 'string', description });
const ASSEMBLY: Assembly[] = ['none', 'economic', 'standard'];
const KINDS: ManufacturingKind[] = ['gerber', 'bom', 'pickPlace'];
const LIFECYCLE_LOOKUPS = 12;

function hostCan(ctx: ToolContext, method: 'manufacturingFiles' | 'saveFiles' | 'listBoards' | 'readBoardNetlist' | 'readProject' | 'searchParts'): boolean {
	const host = ctx.workspace.host;
	return typeof host[method] === 'function' && host.supports?.(method) !== false;
}

async function lifecycles(ctx: ToolContext, snapshot: Snapshot): Promise<MfgOptions['lifecycle']> {
	if (!hostCan(ctx, 'searchParts'))
		return undefined;
	const seen = new Set<string>();
	const targets = snapshot.components.filter((c) => {
		if (!c.inBom || !c.lcsc || seen.has(c.lcsc) || partLifecycle(c).status !== 'unknown' || !needsLifecycleReview({ mpn: c.mpn, description: c.description, specs: c.params }))
			return false;
		seen.add(c.lcsc);
		return true;
	}).slice(0, LIFECYCLE_LOOKUPS);
	const out: Record<string, { status: PartLifecycle; evidence?: string }> = {};
	await Promise.all(targets.map(async (c) => {
		try {
			const found: PartCandidate | undefined = (await ctx.workspace.host.searchParts({ lcsc: c.lcsc, limit: 3 })).find(p => p.lcsc === c.lcsc);
			if (found)
				out[c.lcsc!] = partLifecycle(found);
		}
		catch {}
	}));
	return out;
}

export async function runManufacturingCheck(ctx: ToolContext, input: Record<string, unknown>) {
	const assembly = ASSEMBLY.includes(input.assembly as Assembly) ? input.assembly as Assembly : (ctx.workspace.assembly === 'double' ? 'standard' : 'economic');
	const { snapshot, report } = input.refresh === false ? await ctx.workspace.current() : { report: await ctx.workspace.refresh(), snapshot: ctx.workspace.snapshot! };
	let silk: MfgOptions['silk'];
	if (snapshot.board && hostCan(ctx, 'readProject')) {
		try {
			const source = await ctx.workspace.host.readProject!();
			silk = source ? silkLabels(source, snapshot.board) : undefined;
		}
		catch {}
	}
	const lifecycle = input.lifecycle === false ? undefined : await lifecycles(ctx, snapshot);
	return checkManufacturing(snapshot, report, {
		assembly,
		locale: ctx.locale,
		quantity: typeof input.quantity === 'number' ? input.quantity : undefined,
		maskColor: ['green', 'black', 'white', 'other'].includes(String(input.maskColor)) ? input.maskColor as MfgOptions['maskColor'] : undefined,
		silk,
		lifecycle,
		userSupplied: [...userSupplied(ctx.workspace)],
	});
}

/** 读工程里每块板的网表 */
export async function boardSnapshots(ctx: ToolContext, only?: string[]): Promise<Array<{ board: string; snapshot: Snapshot }>> {
	if (!hostCan(ctx, 'listBoards') || !hostCan(ctx, 'readBoardNetlist'))
		throw new Error('This host cannot read other boards\' netlists');
	const host = ctx.workspace.host;
	const boards = (await host.listBoards!()).filter(b => b.schematic && (!only?.length || only.some(n => n === b.board || n === b.pcb || n === b.schematic)));
	const out: Array<{ board: string; snapshot: Snapshot }> = [];
	// 一块一块读：要切文档，不能并发
	for (const b of boards) {
		const { text, board } = await host.readBoardNetlist!(b.board);
		out.push({ board, snapshot: parseJlcNetlist(text, board) });
	}
	return out;
}

export function parsePairs(raw: unknown): Array<{ a: ConnectorRef; b: ConnectorRef }> {
	if (!Array.isArray(raw))
		return [];
	const ref = (s: string): ConnectorRef => {
		const [board, part] = s.split(':').map(x => x.trim());
		if (!board || !part)
			throw new Error(`Connector "${s}" must be written as Board:Ref`);
		return { board, ref: part };
	};
	return raw.map((p) => {
		if (typeof p === 'string') {
			const [a, b] = p.split('=');
			if (!a || !b)
				throw new Error(`Pair "${p}" must be written as BoardA:J1=BoardB:J2`);
			return { a: ref(a), b: ref(b) };
		}
		const o = p as { a?: ConnectorRef; b?: ConnectorRef };
		if (!o.a?.board || !o.a.ref || !o.b?.board || !o.b.ref)
			throw new Error('Each pair needs a and b with board and ref');
		return { a: o.a, b: o.b };
	});
}

const encoder = new TextEncoder();

export const manufacturingTools: Tool[] = [
	{
		name: 'check_manufacturing',
		group: 'manufacturing',
		description: 'Read-only pre-order review of the current board against JLCPCB standard PCB/PCBA capabilities: track width, drills, annular rings, hole spacing, copper to edge, solder-mask dams, designator silkscreen on pads, board size/thickness/layers, fine pitch, bottom-side and THT parts, fiducials, polarity reminders; BOM sourcing (stock, basic/extended, lifecycle) and a COST ADVISORY (extended parts with a verified basic equivalent; suggestions only, never applied automatically); CPL sanity (odd angles, origin away from pad centre, BOM parts missing on the PCB). Capability values carry verified=false when they are typical values not published by JLC; say so when you quote them. Does not quote prices. Run run_drc separately for full clearance checks.',
		input: {
			type: 'object',
			properties: {
				assembly: { type: 'string', enum: ASSEMBLY, description: 'none (bare PCB), economic (default; single-sided) or standard PCBA' },
				quantity: { type: 'number', description: 'Boards to build, for the stock check (default 1)' },
				maskColor: { type: 'string', enum: ['green', 'black', 'white', 'other'], description: 'Solder mask colour (black/white need wider mask dams)' },
				lifecycle: { type: 'boolean', description: 'Look up lifecycle of key parts in the library (default true, at most 12 lookups)' },
			},
		},
		run: runManufacturingCheck,
	},
	{
		name: 'export_manufacturing',
		group: 'manufacturing',
		description: 'Export the current PCB\'s fabrication and assembly files through EasyEDA: Gerber zip, BOM converted to JLC columns (Comment, Designator, Footprint, JLCPCB Part #) and pick-and-place/CPL converted to JLC columns (Designator, Mid X, Mid Y, Layer, Rotation), as UTF-8 CSV. CLI: written to the folder given (default: next to the project). Extension: one zip through the save dialog. The user is asked to confirm. Returns file names, paths and sizes. Does not place orders or quote prices. Run check_manufacturing first.',
		input: {
			type: 'object',
			properties: {
				folder: str('Output folder (CLI/MCP only); default is next to the project'),
				kinds: { type: 'array', items: { type: 'string' }, description: 'Subset of gerber, bom, pickPlace (default all)' },
			},
		},
		async run(ctx, input) {
			if (!hostCan(ctx, 'manufacturingFiles') || !hostCan(ctx, 'saveFiles'))
				throw new Error('This host cannot export manufacturing files');
			const kinds = Array.isArray(input.kinds) && input.kinds.length ? (input.kinds as string[]).filter((k): k is ManufacturingKind => KINDS.includes(k as ManufacturingKind)) : KINDS;
			if (!kinds.length)
				throw new Error(`kinds must be among ${KINDS.join(', ')}`);
			const folder = typeof input.folder === 'string' && input.folder.trim() ? input.folder.trim() : undefined;
			const zh = ctx.locale === 'zh';
			const what = kinds.map(k => k === 'gerber' ? 'Gerber' : k === 'bom' ? 'BOM' : zh ? '坐标文件' : 'CPL').join(' + ');
			if (!await ctx.workspace.host.confirm([zh ? `导出 ${what}${folder ? ` 到 ${folder}` : ''}` : `Export ${what}${folder ? ` to ${folder}` : ''}`]))
				return { cancelled: true };
			const raw = await ctx.workspace.host.manufacturingFiles!(kinds);
			const files: Array<{ name: string; data: string }> = [];
			const notes: string[] = [];
			for (const f of raw) {
				if (f.kind === 'gerber') {
					files.push({ name: f.name, data: f.data });
					continue;
				}
				const text = decodeEdaText(fromBase64(f.data));
				const base = f.name.replace(/\.[^.]+$/, '');
				if (f.kind === 'bom') {
					const { csv, lines } = jlcBom(text);
					files.push({ name: `${base}_JLC.csv`, data: toBase64(encoder.encode(csv)) });
					notes.push(`BOM: ${lines} lines`);
				}
				else {
					const { csv, parts, bottom } = jlcCpl(text);
					files.push({ name: `${base.replace(/^PickAndPlace/, 'CPL')}_JLC.csv`, data: toBase64(encoder.encode(csv)) });
					notes.push(`CPL: ${parts} parts${bottom ? `, ${bottom} on the bottom` : ''}`);
				}
			}
			const saved = await ctx.workspace.host.saveFiles!(files, folder);
			return {
				saved,
				notes,
				next: 'Upload the Gerber zip on jlcpcb.com, then the BOM and CPL for assembly, and check the placement preview. Prices come from the JLCPCB order page only.',
			};
		},
	},
	{
		name: 'export_pin_map',
		group: 'manufacturing',
		description: 'From the schematic, build the MCU pin assignment table (pin, name, net, role, what it connects to) and a firmware header pins.h with #defines and comments (power/ground/NC pins listed as comments). STM32/GD32 get CubeMX-style GPIO_Port/Pin macros and a pin list; ESP32 gets GPIO_NUM_x macros and an ESP-IDF GPIO list. Unnamed nets fall back to the pin name. Set save to write the files (CLI: next to the project or into folder; the user is asked to confirm).',
		input: {
			type: 'object',
			properties: {
				ref: str('MCU designator; default the largest recognisable MCU'),
				save: { type: 'boolean', description: 'Also write pins.h (and the CubeMX/ESP-IDF list) to disk' },
				folder: str('Output folder when saving (CLI/MCP)'),
			},
		},
		async run(ctx, input) {
			const { snapshot } = await ctx.workspace.current();
			const mcus = findMcus(snapshot);
			const ref = typeof input.ref === 'string' && input.ref ? input.ref : mcus[0];
			if (!ref)
				throw new Error('No MCU recognised in the schematic; pass ref');
			const map = pinMap(snapshot, ref);
			const result: Record<string, unknown> = { ...map, otherMcus: mcus.filter(m => m !== ref) };
			if (input.save) {
				if (!hostCan(ctx, 'saveFiles'))
					throw new Error('This host cannot save files');
				const folder = typeof input.folder === 'string' && input.folder.trim() ? input.folder.trim() : undefined;
				const files = [{ name: `pins_${ref}.h`, data: toBase64(encoder.encode(map.header)) }];
				if (map.extra)
					files.push({ name: `pins_${ref}_${map.extra.kind}.tsv`, data: toBase64(encoder.encode(map.extra.text)) });
				if (await ctx.workspace.host.confirm([`${ctx.locale === 'zh' ? '写入' : 'Write'} ${files.map(f => f.name).join(', ')}${folder ? ` → ${folder}` : ''}`]))
					result.saved = await ctx.workspace.host.saveFiles!(files, folder);
				else
					result.saved = 'cancelled';
			}
			return result;
		},
	},
	{
		name: 'check_interconnects',
		group: 'manufacturing',
		description: 'Read-only multi-board check: reads every board\'s schematic netlist in the project, pairs connectors that mate between boards (user pairs, else same pin count with matching net names), and compares pin by pin: ground present, power rails at the same voltage, TX↔RX crossed (expected swap), names consistent, one-side-open pins. Tries straight and reversed pin order. Reports mismatches and unmatched connectors (likely external interfaces).',
		input: {
			type: 'object',
			properties: {
				pairs: { type: 'array', items: { type: 'string' }, description: 'Known mating pairs, e.g. ["Board1:J3=Board2:J1"]' },
				boards: { type: 'array', items: { type: 'string' }, description: 'Limit to these boards (board, PCB or schematic names)' },
			},
		},
		async run(ctx, input) {
			const boards = await boardSnapshots(ctx, Array.isArray(input.boards) ? input.boards.map(String) : undefined);
			if (boards.length < 2)
				return { boards: boards.map(b => b.board), note: 'Fewer than two boards with a schematic; nothing to compare' };
			return { boards: boards.map(b => b.board), ...checkInterconnects(boards, parsePairs(input.pairs)) };
		},
	},
];
