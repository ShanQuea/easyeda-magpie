import type { Board } from '@jlc-magpie/model';
import type { AnalysisContext } from './engine/types';
import { widthForCurrent } from './analyses/stackup';
import { designConstraints } from './constraints';
import { pinRoleOf } from './engine/config';
import { isSupplyPin } from './rules/util';

export type NetClass = 'diff-pair' | 'switch-node' | 'high-current' | 'clock' | 'analog' | 'power' | 'signal' | 'ground';

export interface NetPlan {
	net: string;
	class: NetClass;
	/** 线宽 mm */
	width: number;
	minWidth?: number;
	neckWidth?: number;
	/** 小的先布 */
	order: number;
	why: string;
	/** 差分对的另一根 */
	pair?: string;
}

export interface PairPlan {
	nets: [string, string];
	width: number;
	/** 对内间距 mm */
	gap?: number;
	/** 差分对长度允许偏差 mm */
	lengthTolerance?: number;
	why: string;
}

export interface PlanOverride {
	net: string;
	class?: NetClass;
	width?: number;
	minWidth?: number;
	current?: number;
	/** 和 pairWith 组成差分对 */
	pairWith?: string;
	pairGap?: number;
	/** 指定差分对长度允许偏差 mm */
	lengthTolerance?: number;
	/** 交给铺铜，不布线 */
	pour?: boolean;
}

export interface RoutingPlan {
	nets: NetPlan[];
	pairs: PairPlan[];
	noisy: string[];
	sensitive: string[];
	/** 吵的网络对怕吵的要多让出的距离 mm */
	keepAway: number;
	/** 交给铺铜的网络，布线器跳过 */
	pour: string[];
	defaults: { width: number; minWidth: number; clearance: number; viaDiameter: number; viaDrill: number };
	assumed: string[];
}

const EASYEDA_DEFAULT_CLEARANCE = 0.1524;
const EASYEDA_DEFAULT_MIN_WIDTH = 0.127;

const ORDER: Record<NetClass, number> = { 'diff-pair': 1, 'switch-node': 2, 'high-current': 3, 'clock': 4, 'analog': 5, 'power': 6, 'signal': 7, 'ground': 8 };
const ANALOG_PIN = /^(?:ADC\d*|AIN\d*|IN[+-]\d*|[+-]IN\d*|VREF\+?|AREF|SENSE[+-]?|CS[PN]|ISEN[SE]*[+-]?)$/i;
const CLOCK_NET = /(?:^|_)(?:X?CLK|MCO|OSC(?:_?IN|_?OUT)?|XTAL\d*|XI|XO)(?:$|_)/i;
const NAMED_PAIR_SUFFIXES = [
	{ p: '_USB_DP', n: '_USB_DM' },
	{ p: '_DP', n: '_DM' },
	{ p: '_TXP', n: '_TXN' },
	{ p: '_RXP', n: '_RXN' },
	{ p: '_CAN_H', n: '_CAN_L' },
	{ p: 'CAN_H', n: 'CAN_L' },
	{ p: 'CANH', n: 'CANL' },
	{ p: '_RS485_A', n: '_RS485_B' },
	{ p: 'RS485_A', n: 'RS485_B' },
	{ p: '_D+', n: '_D-' },
	{ p: 'D+', n: 'D-' },
] as const;

const FINE_PADS = 20;
const FINE_PITCH = 0.5;
const FINE_WIDTH = 0.1524;

export function finestPitch(board: Board | undefined): number | undefined {
	const all = (board?.components ?? []).filter(c => c.pads.length >= FINE_PADS).flatMap(c => c.pads.slice(1).map((p, i) => Math.hypot(p.x - c.pads[i]!.x, p.y - c.pads[i]!.y)));
	const min = Math.min(...all.filter(d => d > 0.2));
	return min <= FINE_PITCH + 0.01 ? min : undefined;
}

export function routingPlan(ctx: AnalysisContext, overrides: PlanOverride[] = []): RoutingPlan {
	const topo = ctx.get('topology');
	const rails = ctx.get('rails');
	const board = ctx.snapshot.board;
	const c = designConstraints(ctx);
	const assumed: string[] = [];

	const powerish = new Set([...c.widths.map(w => w.net), ...c.unknownVoltage, ...topo.netNames.filter(n => topo.isGround(n) || rails.voltageOf(n) || /^[+-][A-Z]/i.test(n))]);
	const common = mostCommon(board?.tracks.filter(t => t.net && !powerish.has(t.net)).map(t => t.width));
	const rules = board?.rules;
	const usual = Math.max(common ?? rules?.track?.default ?? 0.2, rules?.track?.min ?? 0);
	const pitch = finestPitch(board);
	const width = pitch !== undefined && !common ? Math.max(Math.min(usual, FINE_WIDTH), rules?.track?.min ?? 0) : usual;
	if (!common && !rules?.track)
		assumed.push('no tracks and no track width rule: signal width 0.2mm');
	const clearance = rules?.clearance ?? Math.min(EASYEDA_DEFAULT_CLEARANCE, common ?? Infinity);
	if (!rules?.clearance)
		assumed.push(`no clearance rule in the project: ${clearance}mm (EasyEDA default 6mil${clearance < EASYEDA_DEFAULT_CLEARANCE ? ', lowered to the signal width already on the board' : ''})`);
	const commonVia = mostCommonVia(pitch === undefined ? board?.vias : board?.vias.filter(v => v.net && !topo.isGround(v.net)));
	const small = pitch !== undefined && !commonVia && rules?.via?.minDiameter && rules.via.minDrill ? { diameter: Math.min(rules.via.diameter ?? Infinity, Math.max(0.5, rules.via.minDiameter)), drill: Math.min(rules.via.drill ?? Infinity, Math.max(0.3, rules.via.minDrill)) } : undefined;
	const viaDiameter = commonVia?.diameter ?? small?.diameter ?? rules?.via?.diameter ?? Math.round((c.viaDrill + 2 * 0.15) * 100) / 100;
	const viaDrill = commonVia?.drill ?? small?.drill ?? rules?.via?.drill ?? c.viaDrill;
	if (!commonVia && !rules?.via)
		assumed.push(`no vias and no via rule: via ${viaDiameter}mm over a ${viaDrill}mm drill (0.15mm annular ring)`);

	const plans = new Map<string, NetPlan>();
	const set = (net: string, cls: NetClass, w: number, why: string, minWidth?: number) => {
		const old = plans.get(net);
		if (old && ORDER[old.class] <= ORDER[cls])
			return;
		const floor = Math.max(minWidth ?? 0, old?.minWidth ?? 0);
		plans.set(net, { net, class: cls, width: Math.max(w, old?.width ?? 0), order: ORDER[cls], why, ...floor > 0 && { minWidth: floor } });
	};

	for (const net of topo.netNames) {
		if (topo.isGround(net))
			set(net, 'ground', width, 'ground');
		else if (rails.voltageOf(net))
			set(net, 'power', usual, `${rails.voltageOf(net)!.value}V rail`);
	}
	for (const net of [...c.unknownVoltage, ...topo.netNames.filter(n => /^[+-][A-Z]/i.test(n) && !rails.voltageOf(n))])
		set(net, 'power', usual, 'power, voltage unknown');
	for (const w of c.widths) {
		const cls = w.why.startsWith('switch node') ? 'switch-node' : 'high-current';
		set(w.net, cls, Math.max(usual, w.outer), `${w.current.toPrecision(2)}A peak${w.lowerBound ? ' (lower bound)' : ''}, IPC-2221`, w.outer);
	}
	const pairs: PairPlan[] = [];
	for (const d of c.diffPairs) {
		const pad = narrowestPad(ctx, [...d.nets]);
		const fits = d.width !== undefined && (pad === undefined ? !c.stackup.assumed.length : d.width <= pad);
		const fallbackWidth = rules?.diffPair?.width ?? width;
		const why = fits
			? `${d.standard}, IPC-2141 edge-coupled with gap = width`
			: `${d.standard}; ${d.width === undefined ? 'needs a verified stackup' : `needs ${d.width.toFixed(2)}mm`} ${pad === undefined ? '(pad geometry unavailable)' : `but pads are ${pad.toFixed(2)}mm`}, so controlled impedance is not possible here. ${/usb/i.test(d.standard)
				? 'Full-speed USB (12 Mbps: RP2040, ESP32-C3, most MCUs) works without it: keep both lines short, side by side and about equal in length, no action needed. High-speed USB (480 Mbps) needs a 4-layer board'
				: 'Use project pair rules or set dimensions from the interface requirement'}`;
		const gap = fits ? d.width! : rules?.diffPair?.gap;
		pairs.push({
			nets: [...d.nets],
			width: fits ? d.width! : fallbackWidth,
			...gap !== undefined && { gap },
			why: `${why}${gap === undefined ? '; pair gap is not configured' : ''}; length tolerance is not configured`,
		});
	}
	for (const [p, n, pattern] of namedDifferentialPairs(topo.netNames)) {
		if (pairs.some(pair => pair.nets.includes(p) || pair.nets.includes(n)))
			continue;
		const rule = rules?.diffPair;
		pairs.push({
			nets: [p, n],
			width: rule?.width ?? width,
			...rule?.gap !== undefined && { gap: rule.gap },
			why: `${pattern} net-name pair; no impedance, gap, or skew target inferred from names${rule ? '; project differential rule supplies width/gap' : ''}`,
		});
	}
	for (const x of c.crystals) {
		for (const net of x.nets)
			set(net, 'clock', width, `${x.ref} crystal, keep under ${x.maxTrace.toFixed(1)}mm per side`);
	}
	for (const x of ctx.snapshot.components.filter(p => p.kind === 'crystal' && !p.pins.some(pin => isSupplyPin(pin.name)))) {
		for (const net of new Set(x.pins.map(p => p.net).filter((n): n is string => !!n && !topo.isGround(n)))) {
			for (const r of topo.componentsOn(net, 'resistor')) {
				const far = topo.otherEnd(r, net);
				const pins = far ? topo.pins(far) : [];
				if (far && pins.length === 2 && pins.some(p => p.component.kind === 'ic'))
					set(far, 'clock', width, `${x.ref} crystal through ${r.ref}`);
			}
		}
	}
	for (const net of topo.netNames) {
		if (!topo.isAutoNamed(net) && CLOCK_NET.test(net))
			set(net, 'clock', width, 'clock by name');
	}
	for (const reg of ctx.get('regulators')) {
		if (reg.feedbackNet)
			set(reg.feedbackNet, 'analog', width, `feedback of ${reg.component.ref}`);
	}
	for (const net of topo.netNames) {
		for (const { component, pin } of topo.pins(net)) {
			const role = pinRoleOf(ctx.config, component, pin);
			if (role === 'switch')
				set(net, 'switch-node', width, `configured switch pin ${component.ref}.${pin.number}`);
			else if (role === 'clock')
				set(net, 'clock', width, `configured clock pin ${component.ref}.${pin.number}`);
			else if (role === 'analog' || role === 'feedback')
				set(net, 'analog', width, `configured ${role} pin ${component.ref}.${pin.number}`);
			else if (role === 'power-out' || role === 'supply')
				set(net, 'power', width, `configured ${role} pin ${component.ref}.${pin.number}`);
		}
		if (!powerish.has(net) && topo.pins(net).some(p => p.component.kind === 'ic' && ANALOG_PIN.test(p.pin.name)))
			set(net, 'analog', width, 'analog input pin');
	}

	for (const { net, current } of overrides) {
		if (!current || !(current > 0) || topo.isGround(net))
			continue;
		const wide = Math.ceil(widthForCurrent(current, c.stackup.outerCopper, true) * 100) / 100;
		const tight = Math.ceil(widthForCurrent(current, c.stackup.outerCopper, true, 20) * 100) / 100;
		const neck = Math.ceil(widthForCurrent(current, c.stackup.outerCopper, true, 30) * 100) / 100;
		const old = plans.get(net);
		const cls = wide <= width ? old?.class ?? 'power' : old?.class === 'switch-node' ? 'switch-node' : 'high-current';
		plans.set(net, { net, class: cls, width: Math.max(width, wide), order: ORDER[cls], why: `${current}A in the design, IPC-2221`, ...tight > (rules?.track?.min ?? EASYEDA_DEFAULT_MIN_WIDTH) && { minWidth: tight, neckWidth: neck } });
	}

	const pour = new Set<string>();
	for (const o of overrides) {
		if (o.pour)
			pour.add(o.net);
		if (o.pairWith) {
			const existing = pairs.find(p => p.nets.includes(o.net) && p.nets.includes(o.pairWith!));
			if (existing) {
				existing.width = o.width ?? existing.width;
				existing.gap = o.pairGap ?? existing.gap;
				existing.lengthTolerance = o.lengthTolerance ?? existing.lengthTolerance;
				existing.why = o.lengthTolerance === undefined
					? 'set by AI or user; length tolerance remains unset or unchanged, verify against the interface requirement'
					: 'set by AI or user; explicit length tolerance';
			}
			else {
				for (let i = pairs.length - 1; i >= 0; i--) {
					if (pairs[i]!.nets.includes(o.net) || pairs[i]!.nets.includes(o.pairWith))
						pairs.splice(i, 1);
				}
				const rule = rules?.diffPair;
				const gap = o.pairGap ?? rule?.gap;
				pairs.push({
					nets: [o.net, o.pairWith],
					width: o.width ?? rule?.width ?? width,
					...gap !== undefined && { gap },
					...o.lengthTolerance !== undefined && { lengthTolerance: o.lengthTolerance },
					why: `set by AI or user; ${gap === undefined ? 'pair gap is unset; ' : ''}${o.lengthTolerance === undefined ? 'length tolerance is unset; ' : ''}specify only dimensions backed by a board rule or interface requirement`,
				});
			}
		}
		else if (o.pairGap !== undefined || o.lengthTolerance !== undefined) {
			const existing = pairs.find(p => p.nets.includes(o.net));
			if (existing) {
				existing.gap = o.pairGap ?? existing.gap;
				existing.lengthTolerance = o.lengthTolerance ?? existing.lengthTolerance;
			}
		}
		if (o.class || o.width || o.minWidth !== undefined) {
			const old = plans.get(o.net);
			const cls = o.class ?? old?.class ?? 'signal';
			const ipcFloor = old?.minWidth;
			const floor = o.minWidth !== undefined ? o.minWidth : ipcFloor;
			const target = o.width ?? old?.width ?? width;
			const w = o.minWidth !== undefined ? Math.max(target, floor ?? 0) : o.width !== undefined && o.width < (ipcFloor ?? 0) ? o.width : Math.max(target, floor ?? 0);
			const effectiveFloor = w < (floor ?? 0) ? w : floor;
			const narrowedNote = ipcFloor !== undefined && w < ipcFloor - 1e-6
				? `; narrowed below full-rail IPC estimate ${ipcFloor.toFixed(2)}mm (verify branch current)`
				: '';
			plans.set(o.net, { net: o.net, class: cls, width: w, order: ORDER[cls], why: `set by AI or user${narrowedNote}`, ...effectiveFloor && effectiveFloor > 0 && { minWidth: effectiveFloor } });
		}
	}
	for (const p of pairs) {
		for (const [i, net] of p.nets.entries())
			plans.set(net, { net, class: 'diff-pair', width: p.width, order: ORDER['diff-pair'], why: p.why, pair: p.nets[1 - i] });
	}
	for (const net of topo.netNames) {
		if (!plans.has(net))
			plans.set(net, { net, class: 'signal', width, order: ORDER.signal, why: '' });
	}

	const nets = [...plans.values()].sort((a, b) => a.order - b.order || b.width - a.width || a.net.localeCompare(b.net));
	const sensitive = nets.filter(n => n.class === 'clock' || n.class === 'analog' || n.class === 'diff-pair').map(n => n.net);
	return {
		nets,
		pairs,
		noisy: nets.filter(n => n.class === 'switch-node').map(n => n.net),
		sensitive,
		keepAway: 2 * Math.max(width, ...nets.filter(n => sensitive.includes(n.net)).map(n => n.width)),
		pour: [...pour],
		defaults: { width, minWidth: Math.min(width, rules?.track?.min ?? EASYEDA_DEFAULT_MIN_WIDTH), clearance, viaDiameter, viaDrill },
		assumed,
	};
}

/** 差分对引脚上最窄的焊盘边 */
function narrowestPad(ctx: AnalysisContext, nets: string[]): number | undefined {
	const sizes = ctx.snapshot.board?.components.flatMap(c => c.pads.filter(p => p.net && nets.includes(p.net)).map(p => Math.min(p.width, p.height)));
	return sizes?.length ? Math.min(...sizes) : undefined;
}

function mostCommonVia(vias: Array<{ diameter: number; drill: number }> | undefined) {
	const d = mostCommon(vias?.map(v => v.diameter));
	return d === undefined ? undefined : { diameter: d, drill: vias!.find(v => Math.abs(v.diameter - d) < 1e-3)!.drill };
}

function mostCommon(values: number[] | undefined): number | undefined {
	if (!values?.length)
		return undefined;
	const count = new Map<number, number>();
	for (const v of values) {
		const k = Math.round(v * 1000) / 1000;
		count.set(k, (count.get(k) ?? 0) + 1);
	}
	return [...count].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]![0];
}

function namedDifferentialPairs(netNames: readonly string[]): Array<[string, string, string]> {
	const byUpper = new Map(netNames.map(net => [net.toUpperCase(), net]));
	const found: Array<[string, string, string]> = [];
	const seen = new Set<string>();
	for (const upper of [...byUpper.keys()].sort()) {
		for (const suffix of NAMED_PAIR_SUFFIXES) {
			if (!upper.endsWith(suffix.p))
				continue;
			const partner = `${upper.slice(0, -suffix.p.length)}${suffix.n}`;
			const positive = byUpper.get(upper);
			const negative = byUpper.get(partner);
			if (!positive || !negative || positive === negative)
				continue;
			const key = [positive, negative].sort().join('\0');
			if (!seen.has(key)) {
				seen.add(key);
				found.push([positive, negative, `${suffix.p}/${suffix.n}`]);
			}
			break;
		}
	}
	return found;
}
