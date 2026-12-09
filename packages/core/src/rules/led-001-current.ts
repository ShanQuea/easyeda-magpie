import { formatQuantity, parseQuantity, quantity } from '@jlc-magpie/model';
import { defineRule } from '../engine/types';

export default defineRule({
	id: 'LED-001',
	category: 'derating',
	severity: 'warning',
	title: {
		zh: 'LED 限流',
		en: 'LED current limiting',
	},
	description: {
		zh: '找出 LED 两端直接接在电源和地之间、没有限流电阻的情况；有串联电阻的按 (电源电压 − Vf) / R 算电流，超过器件额定电流或电压不够点亮时提醒。Vf 和额定电流取器件参数，没有就按颜色估。',
		en: 'Flags LEDs wired straight across a supply with no current-limiting resistor. With a series resistor, estimates (Vsupply − Vf) / R and warns when it exceeds the rated current or the supply is too low to light the LED. Vf and rated current come from part parameters, or are guessed from the colour.',
	},
	basis: {
		kind: 'datasheet',
		source: 'LED 的 Vf 和额定电流取器件参数',
		caveat: { zh: '参数里没有时按颜色估 Vf、按 20mA 当额定电流', en: 'Falls back to a colour-based Vf and 20mA when the part has no data' },
	},
	defaults: {
		/** 参数里没写额定电流时用这个 */
		maxCurrent: 20e-3,
	},
	messages: {
		noResistor: {
			zh: '{ref} 直接接在 {supply} 和 {sink} 之间，没有限流电阻，会烧坏',
			en: '{ref} sits directly between {supply} and {sink} with no current-limiting resistor and will burn out',
		},
		tooMuch: {
			zh: '{ref} 经 {res} 接 {supply}（{volts}），电流约 {current}，超过额定 {max}',
			en: '{ref} through {res} from {supply} ({volts}) draws about {current}, above its {max} rating',
		},
		tooLow: {
			zh: '{ref} 接在 {supply}（{volts}），低于它的正向压降 {vf}，可能不亮',
			en: '{ref} is fed from {supply} ({volts}), below its {vf} forward voltage, so it may not light',
		},
	},
	run({ get, options, report }) {
		const rails = get('rails');
		for (const { led, supply, sink, resistors, vf, current } of get('leds')) {
			const volts = formatQuantity(quantity(rails.voltageOf(supply)!.value, 'V'));
			const refs = [led.ref, ...resistors.map(r => r.ref)];
			if (!resistors.length) {
				report({ message: 'noResistor', severity: 'error', confidence: 'heuristic', refs, nets: [supply], params: { ref: led.ref, supply, sink } });
				continue;
			}
			if (current === undefined) {
				report({ message: 'tooLow', severity: 'info', confidence: 'heuristic', refs, nets: [supply], params: { ref: led.ref, supply, volts, vf: formatQuantity(vf) } });
				continue;
			}
			const max = parseQuantity(led.params['Forward Current'] ?? led.params.If, 'A')?.value ?? options.maxCurrent;
			if (current > max * 1.05) {
				report({
					message: 'tooMuch',
					confidence: 'computed',
					refs,
					nets: [supply],
					params: {
						ref: led.ref,
						res: resistors.map(r => `${r.ref} ${formatQuantity(r.value!)}`).join(' + '),
						supply,
						volts,
						current: formatQuantity(quantity(current, 'A')),
						max: formatQuantity(quantity(max, 'A')),
					},
				});
			}
		}
	},
});
