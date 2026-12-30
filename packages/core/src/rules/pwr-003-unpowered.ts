import type { Component, Pin } from '@jlc-magpie/model';
import type { Topology } from '../analyses/topology';
import type { ResolvedConfig } from '../engine/config';
import { pinRoleOf } from '../engine/config';
import { defineRule } from '../engine/types';
import { isSupplyPin, listRefs } from './util';

const SERIES = new Set(['resistor', 'inductor', 'ferrite', 'diode', 'fuse', 'transistor']);
const OWN_REGULATOR = { chip: /^DRV8/i, pin: /^(?:AVDD|DVDD|V3P3(?:OUT)?|VINT|VREG)$/i };
const SWITCHER = { sw: /^(?:P?SW|LX|PH)\d*$/i, input: /^P?V?IN\d*$/i, pin: /^(?:VCC|VDD|INTVCC|VREG|BIAS)$/i };
const SOURCE_KINDS = new Set(['connector', 'other', 'switch']);

export default defineRule({
	id: 'PWR-003',
	category: 'power',
	severity: 'error',
	title: {
		zh: '芯片电源脚没有供电',
		en: 'IC supply pin has no power source',
	},
	description: {
		zh: '找出 IC 电源脚（VDD、VCC、VIN、VLED+ 等）所在的网络上，除了别的芯片的电源脚和电容，什么都没有：没有稳压器输出、没有连接器、没有模块、也没有经电阻电感二极管从别处引过来。这种芯片上电后不会工作，常见原因是网络名写错或漏连线。',
		en: 'Flags supply pins (VDD, VCC, VIN, VLED+…) on nets that contain nothing but other supply pins and capacitors: no regulator output, connector, module, or series element bringing power in. Usually a mistyped net name or a missing wire.',
	},
	basis: {
		kind: 'heuristic',
		source: '电源网络上找不到任何供电来源',
	},
	defaults: { internalBypass: [] as string[] },
	messages: {
		unpowered: {
			zh: '{refs} 的电源脚 {pins} 接在 {net}，这个网络上没有任何供电来源（只有 {others}）',
			en: '{refs} supply pins {pins} are on {net}, which has no power source (only {others})',
		},
		alone: {
			zh: '{refs} 的电源脚 {pins} 接在 {net}，这个网络上没有接任何别的东西',
			en: '{refs} supply pins {pins} are on {net}, which is connected to nothing else',
		},
		floating: {
			zh: '{ref} 的电源脚 {pins} 没有连接',
			en: '{ref} supply pins {pins} are not connected',
		},
	},
	run({ snapshot, get, config, options, report }) {
		const topo = get('topology');
		const bypass = new Set(Array.isArray(options.internalBypass) ? options.internalBypass : []);
		const regulatorOutputs = new Set(get('regulators').map(r => r.outputNet).filter(Boolean));
		const consumers = new Map<string, Array<{ component: Component; pin: Pin }>>();

		for (const c of snapshot.components) {
			if (c.kind !== 'ic')
				continue;
			const isConsumerSupply = (p: Pin) => {
				const role = pinRoleOf(config, c, p);
				if (role)
					return role === 'supply';
				return isSupplyPin(p.name);
			};
			const floating = c.pins.filter(p => !p.net && isConsumerSupply(p));
			const open = floating.filter(p => !c.pins.some(q => q.net && q.name === p.name));
			if (open.length)
				report({ message: 'floating', severity: 'warning', confidence: 'heuristic', refs: [c.ref], params: { ref: c.ref, pins: listRefs([...new Set(open.map(p => p.name))]) } });
			for (const pin of c.pins) {
				if (!pin.net || topo.isGround(pin.net) || !isConsumerSupply(pin))
					continue;
				if (OWN_REGULATOR.chip.test(c.mpn ?? '') && OWN_REGULATOR.pin.test(pin.name))
					continue;
				if (SWITCHER.pin.test(pin.name) && c.pins.some(p => SWITCHER.sw.test(p.name) && p.net) && c.pins.some(p => SWITCHER.input.test(p.name) && p.net && p.net !== pin.net) && isLocalBypass(c, pin, topo))
					continue;
				if (c.lcsc && bypass.has(`${c.lcsc}.${pin.number}`) && isLocalBypass(c, pin, topo))
					continue;
				consumers.set(pin.net, [...consumers.get(pin.net) ?? [], { component: c, pin }]);
			}
		}

		for (const [net, list] of consumers) {
			if (regulatorOutputs.has(net) || config.rails.has(net) || hasSource(net, topo, config))
				continue;
			const refs = [...new Set(list.map(x => x.component.ref))];
			const others = topo.componentsOn(net).filter(c => !refs.includes(c.ref)).map(c => c.ref);
			report({
				message: others.length ? 'unpowered' : 'alone',
				confidence: 'heuristic',
				refs: [...refs, ...others],
				nets: [net],
				params: {
					refs: listRefs(refs),
					pins: listRefs([...new Set(list.map(x => x.pin.name))]),
					net,
					others: listRefs(others),
				},
			});
		}
	},
});

function isLocalBypass(owner: Component, output: Pin, topo: Topology): boolean {
	const others = topo.pins(output.net!).filter(({ component, pin }) => component !== owner || pin !== output);
	return others.length > 0 && others.every(({ component }) => component.kind === 'capacitor'
		&& component.pins.length === 2 && component.pins.some(pin => topo.isGround(pin.net)));
}

function hasSource(net: string, topo: Topology, config: ResolvedConfig): boolean {
	return topo.pins(net).some(({ component, pin }) => {
		const role = pinRoleOf(config, component, pin);
		if (role === 'power-out' || role === 'switch')
			return true;
		if (role === 'supply' || role === 'internal-bypass' || role === 'nc')
			return false;
		if (SOURCE_KINDS.has(component.kind))
			return true;
		if (component.kind === 'ic')
			return !isSupplyPin(pin.name);
		return SERIES.has(component.kind) && component.pins.some(p => p.net && p.net !== net && !topo.isGround(p.net));
	});
}
