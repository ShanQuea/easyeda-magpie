import type { Component } from '@jlc-magpie/model';
import type { AnalysisContext } from '../engine/types';
import type { Regulator } from './regulators';
import { parseQuantity } from '@jlc-magpie/model';
import loadTable from '../data/loads.json';

export interface Load {
	/** 板外负载（配置里按网络填的）没有器件 */
	component?: Component;
	label: string;
	net: string;
	/** 平均电流，算发热用 */
	typ: number;
	/** 瞬时最大，比额定电流用 */
	peak: number;
	source: 'config' | 'table' | 'library' | 'computed' | 'regulator';
	note?: string;
}

export interface RailLoad {
	net: string;
	typ: number;
	peak: number;
	loads: Load[];
	unknown: Component[];
}

export interface PowerBudget {
	readonly rails: ReadonlyMap<string, RailLoad>;
	outputOf: (reg: Regulator) => RailLoad | undefined;
}

/** 开关电源没写效率时按这个估 */
const EFFICIENCY = 0.85;
const CURRENT_PARAMS = ['Current - Supply', 'Supply Current', 'Current Consumption', 'Operating Current', 'Current - Output'];

/** 自带驱动的彩灯的数据脚 */
const DATA_PIN = /^(?:DIN?|DOU?T?|DATA_?(?:IN|OUT))$/i;
const SMART_LED = { typ: 0.02, peak: 0.06, source: 'table' as const, note: '满亮白光' };

export function loads(ctx: AnalysisContext): PowerBudget {
	const topo = ctx.get('topology');
	const rails = ctx.get('rails');
	const regs = ctx.get('regulators');
	const regByComponent = new Map(regs.map(r => [r.component, r]));
	const configured = ctx.config.loads;

	const direct = new Map<string, Load[]>();
	const unknown = new Map<string, Component[]>();
	const push = <T>(map: Map<string, T[]>, net: string, item: T) => {
		const list = map.get(net);
		if (list)
			list.push(item);
		else map.set(net, [item]);
	};

	for (const { led, supply, current } of ctx.get('leds')) {
		if (current)
			push(direct, supply, { component: led, label: led.ref, net: supply, typ: current, peak: current, source: 'computed' });
	}
	for (const c of ctx.snapshot.components) {
		if (regByComponent.has(c))
			continue;
		const smartLed = c.kind === 'led' && c.pins.some(p => DATA_PIN.test(p.name)) && c.pins.some(p => p.net && topo.isGround(p.net));
		if (c.kind !== 'ic' && c.kind !== 'other' && c.kind !== 'connector' && !smartLed)
			continue;
		const supply = c.pins
			.map(p => p.net)
			.filter((n): n is string => !!n && !topo.isGround(n) && (rails.voltageOf(n)?.value ?? 0) > 0)
			.sort((a, b) => rails.voltageOf(b)!.value - rails.voltageOf(a)!.value)[0];
		if (!supply)
			continue;
		const fromConfig = configured.get(c.ref);
		if (fromConfig) {
			push(direct, supply, { component: c, label: c.ref, net: supply, ...fromConfig, source: 'config' });
			continue;
		}
		const est = estimate(c) ?? (smartLed ? SMART_LED : undefined);
		if (est)
			push(direct, supply, { component: c, label: c.ref, net: supply, ...est });
		else if (c.kind !== 'connector')
			push(unknown, supply, c);
	}
	for (const [net, value] of configured) {
		if (topo.pins(net).length)
			push(direct, net, { label: net, net, ...value, source: 'config' });
	}

	const result = new Map<string, RailLoad>();
	const visiting = new Set<string>();
	const total = (net: string): RailLoad => {
		const cached = result.get(net);
		if (cached)
			return cached;
		const rail: RailLoad = { net, typ: 0, peak: 0, loads: [...direct.get(net) ?? []], unknown: [...unknown.get(net) ?? []] };
		if (visiting.has(net))
			return rail;
		visiting.add(net);
		for (const reg of regs) {
			if (reg.inputNet !== net || !reg.outputNet || reg.outputNet === net)
				continue;
			const out = total(reg.outputNet);
			rail.unknown.push(...out.unknown);
			const vin = rails.voltageOf(net)?.value;
			const vout = reg.vout?.value ?? rails.voltageOf(reg.outputNet)?.value;
			const ratio = reg.topology === 'linear' || !vin || !vout ? 1 : vout / (EFFICIENCY * vin);
			rail.loads.push({ component: reg.component, label: reg.component.ref, net, typ: out.typ * ratio, peak: out.peak * ratio, source: 'regulator' });
		}
		visiting.delete(net);
		rail.typ = rail.loads.reduce((s, l) => s + l.typ, 0);
		rail.peak = rail.loads.reduce((s, l) => s + l.peak, 0);
		const said = ctx.config.currents.get(net);
		if (said !== undefined)
			rail.peak = Math.max(rail.typ, said);
		result.set(net, rail);
		return rail;
	};
	for (const r of rails.all)
		total(r.net);

	return {
		rails: result,
		outputOf: reg => reg.outputNet ? result.get(reg.outputNet) : undefined,
	};
}

function estimate(c: Component): Pick<Load, 'typ' | 'peak' | 'source' | 'note'> | undefined {
	for (const key of CURRENT_PARAMS) {
		const q = parseQuantity(c.params[key], 'A');
		if (q && q.value > 0)
			return { typ: q.value, peak: q.value, source: 'library' };
	}
	const mpn = c.mpn?.toUpperCase();
	const entry = mpn && loadTable.entries.find(e => mpn.startsWith(e.prefix));
	if (entry)
		return { typ: entry.typ, peak: entry.peak, source: 'table', note: entry.note };
	return undefined;
}
