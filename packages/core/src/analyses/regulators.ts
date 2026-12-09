import type { Component, Pin, Quantity, Range } from '@jlc-magpie/model';
import type { ResolvedConfig } from '../engine/config';
import type { AnalysisContext } from '../engine/types';
import type { Topology } from './topology';
import { parseQuantity, parseRange, quantity } from '@jlc-magpie/model';
import vrefTable from '../data/vref.json';
import { componentFact, pinRoleOf } from '../engine/config';

export interface Divider {
	top: Component[];
	/** FB → 地 一侧 */
	bottom: Component[];
	rTop: number;
	rBottom: number;
}

export interface Regulator {
	component: Component;
	kind: 'adjustable' | 'fixed';
	topology: 'linear' | 'switching';
	inputNet?: string;
	outputNet?: string;
	feedbackNet?: string;
	vinRange?: Range;
	vref?: { value: Quantity; source: 'config' | 'table' | 'library' };
	divider?: Divider;
	vout?: Quantity;
	/** 可调型没算出 Vout 的原因 */
	unresolved?: 'no-divider' | 'no-vref';
}

const FB_PIN = /^(?:V?FB|ADJ|FEEDBACK)$/i;
const IN_PIN = /^(?:P?VIN\d*|IN|VI)$/i;
const OUT_PIN = /^(?:VOUT\d*|OUT|VO)$/i;
const SUPPLY_AS_IN = /^(?:VDD|VCC)$/i;
const SW_PIN = /^(?:SW\d*|LX\d*|PH)$/i;
const VREF_PARAM = /reference|vref|基准|feedback voltage/i;

export function regulators(ctx: AnalysisContext): Regulator[] {
	const topo = ctx.get('topology');
	const result: Regulator[] = [];
	for (const component of ctx.snapshot.components) {
		const fact = componentFact(ctx.config, component);
		if (fact?.regulator === false)
			continue;
		if (component.kind !== 'ic' && !fact?.regulator)
			continue;
		const reg = detect(component, topo, ctx.config);
		if (reg)
			result.push(reg);
	}
	return result;
}

function detect(component: Component, topo: Topology, config: ResolvedConfig): Regulator | undefined {
	const fact = componentFact(config, component);
	const regFact = fact?.regulator && typeof fact.regulator === 'object' ? fact.regulator : undefined;
	const roleOf = (pin: Pin) => pinRoleOf(config, component, pin);
	const rolePin = (role: string) => component.pins.find(p => roleOf(p) === role);
	const fb = rolePin('feedback') ?? component.pins.find(p => !roleOf(p) && FB_PIN.test(p.name));
	const inputNet = regFact?.inputNet ?? rolePin('supply')?.net ?? (component.pins.find(p => !roleOf(p) && IN_PIN.test(p.name)) ?? component.pins.find(p => !roleOf(p) && SUPPLY_AS_IN.test(p.name)))?.net;
	const outPinNet = regFact?.outputNet ?? rolePin('power-out')?.net ?? component.pins.find(p => !roleOf(p) && OUT_PIN.test(p.name))?.net;
	const fbNet = regFact?.feedbackNet ?? fb?.net;
	const outputRange = parseRange(component.params['Output Voltage'], 'V');
	const vinRange = inputRange(component);
	const switching = regFact?.topology
		? regFact.topology === 'switching'
		: component.pins.some(p => roleOf(p) === 'switch' || (!roleOf(p) && SW_PIN.test(p.name)) || (p.net && p.net !== inputNet && p.net !== outPinNet && !topo.isGround(p.net) && topo.componentsOn(p.net, 'inductor').length > 0));
	const topology = switching ? 'switching' as const : 'linear' as const;

	if (regFact?.vout && (outPinNet || fbNet)) {
		return {
			component,
			kind: fbNet && !topo.isGround(fbNet) ? 'adjustable' : 'fixed',
			topology,
			inputNet,
			outputNet: outPinNet ?? fbNet,
			...fbNet && !topo.isGround(fbNet) && { feedbackNet: fbNet },
			vinRange,
			...regFact.vref && { vref: { value: regFact.vref, source: 'config' as const } },
			vout: regFact.vout,
		};
	}

	if (fbNet && !topo.isGround(fbNet))
		return resolveAdjustable(component, fbNet, { topology, inputNet, outputNet: outPinNet, vinRange, outputRange, configuredVref: regFact?.vref }, topo);

	if (outPinNet && outputRange && outputRange.min.value === outputRange.max.value) {
		return { component, kind: 'fixed', topology, inputNet, outputNet: outPinNet, vinRange, vout: outputRange.min };
	}
	return undefined;
}

function resolveAdjustable(
	component: Component,
	feedbackNet: string,
	base: { topology: Regulator['topology']; inputNet?: string; outputNet?: string; vinRange?: Range; outputRange?: Range; configuredVref?: Quantity },
	topo: Topology,
): Regulator {
	const reg: Regulator = {
		component,
		kind: 'adjustable',
		topology: base.topology,
		inputNet: base.inputNet,
		outputNet: base.outputNet,
		feedbackNet,
		vinRange: base.vinRange,
		vref: base.configuredVref ? { value: base.configuredVref, source: 'config' } : findVref(component, base.outputRange),
	};

	const divider = findDivider(feedbackNet, component, topo);
	const fixedOut = base.outputRange && base.outputRange.min.value === base.outputRange.max.value ? base.outputRange.min : undefined;
	if (!divider && fixedOut)
		return { ...reg, kind: 'fixed', outputNet: feedbackNet, vref: undefined, vout: fixedOut };
	if (!divider) {
		reg.unresolved = 'no-divider';
		return reg;
	}
	reg.divider = divider.divider;
	reg.outputNet = divider.outputNet;
	if (!reg.vref) {
		reg.unresolved = 'no-vref';
		return reg;
	}
	reg.vout = quantity(reg.vref.value.value * (1 + divider.divider.rTop / divider.divider.rBottom), 'V');
	return reg;
}

function findVref(component: Component, outputRange?: Range): Regulator['vref'] {
	const mpn = component.mpn?.toUpperCase();
	const entry = mpn && vrefTable.entries.find(e => mpn.startsWith(e.prefix));
	if (entry)
		return { value: quantity(entry.vref, 'V'), source: 'table' };

	for (const [key, raw] of Object.entries(component.params)) {
		if (!VREF_PARAM.test(key))
			continue;
		const v = parseQuantity(raw, 'V');
		if (v)
			return { value: v, source: 'library' };
	}

	// 可调型的"输出电压"下限就是基准电压
	if (outputRange && outputRange.min.value < outputRange.max.value)
		return { value: outputRange.min, source: 'library' };
	return undefined;
}

interface Branch {
	parts: Component[];
	r: number;
	net: string;
}

function findDivider(feedbackNet: string, regulator: Component, topo: Topology) {
	const top: Branch[] = [];
	const bottom: Branch[] = [];
	for (const r of topo.componentsOn(feedbackNet, 'resistor')) {
		if (r === regulator)
			continue;
		const branch = followSeries(r, feedbackNet, topo);
		if (!branch)
			continue;
		(topo.isGround(branch.net) ? bottom : top).push(branch);
	}
	if (!top.length || !bottom.length)
		return undefined;

	const outputNet = (top.find(b => !topo.isAutoNamed(b.net)) ?? top[0]!).net;
	const topBranches = top.filter(b => b.net === outputNet);
	return {
		outputNet,
		divider: {
			top: topBranches.flatMap(b => b.parts),
			bottom: bottom.flatMap(b => b.parts),
			rTop: parallel(topBranches.map(b => b.r)),
			rBottom: parallel(bottom.map(b => b.r)),
		},
	};
}

function followSeries(first: Component, fromNet: string, topo: Topology): Branch | undefined {
	const parts: Component[] = [];
	let r = 0;
	let current: Component | undefined = first;
	let net = fromNet;
	while (current && parts.length < 3) {
		const value = current.value?.value;
		const next = topo.otherEnd(current, net);
		if (value === undefined || !next)
			return undefined;
		parts.push(current);
		r += value;
		net = next;
		if (!topo.isAutoNamed(net))
			break;
		const members = topo.pins(net);
		const onward = topo.componentsOn(net, 'resistor').filter(c => c !== current);
		current = members.length === 2 && onward.length === 1 ? onward[0] : undefined;
	}
	return { parts: parts.reverse(), r, net };
}

function parallel(values: number[]): number {
	return 1 / values.reduce((sum, v) => sum + 1 / v, 0);
}

function inputRange(component: Component): Range | undefined {
	const range = parseRange(component.params['Voltage - Supply'] ?? component.params['Input Voltage'], 'V');
	if (range && range.min.value === range.max.value)
		return { min: { value: 0, unit: 'V' }, max: range.max };
	return range;
}
