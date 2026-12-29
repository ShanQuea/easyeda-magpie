import type { Board, BoardComponent, BoardPad, Component, Locale, ReviewReport, Snapshot } from '@jlc-magpie/model';
import type { Capability } from './jlc-capabilities';
import type { PartLifecycle } from './selection';
import { JLC_CAPABILITIES as CAP, copperOz, JLC_SOURCE } from './jlc-capabilities';
import { partLifecycle } from './selection';

export type Assembly = 'none' | 'economic' | 'standard';
export type MfgSeverity = 'error' | 'warning' | 'info';
export type MfgCategory = 'fab' | 'assembly' | 'bom' | 'cpl' | 'silkscreen';

export interface MfgFinding {
	id: string;
	severity: MfgSeverity;
	category: MfgCategory;
	message: string;
	refs?: string[];
	nets?: string[];
	lcsc?: string[];
	measured?: number;
	limit?: number;
	verified?: boolean;
	/** 坐标（mm，板上绝对坐标），最多几个 */
	at?: Array<[number, number]>;
}

export interface SilkText {
	ref: string;
	text: string;
	side: 'top' | 'bottom';
	box: [number, number, number, number];
	height: number;
	stroke?: number;
}

export interface MfgOptions {
	assembly?: Assembly;
	/** 阻焊颜色：黑白的阻焊桥要求更大 */
	maskColor?: 'green' | 'black' | 'white' | 'other';
	/** 计划做几块，查库存够不够 */
	quantity?: number;
	locale?: Locale;
	/** 宿主查到的生命周期，按立创编号 */
	lifecycle?: Record<string, { status: PartLifecycle; evidence?: string }>;
	silk?: SilkText[];
	userSupplied?: string[];
}

export interface CostSuggestion {
	refs: string[];
	from: string;
	to: string;
	/** 换过去哪些参数变了（原值 → 新值） */
	changes: string[];
	saves: string;
}

export interface MfgReport {
	assembly: Assembly;
	summary: { errors: number; warnings: number; infos: number };
	findings: MfgFinding[];
	bom: {
		lines: number;
		parts: number;
		basic: number;
		preferred: number;
		extended: number;
		unknown: number;
		noLcsc: string[];
		catalog: string;
	};
	cost: { uniqueExtended: string[]; feeNote: string; suggestions: CostSuggestion[] };
	/** 这次没能检查的项和原因 */
	notChecked: string[];
	capabilities: Array<{ item: string; value: number; verified: boolean; note: string }>;
	source: typeof JLC_SOURCE;
}

const round = (v: number) => Math.round(v * 1000) / 1000;
const MAX_AT = 5;
const SILK_SLACK = 0.1;

export function padGap(a: Pick<BoardPad, 'x' | 'y' | 'width' | 'height'>, b: Pick<BoardPad, 'x' | 'y' | 'width' | 'height'>): number {
	const dx = Math.max(0, Math.abs(a.x - b.x) - (a.width + b.width) / 2);
	const dy = Math.max(0, Math.abs(a.y - b.y) - (a.height + b.height) / 2);
	return Math.hypot(dx, dy);
}

function boxGap(a: [number, number, number, number], b: [number, number, number, number]): number {
	const dx = Math.max(0, a[0] - b[2], b[0] - a[2]);
	const dy = Math.max(0, a[1] - b[3], b[1] - a[3]);
	return Math.hypot(dx, dy);
}

function padBox(p: BoardPad): [number, number, number, number] {
	return [p.x - p.width / 2, p.y - p.height / 2, p.x + p.width / 2, p.y + p.height / 2];
}

class Grid<T> {
	private cells = new Map<string, T[]>();
	constructor(private size: number) {}
	private key(i: number, j: number) {
		return `${i},${j}`;
	}

	add(item: T, box: [number, number, number, number]): void {
		for (let i = Math.floor(box[0] / this.size); i <= Math.floor(box[2] / this.size); i++) {
			for (let j = Math.floor(box[1] / this.size); j <= Math.floor(box[3] / this.size); j++) {
				const k = this.key(i, j);
				const list = this.cells.get(k);
				if (list)
					list.push(item);
				else this.cells.set(k, [item]);
			}
		}
	}

	near(box: [number, number, number, number], margin: number): Set<T> {
		const out = new Set<T>();
		for (let i = Math.floor((box[0] - margin) / this.size); i <= Math.floor((box[2] + margin) / this.size); i++) {
			for (let j = Math.floor((box[1] - margin) / this.size); j <= Math.floor((box[3] + margin) / this.size); j++) {
				for (const item of this.cells.get(this.key(i, j)) ?? [])
					out.add(item);
			}
		}
		return out;
	}
}

interface Ctx {
	zh: boolean;
	findings: MfgFinding[];
	notChecked: string[];
}

function t(ctx: Ctx, zh: string, en: string): string {
	return ctx.zh ? zh : en;
}

class Collector {
	private groups = new Map<string, { finding: MfgFinding; refs: Set<string>; nets: Set<string>; count: number }>();
	constructor(private ctx: Ctx) {}

	add(id: string, base: Omit<MfgFinding, 'id' | 'refs' | 'nets' | 'at'>, item: { refs?: string[]; nets?: (string | undefined)[]; at?: [number, number]; measured?: number }): void {
		let g = this.groups.get(id);
		if (!g) {
			g = { finding: { id, ...base }, refs: new Set(), nets: new Set(), count: 0 };
			this.groups.set(id, g);
		}
		g.count++;
		item.refs?.forEach(r => g.refs.add(r));
		item.nets?.forEach(n => n && g.nets.add(n));
		if (item.at && (g.finding.at?.length ?? 0) < MAX_AT)
			(g.finding.at ??= []).push([round(item.at[0]), round(item.at[1])]);
		if (item.measured !== undefined && (g.finding.measured === undefined || item.measured < g.finding.measured))
			g.finding.measured = round(item.measured);
	}

	flush(): void {
		for (const g of this.groups.values()) {
			const f = g.finding;
			if (g.refs.size)
				f.refs = [...g.refs].sort(naturalCompare).slice(0, 30);
			if (g.nets.size)
				f.nets = [...g.nets].slice(0, 20);
			if (g.count > 1)
				f.message += this.ctx.zh ? `（共 ${g.count} 处）` : ` (${g.count} places)`;
			this.ctx.findings.push(f);
		}
		this.groups.clear();
	}
}

export function naturalCompare(a: string, b: string): number {
	return a.localeCompare(b, 'en', { numeric: true });
}

function limitText(ctx: Ctx, cap: Capability): string {
	return cap.verified ? t(ctx, `嘉立创 ${cap.value} mm`, `JLC ${cap.value} mm`) : t(ctx, `经验值 ${cap.value} mm（嘉立创官网未给出）`, `typical ${cap.value} mm (not published by JLC)`);
}

/** 主入口 */
export function checkManufacturing(snapshot: Snapshot, report: ReviewReport | undefined, options: MfgOptions = {}): MfgReport {
	const ctx: Ctx = { zh: (options.locale ?? 'en') === 'zh', findings: [], notChecked: [] };
	const assembly = options.assembly ?? 'economic';
	const board = snapshot.board;
	if (board)
		checkBoard(ctx, board, snapshot, assembly, options);
	else
		ctx.notChecked.push(t(ctx, '没有读到 PCB：只查了 BOM', 'No PCB was read: only the BOM was checked'));
	if (board && report) {
		const vip = report.findings.filter(f => f.ruleId === 'PCB-009');
		if (vip.length) {
			ctx.findings.push({
				id: 'via-in-pad',
				severity: 'warning',
				category: 'fab',
				message: t(ctx, '贴片焊盘上有过孔（见 review_design 的 PCB-009）。要么挪出焊盘，要么下单选「树脂塞孔+电镀盖帽」（嘉立创 6 层及以上默认，过孔 0.15–0.55 mm）', 'Vias in SMD pads (see PCB-009 in review_design). Move them out or order "Epoxy Filled & Capped" via-in-pad (default for JLC 6+ layers, via 0.15–0.55 mm)'),
				refs: [...new Set(vip.flatMap(f => f.refs))],
				verified: true,
			});
		}
	}
	const bom = checkBom(ctx, snapshot, assembly, options);
	const cost = costAdvisory(ctx, snapshot, report, assembly);
	if (assembly !== 'none' && board)
		checkCpl(ctx, board, snapshot, assembly);

	const order: Record<MfgSeverity, number> = { error: 0, warning: 1, info: 2 };
	ctx.findings.sort((a, b) => order[a.severity] - order[b.severity]);
	const count = (s: MfgSeverity) => ctx.findings.filter(f => f.severity === s).length;
	return {
		assembly,
		summary: { errors: count('error'), warnings: count('warning'), infos: count('info') },
		findings: ctx.findings,
		bom,
		cost,
		notChecked: ctx.notChecked,
		capabilities: capabilityTable(board),
		source: JLC_SOURCE,
	};
}

function multilayer(board: Board): boolean {
	return board.copperLayers.length > 2;
}

/** 按铜厚、层数取线宽线距下限 */
export function trackLimit(board: Board): Capability {
	const oz = Math.max(...board.copperLayers.filter(l => l === 'top' || l === 'bottom').map(l => copperOz(board.copperThickness[l])), 1);
	const table = oz >= 2 ? CAP.track2oz : CAP.track1oz;
	return multilayer(board) ? table.multi : table.twoLayer;
}

function maskDam(board: Board, color: MfgOptions['maskColor']): Capability {
	const oz = copperOz(board.copperThickness.top);
	if (oz >= 2)
		return CAP.maskDam.heavy;
	return color === 'black' || color === 'white' ? CAP.maskDam.dark : CAP.maskDam.green;
}

function capabilityTable(board: Board | undefined): MfgReport['capabilities'] {
	const rows: Array<[string, Capability]> = [
		['track/space', board ? trackLimit(board) : CAP.track1oz.twoLayer],
		['pad to track', CAP.padToTrack],
		['SMD pad to pad (different nets)', CAP.smdPadToPad],
		['min drill', CAP.minDrill],
		['min via diameter', CAP.minViaDiameter],
		['via ring', CAP.viaRing],
		['PTH annular ring', board && multilayer(board) ? CAP.pthRing.multi : CAP.pthRing.twoLayer],
		['min NPTH', CAP.minNpth],
		['via hole to hole', CAP.viaHoleToHole],
		['pad hole to hole', CAP.padHoleToHole],
		['copper to routed edge', CAP.copperToEdge],
		['solder-mask dam (green 1oz)', CAP.maskDam.green],
		['pad to silkscreen', CAP.padToSilk],
		['silkscreen text height', CAP.silkText],
		['SMT part to board edge', CAP.smtToEdge],
		['extended part loading fee (USD)', CAP.extendedFeeUsd],
	];
	return rows.map(([item, c]) => ({ item, value: c.value, verified: c.verified, note: c.note }));
}

function checkBoard(ctx: Ctx, board: Board, snapshot: Snapshot, assembly: Assembly, options: MfgOptions): void {
	const layers = board.copperLayers.length;
	if (layers > CAP.maxLayers || (layers > 2 && layers % 2)) {
		ctx.findings.push({ id: 'layers', severity: 'error', category: 'fab', message: t(ctx, `${layers} 层铜不在嘉立创标准工艺里（1–32 层，多层为偶数）`, `${layers} copper layers is outside JLC standard (1–32, even for multilayer)`), verified: true });
	}
	if (assembly === 'economic' && !CAP.economic.layers.includes(layers)) {
		ctx.findings.push({ id: 'economic-layers', severity: 'error', category: 'assembly', message: t(ctx, `经济型贴片只接 2/4/6 层板，这块是 ${layers} 层，要选标准贴片`, `Economic PCBA only takes 2/4/6-layer boards; this one has ${layers}. Use Standard PCBA`), verified: true });
	}

	// 板子大小和板厚
	if (!board.outline) {
		ctx.findings.push({ id: 'no-outline', severity: 'error', category: 'fab', message: t(ctx, '没有板框，无法下单', 'No board outline; the board cannot be ordered'), verified: true });
	}
	else {
		const [x1, y1, x2, y2] = board.outline;
		const w = x2 - x1;
		const h = y2 - y1;
		const size = `${round(w)} × ${round(h)} mm`;
		const max = CAP.maxBoard[Math.min(layers, 6) as 1 | 2 | 4 | 6] ?? CAP.maxBoard[6]!;
		if (Math.min(w, h) < CAP.minBoard.value)
			ctx.findings.push({ id: 'board-small', severity: 'error', category: 'fab', message: t(ctx, `板子 ${size} 小于嘉立创最小 3 × 3 mm，要拼板`, `Board ${size} is below JLC minimum 3 × 3 mm; panelize it`), measured: round(Math.min(w, h)), limit: CAP.minBoard.value, verified: true });
		if (Math.max(w, h) > max[0] || Math.min(w, h) > max[1])
			ctx.findings.push({ id: 'board-large', severity: 'error', category: 'fab', message: t(ctx, `板子 ${size} 超过 ${layers} 层板的最大尺寸 ${max[0]} × ${max[1]} mm`, `Board ${size} exceeds the ${layers}-layer maximum ${max[0]} × ${max[1]} mm`), verified: true });
		if (assembly === 'economic') {
			if (Math.min(w, h) < CAP.economic.minBoard.value)
				ctx.findings.push({ id: 'pcba-small', severity: 'error', category: 'assembly', message: t(ctx, `经济型贴片单板最小 10 × 10 mm，这块 ${size}，要拼板`, `Economic PCBA single boards must be at least 10 × 10 mm; this is ${size}. Panelize it`), verified: true });
			if (Math.max(w, h) > CAP.economic.maxBoard[1] || Math.min(w, h) > CAP.economic.maxBoard[0])
				ctx.findings.push({ id: 'pcba-large', severity: 'error', category: 'assembly', message: t(ctx, `经济型贴片单板最大 470 × 500 mm，这块 ${size}`, `Economic PCBA single boards are at most 470 × 500 mm; this is ${size}`), verified: true });
		}
		if (assembly === 'standard' && Math.min(w, h) < CAP.standard.minBoard.value)
			ctx.findings.push({ id: 'pcba-panel', severity: 'warning', category: 'assembly', message: t(ctx, `标准贴片单板最小 70 × 70 mm，这块 ${size}，要做带工艺边的拼板`, `Standard PCBA single boards must be at least 70 × 70 mm; this is ${size}. Order a panel with edge rails`), verified: true });
	}
	if (board.thickness !== undefined) {
		const th = round(board.thickness);
		const nominal = CAP.thicknesses.reduce((a, b) => Math.abs(b - th) < Math.abs(a - th) ? b : a);
		if (Math.abs(nominal - th) > nominal * 0.1)
			ctx.findings.push({ id: 'thickness', severity: 'warning', category: 'fab', message: t(ctx, `叠层算出的板厚 ${th} mm 离嘉立创 FR4 常规板厚（${CAP.thicknesses.join('/')} mm）都超过 10%，下单时按最接近的选`, `Stackup thickness ${th} mm is more than 10% off every JLC FR4 standard thickness (${CAP.thicknesses.join('/')} mm); choose the nearest when ordering`), measured: th, verified: true });
		if (assembly === 'economic' && (nominal < CAP.economic.thickness[0] || nominal > CAP.economic.thickness[1]))
			ctx.findings.push({ id: 'economic-thickness', severity: 'error', category: 'assembly', message: t(ctx, `经济型贴片只接 0.8–1.6 mm 板厚，这块约 ${nominal} mm`, `Economic PCBA only takes 0.8–1.6 mm boards; this one is about ${nominal} mm`), verified: true });
	}

	const track = trackLimit(board);
	const rules = board.rules;
	if (rules?.clearance !== undefined && rules.clearance < track.value - 1e-4)
		ctx.findings.push({ id: 'rule-clearance', severity: 'warning', category: 'fab', message: t(ctx, `设计规则的最小间距 ${round(rules.clearance)} mm 小于${limitText(ctx, track)}，DRC 通过也可能做不出来`, `Design-rule clearance ${round(rules.clearance)} mm is below ${limitText(ctx, track)}; passing DRC does not guarantee it can be made`), measured: round(rules.clearance), limit: track.value, verified: true });
	if (rules?.track && rules.track.min < track.value - 1e-4)
		ctx.findings.push({ id: 'rule-track', severity: 'warning', category: 'fab', message: t(ctx, `设计规则的最小线宽 ${round(rules.track.min)} mm 小于${limitText(ctx, track)}`, `Design-rule minimum track ${round(rules.track.min)} mm is below ${limitText(ctx, track)}`), measured: round(rules.track.min), limit: track.value, verified: true });

	const c = new Collector(ctx);
	for (const tr of board.tracks) {
		if (tr.width < track.value - 1e-4)
			c.add('track-width', { severity: 'error', category: 'fab', message: t(ctx, `走线比${limitText(ctx, track)}还细`, `Tracks narrower than ${limitText(ctx, track)}`), limit: track.value, verified: true }, { nets: [tr.net], at: [(tr.x1 + tr.x2) / 2, (tr.y1 + tr.y2) / 2], measured: tr.width });
	}

	// 过孔
	const thinBoard = (board.thickness ?? 1.6) <= 1.0 + 1e-6;
	for (const v of board.vias) {
		const ring = (v.diameter - v.drill) / 2;
		if (v.drill < (thinBoard ? 0.1 : CAP.minDrill.value) - 1e-4)
			c.add('via-drill', { severity: 'error', category: 'fab', message: t(ctx, `过孔孔径小于嘉立创下限 ${CAP.minDrill.value} mm（板厚 ≤1 mm 且沉金时可到 0.1 mm）`, `Via drill below JLC minimum ${CAP.minDrill.value} mm (0.1 mm only for ≤1 mm boards with ENIG/OSP)`), limit: CAP.minDrill.value, verified: true }, { nets: [v.net], at: [v.x, v.y], measured: v.drill });
		else if (v.drill < CAP.minDrill.value - 1e-4)
			c.add('via-drill-thin', { severity: 'warning', category: 'fab', message: t(ctx, '0.1 mm 过孔只在板厚 ≤1 mm、沉金/OSP 时能做，要加钱', '0.1 mm vias need a ≤1 mm board with ENIG/OSP and cost extra'), limit: CAP.minDrill.value, verified: true }, { nets: [v.net], at: [v.x, v.y], measured: v.drill });
		else if (v.drill < CAP.preferredViaDrill.value - 1e-4)
			c.add('via-drill-cost', { severity: 'info', category: 'fab', message: t(ctx, '过孔孔径小于 0.2 mm 能做但要加钱（下单时选对应的过孔选项）', 'Via drills under 0.2 mm are possible but cost more (pick the matching via option when ordering)'), limit: CAP.preferredViaDrill.value, verified: true }, { nets: [v.net], at: [v.x, v.y], measured: v.drill });
		if (v.diameter < CAP.minViaDiameter.value - 1e-4 && !(thinBoard && v.diameter >= 0.2 - 1e-4))
			c.add('via-diameter', { severity: 'error', category: 'fab', message: t(ctx, `过孔外径小于嘉立创下限 ${CAP.minViaDiameter.value} mm`, `Via diameter below JLC minimum ${CAP.minViaDiameter.value} mm`), limit: CAP.minViaDiameter.value, verified: true }, { nets: [v.net], at: [v.x, v.y], measured: v.diameter });
		if (ring < CAP.viaRing.value - 1e-4)
			c.add('via-ring', { severity: 'error', category: 'fab', message: t(ctx, '过孔外径要比孔径大至少 0.1 mm（推荐 0.15 mm）', 'Via diameter must exceed the drill by at least 0.1 mm (0.15 mm preferred)'), limit: CAP.viaRing.value, verified: true }, { nets: [v.net], at: [v.x, v.y], measured: ring });
	}

	// 通孔焊盘的环宽、孔径，非金属孔
	const ring = multilayer(board) ? CAP.pthRing.multi : CAP.pthRing.twoLayer;
	const ringRec = multilayer(board) ? CAP.pthRingRecommended.multi : CAP.pthRingRecommended.twoLayer;
	for (const comp of board.components) {
		for (const p of comp.pads) {
			if (!p.drill)
				continue;
			const r = (Math.min(p.width, p.height) - p.drill) / 2;
			if (r <= 1e-4) {
				if (p.drill < CAP.minNpth.value - 1e-4)
					c.add('npth-small', { severity: 'warning', category: 'fab', message: t(ctx, `非金属孔小于嘉立创下限 ${CAP.minNpth.value} mm`, `Non-plated hole below JLC minimum ${CAP.minNpth.value} mm`), limit: CAP.minNpth.value, verified: true }, { refs: [comp.ref], at: [p.x, p.y], measured: p.drill });
				continue;
			}
			if (p.drill < CAP.minDrill.value - 1e-4)
				c.add('pad-drill', { severity: 'error', category: 'fab', message: t(ctx, `焊盘孔径小于嘉立创下限 ${CAP.minDrill.value} mm`, `Pad drill below JLC minimum ${CAP.minDrill.value} mm`), limit: CAP.minDrill.value, verified: true }, { refs: [comp.ref], at: [p.x, p.y], measured: p.drill });
			if (r < ring.value - 1e-4)
				c.add('pth-ring', { severity: 'error', category: 'fab', message: t(ctx, `通孔焊盘环宽小于${limitText(ctx, ring)}（绝对下限）`, `PTH annular ring below ${limitText(ctx, ring)} (absolute minimum)`), limit: ring.value, verified: true }, { refs: [comp.ref], nets: [p.net], at: [p.x, p.y], measured: r });
			else if (r < ringRec.value - 1e-4)
				c.add('pth-ring-rec', { severity: 'info', category: 'fab', message: t(ctx, `通孔焊盘环宽小于推荐值 ${ringRec.value} mm`, `PTH annular ring below the recommended ${ringRec.value} mm`), limit: ringRec.value, verified: true }, { refs: [comp.ref], at: [p.x, p.y], measured: r });
		}
		for (const hole of comp.holes ?? []) {
			const d = Math.min(hole[2] - hole[0], hole[3] - hole[1]);
			if (d < CAP.minNpth.value - 1e-4)
				c.add('npth-small', { severity: 'warning', category: 'fab', message: t(ctx, `非金属孔小于嘉立创下限 ${CAP.minNpth.value} mm`, `Non-plated hole below JLC minimum ${CAP.minNpth.value} mm`), limit: CAP.minNpth.value, verified: true }, { refs: [comp.ref], at: [(hole[0] + hole[2]) / 2, (hole[1] + hole[3]) / 2], measured: d });
		}
	}

	// 孔到孔
	interface Hole { x: number; y: number; r: number; via: boolean; ref?: string; net?: string }
	const holes: Hole[] = [
		...board.vias.map(v => ({ x: v.x, y: v.y, r: v.drill / 2, via: true, net: v.net })),
		...board.components.flatMap(comp => comp.pads.filter(p => p.drill).map(p => ({ x: p.x, y: p.y, r: p.drill! / 2, via: false, ref: comp.ref, net: p.net }))),
	];
	const holeGrid = new Grid<Hole>(2);
	holes.forEach(h => holeGrid.add(h, [h.x - h.r, h.y - h.r, h.x + h.r, h.y + h.r]));
	for (const a of holes) {
		for (const b of holeGrid.near([a.x - a.r, a.y - a.r, a.x + a.r, a.y + a.r], CAP.padHoleToHole.value)) {
			if (b === a || (b.x < a.x || (b.x === a.x && b.y <= a.y)))
				continue;
			const gap = Math.hypot(a.x - b.x, a.y - b.y) - a.r - b.r;
			if (gap < -a.r)
				continue;
			const limit = a.via && b.via ? CAP.viaHoleToHole : CAP.padHoleToHole;
			if (gap < limit.value - 1e-4)
				c.add(a.via && b.via ? 'via-hole-gap' : 'pad-hole-gap', { severity: 'warning', category: 'fab', message: t(ctx, `孔边到孔边小于${limitText(ctx, limit)}`, `Hole-to-hole spacing below ${limitText(ctx, limit)}`), limit: limit.value, verified: true }, { refs: [a.ref, b.ref].filter((r): r is string => !!r), nets: [a.net, b.net], at: [(a.x + b.x) / 2, (a.y + b.y) / 2], measured: Math.max(0, gap) });
		}
	}

	if (board.outline) {
		const [x1, y1, x2, y2] = board.outline;
		const edge = (box: [number, number, number, number]) => Math.min(box[0] - x1, box[1] - y1, x2 - box[2], y2 - box[3]);
		const e = CAP.copperToEdge;
		const msg = { severity: 'warning' as const, category: 'fab' as const, message: t(ctx, `铜离板边小于${limitText(ctx, e)}（V 割要 0.4 mm），按板框外接矩形查`, `Copper closer than ${limitText(ctx, e)} to the board edge (0.4 mm for V-cut); checked against the outline bounding box`), limit: e.value, verified: true };
		for (const comp of board.components) {
			for (const p of comp.pads) {
				const d = edge(padBox(p));
				if (d < e.value - 1e-4)
					c.add('edge-copper', msg, { refs: [comp.ref], nets: [p.net], at: [p.x, p.y], measured: d });
			}
		}
		for (const tr of board.tracks) {
			const half = tr.width / 2;
			const d = edge([Math.min(tr.x1, tr.x2) - half, Math.min(tr.y1, tr.y2) - half, Math.max(tr.x1, tr.x2) + half, Math.max(tr.y1, tr.y2) + half]);
			if (d < e.value - 1e-4)
				c.add('edge-copper', msg, { nets: [tr.net], at: [tr.x1, tr.y1], measured: d });
		}
		for (const v of board.vias) {
			const r = v.diameter / 2;
			const d = edge([v.x - r, v.y - r, v.x + r, v.y + r]);
			if (d < e.value - 1e-4)
				c.add('edge-copper', msg, { nets: [v.net], at: [v.x, v.y], measured: d });
		}
		if (board.outline && assembly !== 'none') {
			const s = CAP.smtToEdge;
			for (const comp of board.components) {
				const smd = comp.pads.filter(p => !p.drill);
				if (!smd.length || !inBom(snapshot, comp.ref))
					continue;
				const d = Math.min(...smd.map(p => edge(padBox(p))));
				if (d < s.value - 1e-4)
					c.add('smt-edge', { severity: 'info', category: 'assembly', message: t(ctx, `贴片件离板边不到 ${s.value} mm（${limitText(ctx, s)}）：贴片机要夹板边，一般要加工艺边或拼板`, `SMT parts within ${s.value} mm of the edge (${limitText(ctx, s)}): the conveyor clamps the edge, so add edge rails or panelize`), limit: s.value, verified: false }, { refs: [comp.ref], at: [comp.x, comp.y], measured: d });
			}
		}
	}

	// 焊盘间距、阻焊桥
	const dam = maskDam(board, options.maskColor);
	interface P { pad: BoardPad; comp: BoardComponent }
	const smdPads: P[] = board.components.flatMap(comp => comp.pads.filter(p => !p.drill && p.layer !== 'all').map(pad => ({ pad, comp })));
	const padGrid = new Grid<P>(2);
	smdPads.forEach(p => padGrid.add(p, padBox(p.pad)));
	for (const a of smdPads) {
		for (const b of padGrid.near(padBox(a.pad), CAP.smdPadToPad.value)) {
			if (b === a || b.pad.layer !== a.pad.layer || (b.pad.x < a.pad.x || (b.pad.x === a.pad.x && b.pad.y <= a.pad.y)))
				continue;
			if (a.pad.net && a.pad.net === b.pad.net)
				continue;
			if (a.comp === b.comp && a.pad.number === b.pad.number)
				continue;
			const gap = padGap(a.pad, b.pad);
			if (gap <= 1e-6 && a.comp === b.comp)
				continue;
			const at: [number, number] = [(a.pad.x + b.pad.x) / 2, (a.pad.y + b.pad.y) / 2];
			const refs = [...new Set([a.comp.ref, b.comp.ref])];
			if (gap < dam.value - 1e-4)
				c.add('mask-bridge', { severity: 'warning', category: 'fab', message: t(ctx, `不同网络的贴片焊盘间距小于阻焊桥下限（${limitText(ctx, dam)}），中间留不住阻焊，容易连锡`, `SMD pads of different nets are closer than the solder-mask dam minimum (${limitText(ctx, dam)}); no mask web stays between them and solder may bridge`), limit: dam.value, verified: dam.verified }, { refs, nets: [a.pad.net, b.pad.net], at, measured: gap });
			else if (gap < CAP.smdPadToPad.value - 1e-4)
				c.add('smd-pad-gap', { severity: 'warning', category: 'fab', message: t(ctx, `不同网络的贴片焊盘间距小于${limitText(ctx, CAP.smdPadToPad)}`, `SMD pads of different nets closer than ${limitText(ctx, CAP.smdPadToPad)}`), limit: CAP.smdPadToPad.value, verified: true }, { refs, nets: [a.pad.net, b.pad.net], at, measured: gap });
		}
	}

	if (options.silk?.length) {
		const minText = CAP.silkText;
		for (const s of options.silk) {
			if (s.height < minText.value - 0.05)
				c.add('silk-text', { severity: 'info', category: 'silkscreen', message: t(ctx, `位号字高小于${limitText(ctx, minText)}，印出来认不清`, `Designator text shorter than ${limitText(ctx, minText)} will be unreadable`), limit: minText.value, verified: true }, { refs: [s.ref], measured: s.height });
			if (s.stroke !== undefined && s.stroke < CAP.silkLine.value - 0.01)
				c.add('silk-line', { severity: 'info', category: 'silkscreen', message: t(ctx, `位号笔画宽小于${limitText(ctx, CAP.silkLine)}`, `Designator stroke thinner than ${limitText(ctx, CAP.silkLine)}`), limit: CAP.silkLine.value, verified: true }, { refs: [s.ref], measured: s.stroke });
			const box: [number, number, number, number] = [s.box[0] + SILK_SLACK, s.box[1] + SILK_SLACK, s.box[2] - SILK_SLACK, s.box[3] - SILK_SLACK];
			for (const p of padGrid.near(box, CAP.padToSilk.value)) {
				if (p.pad.layer !== s.side)
					continue;
				const gap = boxGap(box, padBox(p.pad));
				if (gap < CAP.padToSilk.value - 1e-4) {
					c.add(gap > 0 ? 'silk-near-pad' : 'silk-pad', gap > 0
						? { severity: 'info', category: 'silkscreen', message: t(ctx, `位号丝印离焊盘不到 ${CAP.padToSilk.value} mm（外框按字高估）`, `Designator silkscreen within ${CAP.padToSilk.value} mm of a pad (estimated text box)`), limit: CAP.padToSilk.value, verified: true }
						: { severity: 'warning', category: 'silkscreen', message: t(ctx, `位号丝印压在焊盘上（外框按字高估，位号后面是被压的器件）。嘉立创会把焊盘上的丝印裁掉，字会缺一块`, `Designator silkscreen overlaps a pad (estimated text box; refs list the label and the pad owner). JLC clips silkscreen off pads, so the text will be cut`), limit: CAP.padToSilk.value, verified: true }, { refs: [...new Set([s.ref, p.comp.ref])], at: [(s.box[0] + s.box[2]) / 2, (s.box[1] + s.box[3]) / 2], measured: gap });
					break;
				}
			}
		}
	}
	else {
		ctx.notChecked.push(t(ctx, '丝印压焊盘：没有拿到位号丝印的位置', 'Silkscreen on pads: designator positions were not available'));
	}
	ctx.notChecked.push(t(ctx, '封装自带的丝印（极性点、外框）没有逐个查，嘉立创会裁掉焊盘上的丝印', 'Footprint silkscreen (polarity marks, outlines) is not checked geometrically; JLC clips silkscreen off pads'));
	c.flush();

	// 贴片相关
	if (assembly !== 'none')
		checkAssembly(ctx, board, snapshot, assembly);
}

function inBom(snapshot: Snapshot, ref: string): boolean {
	const c = snapshot.components.find(c => c.ref === ref);
	return !c || (c.inBom && !!c.lcsc);
}

export function minPitch(comp: BoardComponent): number | undefined {
	const pads = comp.pads.filter(p => !p.drill);
	if (pads.length < 4)
		return undefined;
	let best = Infinity;
	for (let i = 0; i < pads.length; i++) {
		for (let j = i + 1; j < pads.length; j++) {
			const a = pads[i]!;
			const b = pads[j]!;
			if (a.number === b.number)
				continue;
			best = Math.min(best, Math.hypot(a.x - b.x, a.y - b.y));
		}
	}
	return Number.isFinite(best) ? best : undefined;
}

const POLARIZED = /^(?:[DUQ]|LED|IC|BT|CE|EC|TC)\d/i;

function polarized(c: Component | undefined, comp: BoardComponent): boolean {
	if (c)
		return c.kind === 'diode' || c.kind === 'led' || c.kind === 'ic' || c.kind === 'transistor' || (c.kind === 'capacitor' && /electrolytic|tantalum|polymer|铝电解|钽|CASE-|CAP-SMD_[A-Z]_|ELEC/i.test(`${c.description ?? ''} ${c.footprint ?? ''} ${c.params.Type ?? ''}`));
	return POLARIZED.test(comp.ref);
}

function checkAssembly(ctx: Ctx, board: Board, snapshot: Snapshot, assembly: Assembly): void {
	const byRef = new Map(snapshot.components.map(c => [c.ref, c]));
	const placed = board.components.filter(comp => inBom(snapshot, comp.ref));
	const bottom = placed.filter(comp => comp.side === 'bottom' && comp.pads.some(p => !p.drill));
	if (bottom.length) {
		ctx.findings.push(assembly === 'economic'
			? { id: 'bottom-economic', severity: 'error', category: 'assembly', message: t(ctx, `经济型贴片只贴一面，底面有 ${bottom.length} 个贴片件：改到顶面、不贴，或选标准贴片（双面）`, `Economic PCBA places one side only; ${bottom.length} SMD parts are on the bottom. Move them, exclude them, or use Standard PCBA (double-sided)`), refs: bottom.map(b => b.ref).sort(naturalCompare), verified: true }
			: { id: 'bottom-standard', severity: 'info', category: 'assembly', message: t(ctx, `底面有 ${bottom.length} 个贴片件，按双面贴片计费`, `${bottom.length} SMD parts are on the bottom; double-sided assembly is charged`), refs: bottom.map(b => b.ref).sort(naturalCompare), verified: true });
	}
	const tht = placed.filter(comp => comp.pads.length && comp.pads.every(p => p.drill));
	if (tht.length) {
		ctx.findings.push({ id: 'tht', severity: 'info', category: 'assembly', message: t(ctx, `${tht.length} 个插件件：贴片单里要单独选插件焊接（波峰焊/手焊另计费），或者自己焊`, `${tht.length} through-hole parts: select THT assembly (wave/hand soldering is charged separately) or solder them yourself`), refs: tht.map(b => b.ref).sort(naturalCompare), verified: true });
	}

	// 细间距、小封装
	const pitch = assembly === 'economic' ? CAP.economic.minPitch : CAP.standard.minPitch;
	const fine: string[] = [];
	for (const comp of placed) {
		const p = minPitch(comp);
		if (p !== undefined && p < pitch.value - 0.01)
			fine.push(`${comp.ref} ${round(p)} mm`);
	}
	if (fine.length) {
		ctx.findings.push({ id: 'fine-pitch', severity: assembly === 'economic' ? 'error' : 'warning', category: 'assembly', message: t(ctx, `引脚中心距小于${assembly === 'economic' ? '经济型' : '标准'}贴片的下限 ${pitch.value} mm：${fine.join('，')}（按焊盘中心估，四周有大焊盘时可能偏小）`, `Pin pitch below the ${assembly} PCBA minimum ${pitch.value} mm: ${fine.join(', ')} (estimated from pad centres)`), refs: fine.map(f => f.split(' ')[0]!), verified: true });
	}
	if (assembly === 'economic') {
		const tiny = snapshot.components.filter(c => c.inBom && c.lcsc && /(?:^|\D)(?:0201|01005)(?:\D|$)/.test(c.footprint ?? ''));
		if (tiny.length)
			ctx.findings.push({ id: 'tiny-package', severity: 'error', category: 'assembly', message: t(ctx, '经济型贴片最小 0402 封装，0201/01005 要选标准贴片', 'Economic PCBA supports 0402 and larger; 0201/01005 need Standard PCBA'), refs: tiny.map(c => c.ref), verified: true });
	}

	// 定位点
	const fiducials = board.components.filter(comp => /^(?:FID|MARK|FD)\d*/i.test(comp.ref) || /fiducial|mark[-_]?point/i.test(byRef.get(comp.ref)?.footprint ?? ''));
	if (assembly === 'standard' && fiducials.length < 2) {
		ctx.findings.push({ id: 'fiducials', severity: 'info', category: 'assembly', message: t(ctx, `标准贴片要有 Mark 点和工艺边：板上找到 ${fiducials.length} 个定位点。让嘉立创拼板加工艺边时会在边上加 1 mm Mark 点，否则自己加至少 2–3 个`, `Standard PCBA needs fiducials and edge rails: found ${fiducials.length} on the board. JLC adds 1 mm fiducials on rails when it panelizes; otherwise add at least 2–3 yourself`), verified: true });
	}

	// 极性：只能提醒，封装丝印没解析
	const polar = placed.filter(comp => polarized(byRef.get(comp.ref), comp)).map(comp => comp.ref).sort(naturalCompare);
	if (polar.length) {
		ctx.findings.push({ id: 'polarity', severity: 'info', category: 'assembly', message: t(ctx, `${polar.length} 个有方向的器件（芯片、二极管、LED、极性电容、三极管）：在嘉立创下单的贴片预览里逐个核对 1 脚/极性标记和方向`, `${polar.length} polarized parts (ICs, diodes, LEDs, polarized caps, transistors): confirm pin-1/polarity marks and orientation in JLC's placement preview`), refs: polar.slice(0, 40), verified: true });
	}
}

function checkBom(ctx: Ctx, snapshot: Snapshot, assembly: Assembly, options: MfgOptions): MfgReport['bom'] {
	const parts = snapshot.components.filter(c => c.inBom);
	const groups = new Map<string, Component[]>();
	const noLcsc: string[] = [];
	for (const c of parts) {
		if (!c.lcsc) {
			noLcsc.push(c.ref);
			continue;
		}
		groups.set(c.lcsc, [...groups.get(c.lcsc) ?? [], c]);
	}
	const count = (cls: Component['partClass']) => [...groups.values()].filter(g => g[0]!.partClass === cls).length;
	const quantity = Math.max(1, options.quantity ?? 1);

	if (assembly !== 'none' && noLcsc.length) {
		ctx.findings.push({ id: 'no-lcsc', severity: 'warning', category: 'bom', message: t(ctx, `${noLcsc.length} 个器件没有立创编号，嘉立创不会贴（要自己焊或寄料）`, `${noLcsc.length} parts have no LCSC number; JLC will not place them (hand-solder or consign)`), refs: noLcsc.sort(naturalCompare).slice(0, 40), verified: true });
	}
	const missing: string[] = [];
	const out: string[] = [];
	const low: string[] = [];
	const lifecycle: string[] = [];
	const own: string[] = [];
	for (const [lcsc, members] of groups) {
		const first = members[0]!;
		const need = members.length * quantity;
		if (options.userSupplied?.includes(lcsc) && (first.supply?.found === false || first.supply?.stock === 0))
			own.push(`${lcsc} (${members.map(m => m.ref).join(',')})`);
		else if (first.supply && !first.supply.found)
			missing.push(`${lcsc} (${members.map(m => m.ref).join(',')})`);
		else if (first.supply?.stock === 0)
			out.push(`${lcsc} (${members.map(m => m.ref).join(',')})`);
		else if (first.supply?.stock !== undefined && first.supply.stock < need)
			low.push(`${lcsc} ${first.supply.stock} < ${need}`);
		const host = options.lifecycle?.[lcsc];
		const life = host && host.status !== 'unknown' ? host : partLifecycle(first);
		if (life.status === 'nrnd' || life.status === 'obsolete')
			lifecycle.push(`${lcsc} ${first.mpn ?? ''} ${life.status.toUpperCase()}${life.evidence ? `: ${life.evidence.slice(0, 120)}` : ''}`.trim());
	}
	if (missing.length)
		ctx.findings.push({ id: 'bom-missing', severity: 'error', category: 'bom', message: t(ctx, `嘉立创贴片库查不到：${missing.join('；')}`, `Not listed by JLC for assembly: ${missing.join('; ')}`), lcsc: missing.map(m => m.split(' ')[0]!), verified: true });
	if (out.length)
		ctx.findings.push({ id: 'bom-out', severity: 'error', category: 'bom', message: t(ctx, `缺货：${out.join('；')}`, `Out of stock: ${out.join('; ')}`), lcsc: out.map(m => m.split(' ')[0]!), verified: true });
	if (own.length)
		ctx.findings.push({ id: 'bom-user-supplied', severity: 'info', category: 'bom', message: t(ctx, `嘉立创贴不了、用户说照用，等补货或自己焊：${own.join('；')}`, `Not assembled by JLC, kept by the user, who waits for stock or solders them: ${own.join('; ')}`), verified: true });
	if (low.length)
		ctx.findings.push({ id: 'bom-low', severity: 'warning', category: 'bom', message: t(ctx, `库存不够做 ${quantity} 块：${low.join('；')}`, `Not enough stock for ${quantity} boards: ${low.join('; ')}`), verified: true });
	if (lifecycle.length)
		ctx.findings.push({ id: 'bom-lifecycle', severity: 'warning', category: 'bom', message: t(ctx, `生命周期有风险：${lifecycle.join('；')}`, `Lifecycle risk: ${lifecycle.join('; ')}`), verified: true });
	const catalog = snapshot.catalog ? `${snapshot.catalog.source} @ ${snapshot.catalog.checkedAt}` : 'offline';
	if (!snapshot.catalog)
		ctx.notChecked.push(t(ctx, '库存和实时库分类：没做在线复核，基础/扩展分类是器件放上去时记下的，可能已变', 'Stock and live part class: no online catalog check; basic/extended is what was recorded at placement and may be stale'));

	return {
		lines: groups.size + noLcsc.length,
		parts: parts.length,
		basic: count('basic'),
		preferred: count('preferred'),
		extended: count('extended'),
		unknown: count('unknown'),
		noLcsc,
		catalog,
	};
}

function costAdvisory(ctx: Ctx, snapshot: Snapshot, report: ReviewReport | undefined, assembly: Assembly): MfgReport['cost'] {
	const extended = [...new Set(snapshot.components.filter(c => c.inBom && c.lcsc && c.partClass === 'extended').map(c => c.lcsc!))].sort(naturalCompare);
	const fee = CAP.extendedFeeUsd;
	const feeNote = assembly === 'standard'
		? t(ctx, `标准贴片每种料都收换料费（约 $1.5/种，不分基础扩展，以价格页为准），合并同规格料能省`, `Standard PCBA charges a loading fee for every unique part (about $1.5 each, basic or extended; check the price guide), so merging equivalent parts saves money`)
		: t(ctx, `经济型贴片每种扩展库料收 $${fee.value} 换料费（基础库、优先扩展库免收，来源 ${JLC_SOURCE.fees}，以官网为准）。这块板 ${extended.length} 种扩展库料，约 $${extended.length * fee.value}`, `Economic PCBA charges $${fee.value} per unique Extended part (Basic and Preferred Extended are free; source ${JLC_SOURCE.fees}, verify current pricing). This board has ${extended.length} unique Extended parts, about $${extended.length * fee.value}`);
	const suggestions: CostSuggestion[] = [];
	for (const f of report?.findings ?? []) {
		if (f.ruleId !== 'BOM-003' || !f.fix)
			continue;
		const action = f.fix.actions.find(a => a.kind === 'usePart');
		if (!action || action.kind !== 'usePart')
			continue;
		const original = snapshot.components.find(c => c.ref === action.refs[0]);
		const alt = original?.alternatives?.find(a => a.lcsc === action.lcsc);
		if (!original?.lcsc || !alt)
			continue;
		const changes: string[] = [];
		for (const key of ['Tolerance', 'Voltage Rating', 'Temperature Coefficient', 'Power(Watts)']) {
			const was = original.params[key];
			const now = alt.params[key];
			if (now && was !== now)
				changes.push(`${key}: ${was ?? '?'} → ${now}`);
		}
		if (alt.mpn && alt.mpn !== original.mpn)
			changes.push(`MPN: ${original.mpn ?? '?'} → ${alt.mpn}`);
		suggestions.push({
			refs: action.refs,
			from: original.lcsc,
			to: alt.lcsc,
			changes,
			saves: assembly === 'standard' ? t(ctx, '少一种扩展料（标准贴片仍按种收费，和别的同规格基础料合并才省）', 'One fewer extended part (Standard PCBA still charges per unique part; merging with an existing basic line saves the fee)') : `$${fee.value}`,
		});
	}
	return { uniqueExtended: extended, feeNote, suggestions };
}

function checkCpl(ctx: Ctx, board: Board, snapshot: Snapshot, assembly: Assembly): void {
	void assembly;
	const c = new Collector(ctx);
	const byRef = new Map(snapshot.components.map(x => [x.ref, x]));
	for (const comp of board.components) {
		const part = byRef.get(comp.ref);
		if (!part?.inBom || !part.lcsc)
			continue;
		if (Math.abs(comp.angle % 90) > 0.01 && Math.abs(comp.angle % 90) < 89.99)
			c.add('cpl-angle', { severity: 'info', category: 'cpl', message: t(ctx, '器件不是 90° 的整数倍，在嘉立创贴片预览里确认角度', 'Parts at non-90° angles: confirm the rotation in JLC\'s placement preview'), verified: true }, { refs: [comp.ref], at: [comp.x, comp.y] });
		const smd = comp.pads.filter(p => !p.drill);
		if (smd.length >= 2) {
			const xs = smd.flatMap(p => [p.x - p.width / 2, p.x + p.width / 2]);
			const ys = smd.flatMap(p => [p.y - p.height / 2, p.y + p.height / 2]);
			const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
			const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
			const off = Math.hypot(cx - comp.x, cy - comp.y);
			if (off > 0.5)
				c.add('cpl-origin', { severity: 'info', category: 'cpl', message: t(ctx, '封装原点离焊盘中心超过 0.5 mm：坐标文件按原点给 Mid X/Y，在贴片预览里看器件有没有偏', 'Footprint origin is more than 0.5 mm from the pad centre: the CPL uses the origin as Mid X/Y, so check the part is not offset in the placement preview') }, { refs: [comp.ref], at: [comp.x, comp.y], measured: off });
		}
	}
	const unplaced = snapshot.components.filter(x => x.inBom && x.lcsc && x.hasFootprint !== false && x.inPcb !== false && !board.components.some(b => b.ref === x.ref)).map(x => x.ref);
	if (unplaced.length)
		ctx.findings.push({ id: 'cpl-missing', severity: 'warning', category: 'cpl', message: t(ctx, `BOM 里有但 PCB 上没有的器件，坐标文件里不会有：${unplaced.join(', ')}`, `In the BOM but not on the PCB, so missing from the CPL: ${unplaced.join(', ')}`), refs: unplaced.sort(naturalCompare), verified: true });
	c.flush();
}
