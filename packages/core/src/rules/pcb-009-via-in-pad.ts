import type { BoardComponent, BoardPad } from '@jlc-magpie/model';
import { defineRule } from '../engine/types';
import { listRefs } from './util';

export default defineRule({
	id: 'PCB-009',
	category: 'layout',
	severity: 'warning',
	title: {
		zh: '过孔打在贴片焊盘上',
		en: 'Via in an SMD pad',
	},
	description: {
		zh: '过孔的孔落在贴片焊盘里，回流焊时焊锡会顺着孔流走，焊点少锡、虚焊，小阻容还容易立碑。要么把过孔挪出焊盘用短线引出，要么下单选树脂塞孔加盖（盘中孔工艺）。芯片底部散热焊盘（器件里唯一最大的那个焊盘）上的过孔是故意的，不算。',
		en: 'A via hole inside an SMD pad wicks solder away during reflow: starved joints, and small passives may tombstone. Move the via out with a short track, or order filled-and-capped vias (via-in-pad process). Vias in a thermal pad (the single largest pad of a part) are intentional and skipped.',
	},
	basis: {
		kind: 'practice',
		source: '盘中孔需要填孔加盖，对应 IPC-4761 的 Type VII',
		caveat: { zh: '如果已经打算下单选树脂塞孔，可以忽略', en: 'Ignore if you will order filled and capped vias' },
	},
	needs: ['pcb'],
	defaults: {},
	messages: {
		inPad: {
			zh: '{pads} 的焊盘上打了过孔，回流焊会漏锡。挪到焊盘外，或者下单选树脂塞孔',
			en: 'Vias sit in the pads of {pads} and will wick solder. Move them out, or order filled and capped vias',
		},
	},
	run({ get, report }) {
		const pcb = get('layout');
		if (!pcb)
			return;
		const hits = new Map<string, string>();
		const nets = new Set<string>();
		for (const c of pcb.board.components) {
			const thermal = thermalPad(c);
			for (const pad of c.pads) {
				if (pad.drill || pad === thermal || pad.layer === 'all')
					continue;
				for (const via of pcb.board.vias.filter(v => holeInPad(v.x, v.y, v.drill / 2, pad))) {
					hits.set(`${c.ref}.${pad.number}`, c.ref);
					if (via.net)
						nets.add(via.net);
				}
			}
		}
		if (hits.size) {
			const refs = [...new Set(hits.values())];
			report({ message: 'inPad', confidence: 'computed', refs, nets: [...nets].sort(), params: { pads: listRefs([...hits.keys()]) } });
		}
	},
});

function thermalPad(c: BoardComponent): BoardPad | undefined {
	const smd = c.pads.filter(p => !p.drill);
	if (smd.length < 3)
		return undefined;
	const area = (p: BoardPad) => p.width * p.height;
	const sorted = [...smd].sort((a, b) => area(b) - area(a));
	return area(sorted[0]!) > area(sorted[1]!) ? sorted[0] : undefined;
}

function holeInPad(x: number, y: number, r: number, p: BoardPad): boolean {
	return Math.abs(x - p.x) < p.width / 2 + r && Math.abs(y - p.y) < p.height / 2 + r
		&& Math.hypot(Math.max(0, Math.abs(x - p.x) - p.width / 2), Math.max(0, Math.abs(y - p.y) - p.height / 2)) < r;
}
