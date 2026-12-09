import { formatQuantity, parseQuantity, quantity } from '@jlc-magpie/model';
import { defineRule } from '../engine/types';

export default defineRule({
	id: 'PWR-006',
	category: 'power',
	severity: 'warning',
	title: {
		zh: '稳压器带不动负载',
		en: 'Regulator overloaded',
	},
	description: {
		zh: '把稳压器输出轨上估出来的负载电流（见 PWR-005）和器件库里的额定输出电流比较。平均电流就超了报错；只有峰值超（比如 Wi-Fi 发射、GSM 突发）提醒，峰值时电压会跌，芯片可能复位。',
		en: 'Compares the estimated load on each regulator output (see PWR-005) with its rated output current. An average above the rating is an error; a peak above it (Wi-Fi bursts, GSM transmit) is a warning, since the rail sags and chips may brown out.',
	},
	basis: {
		kind: 'datasheet',
		source: '器件参数里的额定输出电流',
		caveat: { zh: '负载电流是估算，见 PWR-005', en: 'Load current is estimated, see PWR-005' },
	},
	defaults: {},
	messages: {
		average: {
			zh: '{ref}（{mpn}）额定输出 {max}，{net} 上的负载平均就要 {typ}',
			en: '{ref} ({mpn}) is rated {max}, but the load on {net} averages {typ}',
		},
		peak: {
			zh: '{ref}（{mpn}）额定输出 {max}，{net} 上的负载峰值约 {peak}（{who}），峰值时电压会跌，可能导致复位',
			en: '{ref} ({mpn}) is rated {max}, but the load on {net} peaks near {peak} ({who}); the rail will sag and may cause resets',
		},
	},
	run({ get, report, unchecked }) {
		const budget = get('loads');
		for (const reg of get('regulators')) {
			const max = parseQuantity(reg.component.params['Output Current'], 'A')?.value;
			const out = budget.outputOf(reg);
			if (!max || !out?.peak || !reg.outputNet) {
				if (!max)
					unchecked([reg.component.ref], { zh: '器件参数里没有额定输出电流', en: 'no rated output current in the part data' });
				continue;
			}
			const params = {
				ref: reg.component.ref,
				mpn: reg.component.mpn ?? '?',
				net: reg.outputNet,
				max: formatQuantity(quantity(max, 'A')),
				typ: formatQuantity(quantity(out.typ, 'A')),
				peak: formatQuantity(quantity(out.peak, 'A')),
				who: [...out.loads].sort((a, b) => b.peak - a.peak).slice(0, 3).map(l => `${l.label} ${formatQuantity(quantity(l.peak, 'A'))}`).join(', '),
			};
			const refs = [reg.component.ref];
			if (out.typ > max)
				report({ message: 'average', severity: 'error', confidence: 'computed', refs, nets: [reg.outputNet], params });
			else if (out.peak > max * 1.05)
				report({ message: 'peak', confidence: 'computed', refs, nets: [reg.outputNet], params });
		}
	},
});
