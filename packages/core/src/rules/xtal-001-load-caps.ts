import { defineRule } from '../engine/types';
import { isSupplyPin } from './util';

export default defineRule({
	id: 'XTAL-001',
	category: 'interface',
	severity: 'warning',
	title: {
		zh: '晶振缺负载电容',
		en: 'Crystal without load capacitors',
	},
	description: {
		zh: '无源晶振的两只脚各需要一颗电容到地（负载电容），缺了会不起振或频率偏。有些芯片内置负载电容，以手册为准。有源晶振（带电源脚）不查。',
		en: 'Each pin of a passive crystal needs a capacitor to ground. Without them it may not start or runs off-frequency. Some chips have internal load caps; check the datasheet. Oscillators with a supply pin are skipped.',
	},
	basis: {
		kind: 'practice',
		source: 'Pierce 振荡电路，无源晶振两脚各一颗负载电容',
	},
	defaults: {},
	messages: {
		missing: {
			zh: '{ref} 的 {nets} 上没有接到地的电容，确认芯片有内置负载电容，否则晶振可能不起振',
			en: '{ref} has no capacitor to ground on {nets}; unless the chip has internal load caps the crystal may not start',
		},
	},
	run({ snapshot, get, report }) {
		const topo = get('topology');
		for (const x of snapshot.components) {
			if (x.kind !== 'crystal' || x.pins.some(p => isSupplyPin(p.name)))
				continue;
			const signals = [...new Set(x.pins.map(p => p.net).filter((n): n is string => !!n && !topo.isGround(n)))];
			if (signals.length !== 2)
				continue;
			const bare = signals.filter(net => !topo.componentsOn(net, 'capacitor').some(c => topo.isGround(topo.otherEnd(c, net))));
			if (bare.length)
				report({ message: 'missing', confidence: 'heuristic', refs: [x.ref], nets: bare, params: { ref: x.ref, nets: bare.join(', ') } });
		}
	},
});
