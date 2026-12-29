import type { Component } from '@jlc-magpie/model';
import { defineRule } from '../engine/types';
import { listRefs } from './util';

export default defineRule({
	id: 'NET-005',
	category: 'connectivity',
	severity: 'error',
	title: {
		zh: '排容、排阻的脚接错',
		en: 'Array capacitor or resistor wired across elements',
	},
	description: {
		zh: '8 只脚的排容、排阻里是四颗互相隔离的电容或电阻，每颗占对面的两只脚：1-8、2-7、3-6、4-5。接在同一边的两只脚上，中间什么都没有，等于没装。常见于把排容当成一颗普通电容选进来。',
		en: 'An 8-pin isolated array holds four separate capacitors or resistors, each across opposite pins: 1-8, 2-7, 3-6, 4-5. Wiring two pins on the same side connects nothing. Typical when an array was picked instead of a single part.',
	},
	basis: {
		kind: 'practice',
		source: '隔离型 4 联排容、排阻的通用脚位（对面两脚是一颗）',
		caveat: { zh: '只看 8 只脚的隔离型；带公共端的排阻不查。个别型号脚位不同，以手册为准', en: 'Only 8-pin isolated arrays; bussed arrays are skipped. A few parts differ, so check the datasheet' },
	},
	defaults: {},
	messages: {
		useless: {
			zh: '{ref}（{mpn}）是四联的，1-8、2-7、3-6、4-5 各是一颗。现在接的 {pins} 脚不是一对，等于没接。换成单颗的，或者接到对面那只脚',
			en: '{ref} ({mpn}) holds four separate elements across pins 1-8, 2-7, 3-6 and 4-5. Pins {pins} are not a pair, so it does nothing. Use a single part, or wire the opposite pin',
		},
		half: {
			zh: '{ref}（{mpn}）的 {pins} 脚接了线，对面那只脚空着，这一联不起作用',
			en: '{ref} ({mpn}): pins {pins} are wired but the opposite pin is open, so that element does nothing',
		},
	},
	run({ snapshot, report }) {
		for (const c of snapshot.components) {
			if (!isArray(c))
				continue;
			const net = new Map(c.pins.map(p => [Number(p.number), p.net]));
			const wired = [...net].filter(([, n]) => n).map(([n]) => n).sort((a, b) => a - b);
			const single = wired.filter(n => !net.get(9 - n));
			if (!single.length)
				continue;
			const useless = single.length === wired.length;
			report({
				message: useless ? 'useless' : 'half',
				severity: useless ? 'error' : 'warning',
				confidence: 'heuristic',
				refs: [c.ref],
				nets: [...new Set(single.map(n => net.get(n)!))],
				params: { ref: c.ref, mpn: c.mpn ?? '?', pins: listRefs(single.map(String)) },
			});
		}
	},
});

function isArray(c: Component): boolean {
	if (c.pins.length !== 8 || c.pins.some(p => !/^[1-8]$/.test(p.number)))
		return false;
	const { params } = c;
	if (Object.entries(params).some(([k, v]) => /Circuit Type|电路结构/i.test(k) && /公共|并联|bussed|common/i.test(v)))
		return false;
	const count = Object.entries(params).find(([k]) => /^Number of (?:Capacitors|Resistors)$|^(?:电容|电阻)数$/i.test(k))?.[1];
	return Number(count) === 4 || /排阻|排容|(?:resistor|capacitor) array/i.test(c.description ?? '');
}
