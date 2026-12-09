import type { Component } from '@jlc-magpie/model';
import type { AnalysisContext } from './engine/types';
import type { Coating, SpacingClass } from './rules/pcb-008-clearance';
import { parseQuantity } from '@jlc-magpie/model';
import { ipc2221 } from './analyses/layout';
import { microstripCapacitancePerMm, stackupOf, widthForCurrent, widthForZdiff } from './analyses/stackup';
import { series } from './rules/pcb-003-crystal-distance';
import { ipc2221Spacing } from './rules/pcb-008-clearance';
import { isSupplyPin } from './rules/util';

export interface ConstraintOptions {
	/** 允许温升 °C */
	rise?: number;
	coating?: Coating;
	viaDrill?: number;
}

export interface NetWidth {
	net: string;
	voltage?: number;
	/** 按峰值电流算，A */
	current: number;
	lowerBound: boolean;
	outer: number;
	inner?: number;
	/** 换层时至少几个过孔 */
	vias: number;
	why: string;
}

export interface Spacing {
	a: { volts: number; nets: string[] };
	b: { volts: number; nets: string[] };
	volts: number;
	/** 外层走线、外露焊盘、内层 */
	track: number;
	pad: number;
	inner?: number;
	classes: [SpacingClass, SpacingClass, SpacingClass?];
}

export interface DiffPair {
	nets: [string, string];
	standard: string;
	target: number;
	width?: number;
}

export interface CrystalLimit {
	ref: string;
	nets: string[];
	cl: number;
	caps: [number, number];
	maxTrace: number;
}

export interface DesignConstraints {
	stackup: { layers: number; outerCopper: number; innerCopper?: number; h: number; er: number; assumed: string[] };
	rise: number;
	viaDrill: number;
	widths: NetWidth[];
	spacing: Spacing[];
	diffPairs: DiffPair[];
	crystals: CrystalLimit[];
	unknownVoltage: string[];
}

const SW_PIN = /^(?:SW\d*|LX\d*|PH)$/i;
const USB_P = /^(?:D\+|DP\d?|USB_?DP|USB_?D\+)$/i;
const USB_N = /^(?:D-|DM\d?|DN\d?|USB_?DM|USB_?DN|USB_?D-)$/i;

export function designConstraints(ctx: AnalysisContext, options: ConstraintOptions = {}): DesignConstraints {
	const rise = options.rise ?? 10;
	const coating = options.coating ?? 'mask';
	const topo = ctx.get('topology');
	const rails = ctx.get('rails');
	const budget = ctx.get('loads');
	const board = ctx.snapshot.board;
	const stack = stackupOf(board);
	const inners = board?.copperLayers.filter(l => l !== 'top' && l !== 'bottom') ?? [];
	const innerCopper = inners.length ? board!.copperThickness[inners[0]!] ?? 0.0175 : undefined;
	const viaDrill = options.viaDrill ?? commonDrill(board?.vias.map(v => v.drill)) ?? 0.3;
	const perVia = ipc2221(Math.PI * viaDrill, 0.018, false, rise);

	const widths: NetWidth[] = [];
	const add = (net: string, current: number, lowerBound: boolean, why: string) => {
		if (current <= 0 || widths.some(w => w.net === net))
			return;
		widths.push({
			net,
			voltage: rails.voltageOf(net)?.value,
			current,
			lowerBound,
			outer: widthForCurrent(current, stack.t, true, rise),
			...innerCopper && { inner: widthForCurrent(current, innerCopper, false, rise) },
			vias: Math.max(1, Math.ceil(current / perVia)),
			why,
		});
	};
	for (const reg of ctx.get('regulators')) {
		const out = budget.outputOf(reg);
		if (!out?.peak)
			continue;
		if (reg.topology === 'switching') {
			for (const pin of reg.component.pins.filter(p => p.net && SW_PIN.test(p.name)))
				add(pin.net!, out.peak, out.unknown.length > 0, `switch node of ${reg.component.ref}`);
		}
	}
	for (const r of budget.rails.values())
		add(r.net, r.peak, r.unknown.length > 0, 'rail load');
	widths.sort((a, b) => b.current - a.current);

	const levels = new Map<number, Set<string>>();
	const unknownVoltage = new Set<string>();
	for (const net of topo.netNames) {
		const v = rails.voltageOf(net)?.value;
		if (v === undefined) {
			if (!topo.isAutoNamed(net) && looksLikePower(net, ctx))
				unknownVoltage.add(net);
			continue;
		}
		const key = Math.round(v * 100) / 100;
		if (!levels.has(key))
			levels.set(key, new Set());
		levels.get(key)!.add(net);
	}
	const sorted = [...levels.keys()].sort((a, b) => b - a);
	const spacing: Spacing[] = [];
	for (let i = 0; i < sorted.length; i++) {
		for (let j = i + 1; j < sorted.length; j++) {
			const va = sorted[i]!;
			const vb = sorted[j]!;
			const dv = Math.abs(va - vb);
			const track: SpacingClass = coating === 'conformal' ? 'A5' : coating === 'mask' ? 'B4' : 'B2';
			const pad: SpacingClass = coating === 'conformal' ? 'A7' : 'A6';
			spacing.push({
				a: { volts: va, nets: [...levels.get(va)!] },
				b: { volts: vb, nets: [...levels.get(vb)!] },
				volts: dv,
				track: ipc2221Spacing(track, dv),
				pad: ipc2221Spacing(pad, dv),
				...inners.length && { inner: ipc2221Spacing('B1', dv) },
				classes: [track, pad, ...inners.length ? ['B1' as const] : []] as Spacing['classes'],
			});
		}
	}
	spacing.sort((a, b) => b.volts - a.volts);

	const diffPairs: DiffPair[] = [];
	for (const c of ctx.snapshot.components) {
		if (c.kind !== 'ic' && c.kind !== 'connector')
			continue;
		const p = c.pins.find(x => x.net && USB_P.test(x.name))?.net;
		const n = c.pins.find(x => x.net && USB_N.test(x.name))?.net;
		if (!p || !n || p === n || diffPairs.some(d => d.nets.includes(p)))
			continue;
		const width = widthForZdiff(stack, 90);
		diffPairs.push({ nets: [p, n], standard: 'USB 2.0 §7.1: 90Ω ±15% differential', target: 90, ...width && { width } });
	}

	const crystals: CrystalLimit[] = [];
	const cPerMm = microstripCapacitancePerMm(stack, 0.2);
	for (const x of ctx.snapshot.components) {
		if (x.kind !== 'crystal' || x.pins.some(p => isSupplyPin(p.name)))
			continue;
		const cl = parseCl(x);
		const nets = [...new Set(x.pins.map(p => p.net).filter((n): n is string => !!n && !topo.isGround(n)))];
		if (!cl || nets.length !== 2)
			continue;
		const caps = nets.map(n => topo.componentsOn(n, 'capacitor').find(c => c.value && topo.isGround(topo.otherEnd(c, n)))?.value?.value);
		if (!caps[0] || !caps[1])
			continue;
		const [c1, c2] = [caps[0], caps[1]];
		let maxTrace = 0;
		if (series(c1, c2) < cl && cPerMm > 0) {
			let lo = 0;
			let hi = 500;
			for (let i = 0; i < 50; i++) {
				const mid = (lo + hi) / 2;
				if (series(c1 + mid * cPerMm, c2 + mid * cPerMm) > cl)
					hi = mid;
				else lo = mid;
			}
			maxTrace = lo;
		}
		crystals.push({ ref: x.ref, nets, cl, caps: [c1, c2], maxTrace });
	}

	return {
		stackup: { layers: board?.copperLayers.length ?? 2, outerCopper: stack.t, ...innerCopper && { innerCopper }, h: stack.h, er: stack.er, assumed: stack.assumed },
		rise,
		viaDrill,
		widths,
		spacing,
		diffPairs,
		crystals,
		unknownVoltage: [...unknownVoltage],
	};
}

function commonDrill(drills: number[] | undefined): number | undefined {
	if (!drills?.length)
		return undefined;
	const count = new Map<number, number>();
	for (const d of drills)
		count.set(Math.round(d * 100) / 100, (count.get(Math.round(d * 100) / 100) ?? 0) + 1);
	return [...count].sort((a, b) => b[1] - a[1])[0]![0];
}

function parseCl(x: Component): number | undefined {
	return parseQuantity(x.params['Load Capacitance'], 'F')?.value;
}

function looksLikePower(net: string, ctx: AnalysisContext): boolean {
	if (ctx.get('regulators').some(r => r.inputNet === net))
		return true;
	return isSupplyPin(net) || ctx.get('topology').pins(net).some(p => p.component.kind === 'ic' && isSupplyPin(p.pin.name));
}
