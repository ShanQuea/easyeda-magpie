import type { Track } from '@jlc-magpie/model';
import { formatQuantity, quantity } from '@jlc-magpie/model';
import { atNarrowPad, ipc2221, trackLength } from '../analyses';
import { defineRule } from '../engine/types';

export default defineRule({
	id: 'PCB-001',
	category: 'layout',
	severity: 'warning',
	title: {
		zh: '电源走线太细',
		en: 'Power trace too narrow',
	},
	description: {
		zh: '用估算出的电源轨电流（见 PWR-005），按 IPC-2221 算每条电源网络上最窄那段走线能过多少电流（默认温升 10°C）。焊盘出线的短颈子不算；网络有铺铜时不查，电流主要走铜皮。',
		en: 'Using the estimated rail currents (see PWR-005), checks the narrowest trace on each power net against IPC-2221 (10°C rise by default). Short necks into pads are ignored; nets with a copper pour are skipped.',
	},
	basis: {
		kind: 'standard',
		source: 'IPC-2221B 导体载流公式',
		caveat: { zh: 'IPC-2221 的曲线比更新的 IPC-2152 保守，内层尤其明显；铺铜、散热铜皮和板厚都没计入', en: 'IPC-2221 is more conservative than the newer IPC-2152, especially for inner layers; pours and board thermal mass are not modelled' },
	},
	needs: ['pcb'],
	defaults: {
		/** 允许温升 °C */
		rise: 10,
		minLength: 1.5,
	},
	messages: {
		narrow: {
			zh: '{net} 最窄的走线 {width}（{layer}，长 {length}）只能过约 {capacity}，这路估计{kind} {current}',
			en: 'The narrowest trace on {net} is {width} ({layer}, {length} long), good for about {capacity}; the rail draws an estimated {kind} {current}',
		},
	},
	run({ get, options, report }) {
		const pcb = get('layout');
		if (!pcb)
			return;
		for (const [net, load] of get('loads').rails) {
			if (!load.peak || pcb.hasPour(net))
				continue;
			const widest = Math.max(0, ...pcb.tracks(net).map(t => t.width));
			let worst: { capacity: number; track: Track } | undefined;
			for (const t of pcb.tracks(net)) {
				if (trackLength(t) < options.minLength || atNarrowPad(pcb.board, t, widest))
					continue;
				const external = t.layer === 'top' || t.layer === 'bottom';
				const capacity = ipc2221(t.width, pcb.copper(t.layer), external, options.rise);
				if (!worst || capacity < worst.capacity)
					worst = { capacity, track: t };
			}
			if (!worst || worst.capacity >= load.peak)
				continue;
			const average = load.typ > worst.capacity;
			const { track } = worst;
			report({
				message: 'narrow',
				severity: average ? 'error' : 'warning',
				confidence: 'computed',
				nets: [net],
				params: {
					net,
					width: `${track.width.toFixed(2)}mm`,
					layer: track.layer,
					length: `${trackLength(track).toFixed(1)}mm`,
					capacity: rough(worst.capacity),
					kind: average ? { zh: '平均', en: 'average' } : { zh: '峰值', en: 'peak' },
					current: rough(average ? load.typ : load.peak),
				},
			});
		}
	},
});

export function rough(amps: number): string {
	return formatQuantity(quantity(Number(amps.toPrecision(2)), 'A'));
}
