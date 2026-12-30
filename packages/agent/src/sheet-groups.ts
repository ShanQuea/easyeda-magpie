import type { BrickCategory } from '@jlc-magpie/bricks';
import type { Component } from '@jlc-magpie/model';
import type { BrickParts, BrickRoles } from './brick-layout';

export interface SheetGroups {
	parts: BrickParts;
	roles: BrickRoles;
	/** 组 → 图上的块名 */
	names: Map<string, string>;
	centre?: string;
	axis?: string;
}

const MCU = /STM32|ESP32|ESP8266|RP2040|RP2350|ATMEGA|ATTINY|CH32|CH57|CH58|GD32|AT32|N32G|PY32|HC32|NRF5|MSP430|PIC1|PIC3|SAMD/i;
const ON_AXIS = /AS5600|AS504[78]|AS5147|MT6[78]\d\d|TLE5012|MA7[0-3]\d|磁编码|磁角度/i;
const CENTRE = /板心|中心|正中|居中|cent(?:er|re)/i;
const FEW = 4;
/** 接口上的静电保护管 */
const GUARD = /USBLC|SRV05|PRTR|TPD\dE|\bESD|\bTVS|静电/i;
const isRail = (net: string) => /^(?:[ADP]?GND|VSS|VEE)/i.test(net);
/** 接线的脚，悬空的不算 */
const wired = (c: Component) => c.pins.filter(p => p.net);
const isAnchor = (c: Component) => wired(c).length > 2 || ['connector', 'switch', 'led'].includes(c.kind);
const pinNet = (c: Component, name: RegExp) => c.pins.find(p => name.test(p.name.trim()))?.net;

function kin(a: string, b: string): boolean {
	const number = (t: string) => /^(\d+)[a-z]?[.、．:：)）]/i.exec(t.replaceAll(' ', ''))?.[1];
	const name = (t: string) => t.trim().replace(/[(（]\d+[)）]$/, '').trim();
	return name(a) === name(b) || (number(a) !== undefined && number(a) === number(b));
}

function categoryOf(title: string, members: Component[]): BrickCategory {
	const anchors = members.filter(isAnchor);
	const main = [...anchors].sort((a, b) => wired(b).length - wired(a).length)[0];
	const chip = `${main?.mpn ?? ''} ${main?.description ?? ''}`;
	if (anchors.length && anchors.every(c => c.kind === 'switch'))
		return 'input';
	if (main && (MCU.test(main.mpn ?? '') || (main.pins.length >= 20 && main.pins.some(p => /SWDIO|^P[A-D]0\b|^GPIO0\b/i.test(p.name)))))
		return 'mcu';
	// 没有块名时靠芯片自己的说明
	const words = `${title} ${chip}`;
	if (/传感|sensor|编码器|encoder|加速度|湿度|光敏/i.test(words))
		return 'sensor';
	if (/电机|马达|motor|栅极|功率桥|半桥|H\s*桥|舵机|gate driver/i.test(words))
		return 'motor';
	if (/电源|供电|稳压|降压|升压|充电|诱骗|取电|power|buck|boost|LDO|charger/i.test(title) || /稳压|降压|升压|regulator|converter|DC-DC|\bLDO\b/i.test(chip))
		return 'power';
	if (/屏|OLED|LCD|display/i.test(title))
		return 'display';
	if (/蜂鸣|喇叭|扬声|功放|buzzer|speaker|audio/i.test(title))
		return 'sound';
	if (main?.kind === 'switch' || /按键|按钮|旋钮|button|knob/i.test(title))
		return 'input';
	if (main?.kind === 'led')
		return 'light';
	return main?.kind === 'connector' ? 'connector' : 'interface';
}

function keyOf(c: Component, taken: Set<string>): string {
	const head = c.kind === 'connector' || /^(?:J|CN|CON|USBC?|TYPEC)\d/i.test(c.ref) ? 'J' : c.kind === 'led' || /^LED\d/i.test(c.ref) ? 'D' : c.kind === 'switch' ? 'SW' : c.ref.replace(/\d+$/, '') || 'U';
	let n = Number(/\d+$/.exec(c.ref)?.[0] ?? 1);
	while (taken.has(`${head}${n}`))
		n++;
	taken.add(`${head}${n}`);
	return `${head}${n}`;
}

/** 一颗串一颗的彩灯，按信号走的顺序排好 */
function lightChain(components: Component[]): Component[] {
	const inOf = (c: Component) => pinNet(c, /^(?:DIN|DI|SDI)$/i);
	const outOf = (c: Component) => pinNet(c, /^(?:DOUT|DO|SDO)$/i);
	// 最后一颗的输出常常悬空
	const lights = components.filter(c => c.pins.length <= 8 && inOf(c) && c.pins.some(p => /^(?:DOUT|DO|SDO)$/i.test(p.name.trim())) && (c.kind === 'led' || /WS28|SK68|XL-|APA10|LED|RGB/i.test(`${c.mpn ?? ''} ${c.ref} ${c.description ?? ''}`)));
	const byInput = new Map(lights.map(c => [inOf(c)!, c]));
	const fed = new Set(lights.map(outOf).filter(Boolean));
	const chain: Component[] = [];
	for (const head of [...lights.filter(c => !fed.has(inOf(c)!)), ...lights]) {
		for (let c: Component | undefined = head; c && !chain.includes(c); c = byInput.get(outOf(c) ?? ''))
			chain.push(c);
	}
	return chain.length > 1 ? chain : [];
}

export function groupSheet(components: Component[], blocks: Array<{ title: string; refs: string[] }>): SheetGroups {
	const all = components.filter(c => c.pins.length && c.inPcb !== false);
	const byRef = new Map(all.map(c => [c.ref, c]));
	const uses = new Map<string, number>();
	for (const c of all)
		new Set(wired(c).map(p => p.net!)).forEach(net => uses.set(net, (uses.get(net) ?? 0) + 1));

	const groups: Array<{ title: string; members: Component[] }> = [];
	const free = new Set(all);
	for (const block of blocks) {
		const members = block.refs.flatMap(ref => byRef.get(ref) ?? []).filter(c => free.delete(c));
		if (members.length)
			groups.push({ title: block.title, members });
	}
	for (const c of [...free].filter(isAnchor)) {
		free.delete(c);
		groups.push({ title: c.mpn ?? c.ref, members: [c] });
	}
	const closeness = (c: Component, members: Component[]) => {
		const nets = new Set(members.flatMap(m => wired(m).map(p => p.net!)));
		return [...new Set(wired(c).map(p => p.net!))].reduce((sum, net) => sum + (nets.has(net) && !isRail(net) ? 1 / uses.get(net)! : 0), 0);
	};
	for (const c of free) {
		const best = groups.map(g => ({ g, near: closeness(c, g.members) })).sort((a, b) => b.near - a.near)[0];
		if (best && best.near > 0)
			best.g.members.push(c);
		else
			groups.push({ title: c.ref, members: [c] });
	}

	for (const g of [...groups]) {
		const anchors = g.members.filter(isAnchor);
		if (!anchors.length || !anchors.every(c => c.kind !== 'connector' && GUARD.test(`${c.mpn ?? ''} ${c.description ?? ''} ${g.title}`)))
			continue;
		const home = groups.filter(o => o !== g && o.members.some(c => c.kind === 'connector'))
			.map(o => ({ o, near: Math.max(...anchors.map(c => closeness(c, o.members.filter(m => m.kind === 'connector')))) }))
			.sort((a, b) => b.near - a.near)[0];
		if (home && home.near > 0) {
			home.o.members.push(...g.members);
			groups.splice(groups.indexOf(g), 1);
		}
	}

	const own = (net: string | undefined) => !!net && !isRail(net) && uses.get(net)! <= FEW;
	for (const g of groups.filter(g => !g.members.some(isAnchor))) {
		const went = new Map<typeof g, number>();
		const move = (c: Component, home: typeof g) => {
			home.members.push(c);
			g.members.splice(g.members.indexOf(c), 1);
			went.set(home, (went.get(home) ?? 0) + 1);
		};
		for (const c of [...g.members]) {
			const nets = new Set(wired(c).map(p => p.net!).filter(own));
			const homes = groups.filter(o => o.members.some(isAnchor)).map((o) => {
				const shared = [...nets].filter(net => o.members.some(m => m.pins.some(p => p.net === net)));
				return { o, near: shared.reduce((sum, net) => sum + 1 / uses.get(net)!, 0), power: o.members.some(m => m.kind === 'transistor') };
			}).filter(h => h.near > 0).sort((a, b) => b.near - a.near || Number(b.power) - Number(a.power));
			if (homes[0])
				move(c, homes[0].o);
		}
		const homes = groups.filter(o => o !== g && o.members.some(isAnchor) && (went.has(o) || kin(g.title, o.title)))
			.map(o => ({ o, near: went.get(o) ?? 0 }))
			.sort((a, b) => b.near - a.near);
		for (const c of [...g.members]) {
			const nets = wired(c).map(p => p.net!).filter(net => !isRail(net));
			const home = homes.find(({ o }) => o.members.some(m => isAnchor(m) && m.pins.some(p => p.net && nets.includes(p.net))));
			if (home)
				move(c, home.o);
		}
	}

	const parts: BrickParts = new Map();
	const roles: BrickRoles = new Map();
	const names = new Map<string, string>();
	const chain = lightChain(all);
	const units = new Map(chain.map((c, i) => [c, i + 1]));
	if (chain.length) {
		const lit = new Set(chain);
		const home = groups.filter(g => g.members.some(c => lit.has(c)));
		const rails = new Set(chain.flatMap(c => wired(c).map(p => p.net!)));
		const caps = home.flatMap(g => g.members.filter(c => c.kind === 'capacitor' && wired(c).length === 2 && wired(c).every(p => rails.has(p.net!)))).slice(0, chain.length);
		caps.forEach((c, i) => units.set(c, i + 1));
		for (const g of home)
			g.members = g.members.filter(c => !units.has(c));
		parts.set('strip', [...chain.map((c, i) => ({ key: 'D1', unit: i + 1, ref: c.ref })), ...caps.map((c, i) => ({ key: 'C1', unit: i + 1, ref: c.ref }))]);
		roles.set('strip', { category: 'light' });
		names.set('strip', `${chain.length} × ${chain[0]!.mpn ?? 'LED'}`);
	}
	groups.filter(g => g.members.length).forEach((g, i) => {
		const id = `b${i + 1}`;
		const taken = new Set<string>();
		parts.set(id, g.members.map(c => ({ key: keyOf(c, taken), ref: c.ref })));
		roles.set(id, { category: categoryOf(g.title, g.members) });
		names.set(id, g.title);
	});
	const centre = [...names].find(([id, title]) => roles.get(id)!.category === 'sensor' && CENTRE.test(title))?.[0];
	const onAxis = groups.filter(g => g.members.length).flatMap((g, i) => (g.members.some(c => c.kind !== 'connector' && wired(c).length > 2 && ON_AXIS.test(`${c.mpn ?? ''} ${c.description ?? ''}`)) ? [`b${i + 1}`] : []));
	return { parts, roles, names, ...centre && { centre }, ...onAxis.length === 1 && { axis: onAxis[0]! } };
}

export const seatKey = (id: string, p: { key: string; ref: string; unit?: number }, sheet: boolean) => (sheet ? p.ref : `${id} ${p.key} ${p.unit ?? ''}`);
