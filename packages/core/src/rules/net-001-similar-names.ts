import { defineRule } from '../engine/types';
import { listRefs } from './util';

export function normalizeNetName(net: string): string {
	return net
		.toUpperCase()
		.replace(/(\d+)V(\d+)/g, '$1.$2V')
		.replace(/^\+/, '')
		.replace(/[\s_]/g, '');
}

export default defineRule({
	id: 'NET-001',
	category: 'connectivity',
	severity: 'warning',
	title: {
		zh: '网络名几乎相同却没有连在一起',
		en: 'Nearly identical net names are not connected',
	},
	description: {
		zh: '嘉立创按网络名连接，`1.8V` 和 `+1.8V`、`3V3` 和 `3.3V` 是两个不同的网络。名字只差一个加号或写法时多半是手误，结果就是芯片没上电、信号没接上。',
		en: 'EasyEDA connects by net name, so `1.8V` and `+1.8V` are different nets. Names that differ only by a plus sign or notation are usually a typo that leaves a chip unpowered or a signal open.',
	},
	basis: {
		kind: 'heuristic',
		source: '嘉立创EDA 按网络名连接；名字只差符号时多半是手误',
	},
	defaults: {},
	messages: {
		similar: {
			zh: '{nets} 写法几乎一样，但在原理图里是不同的网络：{detail}',
			en: '{nets} look the same but are separate nets: {detail}',
		},
	},
	run({ get, report }) {
		const topo = get('topology');
		const groups = new Map<string, string[]>();
		for (const net of topo.netNames) {
			if (topo.isAutoNamed(net))
				continue;
			const key = normalizeNetName(net);
			groups.set(key, [...groups.get(key) ?? [], net]);
		}
		for (const nets of groups.values()) {
			if (nets.length < 2)
				continue;
			nets.sort();
			const refsOf = (net: string) => [...new Set(topo.pins(net).map(p => p.component.ref))];
			report({
				message: 'similar',
				confidence: 'heuristic',
				refs: nets.flatMap(refsOf),
				nets,
				params: {
					nets: nets.join(' / '),
					detail: nets.map(n => `${n}（${listRefs(refsOf(n), 4)}）`).join('，'),
				},
			});
		}
	},
});
