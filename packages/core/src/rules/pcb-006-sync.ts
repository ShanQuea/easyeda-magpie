import { defineRule } from '../engine/types';
import { listRefs } from './util';

export default defineRule({
	id: 'PCB-006',
	category: 'layout',
	severity: 'error',
	title: {
		zh: 'PCB 和原理图不一致',
		en: 'PCB out of sync with the schematic',
	},
	description: {
		zh: '原理图改了没有“更新到 PCB”时，板子做出来是旧电路。对比两边的器件，以及每个引脚和哪些引脚连在一起（只比连接，不比网络名：原理图起了名而 PCB 上还是自动名不算不一致）。',
		en: 'If schematic changes were never pushed to the PCB, the board is built from the old circuit. Compares parts on both sides and which pins every pin is connected to (connectivity only: a net named in the schematic but auto-named on the PCB is not a difference).',
	},
	basis: {
		kind: 'vendor',
		source: '嘉立创EDA 原理图需“更新到 PCB”才会同步',
	},
	needs: ['pcb'],
	defaults: {},
	messages: {
		missing: {
			zh: '原理图里的 {refs} 在 PCB 上没有，需要“更新到 PCB”',
			en: '{refs} from the schematic are not on the PCB; run Update PCB',
		},
		extra: {
			zh: 'PCB 上的 {refs} 在原理图里没有',
			en: '{refs} on the PCB are not in the schematic',
		},
		net: {
			zh: '{count} 处引脚连接和原理图不同，比如 {examples}，需要“更新到 PCB”',
			en: '{count} pin connections differ from the schematic, e.g. {examples}; run Update PCB',
		},
	},
	run({ snapshot, get, report }) {
		const pcb = get('layout');
		if (!pcb)
			return;
		const placed = snapshot.components.filter(c => c.inPcb !== false && c.hasFootprint !== false);
		const missing = placed.filter(c => !pcb.component(c.ref)).map(c => c.ref);
		const names = new Set(snapshot.components.map(c => c.ref));
		const extra = pcb.board.components.filter(c => !names.has(c.ref)).map(c => c.ref);
		if (missing.length)
			report({ message: 'missing', confidence: 'computed', refs: missing, params: { refs: listRefs(missing) } });
		if (extra.length)
			report({ message: 'extra', severity: 'warning', confidence: 'computed', refs: extra, params: { refs: listRefs(extra) } });

		const common = placed.filter(c => pcb.component(c.ref)?.pads.length);
		const schGroups = new Map<string, string[]>();
		const pcbGroups = new Map<string, string[]>();
		const add = (groups: Map<string, string[]>, net: string | undefined, key: string) => {
			if (net)
				groups.set(net, [...groups.get(net) ?? [], key]);
		};
		for (const c of common) {
			for (const pin of c.pins)
				add(schGroups, pin.net, `${c.ref}.${pin.number}`);
			for (const pad of new Map(pcb.component(c.ref)!.pads.map(p => [p.number, p])).values())
				add(pcbGroups, pad.net, `${c.ref}.${pad.number}`);
		}
		const padNet = new Map<string, string | undefined>();
		const pinNet = new Map<string, string | undefined>();
		for (const c of common) {
			const board = pcb.component(c.ref)!;
			for (const pin of c.pins) {
				const pad = board.pads.find(p => p.number === pin.number);
				if (!pad)
					continue;
				pinNet.set(`${c.ref}.${pin.number}`, pin.net);
				padNet.set(`${c.ref}.${pin.number}`, pad.net);
			}
		}
		const moved = new Set<string>();
		const matched = new Set<string>();
		for (const [, keys] of schGroups) {
			const votes = new Map<string, number>();
			for (const k of keys) {
				const n = padNet.get(k);
				if (n)
					votes.set(n, (votes.get(n) ?? 0) + 1);
			}
			const best = [...votes].sort((x, y) => y[1] - x[1])[0]?.[0];
			if (best)
				matched.add(best);
			const there = new Set(best ? pcbGroups.get(best) : []);
			for (const k of keys) {
				if (!there.has(k) && keys.length + there.size > 1)
					moved.add(k);
			}
			for (const k of there) {
				if (!keys.includes(k))
					moved.add(k);
			}
		}
		for (const [net, keys] of pcbGroups) {
			if (!matched.has(net) && keys.length > 1)
				keys.forEach(k => moved.add(k));
		}
		const diffs = [...moved].sort().map(key => ({
			ref: key.slice(0, key.lastIndexOf('.')),
			text: `${key} ${padNet.get(key) || '∅'} → ${pinNet.get(key) || '∅'}`,
		}));
		if (diffs.length) {
			const refs = [...new Set(diffs.map(d => d.ref))];
			report({ message: 'net', confidence: 'computed', refs, params: { count: diffs.length, examples: diffs.slice(0, 3).map(d => d.text).join('; ') } });
		}
	},
});
