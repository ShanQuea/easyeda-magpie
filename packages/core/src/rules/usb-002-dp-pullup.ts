import type { Component } from '@jlc-magpie/model';
import type { Topology } from '../analyses';
import { formatQuantity } from '@jlc-magpie/model';
import { defineRule } from '../engine/types';

/** USB 插座上的 D+ 脚 */
const DP_PIN = /^(?:D\+|DP\d?|USB_?DP)$/i;
const NO_INTERNAL = /^(?:STM32F10[23]|STM32F30[23]|STM32F373|GD32F10[23]|GD32F303|APM32F10[23])/i;
const RPU = 1.5e3;
const TOLERANCE = 0.05;

export default defineRule({
	id: 'USB-002',
	category: 'interface',
	severity: 'error',
	title: {
		zh: 'USB 全速 D+ 上拉',
		en: 'USB full-speed D+ pull-up',
	},
	description: {
		zh: '全速 USB 设备要在 D+ 上接 1.5kΩ 上拉，主机靠它发现设备插入。STM32F103 这类芯片的 USB 外设内部没有这颗上拉，板上没接的话插电脑不识别。上拉可以直接接 3.3V，也可以接一个 GPIO 由程序控制。',
		en: 'A full-speed USB device needs a 1.5kΩ pull-up on D+ so the host sees it attach. Chips like the STM32F103 have none inside the USB peripheral, so without one on the board the computer never detects the device. It may go to 3.3V or to a GPIO controlled by firmware.',
	},
	basis: {
		kind: 'standard',
		source: 'USB 2.0 规范 7.1.5 全速设备 D+ 上拉 1.5kΩ；STM32F103 数据手册 USB 一节要求外接上拉',
		caveat: { zh: '只认识内部没有上拉的几个系列，其它芯片默认有内部上拉不查', en: 'Only knows families without an internal pull-up; other chips are assumed to have one' },
	},
	defaults: {},
	messages: {
		missing: {
			zh: '{ic}（{mpn}）的 USB 内部没有 D+ 上拉，{net} 上也没接，插电脑不会识别。在 {net} 上加一颗 1.5kΩ 到 3.3V（或接一个 GPIO 由程序控制）',
			en: '{ic} ({mpn}) has no internal D+ pull-up and {net} has none either, so the computer will not detect it. Add 1.5kΩ from {net} to 3.3V (or to a GPIO under firmware control)',
		},
		value: {
			zh: '{net} 的上拉 {res} 是 {value}，USB 规范要求 1.5kΩ ±5%',
			en: 'The pull-up {res} on {net} is {value}; USB requires 1.5kΩ ±5%',
		},
	},
	run({ snapshot, get, report }) {
		const topo = get('topology');
		for (const conn of snapshot.components) {
			if (conn.kind !== 'connector')
				continue;
			const seen = new Set<string>();
			for (const pin of conn.pins.filter(p => p.net && DP_PIN.test(p.name))) {
				if (seen.has(pin.net!))
					continue;
				seen.add(pin.net!);
				const line = follow(pin.net!, topo);
				const ic = line.ic;
				if (!ic)
					continue;
				const pullups = line.parts.filter(c => c.kind === 'resistor' && line.nets.some((n) => {
					const other = topo.otherEnd(c, n);
					return other && !line.nets.includes(other) && !topo.isGround(other);
				}));
				const net = line.nets.at(-1)!;
				if (!pullups.length) {
					report({ message: 'missing', confidence: 'computed', refs: [ic.ref, conn.ref], nets: [net], params: { ic: ic.ref, mpn: ic.mpn!, net } });
					continue;
				}
				const r = pullups[0]!;
				if (r.value && Math.abs(r.value.value - RPU) > RPU * TOLERANCE)
					report({ message: 'value', confidence: 'computed', refs: [r.ref], nets: [net], params: { net, res: r.ref, value: formatQuantity(r.value) } });
			}
		}
	},
});

function follow(start: string, topo: Topology): { nets: string[]; parts: Component[]; ic?: Component } {
	const cost = new Map<string, number>([[start, 0]]);
	const back = new Map<string, string>();
	const open = [start];
	let ic: Component | undefined;
	let end: string | undefined;
	while (open.length) {
		open.sort((a, b) => cost.get(a)! - cost.get(b)!);
		const net = open.shift()!;
		const chip = topo.pins(net).map(p => p.component).find(c => c.kind === 'ic' && NO_INTERNAL.test(c.mpn ?? ''));
		if (chip) {
			ic = chip;
			end = net;
			break;
		}
		for (const c of topo.componentsOn(net)) {
			if (c.kind !== 'resistor' && c.kind !== 'ferrite' && c.kind !== 'inductor')
				continue;
			const next = topo.otherEnd(c, net);
			if (!next || topo.isGround(next))
				continue;
			const d = cost.get(net)! + (c.kind === 'resistor' ? c.value?.value ?? 0 : 0);
			if (d < (cost.get(next) ?? Infinity)) {
				cost.set(next, d);
				back.set(next, net);
				open.push(next);
			}
		}
	}
	const nets: string[] = [];
	for (let n = end; n; n = back.get(n))
		nets.unshift(n);
	const parts = [...new Set(nets.flatMap(n => topo.componentsOn(n)))];
	return { nets, parts, ic };
}
