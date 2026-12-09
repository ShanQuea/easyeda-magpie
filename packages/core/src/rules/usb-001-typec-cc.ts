import type { Component } from '@jlc-magpie/model';
import { formatQuantity } from '@jlc-magpie/model';
import { defineRule } from '../engine/types';

const CC = /^CC[12]$/i;

export default defineRule({
	id: 'USB-001',
	category: 'interface',
	severity: 'error',
	title: {
		zh: 'Type-C 的 CC 下拉',
		en: 'Type-C CC pull-downs',
	},
	description: {
		zh: '受电的 Type-C 口，USB-C 规范要求 CC1、CC2 各自经一颗 5.1kΩ（±20%）下拉到地，C-to-C 线才会给电。两个 CC 共用一颗电阻、缺下拉、阻值不对都会导致用 C 口充电器时不上电。CC 接了 PD 控制器或上拉到电源（供电方）的不查。',
		en: 'A Type-C sink needs a separate 5.1kΩ (±20%) pull-down on each of CC1 and CC2, per the USB-C spec, or C-to-C cables will not supply power. A shared resistor, a missing one or a wrong value all fail with C chargers. CC lines driven by a PD controller or pulled up (source role) are skipped.',
	},
	basis: {
		kind: 'standard',
		source: 'USB Type-C Cable and Connector Specification：受电端 Rd = 5.1kΩ ±20%',
	},
	defaults: {},
	messages: {
		shared: {
			zh: '{ref} 的 CC1、CC2 接在同一个网络 {net} 上，共用一颗下拉。用 C-to-C 线时不会给电，CC1、CC2 要各接一颗 5.1kΩ 到地',
			en: 'CC1 and CC2 of {ref} share net {net} and one pull-down; C-to-C cables will not supply power. Give each its own 5.1kΩ to ground',
		},
		missing: {
			zh: '{ref} 的 {pin} 没有下拉到地的电阻，用 C 口充电器时不会给电。接一颗 5.1kΩ 到地',
			en: '{pin} of {ref} has no pull-down to ground, so C chargers will not supply power. Add 5.1kΩ to ground',
		},
		value: {
			zh: '{ref} 的 {pin} 下拉 {res} 是 {value}，规范要求 5.1kΩ ±20%',
			en: '{pin} of {ref} is pulled down by {res} = {value}; the spec requires 5.1kΩ ±20%',
		},
	},
	run({ snapshot, get, report }) {
		const topo = get('topology');
		for (const c of snapshot.components) {
			const cc = c.pins.filter(p => CC.test(p.name));
			if (c.kind !== 'connector' || cc.length < 2)
				continue;
			const nets = [...new Set(cc.map(p => p.net))];
			if (nets.length === 1 && nets[0]) {
				report({ message: 'shared', confidence: 'computed', refs: [c.ref], nets: [nets[0]], params: { ref: c.ref, net: nets[0] } });
				continue;
			}
			for (const pin of cc) {
				if (!pin.net)
					continue;
				const others = topo.pins(pin.net).filter(p => p.component !== c).map(p => p.component);
				if (others.some(o => o.kind === 'ic') || others.some(o => o.kind === 'resistor' && !topo.isGround(topo.otherEnd(o, pin.net!))))
					continue;
				const rd = others.filter((o): o is Component & { value: NonNullable<Component['value']> } => o.kind === 'resistor' && !!o.value && topo.isGround(topo.otherEnd(o, pin.net!)));
				if (!rd.length) {
					report({ message: 'missing', confidence: 'computed', refs: [c.ref], nets: [pin.net], params: { ref: c.ref, pin: pin.name } });
					continue;
				}
				const r = rd[0]!;
				if (r.value.value < 5.1e3 * 0.8 || r.value.value > 5.1e3 * 1.2)
					report({ message: 'value', confidence: 'computed', refs: [c.ref, r.ref], nets: [pin.net], params: { ref: c.ref, pin: pin.name, res: r.ref, value: formatQuantity(r.value) } });
			}
		}
	},
});
