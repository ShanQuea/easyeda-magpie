import type { Component } from '@jlc-magpie/model';
import { formatQuantity } from '@jlc-magpie/model';
import { defineRule } from '../engine/types';
import { capacitorType, isSupplyPin, listRefs } from './util';

export default defineRule({
	id: 'DEC-001',
	category: 'decoupling',
	severity: 'warning',
	title: {
		zh: 'IC 电源脚缺少去耦电容',
		en: 'IC supply pin lacks decoupling',
	},
	description: {
		zh: '检查每颗 IC 的电源脚所在网络上，是否有接地的陶瓷去耦电容。只有电解或大容量 MLCC 时，高频噪声仍然压不住。原理图层面只能按网络判断，摆放距离要到 PCB 阶段再查。',
		en: 'Checks that every IC supply net has a ceramic decoupling capacitor to ground. Electrolytic or large bulk capacitors alone do not decouple high-frequency noise.',
	},
	basis: {
		kind: 'practice',
		source: '每个电源脚就近一颗陶瓷电容，多数芯片手册的推荐电路',
		caveat: { zh: '“10µF 以内的陶瓷电容才算去耦”是常用分界，不是条文；芯片手册另有要求时以手册为准', en: 'Treating ceramics up to 10µF as decoupling is a convention, not a rule; the chip datasheet wins' },
	},
	defaults: {
		/** 不超过这个容值的陶瓷电容才算去耦 */
		maxDecouplingCap: 10e-6,
	},
	messages: {
		none: {
			zh: '{ref} 的 {pins} 接在 {net}，该网络上没有任何接地电容',
			en: '{ref} pins {pins} on {net} have no capacitor to ground',
		},
		bulkOnly: {
			zh: '{ref} 的 {pins} 接在 {net}，该网络只有大容量或电解电容（{caps}），缺少 ≤{limit} 的陶瓷去耦',
			en: '{ref} pins {pins} on {net} only have bulk or electrolytic capacitors ({caps}); no ceramic ≤{limit}',
		},
	},
	run({ snapshot, get, options, report }) {
		const topo = get('topology');
		for (const ic of snapshot.components) {
			if (ic.kind !== 'ic')
				continue;

			const pinsByNet = new Map<string, string[]>();
			for (const pin of ic.pins) {
				if (!pin.net || topo.isGround(pin.net) || !isSupplyPin(pin.name))
					continue;
				const list = pinsByNet.get(pin.net) ?? [];
				list.push(pin.name);
				pinsByNet.set(pin.net, list);
			}

			for (const [net, pins] of pinsByNet) {
				const caps = topo.componentsOn(net, 'capacitor').filter(c => topo.isGround(topo.otherEnd(c, net)));
				const params = { ref: ic.ref, pins: listRefs([...new Set(pins)]), net };
				if (!caps.length) {
					report({ message: 'none', confidence: 'heuristic', refs: [ic.ref], nets: [net], params });
					continue;
				}
				const decouples = (c: Component) => !c.value || (capacitorType(c) !== 'electrolytic' && capacitorType(c) !== 'tantalum' && c.value.value <= options.maxDecouplingCap * 1.0001);
				if (!caps.some(decouples)) {
					report({
						message: 'bulkOnly',
						severity: 'info',
						confidence: 'heuristic',
						refs: [ic.ref, ...caps.map(c => c.ref)],
						nets: [net],
						params: { ...params, caps: listRefs(caps.map(c => `${c.ref} ${formatQuantity(c.value!)}`), 3), limit: formatQuantity({ value: options.maxDecouplingCap, unit: 'F' }) },
					});
				}
			}
		}
	},
});
