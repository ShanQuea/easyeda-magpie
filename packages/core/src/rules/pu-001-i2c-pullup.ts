import type { Component } from '@jlc-magpie/model';
import { formatQuantity, quantity } from '@jlc-magpie/model';
import { trackLength } from '../analyses/layout';
import { defineRule } from '../engine/types';
import { capacitancePerMm } from './pcb-003-crystal-distance';
import { isSupplyPin, listRefs } from './util';

const I2C_NET = /(?:^|[^A-Z])(?:SCL|SDA)\d*(?:$|[^A-Z])/i;

const VOL = 0.4;
const SPEEDS = {
	'standard': { sink: 3e-3, rise: 1000e-9, name: '100kHz' },
	'fast': { sink: 3e-3, rise: 300e-9, name: '400kHz' },
	'fast-plus': { sink: 20e-3, rise: 120e-9, name: '1MHz' },
} as const;
type Speed = keyof typeof SPEEDS;
const PIN_CAP = 10e-12;

export default defineRule({
	id: 'PU-001',
	category: 'interface',
	severity: 'warning',
	title: {
		zh: 'I2C 上拉',
		en: 'I2C pull-ups',
	},
	description: {
		zh: 'I2C 是开漏总线，SCL、SDA 都要上拉。按 I2C 规范（UM10204）算阻值范围：下限 (VDD − 0.4V) / 3mA，太小器件拉不到低电平；上限 tr / (0.8473 × Cb)，太大上升沿太慢。同一根线上的多颗上拉按并联算；总线电容取每个器件 10pF（规范上限），有 PCB 时再加走线电容，没有 PCB 时偏小，算出的上限偏宽松。没配置速率时按 100kHz 判断，只在 400kHz 不够时提示。',
		en: 'SCL and SDA need pull-ups. The allowed range follows the I2C spec (UM10204): at least (VDD − 0.4V) / 3mA so devices can pull low, at most tr / (0.8473 × Cb) for the rise time. Parallel pull-ups on one line are combined; bus capacitance is 10pF per device (the spec maximum) plus trace capacitance when a PCB is available. Without a configured speed, 100kHz is required and 400kHz only noted.',
	},
	basis: {
		kind: 'standard',
		source: 'NXP UM10204 I2C 规范 Rev.7',
		caveat: { zh: '器件引脚电容取规范上限 10pF；没有 PCB 时不计走线电容', en: 'Pin capacitance uses the 10pF spec maximum; trace capacitance only when a PCB is available' },
	},
	defaults: {
		speed: '' as Speed | '',
	},
	messages: {
		missing: {
			zh: '{net} 上没有找到接到电源的上拉电阻（若外接模块自带上拉可忽略）',
			en: '{net} has no pull-up resistor to a supply rail (ignore if an external module provides one)',
		},
		low: {
			zh: '{net} 的上拉 {refs} 合起来 {value}，{vdd} 下要灌 {current}，超过 I2C 规定的 {sink}，器件可能拉不到低电平。至少要 {min}',
			en: '{net} pull-ups {refs} total {value}; at {vdd} a device must sink {current}, more than the {sink} the I2C spec guarantees, so low level may not be reached. Use at least {min}',
		},
		high: {
			zh: '{net} 的上拉 {refs} 合起来 {value}，总线电容约 {cb}（{detail}），{speed} 时上升沿要求上拉不大于 {max}',
			en: '{net} pull-ups {refs} total {value}; with about {cb} of bus capacitance ({detail}) {speed} needs at most {max}',
		},
	},
	run({ get, options, report }) {
		const topo = get('topology');
		const rails = get('rails');
		const pcb = get('layout');
		for (const net of topo.netNames) {
			if (!I2C_NET.test(net) || topo.pins(net).length < 2)
				continue;

			const pullups = topo.componentsOn(net, 'resistor').filter((r) => {
				const other = topo.otherEnd(r, net);
				return !!other && !topo.isGround(other) && (!!rails.get(other) || isSupplyPin(other));
			});
			if (!pullups.length) {
				report({ message: 'missing', confidence: 'heuristic', nets: [net], refs: topo.componentsOn(net, 'ic').map(c => c.ref), params: { net } });
				continue;
			}
			const values = pullups.map(r => r.value?.value ?? 0);
			if (values.some(v => v <= 0))
				continue;
			const rp = 1 / values.reduce((sum, v) => sum + 1 / v, 0);
			const refs = listRefs(pullups.map(r => r.ref));
			const ohms = (v: number) => formatQuantity(quantity(Number(v.toPrecision(2)), 'Ω'));
			const vdd = Math.max(...pullups.map(r => rails.voltageOf(topo.otherEnd(r, net))?.value ?? 0));
			const speed: Speed = options.speed || 'standard';

			if (vdd > VOL) {
				const sink = SPEEDS[speed].sink;
				const min = (vdd - VOL) / sink;
				if (rp < min) {
					report({
						message: 'low',
						confidence: 'computed',
						refs: pullups.map(r => r.ref),
						nets: [net],
						params: { net, refs, value: ohms(rp), vdd: `${Number(vdd.toFixed(2))}V`, current: formatQuantity(quantity(Number(((vdd - VOL) / rp).toPrecision(2)), 'A')), sink: formatQuantity(quantity(sink, 'A')), min: ohms(min) },
					});
					continue;
				}
			}

			const devices = topo.pins(net).filter(p => !isPassive(p.component)).length;
			const caps = topo.componentsOn(net, 'capacitor').filter(c => topo.isGround(topo.otherEnd(c, net))).reduce((sum, c) => sum + (c.value?.value ?? 0), 0);
			const trace = pcb ? pcb.tracks(net).reduce((sum, t) => sum + trackLength(t) * capacitancePerMm(pcb, t.width), 0) : 0;
			const cb = devices * PIN_CAP + caps + trace;
			const pins = `${devices} × 10pF${caps ? ` + ${pf(caps)}` : ''}`;
			const check = (s: Speed) => SPEEDS[s].rise / (0.8473 * cb);
			const fail = options.speed ? (check(speed) < rp ? speed : undefined) : (check('standard') < rp ? 'standard' : check('fast') < rp ? 'fast' : undefined);
			if (!fail)
				continue;
			report({
				message: 'high',
				severity: !options.speed && fail === 'fast' ? 'info' : undefined,
				confidence: pcb ? 'computed' : 'heuristic',
				refs: pullups.map(r => r.ref),
				nets: [net],
				params: { net, refs, value: ohms(rp), cb: pf(cb), detail: { zh: pcb ? `引脚 ${pins} + 走线 ${pf(trace)}` : `引脚 ${pins}，未计走线`, en: pcb ? `pins ${pins} + traces ${pf(trace)}` : `pins ${pins}, traces not counted` }, speed: SPEEDS[fail].name, max: ohms(check(fail)) },
			});
		}
	},
});

function isPassive(c: Component): boolean {
	return c.kind === 'resistor' || c.kind === 'capacitor' || c.kind === 'inductor' || c.kind === 'ferrite';
}

function pf(farads: number): string {
	return `${Number((farads * 1e12).toPrecision(2))}pF`;
}
