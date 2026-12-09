import type { Component, Pin, Quantity } from '@jlc-magpie/model';
import type { AnalysisContext } from '../engine/types';
import type { Rails } from './rails';
import type { Topology } from './topology';
import { parseRange, quantity } from '@jlc-magpie/model';

const ANODE = /^(?:A|\+|ANODE)$/i;
const CATHODE = /^(?:[KC\-]|CATHODE)$/i;

/** 器件参数里没写 Vf 时按颜色估 */
const COLOR_VF: Array<[RegExp, number]> = [
	[/[红橙黄]|red|orange|yellow|amber/i, 2.0],
	[/绿|green/i, 2.2],
	[/[蓝白紫]|blue|white|violet|uv/i, 3.0],
];

export interface LedPath {
	led: Component;
	/** 阳极这一端的电源轨 */
	supply: string;
	/** 阴极这一端，地 */
	sink: string;
	resistors: Component[];
	vf: Quantity;
	/** 有限流电阻、电压够点亮时才有 */
	current?: number;
}

export function leds(ctx: AnalysisContext): LedPath[] {
	const topo = ctx.get('topology');
	const rails = ctx.get('rails');
	const result: LedPath[] = [];
	for (const led of ctx.snapshot.components) {
		if (led.kind !== 'led' || led.pins.length !== 2)
			continue;
		const anode = led.pins.find(p => ANODE.test(p.name));
		const cathode = led.pins.find(p => CATHODE.test(p.name));
		if (!anode?.net || !cathode?.net || anode === cathode)
			continue;
		const top = side(led, anode, topo, rails);
		const bottom = side(led, cathode, topo, rails);
		if (!top?.rail || !bottom || !topo.isGround(bottom.net))
			continue;
		const resistors = [...top.resistors, ...bottom.resistors];
		const vf = forwardVoltage(led);
		const volts = rails.voltageOf(top.net)!.value;
		const ohms = resistors.reduce((sum, r) => sum + r.value!.value, 0);
		const current = ohms > 0 && volts > vf.value + 0.1 ? (volts - vf.value) / ohms : undefined;
		result.push({ led, supply: top.net, sink: bottom.net, resistors, vf, current });
	}
	return result;
}

interface Side {
	/** 这一端最终落到的网络 */
	net: string;
	rail: boolean;
	resistors: Component[];
}

function side(led: Component, pin: Pin, topo: Topology, rails: Rails): Side | undefined {
	const net = pin.net!;
	const fixed = (n: string) => topo.isGround(n) || (rails.voltageOf(n)?.value ?? 0) > 0;
	if (fixed(net))
		return { net, rail: !topo.isGround(net), resistors: [] };
	const others = topo.pins(net).filter(p => p.component !== led);
	const r = others[0]?.component;
	if (others.length !== 1 || r?.kind !== 'resistor' || !r.value)
		return undefined;
	const far = topo.otherEnd(r, net);
	if (!far || !fixed(far))
		return undefined;
	return { net: far, rail: !topo.isGround(far), resistors: [r] };
}

function forwardVoltage(led: Component) {
	const range = parseRange(led.params['Voltage - Forward(Vf)'] ?? led.params['Forward Voltage'], 'V');
	if (range)
		return quantity((range.min.value + range.max.value) / 2, 'V');
	const text = `${led.params['Illumination Color'] ?? ''} ${led.params['Emitted Color'] ?? ''} ${led.description ?? ''}`;
	return quantity(COLOR_VF.find(([re]) => re.test(text))?.[1] ?? 2.0, 'V');
}
