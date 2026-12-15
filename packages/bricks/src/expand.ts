import type { Brick, BrickPart } from './types';

export interface ExpandedPart {
	key: string;
	lcsc: string;
	part: BrickPart;
	/** 引脚 → 积木内网络名（已展开模板） */
	pins: Record<string, string>;
	noConnect: string[];
	unit?: number;
}

export function expandParts(brick: Brick, count = brick.count?.default ?? 1): ExpandedPart[] {
	const out: ExpandedPart[] = [];
	for (const part of brick.parts) {
		const times = part.repeat ? count : 1;
		for (let i = 0; i < times; i++) {
			const fill = (net: string) => part.repeat ? net.replaceAll('{i}', String(i)).replaceAll('{next}', String(i + 1)) : net;
			out.push({
				key: part.repeat ? `${part.key}_${i + 1}` : part.key,
				lcsc: part.lcsc,
				part,
				pins: Object.fromEntries(Object.entries(part.pins).map(([pin, net]) => [pin, fill(net)])),
				noConnect: [...part.noConnect ?? []],
				...part.repeat && { unit: i },
			});
		}
	}
	const ports = portNets(brick);
	const uses = netUses(out);
	for (const part of out) {
		if (!part.part.repeat)
			continue;
		for (const [pin, net] of Object.entries(part.pins)) {
			if (uses.get(net) === 1 && !ports.has(net)) {
				delete part.pins[pin];
				part.noConnect.push(pin);
			}
		}
	}
	return out;
}

export function netUses(parts: Array<{ pins: Record<string, string> }>): Map<string, number> {
	const uses = new Map<string, number>();
	for (const part of parts) {
		for (const net of Object.values(part.pins))
			uses.set(net, (uses.get(net) ?? 0) + 1);
	}
	return uses;
}

/** 端口用到的所有积木内网络 */
export function portNets(brick: Brick): Set<string> {
	const nets = new Set<string>();
	for (const port of Object.values(brick.ports)) {
		if (port.kind === 'signal')
			Object.values(port.nets).forEach(net => nets.add(net));
		else if (port.kind === 'gpio-pool')
			port.pins.forEach(pin => nets.add(pin.net));
		else
			nets.add(port.net);
	}
	return nets;
}
