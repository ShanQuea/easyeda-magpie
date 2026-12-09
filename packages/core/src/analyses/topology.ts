import type { Component, ComponentKind, Pin } from '@jlc-magpie/model';
import type { AnalysisContext } from '../engine/types';
import { pinRoleOf } from '../engine/config';

export interface PinRef {
	component: Component;
	pin: Pin;
}

export interface Topology {
	component: (ref: string) => Component | undefined;
	pins: (net: string) => readonly PinRef[];
	readonly netNames: readonly string[];
	isGround: (net: string | undefined) => boolean;
	/** $1N61 这类软件自动生成的网络名 */
	isAutoNamed: (net: string) => boolean;
	otherEnd: (component: Component, net: string) => string | undefined;
	/** 网络上属于某类器件的成员（去重） */
	componentsOn: (net: string, kind?: ComponentKind) => Component[];
}

const GROUND_RE = /^(?:[ADPSC]?GND|VSS|0V|EARTH|\w+_GND)\w*$/i;
const EMPTY: readonly PinRef[] = Object.freeze([]);

export function topology(ctx: AnalysisContext): Topology {
	const byRef = new Map<string, Component>();
	const nets = new Map<string, PinRef[]>();
	for (const component of ctx.snapshot.components) {
		byRef.set(component.ref, component);
		for (const pin of component.pins) {
			if (!pin.net)
				continue;
			let list = nets.get(pin.net);
			if (!list)
				nets.set(pin.net, list = []);
			list.push({ component, pin });
		}
	}

	const roleGround = new Set<string>();
	for (const component of ctx.snapshot.components) {
		for (const pin of component.pins) {
			if (pin.net && pinRoleOf(ctx.config, component, pin) === 'ground')
				roleGround.add(pin.net);
		}
	}
	const extraGround = ctx.config.groundNets;
	const isGround = (net: string | undefined) => !!net && (GROUND_RE.test(net) || extraGround.has(net) || roleGround.has(net));

	return {
		component: ref => byRef.get(ref),
		pins: net => nets.get(net) ?? EMPTY,
		netNames: [...nets.keys()],
		isGround,
		isAutoNamed: net => net.startsWith('$'),
		otherEnd(component, net) {
			const connected = component.pins.filter(p => p.net);
			if (connected.length !== 2)
				return undefined;
			const [a, b] = connected as [Pin, Pin];
			if (a.net === net)
				return b.net;
			if (b.net === net)
				return a.net;
			return undefined;
		},
		componentsOn(net, kind) {
			const seen = new Set<Component>();
			for (const { component } of nets.get(net) ?? EMPTY) {
				if (!kind || component.kind === kind)
					seen.add(component);
			}
			return [...seen];
		},
	};
}
