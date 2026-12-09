import { formatQuantity } from '@jlc-magpie/model';
import { defineRule } from '../engine/types';
import { CAPACITOR_TYPE_NAME, capacitorType, DEFAULT_DERATING, percent, ratedVoltage } from './util';

export default defineRule({
	id: 'DRT-001',
	category: 'derating',
	severity: 'warning',
	title: {
		zh: '电容耐压余量不足',
		en: 'Capacitor voltage derating',
	},
	description: {
		zh: '用电容两端网络的电压比对额定耐压。超过额定值是错误；超过降额比例是警告：MLCC 在直流偏压下有效容值会大幅下降，电解和钽电容超压寿命会急剧缩短。两端电压都已知时才检查。',
		en: 'Compares the voltage across each capacitor with its rating. MLCCs lose much of their capacitance under DC bias; electrolytic and tantalum capacitors age fast when over-stressed.',
	},
	basis: {
		kind: 'practice',
		source: '元件降额，参考 NASA EEE-INST-002 和电容厂商的直流偏压曲线',
		caveat: { zh: '默认比例（陶瓷/钽 50%、电解 80%）是常用取值，可按产品可靠性要求在配置里改', en: 'The default ratios (ceramic/tantalum 50%, electrolytic 80%) are common choices; adjust them in the config' },
	},
	defaults: {
		/** 工作电压 / 额定电压 的上限 */
		ratio: DEFAULT_DERATING,
		slack: 0.01,
	},
	messages: {
		over: {
			zh: '{ref} 耐压 {rated}，但两端电压 {v}（{nets}），已超过额定值',
			en: '{ref} is rated {rated} but sees {v} ({nets})',
		},
		derating: {
			zh: '{ref}（{type}）耐压 {rated}，两端 {v}（{nets}），占 {ratio}，建议不超过 {limit}',
			en: '{ref} ({type}) rated {rated} sees {v} ({nets}), {ratio} of rating; keep below {limit}',
		},
	},
	run({ snapshot, get, options, report, unchecked }) {
		const topo = get('topology');
		const rails = get('rails');
		for (const c of snapshot.components) {
			if (c.kind !== 'capacitor')
				continue;
			const rated = ratedVoltage(c);
			const nets = c.pins.map(p => p.net).filter((n): n is string => !!n);
			if (!rated || nets.length !== 2)
				continue;
			const [va, vb] = nets.map(n => rails.voltageOf(n));
			if (!va || !vb) {
				unchecked([c.ref], { zh: '两端电压不全知道', en: 'voltage on one side unknown' });
				continue;
			}

			const v = Math.abs(va.value - vb.value);
			const ratio = v / rated.value;
			const type = capacitorType(c);
			const limit = options.ratio[type];
			const fromName = nets.some(n => !topo.isGround(n) && rails.get(n)?.source === 'name');
			const params = {
				ref: c.ref,
				type: CAPACITOR_TYPE_NAME[type],
				rated: formatQuantity(rated),
				v: formatQuantity({ value: v, unit: 'V' }),
				nets: nets.join(' / '),
				ratio: percent(ratio, 0),
				limit: percent(limit, 0),
			};
			const confidence = fromName ? 'heuristic' : 'computed';
			if (ratio > 1)
				report({ message: 'over', severity: 'error', confidence, refs: [c.ref], nets, params });
			else if (ratio > limit * (1 + options.slack))
				report({ message: 'derating', confidence, refs: [c.ref], nets, params });
		}
	},
});
