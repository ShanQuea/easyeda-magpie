import type { Board, Component, Locale, ReviewReport, Snapshot, Unit } from '@jlc-magpie/model';
import type { GuidanceSubagentRequest, GuidanceSummary, GuidanceTranscriptMessage } from './documents';
import type { StepResult } from './fix';
import type { DesignHost, PartCandidate } from './host';
import type { BoardSwitch, MemoryScope } from './session-tools';
import type { ToolGroup } from './tool-groups';
import type { Workspace } from './workspace';
import { planSatellites } from '@jlc-magpie/core';
import { formatQuantity, parseQuantity } from '@jlc-magpie/model';
import { arrangeTools } from './arrange-tools';
import { blockTools } from './block-tools';
import { rerouteHint } from './board-view';
import { boardTools } from './brick-build';
import { brickTools } from './brick-tools';
import { vetTools } from './brick-vet';
import { calcTools } from './calc-tools';
import { communityTools } from './community-tools';
import { documentTools } from './document-tools';
import { applySteps, describeStep, planFix } from './fix';
import { flashTools } from './flash-tools';
import { giftTools } from './gift-tools';
import { guideTools } from './guides';
import { layoutTools } from './layout-tools';
import { manufacturingTools } from './manufacturing-tools';
import { measureTools } from './measure-tools';
import { routeTools } from './route-tools';
import { comparePartCandidates, isDeprecatedLifecycle, lifecycleWarning, partLifecycle } from './selection';
import { sessionTools } from './session-tools';
import { shapeTools } from './shape-tools';
import { simTools } from './sim-tools';
import { availability, ownNote, ownPartOf, stockGate, stockNote, userSupplied } from './stock';
import { strategyTools } from './strategy';
import { repairTrackTool } from './track-repair';
import { trackTools } from './track-tools';

export interface ToolContext {
	workspace: Workspace;
	locale: Locale;
	vision?: boolean;
	analyzeDatasheet?: (
		request: GuidanceSubagentRequest,
		onProgress?: (message: string) => void,
		onTranscript?: (message: GuidanceTranscriptMessage) => void,
		loadPages?: (textPages: number[], figurePages: number[]) => Promise<GuidanceSubagentRequest['document']>,
		onDelta?: (message: GuidanceTranscriptMessage) => void,
	) => Promise<GuidanceSummary>;
	signal?: AbortSignal;
	onProgress?: (message: string) => void;
	onSubagentMessage?: (message: GuidanceTranscriptMessage) => void;
	onSubagentDelta?: (message: GuidanceTranscriptMessage) => void;
	loadTools?: (groups: string[]) => { loaded: string[]; tools: string[] };
	onRemember?: (scope: MemoryScope, text: string) => Promise<void>;
	onSwitchBoard?: (board: string, reason: string) => Promise<BoardSwitch>;
}

export interface ObjectSchema {
	type: 'object';
	properties: Record<string, { type: string; description?: string; items?: { type: string; properties?: Record<string, unknown>; required?: string[] }; enum?: string[] }>;
	required?: string[];
}

export interface Tool {
	name: string;
	description: string;
	input: ObjectSchema;
	/** 参数常被叫错的名字 → 正名 */
	also?: Record<string, string>;
	/** 会改图 */
	write?: boolean;
	group?: ToolGroup;
	run: (ctx: ToolContext, input: Record<string, unknown>) => Promise<unknown>;
}

const VALUE_UNIT: Partial<Record<string, Unit>> = { resistor: 'Ω', capacitor: 'F', inductor: 'H', ferrite: 'Ω' };

const str = (description: string) => ({ type: 'string', description });
const obj = (description: string) => ({ type: 'object', description });
const strList = (description: string) => ({ type: 'array', items: { type: 'string' }, description });
const round = (v: number) => Number(v.toFixed(2));
const toMil = (mm: number) => Math.round(mm / 0.0254 * 100) / 100;

export const tools: Tool[] = [
	{
		name: 'review_design',
		description: 'Re-read the schematic (and the PCB when available, see "pcb") and run the jlc-magpie rule checks. The first call returns everything: findings (id, rule, refs, nets, optional fix), power tree, BOM stats and the basis of each rule that fired. Later calls return only what changed since the last call (new findings, ids of resolved ones, count unchanged) unless full is true. Call it first, and again after any change.',
		input: { type: 'object', properties: { full: { type: 'boolean', description: 'Return the full report instead of the changes' } } },
		async run({ workspace, locale }, { full }) {
			const report = await workspace.refresh();
			if (!full && workspace.reported)
				return { ...delta(workspace, report, locale), pcb: workspace.boardStatus };
			const summary = summarize(report, locale);
			workspace.reported = new Set(summary.findings.map(f => f.id));
			return { ...summary, online: onlineStatus(workspace, report), pcb: workspace.boardStatus };
		},
	},
	{
		name: 'get_component',
		description: 'Get one component by designator: value, MPN, LCSC part number, JLCPCB part class, footprint, datasheet URL, library parameters and the net on every pin.',
		input: { type: 'object', properties: { ref: str('Designator, e.g. U2') }, required: ['ref'] },
		async run({ workspace }, { ref }) {
			const { snapshot } = await workspace.current();
			const c = snapshot.components.find(c => c.ref === ref);
			if (!c)
				throw new Error(`No component ${String(ref)}`);
			return { ...c, value: c.value && formatQuantity(c.value) };
		},
	},
	{
		name: 'get_net',
		description: 'List every pin connected to a net, plus the net voltage if known.',
		input: { type: 'object', properties: { net: str('Net name, e.g. +3V3') }, required: ['net'] },
		async run({ workspace }, { net }) {
			const { snapshot, report } = await workspace.current();
			const pins = pinsOn(snapshot, String(net));
			if (!pins.length)
				throw new Error(`No net ${String(net)}`);
			const rail = report.insights.rails.find(r => r.net === net);
			return { net, voltage: rail && formatQuantity(rail.voltage), pins };
		},
	},
	{
		name: 'search_parts',
		description: 'Search the EasyEDA / LCSC part library. When several searches are independent, issue them together in the same turn so they can run concurrently. Results include specs, datasheet, live JLCPCB assembly stock and lifecycle evidence when available; out-of-stock parts are listed last and marked. Between equivalent parts choose one in stock BEFORE reading its datasheet or drawing it. Out of stock never means forbidden: when the user named the part or nothing else fits, use it; reading or drawing it asks the user whether to go on with it. Lifecycle unknown means unverified, not active. Prefer active parts with adequate specs; do not select NRND/obsolete parts for a new design without explicit user approval. Use value + footprint only for true drop-in candidates; check symbol pins and footprint before drawing.',
		input: {
			type: 'object',
			properties: {
				value: str('e.g. 10kΩ, 100nF'),
				footprint: str('e.g. R0603'),
				lcsc: str('LCSC number, e.g. C25804'),
				mpn: str('Exact manufacturer part number, e.g. 0603WAF1001T5E'),
				keyword: str('Free text'),
			},
		},
		async run({ workspace }, input) {
			const parts = (await workspace.host.searchParts({ ...input as Record<string, string>, limit: 50 }))
				.sort(comparePartCandidates)
				.slice(0, 10);
			const stock = await availability(workspace, parts.map(p => p.lcsc), parts);
			// 「我的料」里的最前，缺货的最后
			const rank = (p: PartCandidate) => ownPartOf(workspace, p.lcsc) ? -1 : ['out-of-stock', 'not-offered'].includes(stock.get(p.lcsc.toUpperCase())?.status ?? '') ? 1 : 0;
			return parts
				.sort((a, b) => rank(a) - rank(b))
				.map((part) => {
					const a = stock.get(part.lcsc.toUpperCase());
					const own = ownPartOf(workspace, part.lcsc);
					return {
						...part,
						lifecycle: partLifecycle(part).status,
						...a?.stock !== undefined && { stock: a.stock },
						...own ? { userParts: ownNote(own) } : stockNote(a) && { availability: stockNote(a) },
					};
				});
		},
	},
	{
		name: 'keep_out_of_stock',
		description: 'Record that the user decided to keep parts JLCPCB has no stock of (they will wait for stock, or buy and solder them). Call it only after the user said so in their own words; reading and drawing these parts then goes ahead without asking again, and the pre-order check no longer counts them as errors.',
		input: { type: 'object', properties: { lcsc: strList('LCSC numbers, e.g. ["C16581"]') }, required: ['lcsc'] },
		async run({ workspace }, { lcsc }) {
			const codes = asList(lcsc).map(c => c.trim().toUpperCase());
			const bad = codes.filter(c => !/^C\d+$/.test(c));
			if (!codes.length || bad.length)
				throw new Error(`Give LCSC numbers such as C16581${bad.length ? `; not valid: ${bad.join(', ')}` : ''}`);
			const own = userSupplied(workspace);
			codes.forEach(c => own.add(c));
			return { kept: codes };
		},
	},
	{
		name: 'locate',
		description: 'Select and zoom to components and/or nets so the user can see them: on the PCB when the PCB is open, otherwise on the schematic.',
		input: { type: 'object', properties: { refs: strList('Designators'), nets: strList('Net names') } },
		async run({ workspace }, { refs, nets }) {
			return { found: await workspace.host.locate({ refs: asList(refs), nets: asList(nets) }) };
		},
	},
	...measureTools,
	...documentTools,
	...blockTools,
	...brickTools,
	...boardTools,
	...vetTools,
	...communityTools,
	...shapeTools,
	...simTools,
	...flashTools,
	...giftTools,
	...layoutTools,
	...arrangeTools,
	...routeTools,
	repairTrackTool,
	...strategyTools,
	...trackTools,
	...guideTools,
	...sessionTools,
	...calcTools,
	...manufacturingTools,
	{
		name: 'ask_user',
		description: 'Ask the user to decide through a choice dialog (in the terminal it is an arrow-key picker; the user can always type their own answer instead). Pass up to 4 related decisions at once in questions, each with 2 to 4 short options, your recommendation first and marked as recommended, and a description that says the trade-off. Never use this to replace a write tool\'s required confirmation. Returns the chosen label or typed text for each question.',
		input: {
			type: 'object',
			properties: {
				questions: { type: 'array', items: { type: 'object' }, description: '1 to 4 questions asked one after another, e.g. [{"question":"How does the battery connect?","options":[{"label":"JST-PH2.0 2P (recommended)","description":"Fits 103450 pouch cells, smallest board"},{"label":"18650 holder","description":"Easy to swap, board at least 80mm long"}]}]' },
				question: str('Single-question form: the question, one sentence'),
				options: { type: 'array', items: { type: 'object' }, description: 'Single-question form: the options, e.g. [{"label":"Router follows the project rules (recommended)","description":"Keep 6mil, route again"},{"label":"Relax the rules to 5mil","description":"JLCPCB can make 5mil; more room for tracks"}]' },
			},
		},
		async run({ workspace }, input) {
			const raw = Array.isArray(input.questions) && input.questions.length ? input.questions as Array<Record<string, unknown>> : [{ question: input.question, options: input.options }];
			if (raw.length > 4)
				throw new Error('Ask at most 4 questions at once');
			const questions = raw.map((q) => {
				const options = (Array.isArray(q.options) ? q.options as Array<Record<string, unknown>> : [])
					.map(o => ({ label: String(o.label ?? '').trim(), ...(o.description ? { description: String(o.description) } : {}) }))
					.filter(o => o.label);
				if (options.length < 2 || options.length > 4)
					throw new Error('Give 2 to 4 options for each question');
				return { question: String(q.question ?? '').trim(), options };
			});
			if (!workspace.host.ask || workspace.host.supports?.('ask') === false)
				throw new Error('This host cannot show a choice dialog; ask the user in your reply instead');
			const answers: Array<{ question: string; answer: string }> = [];
			for (const [i, q] of questions.entries()) {
				const answer = await workspace.host.ask(questions.length > 1 ? `(${i + 1}/${questions.length}) ${q.question}` : q.question, q.options);
				if (answer === undefined) {
					const note = 'No answer was received. Do not assume a choice or proceed with work that depends on it.';
					return questions.length === 1 ? { answered: false, note } : { answers, unanswered: questions.slice(i).map(q => q.question), note };
				}
				answers.push({ question: q.question, answer });
			}
			return questions.length === 1 ? { answer: answers[0]!.answer } : { answers };
		},
	},
	{
		name: 'apply_fix',
		description: 'Apply the machine-applicable fix attached to a finding (from review_design). The user is asked to confirm. Returns what changed and the findings after the change.',
		input: { type: 'object', properties: { finding: str('Finding id from review_design') }, required: ['finding'] },
		write: true,
		async run(ctx, { finding }) {
			const { snapshot, report } = await ctx.workspace.current();
			const f = report.findings.find(f => f.fingerprint === finding);
			if (!f?.fix)
				throw new Error(`Finding ${String(finding)} has no applicable fix`);
			return execute(ctx, await planFix(f.fix.actions, snapshot, ctx.workspace.host));
		},
	},
	{
		name: 'change_value',
		description: 'Change the value of a resistor, capacitor or inductor (e.g. R5 to 1kΩ). A part with the same footprint and no worse tolerance is picked from the library, JLCPCB basic parts first, and swapped in place. The user is asked to confirm.',
		input: { type: 'object', properties: { ref: str('Designator'), value: str('New value with unit, e.g. 1kΩ, 100nF, 4.7uH') }, required: ['ref', 'value'] },
		write: true,
		async run(ctx, { ref, value }) {
			const { snapshot } = await ctx.workspace.current();
			const c = snapshot.components.find(c => c.ref === ref);
			const unit = c && VALUE_UNIT[c.kind];
			if (!c || !unit)
				throw new Error(`${String(ref)} is not a resistor, capacitor or inductor`);
			const quantity = parseQuantity(String(value), unit);
			if (!quantity)
				throw new Error(`Cannot parse value ${String(value)}`);
			return execute(ctx, await planFix([{ kind: 'changeValue', ref: c.ref, value: quantity }], snapshot, ctx.workspace.host));
		},
	},
	{
		name: 'replace_part',
		description: 'Replace a component in place with another LCSC part (same symbol pinout), keeping its designator and wiring. Use search_parts first to pick the part. The user is asked to confirm.',
		input: { type: 'object', properties: { ref: str('Designator'), lcsc: str('New LCSC number') }, required: ['ref', 'lcsc'] },
		write: true,
		async run(ctx, { ref, lcsc }) {
			const { blocked } = await stockGate(ctx, [String(lcsc)], 'draw');
			if (blocked)
				return blocked;
			const { snapshot } = await ctx.workspace.current();
			return execute(ctx, await planFix([{ kind: 'usePart', refs: [String(ref)], lcsc: String(lcsc) }], snapshot, ctx.workspace.host));
		},
	},
	{
		name: 'rename_net',
		description: 'Rename a named net across the current schematic, including net labels, flags and named wires. An existing destination name intentionally merges the two whole nets. To move one pin, use disconnect_pin followed by connect_pin. The user is asked to confirm.',
		input: { type: 'object', properties: { from: str('Current net name'), to: str('New net name') }, required: ['from', 'to'] },
		write: true,
		async run(ctx, input) {
			const from = String(input.from);
			const to = String(input.to).trim();
			const { snapshot } = await ctx.workspace.current();
			if (!snapshot.components.some(c => c.pins.some(p => p.net === from)))
				throw new Error(`No net ${from}`);
			if (isAutoNet(from))
				throw new Error(`${from} is auto-named, connect one of its pins with connect_pin instead`);
			if (!to || to === from)
				throw new Error('New net name is empty or unchanged');
			const merge = snapshot.components.some(c => c.pins.some(p => p.net === to));
			const line = ctx.locale === 'zh'
				? `网络 ${from} 改名为 ${to}${merge ? '（并入已有的同名网络）' : ''}`
				: `Rename net ${from} to ${to}${merge ? ' (merges into the existing net)' : ''}`;
			return draw(ctx, 'renameNet', [line], () => ctx.workspace.host.renameNet(from, to));
		},
	},
	{
		name: 'connect_pin',
		description: 'Small edit only: connect one pin to a net with a short stub, clearing an existing no-connect marker before wiring. Not for wiring a new block: draw_block wires a block itself. To move a pin off an existing net, first use disconnect_pin on that physical pin. Use rename_net to rename or merge a whole named net. The user is asked to confirm.',
		input: { type: 'object', properties: { ref: str('Designator'), pin: str('Pin number or name'), net: str('Net name, e.g. +3.3V'), force: { type: 'boolean', description: 'Only after the user explicitly asks to wire this mostly-unconnected chip by hand' } }, required: ['ref', 'pin', 'net'] },
		write: true,
		async run(ctx, input) {
			const net = String(input.net).trim();
			const { snapshot } = await ctx.workspace.current();
			const c = findComponent(snapshot, String(input.ref));
			const open = c.pins.filter(p => !p.net);
			if (c.pins.length > 3 && open.length > c.pins.length / 2 && c.pins.length - open.length < 4 && input.force !== true) {
				return {
					applied: false,
					reason: `${c.ref} still has ${open.length} of ${c.pins.length} pins unconnected, so this is wiring a chip pin by pin. That draws overlapping stubs and symbols and can short neighbouring pins. Nothing was drawn.`,
					next: `Delete ${c.ref} (and any support parts placed for it) with one delete_parts call, then draw its whole block with draw_block: the chip plus its resistors, capacitors and LEDs, with every pin net in parts[].nets. Use connect_pin only for a pin or two on an otherwise wired chip.`,
				};
			}
			const pins = pinsOf(c, String(input.pin)).filter(p => p.net !== net);
			if (!pins.length)
				throw new Error(`${c.ref} ${String(input.pin)} is already on ${net}`);
			const busy = pins.find(p => p.net && !isAutoNet(p.net));
			if (busy)
				throw new Error(`${c.ref} pin ${busy.number} is already on ${busy.net}; use disconnect_pin to move this pin, or rename_net to merge the whole net`);
			const lines = pins.map(p => ctx.locale === 'zh'
				? `${c.ref} ${p.number} 脚（${p.name}）接到 ${net}`
				: `Connect ${c.ref} pin ${p.number} (${p.name}) to ${net}`);
			return draw(ctx, 'connectPin', lines, async () => {
				for (const p of pins)
					await ctx.workspace.host.connectPin(c.ref, p.number, net);
			});
		},
	},
	{
		name: 'disconnect_pin',
		description: 'Take one pin off its net by deleting the wire, label or flag that belongs to that pin only; other pins on the net keep their connection. Use it to undo a pin wired to the wrong net, then connect_pin if it should go elsewhere. Works on any schematic page (it switches to the page holding the part). The user is asked to confirm.',
		input: { type: 'object', properties: { ref: str('Designator'), pin: str('Pin number, or a pin name that only one pin has') }, required: ['ref', 'pin'] },
		write: true,
		async run(ctx, input) {
			const { snapshot } = await ctx.workspace.current();
			const c = findComponent(snapshot, String(input.ref));
			const pins = pinsOf(c, String(input.pin));
			if (pins.length > 1)
				throw new Error(`${c.ref} has ${pins.length} pins named ${String(input.pin)} (${pins.map(p => p.number).join(', ')}); pass the pin number`);
			const pin = pins[0]!;
			if (!pin.net)
				throw new Error(`${c.ref} pin ${pin.number} is not connected`);
			const line = ctx.locale === 'zh'
				? `${c.ref} ${pin.number} 脚（${pin.name}）从 ${pin.net} 上断开`
				: `Disconnect ${c.ref} pin ${pin.number} (${pin.name}) from ${pin.net}`;
			return draw(ctx, 'disconnectPin', [line], () => ctx.workspace.host.disconnectPin!(c.ref, pin.number));
		},
	},
	{
		name: 'delete_parts',
		description: 'Delete components from the schematic: leftovers of a failed drawing, duplicates, parts stacked on top of each other, parts whose pins all ended up on one net. Their wires, labels and flags that belong only to them go too; wires shared with other pins only lose the piece that led to the deleted pin. Check each part with get_component first and make sure nothing else needs it; afterwards review_design and check_schematic, then update_pcb removes them from the PCB. The user is asked to confirm.',
		input: { type: 'object', properties: { refs: { type: 'array', items: { type: 'string' }, description: 'Designators to delete' } }, required: ['refs'] },
		write: true,
		async run(ctx, input) {
			requireMethod(ctx, 'deleteParts');
			const { snapshot } = await ctx.workspace.current();
			const refs = [...new Set(Array.isArray(input.refs) ? input.refs.map(String) : [])];
			if (!refs.length)
				throw new Error('refs lists the designators to delete');
			const parts = refs.map(r => findComponent(snapshot, r));
			const zh = ctx.locale === 'zh';
			const lines = parts.map((c) => {
				const what = [c.value ? formatQuantity(c.value) : '', c.mpn ?? ''].filter(Boolean).join(' ');
				const nets = [...new Set(c.pins.map(p => p.net).filter(Boolean))].join(', ') || (zh ? '没接网络' : 'no nets');
				return zh ? `删掉 ${c.ref}${what ? `（${what}）` : ''}，接在 ${nets}` : `Delete ${c.ref}${what ? ` (${what})` : ''} on ${nets}`;
			});
			let result: { deleted: string[]; missing: string[] } = { deleted: [], missing: [] };
			const done = await draw(ctx, 'deleteParts', lines, async () => {
				result = await ctx.workspace.host.deleteParts!(parts.map(c => c.ref));
			});
			return done.applied ? { ...done, ...result.missing.length && { notFound: result.missing }, next: 'review_design and check_schematic, then update_pcb to remove them from the PCB' } : done;
		},
	},
	{
		name: 'move_part',
		description: 'Move a component to another schematic page (or elsewhere on the same page), into free space next to the part named in near, keeping its designator, value and every pin net; on the new spot its pins get short wires with net labels. Use it to bring a stray part into the block it belongs to. All its pins must be on named nets. The user is asked to confirm.',
		input: { type: 'object', properties: { ref: str('Designator to move'), near: str('Designator of a part in the target block') }, required: ['ref', 'near'] },
		write: true,
		async run(ctx, input) {
			const { snapshot } = await ctx.workspace.current();
			const c = findComponent(snapshot, String(input.ref));
			const near = findComponent(snapshot, String(input.near));
			if (c.ref === near.ref)
				throw new Error('near must be another part');
			const auto = c.pins.filter(p => p.net && isAutoNet(p.net));
			if (auto.length)
				throw new Error(`${c.ref} pins ${auto.map(p => p.number).join(', ')} are on unnamed nets that would break across pages; name them first (connect_pin)`);
			if (!c.lcsc)
				throw new Error(`${c.ref} has no LCSC number, ask the user to cut and paste it`);
			const line = ctx.locale === 'zh' ? `${c.ref} 挪到 ${near.ref} 旁边，网络不变` : `Move ${c.ref} next to ${near.ref}, nets unchanged`;
			return draw(ctx, 'movePart', [line], () => ctx.workspace.host.movePart!(c.ref, near.ref));
		},
	},
	{
		name: 'rename_part',
		description: 'Change a component designator on the schematic, e.g. a crystal named U2 to X1. The new designator must be unused. The PCB keeps the old one until the user runs Design > Update PCB. The user is asked to confirm.',
		input: { type: 'object', properties: { ref: str('Current designator'), to: str('New designator') }, required: ['ref', 'to'] },
		write: true,
		async run(ctx, input) {
			const to = String(input.to).trim();
			const { snapshot } = await ctx.workspace.current();
			const c = findComponent(snapshot, String(input.ref));
			if (!to || to === c.ref)
				throw new Error('New designator is empty or unchanged');
			if (snapshot.components.some(other => other.ref === to))
				throw new Error(`${to} is already used; rename that part first or pick another designator`);
			const line = ctx.locale === 'zh' ? `位号 ${c.ref} 改为 ${to}` : `Rename ${c.ref} to ${to}`;
			return draw(ctx, 'renamePart', [line], () => ctx.workspace.host.renamePart!(c.ref, to));
		},
	},
	{
		name: 'set_sheet_size',
		description: 'Fit the drawing sheet of one schematic page. Use size auto (the default): it picks the smallest sheet that holds everything on the page clear of the title block and moves the frame over it, so nothing is left outside and the page is not mostly empty. Give A4 to A0 only when the user asks for that size. Pick the page by a designator on it (ref) or by page name; neither means the page open now. The user is asked to confirm.',
		input: { type: 'object', properties: { size: str('auto (default), or A4, A3, A2, A1, A0'), ref: str('A designator on that page'), page: str('Page name') } },
		write: true,
		async run(ctx, input) {
			const size = String(input.size ?? 'auto').trim().toUpperCase().replace('AUTO', 'auto');
			if (size !== 'auto' && !/^A[0-4]$/.test(size))
				throw new Error('size must be auto or A0 to A4');
			const ref = input.ref ? String(input.ref) : undefined;
			const page = input.page ? String(input.page) : undefined;
			const where = page ? `「${page}」` : ref ? (ctx.locale === 'zh' ? `${ref} 所在页` : `the page with ${ref}`) : (ctx.locale === 'zh' ? '当前页' : 'the open page');
			const line = size === 'auto'
				? (ctx.locale === 'zh' ? `把${where}的图纸改成刚好装下内容的尺寸，图纸框挪过去罩住所有东西` : `Fit the sheet of ${where} to its content and move the frame over it`)
				: (ctx.locale === 'zh' ? `把${where}的图纸改成 ${size}` : `Set ${where} to ${size}`);
			let changed = '';
			const result = await draw(ctx, 'setSheetSize', [line], async () => {
				changed = await ctx.workspace.host.setSheetSize!(size, { ref, page });
			});
			return result.applied ? { page: changed, ...result } : result;
		},
	},
	{
		name: 'rename_page',
		description: 'Rename a schematic page, e.g. after drawing blocks give each page a name that says what is on it ("电源", "主控", "接口"), in the language of the user. from is the current page name; omit it for the page open now. The user is asked to confirm.',
		input: { type: 'object', properties: { from: str('Current page name (default: the open page)'), to: str('New page name') }, required: ['to'] },
		write: true,
		async run(ctx, input) {
			const to = String(input.to ?? '').trim();
			if (!to || to.length > 64)
				throw new Error('to must be a page name of 1 to 64 characters');
			const from = input.from ? String(input.from) : undefined;
			const what = ctx.locale === 'zh' ? `把图页${from ? `「${from}」` : '（当前页）'}改名为「${to}」` : `Rename page ${from ? `"${from}"` : '(open page)'} to "${to}"`;
			let renamed = '';
			const result = await draw(ctx, 'renamePage', [what], async () => {
				renamed = await ctx.workspace.host.renamePage!(to, from);
			});
			return result.applied ? { ...result, page: renamed } : result;
		},
	},
	{
		name: 'add_part',
		description: 'Small edit only: place ONE extra LCSC part in free space near an existing component and connect its pins with short labelled wires, e.g. an I2C pull-up added to a finished sheet: lcsc C23162 (4.7kΩ 0603 basic), near U4, nets {"1": "SDA1", "2": "+3.3V"}. It does not lay anything out, so never use it to build or repair a block; draw the whole block with draw_block instead (delete the broken block first). Pins left out stay unconnected. The user is asked to confirm.',
		input: {
			type: 'object',
			properties: {
				lcsc: str('LCSC number'),
				near: str('Designator to place it next to'),
				nets: obj('Pin number to net name, e.g. {"1": "SDA1", "2": "+3.3V"}'),
			},
			required: ['lcsc', 'near', 'nets'],
		},
		write: true,
		async run(ctx, input) {
			const lcsc = String(input.lcsc);
			const nets = Object.fromEntries(Object.entries(asRecord(input.nets)).map(([k, v]) => [k, String(v).trim()]).filter(([, v]) => v));
			const { snapshot } = await ctx.workspace.current();
			const near = findComponent(snapshot, String(input.near));
			const part = (await ctx.workspace.host.searchParts({ lcsc, limit: 1 }))[0];
			if (!part)
				throw new Error(`No part ${lcsc} in the library`);
			const { blocked } = await stockGate(ctx, [lcsc], 'draw');
			if (blocked)
				return blocked;
			const symbolPins = ctx.workspace.host.partPins && ctx.workspace.host.supports?.('partPins') !== false
				? await ctx.workspace.host.partPins(lcsc).catch(() => [])
				: [];
			if (symbolPins.length > 3) {
				return {
					applied: false,
					reason: `${lcsc} has ${symbolPins.length} pins. add_part is for one small two- or three-pin part on a finished sheet; a chip placed this way then gets wired pin by pin into a mess.`,
					next: 'Draw the chip with its support parts as one block with draw_block.',
				};
			}
			const lifecycle = partLifecycle(part);
			const lifecycleRisk = lifecycleWarning(part, ctx.locale);
			if (lifecycleRisk && isDeprecatedLifecycle(part)) {
				if (!ctx.workspace.host.ask || ctx.workspace.host.supports?.('ask') === false)
					throw new Error(`${lcsc}: ${lifecycleRisk}; explicit user approval is required before adding it`);
				const zh = ctx.locale === 'zh';
				const addRisky = zh ? '核实风险后仍要添加' : 'Add after accepting the risk';
				const cancel = zh ? '取消，先核实或改选' : 'Cancel and verify or choose another part';
				const choice = await ctx.workspace.host.ask(
					zh
						? `${lcsc}：${lifecycleRisk}。${lifecycle.evidence ? `证据：${lifecycle.evidence}。` : ''}是否继续？`
						: `${lcsc}: ${lifecycleRisk}. ${lifecycle.evidence ? `Evidence: ${lifecycle.evidence}. ` : ''}Continue?`,
					[
						{ label: cancel, description: zh ? '核实厂家生命周期状态，或选择有明确资料的替代件' : 'Verify manufacturer lifecycle or choose a documented alternative' },
						{ label: addRisky, description: lifecycle.evidence ?? part.datasheet ?? part.description ?? lcsc },
					],
				);
				if (choice !== addRisky)
					return { applied: false, reason: 'Part not added pending lifecycle verification', ref: near.ref, candidate: part };
			}
			const label = [part.value ?? part.mpn, part.lcsc].filter(Boolean).join(' · ');
			const wiring = Object.entries(nets).map(([pin, net]) => `${pin}→${net}`).join(', ');
			const line = ctx.locale === 'zh'
				? `在 ${near.ref} 旁边加 ${label}，${wiring}`
				: `Add ${label} next to ${near.ref}: ${wiring}`;
			let ref = '';
			const result = await draw(ctx, 'placePart', [line], async () => {
				ref = await ctx.workspace.host.placePart(lcsc, near.ref, nets);
			});
			return result.applied ? { ref, ...result, ...lifecycle.status === 'unknown' && { selectionCaveat: 'Lifecycle status was not exposed by the library; verify it from the manufacturer before production.' } } : result;
		},
	},
	{
		name: 'apply_placement',
		description: 'Move the support parts of one chip on the PCB to where plan_placement puts them (the plan is computed again here, no need to copy coordinates). Pass refs to move only some of them, e.g. after you saw a module body in the way. The user is asked to confirm. Returns the distance from each part to its pin before and after, read back from the board, and the findings that changed.',
		input: { type: 'object', properties: { ref: str('Designator of the chip, e.g. U1'), refs: strList('Only move these parts (default: the whole plan)') }, required: ['ref'] },
		write: true,
		async run(ctx, input) {
			requireMethod(ctx, 'moveParts');
			const analysis = await ctx.workspace.analysis();
			const board = analysis.snapshot.board;
			if (!board)
				throw new Error(`No PCB data (${ctx.workspace.boardStatus})`);
			const plan = planSatellites(analysis, String(input.ref));
			const only = asList(input.refs);
			const moves = plan.moves.filter(m => !only.length || only.includes(m.ref));
			if (!moves.length)
				return { applied: false, reason: 'Nothing to move', ...plan.kept.length && { kept: plan.kept.map(k => k.ref) }, ...plan.skipped.length && { skipped: plan.skipped.map(s => `${s.ref}: ${s.why}`) } };
			const touchesBottom = moves.some(move => board.components.find(part => part.ref === move.ref)?.side === 'bottom');
			if (touchesBottom) {
				const assembly = await ctx.workspace.chooseAssembly(ctx.locale);
				if (!assembly && ctx.workspace.canChooseAssembly)
					return { applied: false, reason: 'Assembly choice cancelled' };
				if (assembly !== 'double')
					return { applied: false, reason: 'Bottom-side placement requires choosing double-sided assembly.' };
			}
			const before = new Map(moves.map(m => [m.ref, pinDistance(board, m.ref, m.serves)]));
			const lines = moves.map(m => ctx.locale === 'zh'
				? `${m.ref} 挪到 (${round(m.x)}, ${round(m.y)})mm、${m.angle}°，离 ${m.serves} ${round(before.get(m.ref)!)}→${round(m.distance)}mm`
				: `Move ${m.ref} to (${round(m.x)}, ${round(m.y)})mm at ${m.angle}°, ${round(before.get(m.ref)!)}→${round(m.distance)}mm from ${m.serves}`);
			let missing: string[] = [];
			const result = await draw(ctx, 'moveParts', lines, async () => {
				({ missing } = await ctx.workspace.host.moveParts!(moves.map(m => ({ ref: m.ref, x: toMil(m.x), y: toMil(m.y), rotation: m.angle }))));
			});
			if (!result.applied)
				return result;
			const now = ctx.workspace.snapshot?.board;
			const moved = moves.filter(m => !missing.includes(m.ref)).map((m) => {
				const c = now?.components.find(c => c.ref === m.ref);
				const there = !!c && Math.hypot(c.x - m.x, c.y - m.y) < 0.01;
				return { ref: m.ref, toPin: `${round(before.get(m.ref)!)}mm → ${there ? `${round(pinDistance(now!, m.ref, m.serves))}mm` : 'not read back'}` };
			});
			const stale = moved.filter(m => m.toPin.endsWith('not read back')).map(m => m.ref);
			return {
				applied: true,
				moved,
				...missing.length && { missing },
				...stale.length && { warning: `The board read back does not show ${stale.join(', ')} at the new place yet; ask the user to check the PCB (saving the project may help) before measuring again.` },
				...rerouteHint(board, moves.map(m => m.ref)),
				after: result.after,
			};
		},
	},
];

function pinDistance(board: Board, ref: string, serves: string): number {
	const dot = serves.lastIndexOf('.');
	const target = board.components.find(c => c.ref === serves.slice(0, dot))?.pads.find(p => p.number === serves.slice(dot + 1));
	const pads = board.components.find(c => c.ref === ref)?.pads ?? [];
	if (!target || !pads.length)
		return Number.NaN;
	const same = pads.filter(p => p.net && p.net === target.net);
	return Math.min(...(same.length ? same : pads).map(p => Math.hypot(p.x - target.x, p.y - target.y)));
}

export function requireMethod(ctx: ToolContext, method: keyof DesignHost): void {
	if (ctx.workspace.host.supports && !ctx.workspace.host.supports(method))
		throw new Error(ctx.locale === 'zh' ? '嘉立创里的 jlc-magpie 扩展版本太旧，不支持这个操作，请更新扩展后重新连接' : 'The jlc-magpie extension in EasyEDA Pro is too old for this, please update it and reconnect');
}

const PCB_ONLY = new Set<keyof DesignHost>(['moveParts', 'drawRouting', 'patchTrack', 'setCopperLayerCount', 'drawOutline', 'pourNet', 'pourRegion', 'moveLabels', 'writeRules', 'addKeepout', 'deleteCopper', 'placeImage']);

/** 画图类工具共用：确认、执行、复查 */
export async function draw(ctx: ToolContext, method: keyof DesignHost, lines: string[], run: () => Promise<void>, options: { sensitive?: boolean } = {}) {
	requireMethod(ctx, method);
	if (!(ctx.workspace.batchApproved && !options.sensitive) && !await ctx.workspace.host.confirm(lines, options))
		return { applied: false as const, reason: 'User declined' };
	let after;
	try {
		await run();
		after = await ctx.workspace.refresh({ pcbOnly: PCB_ONLY.has(method) });
	}
	catch (error) {
		ctx.workspace.forget();
		throw error;
	}
	return { applied: true as const, changes: lines, after: delta(ctx.workspace, after, ctx.locale) };
}

function findComponent(snapshot: Snapshot, ref: string): Component {
	const c = snapshot.components.find(c => c.ref === ref);
	if (!c)
		throw new Error(`No component ${ref}`);
	return c;
}

function pinsOf(c: Component, pin: string) {
	const byNumber = c.pins.filter(p => p.number === pin);
	const pins = byNumber.length ? byNumber : c.pins.filter(p => p.name.toUpperCase() === pin.toUpperCase());
	if (!pins.length)
		throw new Error(`${c.ref} has no pin ${pin}`);
	return pins;
}

/** 嘉立创自动起的网络名，如 $1N88 */
function isAutoNet(net: string): boolean {
	return net.startsWith('$');
}

function asRecord(v: unknown): Record<string, unknown> {
	return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

async function execute(ctx: ToolContext, steps: Awaited<ReturnType<typeof planFix>>) {
	requireMethod(ctx, 'replacePart');
	const results = await applySteps(steps, ctx.workspace.host, ctx.locale);
	if (!results)
		return { applied: false, reason: 'User declined' };
	for (const result of results) {
		if (result.error) {
			ctx.workspace.pendingPartReplacements.set(result.step.ref, {
				from: result.step.from,
				to: result.step.part.lcsc,
				error: result.error,
			});
		}
		else {
			ctx.workspace.pendingPartReplacements.delete(result.step.ref);
		}
	}
	const after = await ctx.workspace.refresh();
	const completed = results.filter(result => !result.error);
	const failed = results.filter((result): result is StepResult & { error: string } => !!result.error);
	return {
		applied: completed.length > 0,
		complete: failed.length === 0,
		changes: results.map((r: StepResult) => ({ change: describeStep(r.step, ctx.locale), ...r.error && { error: r.error } })),
		...failed.length && {
			failed: failed.map(result => ({ ref: result.step.ref, requested: result.step.part.lcsc, error: result.error })),
			next: 'Do not update the PCB as though these replacements succeeded. Inspect the pin mismatch; choose a compatible part or use an explicit delete-and-redraw workflow with verified pin-to-net mapping.',
		},
		after: delta(ctx.workspace, after, ctx.locale),
	};
}

function notCheckedOf(report: ReviewReport, locale: Locale) {
	const groups = new Map<string, string[]>();
	for (const r of report.rules.filter(r => r.status === 'skipped'))
		groups.set((r.missing ?? []).join('+'), [...groups.get((r.missing ?? []).join('+')) ?? [], r.id]);
	const skipped = [...groups].map(([missing, ids]) => `no ${missing}: ${ids.join(', ')}`);
	const partial = report.rules.flatMap(r => (r.unchecked ?? []).map(u => `${r.id}: ${u.items.join(', ')} — ${u.reason[locale]}`));
	return {
		...skipped.length && { skippedRules: skipped },
		...partial.length && { notChecked: partial },
	};
}

export function delta(workspace: Workspace, report: ReviewReport, locale: Locale) {
	const summary = summarize(report, locale);
	const before = workspace.reported ?? new Set<string>();
	const now = new Set(summary.findings.map(f => f.id));
	workspace.reported = now;
	const added = summary.findings.filter(f => !before.has(f.id));
	const rules = new Set(added.map(f => f.rule));
	const open = { error: 0, warning: 0, info: 0 };
	for (const f of report.findings)
		open[f.severity]++;
	return {
		open,
		new: added,
		resolved: [...before].filter(id => !now.has(id)),
		unchanged: summary.findings.length - added.length,
		...rules.size && { basis: Object.fromEntries(Object.entries(summary.basis).filter(([id]) => rules.has(id))) },
	};
}

function onlineStatus(workspace: Workspace, report: ReviewReport): string {
	if (workspace.catalogError)
		return `online check failed (${workspace.catalogError}); part classes are placement-time snapshots`;
	if (!report.catalog)
		return 'off; part classes are placement-time snapshots';
	return report.catalog.hasStock
		? `part classes and stock checked on ${report.catalog.source}`
		: `part classes checked on ${report.catalog.source}; no assembly stock data, so BOM-004 cannot run`;
}

export function summarize(report: ReviewReport, locale: Locale) {
	const { insights } = report;
	return {
		board: report.source.boardName,
		stats: report.stats,
		findings: report.findings.map(f => ({
			id: f.fingerprint,
			rule: f.ruleId,
			severity: f.severity,
			confidence: f.confidence,
			text: f.text[locale],
			refs: f.refs,
			nets: f.nets,
			...f.fix && { fix: f.fix.text[locale] },
		})),
		regulators: insights.regulators.map(r => ({
			ref: r.ref,
			mpn: r.mpn,
			input: r.inputNet,
			output: r.outputNet,
			vout: r.vout && formatQuantity(r.vout),
			divider: r.divider && [...r.divider.top, '/', ...r.divider.bottom].join(' '),
		})),
		rails: insights.rails.map(r => ({ net: r.net, voltage: formatQuantity(r.voltage), source: r.source })),
		bom: insights.bom,
		...notCheckedOf(report, locale),
		basis: Object.fromEntries(report.rules.filter(r => r.findings).map(r => [r.id, [`${r.basis.kind}: ${r.basis.source ?? ''}`, r.basis.caveat?.[locale]].filter(Boolean).join(' — ')])),
	};
}

function pinsOn(snapshot: Snapshot, net: string) {
	return snapshot.components.flatMap(c => c.pins.filter(p => p.net === net).map(p => ({ ref: c.ref, pin: p.number, name: p.name, part: c.value ? formatQuantity(c.value) : c.mpn })));
}

function asList(v: unknown): string[] {
	return Array.isArray(v) ? v.map(String) : [];
}
