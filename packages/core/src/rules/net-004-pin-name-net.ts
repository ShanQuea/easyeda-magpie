import { defineRule } from '../engine/types';
import { isSupplyPin } from './util';

export default defineRule({
	id: 'NET-004',
	category: 'connectivity',
	severity: 'warning',
	title: {
		zh: '以引脚命名的网络接到同一颗芯片的别的脚',
		en: 'Pin-named net reaches another pin of the same chip',
	},
	description: {
		zh: '网络名就是芯片某只脚的名字（BOOT0、NRST、OSC_IN），这个网络却还接着同一颗芯片上另一只名字对不上的脚。多半是把引脚编号写错、标签贴错了脚，例如 PB2 挂上了 BOOT0。ERC 只看电气类型，网表上也没有断线或单脚网络，别的检查都看不出来。电源和地网络不查。',
		en: 'The net is named after one pin of a chip (BOOT0, NRST, OSC_IN), yet it also reaches another pin of the same chip whose name does not match. Usually a wrong pin number or a label on the wrong pin, e.g. PB2 tied to BOOT0. ERC only sees pin types and nothing is open or single-pinned, so other checks miss it. Power and ground nets are skipped.',
	},
	basis: {
		kind: 'heuristic',
		source: '网络按某只脚命名时，同一颗芯片上只有这只脚（或同名的脚）该在上面',
	},
	defaults: {},
	messages: {
		stray: {
			zh: '{net} 是 {ref} {anchor} 脚的名字，却还接着 {ref} 的 {pins}，检查是不是接错了脚',
			en: '{net} is the name of {ref} pin {anchor}, yet it also reaches {ref} {pins}; check for a wrong pin',
		},
	},
	run({ snapshot, get, report }) {
		const topo = get('topology');
		const rails = get('rails');
		for (const c of snapshot.components) {
			if (c.pins.length <= 2)
				continue;
			for (const net of new Set(c.pins.map(p => p.net).filter((n): n is string => !!n))) {
				if (topo.isAutoNamed(net) || topo.isGround(net) || rails.get(net))
					continue;
				const on = c.pins.filter(p => p.net === net);
				const anchor = on.find(p => names(p.name, net));
				if (!anchor || isSupplyPin(anchor.name))
					continue;
				const stray = on.filter(p => !names(p.name, net));
				if (!stray.length)
					continue;
				report({
					message: 'stray',
					confidence: 'heuristic',
					refs: [c.ref],
					nets: [net],
					params: { net, ref: c.ref, anchor: `${anchor.number} (${anchor.name})`, pins: stray.map(p => `${p.number} (${p.name})`).join(', ') },
				});
			}
		}
	},
});

function names(pinName: string, net: string): boolean {
	const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^P(?=\d)/, '');
	const want = norm(net);
	return !!want && [pinName, ...pinName.split(/[/,()\s-]+/)].some(n => n && norm(n) === want);
}
