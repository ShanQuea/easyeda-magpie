import { formatQuantity } from '@jlc-magpie/model';
import { defineRule } from '../engine/types';

export default defineRule({
	id: 'PWR-002',
	category: 'power',
	severity: 'error',
	title: {
		zh: '稳压器输入电压超出额定范围',
		en: 'Regulator input outside rated range',
	},
	description: {
		zh: '把稳压器输入网络的电压（来自配置、上游稳压器或网络名）和器件库里的输入电压范围比较。超上限会直接烧芯片，低于下限则无法正常稳压。',
		en: 'Compares the voltage on each regulator input net with the input range from the part library.',
	},
	basis: {
		kind: 'datasheet',
		source: '器件参数里的输入电压范围',
	},
	defaults: {},
	messages: {
		over: {
			zh: '{ref}（{mpn}）输入网络 {net} 为 {vin}，超过额定上限 {max}',
			en: '{ref} ({mpn}) input {net} is {vin}, above the rated maximum {max}',
		},
		under: {
			zh: '{ref}（{mpn}）输入网络 {net} 为 {vin}，低于最低工作电压 {min}',
			en: '{ref} ({mpn}) input {net} is {vin}, below the minimum operating voltage {min}',
		},
	},
	run({ get, report, unchecked }) {
		const rails = get('rails');
		for (const reg of get('regulators')) {
			if (!reg.inputNet || !reg.vinRange) {
				unchecked([reg.component.ref], { zh: '器件参数里没有输入电压范围', en: 'no input range in the part data' });
				continue;
			}
			const rail = rails.get(reg.inputNet);
			if (!rail) {
				unchecked([reg.component.ref], { zh: '输入电压未知', en: 'input voltage unknown' });
				continue;
			}
			const params = {
				ref: reg.component.ref,
				mpn: reg.component.mpn ?? '?',
				net: reg.inputNet,
				vin: formatQuantity(rail.voltage),
				min: formatQuantity(reg.vinRange.min),
				max: formatQuantity(reg.vinRange.max),
			};
			const confidence = rail.source === 'name' ? 'heuristic' : 'computed';
			if (rail.voltage.value > reg.vinRange.max.value)
				report({ message: 'over', confidence, refs: [reg.component.ref], nets: [reg.inputNet], params });
			else if (rail.voltage.value < reg.vinRange.min.value)
				report({ message: 'under', severity: 'warning', confidence, refs: [reg.component.ref], nets: [reg.inputNet], params });
		}
	},
});
