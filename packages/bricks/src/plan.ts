import type { Brick, GpioPoolPort, Port, PowerInPort, PowerOutPort, Protocol, SignalPort, Text } from './types';
import { expandParts } from './expand';

export interface InstanceInput {
	id: string;
	brick: string;
	count?: number;
	title?: string;
}

export interface LinkInput {
	from: string;
	to: string;
}

export interface DesignInput {
	instances: InstanceInput[];
	links?: LinkInput[];
}

export type KeptPins = Record<string, string>;

export interface PlanProblem {
	level: 'error' | 'warning';
	code: string;
	message: Text;
	/** 涉及的 实例.端口 */
	at: string[];
	/** 怎么改 */
	fix?: Text;
}

export interface SheetPart {
	key: string;
	/** 重复件第几组 */
	unit?: number;
	lcsc: string;
	nets: Record<string, string>;
	noConnect?: string[];
	placement?: 'auto' | 'row';
	rotation?: 0 | 90 | 180 | 270;
}

export interface SheetBlock {
	instance: string;
	brick: string;
	title: string;
	layout?: 'auto' | 'horizontal';
	parts: SheetPart[];
	interfaces: string[];
}

export interface RailBudget {
	net: string;
	voltage: number;
	source: string;
	load: number;
	capacity: number;
	capacityMax?: number;
}

export interface PinAssignment {
	mcu: string;
	pin: string;
	gpio: number;
	net: string;
	to: string;
}

export interface DesignPlan {
	ok: boolean;
	problems: PlanProblem[];
	/** 自动加的积木（I2C 上拉） */
	added: Array<{ id: string; brick: string; reason: Text }>;
	/** 自动连上的 */
	autoLinks: Array<{ from: string; to: string; reason: Text }>;
	assignments: PinAssignment[];
	rails: RailBudget[];
	currents: Record<string, number>;
	bom: Array<{ lcsc: string; qty: number; value?: string; roles: string[] }>;
	sheets: SheetBlock[];
	/** 带模拟模型的积木，给网页模拟器用 */
	devices: SimDevice[];
	/** 程序骨架，按主控生成其中一种 */
	firmware?: { micropython?: string; arduino?: string };
}

export interface SimDevice {
	instance: string;
	brick: string;
	name: Text;
	count: number;
	model: string;
	params?: Record<string, unknown>;
	pins: Record<string, number>;
	/** I2C 地址 */
	address?: number;
	refs?: string[];
}

export type BrickLookup = (id: string) => Brick | undefined;

const ORDER: Brick['category'][] = ['power', 'mcu', 'interface', 'sensor', 'input', 'display', 'light', 'sound', 'motor', 'connector'];
const PULLUP_BRICK = 'bus.i2c-pullup';
const t = (zh: string, en: string): Text => ({ zh, en });
const round = (v: number, digits = 3) => Number(v.toFixed(digits));

interface Inst {
	id: string;
	brick: Brick;
	count: number;
	title?: string;
}

type Endpoint
	= | { inst: Inst; kind: 'port'; name: string; port: Exclude<Port, GpioPoolPort> }
		| { inst: Inst; kind: 'pool'; name: string; port: GpioPoolPort; pin?: string };

/** 5 → 5V，3.3 → 3V3 */
export function railName(volts: number): string {
	const [whole, frac] = String(Math.round(volts * 100) / 100).split('.');
	return frac ? `${whole}V${frac}` : `${whole}V`;
}

class Union {
	private parent = new Map<string, string>();
	find(a: string): string {
		let root = a;
		while (this.parent.has(root) && this.parent.get(root) !== root)
			root = this.parent.get(root)!;
		this.parent.set(a, root);
		return root;
	}

	join(a: string, b: string): void {
		const ra = this.find(a);
		const rb = this.find(b);
		if (ra !== rb)
			this.parent.set(ra, rb);
	}
}

const key = (inst: string, net: string) => `${inst}:${net}`;

export function planDesign(input: DesignInput, lookup: BrickLookup, kept: KeptPins = {}): DesignPlan {
	const problems: PlanProblem[] = [];
	const problem = (level: PlanProblem['level'], code: string, message: Text, at: string[] = [], fix?: Text) => problems.push({ level, code, message, at, ...fix && { fix } });
	const added: DesignPlan['added'] = [];
	const autoLinks: DesignPlan['autoLinks'] = [];
	const empty = (): DesignPlan => ({ ok: false, problems, added, autoLinks, assignments: [], rails: [], currents: {}, bom: [], sheets: [], devices: [] });

	// ---- 实例 ----
	const insts = new Map<string, Inst>();
	const addInst = (spec: InstanceInput): Inst | undefined => {
		if (!/^[a-z][a-z0-9_]{0,23}$/.test(spec.id ?? '')) {
			problem('error', 'bad-id', t(`实例名「${spec.id}」要用小写字母开头，只含字母、数字、下划线`, `Instance id "${spec.id}" must start with a lower-case letter and use letters, digits, _`), [String(spec.id)]);
			return;
		}
		if (insts.has(spec.id)) {
			problem('error', 'duplicate-id', t(`实例名「${spec.id}」重复了`, `Instance id "${spec.id}" is used twice`), [spec.id]);
			return;
		}
		const brick = lookup(spec.brick);
		if (!brick) {
			problem('error', 'unknown-brick', t(`没有叫「${spec.brick}」的积木，先用 find_bricks 找`, `No brick "${spec.brick}"; use find_bricks`), [spec.id]);
			return;
		}
		let count = brick.count ? (spec.count ?? brick.count.default) : 1;
		if (brick.count && (!Number.isInteger(count) || count < brick.count.min || count > brick.count.max)) {
			problem('error', 'bad-count', t(`「${brick.name.zh}」的数量要在 ${brick.count.min}–${brick.count.max} 之间`, `${brick.name.en} count must be ${brick.count.min}–${brick.count.max}`), [spec.id]);
			count = brick.count.default;
		}
		const inst: Inst = { id: spec.id, brick, count, ...spec.title && { title: spec.title } };
		insts.set(spec.id, inst);
		return inst;
	};
	for (const spec of input.instances ?? [])
		addInst(spec);
	if (!insts.size || problems.some(p => p.level === 'error'))
		return empty();

	// ---- 端点 ----
	const resolve = (text: string): Endpoint | undefined => {
		const [id, name, ...rest] = String(text ?? '').trim().split('.');
		const inst = insts.get(id ?? '');
		if (!inst || rest.length) {
			problem('error', 'bad-endpoint', t(`连接端点「${text}」找不到，要写成 实例 或 实例.端口`, `Endpoint "${text}" not found; write instance or instance.port`), [String(text)]);
			return;
		}
		const ports = Object.entries(inst.brick.ports);
		if (!name) {
			const pools = ports.filter(([, p]) => p.kind === 'gpio-pool');
			if (pools.length === 1)
				return { inst, kind: 'pool', name: pools[0]![0], port: pools[0]![1] as GpioPoolPort };
			const signals = ports.filter(([, p]) => p.kind === 'signal');
			if (signals.length === 1)
				return { inst, kind: 'port', name: signals[0]![0], port: signals[0]![1] as SignalPort };
			problem('error', 'ambiguous-endpoint', t(`「${text}」有好几个端口，写成 ${id}.端口（可选：${ports.map(([n]) => n).join('、')}）`, `"${text}" has several ports; write ${id}.PORT (${ports.map(([n]) => n).join(', ')})`), [text]);
			return;
		}
		const port = inst.brick.ports[name];
		if (port?.kind === 'gpio-pool')
			return { inst, kind: 'pool', name, port };
		if (port)
			return { inst, kind: 'port', name, port };
		for (const [poolName, pool] of ports) {
			if (pool.kind === 'gpio-pool' && pool.pins.some(p => p.net === name))
				return { inst, kind: 'pool', name: poolName, port: pool, pin: name };
		}
		problem('error', 'bad-endpoint', t(`「${inst.brick.name.zh}」没有端口或引脚「${name}」（有：${ports.map(([n]) => n).join('、')}）`, `${inst.brick.name.en} has no port or pin "${name}" (${ports.map(([n]) => n).join(', ')})`), [text]);
	};

	const nets = new Union();
	const linkedPorts = new Set<string>();
	/** 接到主控引脚池的需求 */
	interface Need { port: Endpoint & { kind: 'port' }; pool: Endpoint & { kind: 'pool' }; auto: boolean }
	const needs: Need[] = [];
	/** 信号端口之间直连的对 */
	const pairs: Array<[Endpoint & { kind: 'port' }, Endpoint & { kind: 'port' }]> = [];
	const label = (e: Endpoint) => `${e.inst.id}.${e.name}${e.kind === 'pool' && e.pin ? `.${e.pin}` : ''}`;
	const compatible = (a: Protocol, b: Protocol) => a === b || (['gpio', 'pwm', 'ws2812'].includes(a) && ['gpio', 'pwm', 'ws2812'].includes(b));

	const link = (a: Endpoint, b: Endpoint, auto?: Text) => {
		if (a.inst === b.inst) {
			problem('error', 'self-link', t(`「${label(a)}」和「${label(b)}」在同一个积木里，积木内部已经接好`, `${label(a)} and ${label(b)} are inside the same brick`), [label(a), label(b)]);
			return;
		}
		if (auto)
			autoLinks.push({ from: label(a), to: label(b), reason: auto });
		if (a.kind === 'pool' && b.kind === 'pool') {
			problem('error', 'pool-to-pool', t(`两个主控的引脚池不能直接连，指定具体端口`, 'Two MCU pin pools cannot be linked directly'), [label(a), label(b)]);
			return;
		}
		if (a.kind === 'pool' || b.kind === 'pool') {
			const [pool, port] = (a.kind === 'pool' ? [a, b] : [b, a]) as [Endpoint & { kind: 'pool' }, Endpoint];
			if (port.kind !== 'port' || port.port.kind !== 'signal') {
				problem('error', 'pool-needs-signal', t(`主控引脚只能接信号端口，「${label(port)}」不是信号`, `MCU pins connect to signal ports; ${label(port)} is not one`), [label(port)]);
				return;
			}
			if (port.port.protocol === 'usb') {
				problem('error', 'usb-on-gpio', t(`USB 要接主控的 USB 端口，不能接普通 GPIO`, 'USB goes to the MCU\'s USB port, not a GPIO'), [label(port)]);
				return;
			}
			linkedPorts.add(label(port));
			needs.push({ port, pool, auto: !!auto });
			return;
		}
		const pa = a.port;
		const pb = b.port;
		linkedPorts.add(label(a));
		linkedPorts.add(label(b));
		if (pa.kind === 'ground' && pb.kind === 'ground')
			return;
		const power = (p: Port) => p.kind === 'power-in' || p.kind === 'power-out';
		if (power(pa) && power(pb)) {
			if (pa.kind === 'power-out' && pb.kind === 'power-out') {
				problem('error', 'two-sources', t(`「${label(a)}」和「${label(b)}」都是电源输出，不能接在一起`, `${label(a)} and ${label(b)} are both supplies and cannot be tied`), [label(a), label(b)], t('把其中一个改接到需要供电的积木输入上', 'Connect one of them to a power input instead'));
				return;
			}
			nets.join(key(a.inst.id, pa.net), key(b.inst.id, pb.net));
			return;
		}
		if (pa.kind === 'signal' && pb.kind === 'signal') {
			if (!compatible(pa.protocol, pb.protocol)) {
				problem('error', 'protocol-mismatch', t(`「${label(a)}」是 ${pa.protocol}，「${label(b)}」是 ${pb.protocol}，接不到一起`, `${label(a)} (${pa.protocol}) and ${label(b)} (${pb.protocol}) do not match`), [label(a), label(b)]);
				return;
			}
			const ra = Object.keys(pa.nets);
			const rb = Object.keys(pb.nets);
			if (ra.length === 1 && rb.length === 1) {
				nets.join(key(a.inst.id, pa.nets[ra[0]!]!), key(b.inst.id, pb.nets[rb[0]!]!));
			}
			else if (ra.length === rb.length && ra.every(r => rb.includes(r))) {
				for (const r of ra)
					nets.join(key(a.inst.id, pa.nets[r]!), key(b.inst.id, pb.nets[r]!));
			}
			else {
				problem('error', 'role-mismatch', t(`「${label(a)}」（${ra.join('/')}）和「${label(b)}」（${rb.join('/')}）的线对不上`, `${label(a)} (${ra.join('/')}) and ${label(b)} (${rb.join('/')}) have different lines`), [label(a), label(b)]);
				return;
			}
			pairs.push([a as Endpoint & { kind: 'port' }, b as Endpoint & { kind: 'port' }]);
			return;
		}
		problem('error', 'kind-mismatch', t(`「${label(a)}」（${pa.kind}）和「${label(b)}」（${pb.kind}）不能相连`, `${label(a)} (${pa.kind}) cannot connect to ${label(b)} (${pb.kind})`), [label(a), label(b)]);
	};

	for (const l of input.links ?? []) {
		const a = resolve(l.from);
		const b = resolve(l.to);
		if (a && b)
			link(a, b);
	}

	const allPorts = () => [...insts.values()].flatMap(inst => Object.entries(inst.brick.ports).map(([name, port]) => ({ inst, name, port })));
	const pools = () => allPorts().filter((p): p is { inst: Inst; name: string; port: GpioPoolPort } => p.port.kind === 'gpio-pool');

	const usb = allPorts().filter(p => p.port.kind === 'signal' && p.port.protocol === 'usb' && !linkedPorts.has(`${p.inst.id}.${p.name}`));
	if (usb.length === 2 && usb[0]!.inst !== usb[1]!.inst) {
		const [a, b] = usb as [typeof usb[0], typeof usb[0]];
		link({ inst: a.inst, kind: 'port', name: a.name, port: a.port as SignalPort }, { inst: b.inst, kind: 'port', name: b.name, port: b.port as SignalPort }, t('USB 数据线两端配对', 'USB data lines paired'));
	}
	for (const p of allPorts()) {
		if (p.port.kind !== 'signal' || p.port.optional || p.port.protocol === 'usb' || linkedPorts.has(`${p.inst.id}.${p.name}`))
			continue;
		const candidates = pools().filter(q => q.inst !== p.inst);
		if (candidates.length === 1) {
			const q = candidates[0]!;
			link({ inst: p.inst, kind: 'port', name: p.name, port: p.port }, { inst: q.inst, kind: 'pool', name: q.name, port: q.port }, t(`接到唯一的主控「${q.inst.brick.name.zh}」`, `wired to the only MCU, ${q.inst.brick.name.en}`));
		}
		else {
			problem('error', 'unlinked-signal', t(`「${p.inst.brick.name.zh}」的「${p.port.label?.zh ?? p.name}」没接${candidates.length ? '，有多个主控，要说明接哪个' : '，设计里没有主控'}`, `${p.inst.brick.name.en} ${p.name} is not connected${candidates.length ? '; several MCUs, say which' : '; there is no MCU'}`), [`${p.inst.id}.${p.name}`]);
		}
	}

	const i2cByPool = new Map<string, Need[]>();
	for (const need of needs) {
		if ((need.port.port as SignalPort).protocol === 'i2c') {
			const k = `${need.pool.inst.id}.${need.pool.name}`;
			i2cByPool.set(k, [...i2cByPool.get(k) ?? [], need]);
		}
	}
	for (const [, bus] of i2cByPool) {
		const pool = bus[0]!.pool;
		const addrs = new Map<number, string[]>();
		for (const need of bus) {
			for (const a of (need.port.port as SignalPort).address ?? [])
				addrs.set(a, [...addrs.get(a) ?? [], need.port.inst.id]);
		}
		for (const [a, who] of addrs) {
			if (who.length > 1)
				problem('error', 'i2c-address', t(`I2C 地址 0x${a.toString(16)} 被 ${who.join('、')} 同时占用，总线上会打架`, `I2C address 0x${a.toString(16)} is used by ${who.join(', ')}`), who, t('换一个能改地址的型号，或者把其中一个挂到另一组 I2C 上', 'Pick a part with a selectable address, or move one to a second I2C bus'));
		}
		if (!bus.some(n => (n.port.port as SignalPort).pullups)) {
			const brick = lookup(PULLUP_BRICK);
			if (brick) {
				let id = 'i2c_pullup';
				for (let n = 2; insts.has(id); n++) id = `i2c_pullup${n}`;
				const inst = addInst({ id, brick: PULLUP_BRICK })!;
				added.push({ id, brick: PULLUP_BRICK, reason: t('I2C 总线上没有上拉电阻，SDA/SCL 拉不高，自动加了一组', 'The I2C bus had no pull-ups, so a pair was added') });
				const sig = Object.entries(brick.ports).find(([, p]) => p.kind === 'signal' && p.protocol === 'i2c')!;
				const vcc = Object.entries(brick.ports).find(([, p]) => p.kind === 'power-in')!;
				const supply = pool.port.supply;
				const supplyPort = pool.inst.brick.ports[supply]!;
				needs.push({ port: { inst, kind: 'port', name: sig[0], port: sig[1] as SignalPort }, pool, auto: true });
				linkedPorts.add(`${id}.${sig[0]}`);
				if (supplyPort.kind === 'power-in' || supplyPort.kind === 'power-out')
					nets.join(key(id, (vcc[1] as PowerInPort).net), key(pool.inst.id, supplyPort.net));
				linkedPorts.add(`${id}.${vcc[0]}`);
				bus.push(needs.at(-1)!);
			}
			else {
				problem('warning', 'i2c-pullup', t('I2C 总线上没有上拉电阻', 'The I2C bus has no pull-ups'), bus.map(n => n.port.inst.id), t('SDA、SCL 各加一个 4.7kΩ 到主控电源', 'Add 4.7 kΩ from SDA and SCL to the MCU supply'));
			}
		}
	}

	// ---- 主控分脚 ----
	const assignments: PinAssignment[] = [];
	const used = new Map<string, Set<string>>();
	const misoOf = new Map<string, number>();
	const can = (pool: GpioPoolPort, pin: GpioPoolPort['pins'][number], protocol: Protocol) =>
		protocol === 'gpio' || protocol === 'ws2812' || pool.anyPin?.includes(protocol) || pin.caps?.includes(protocol);
	const take = (pool: Endpoint & { kind: 'pool' }, protocol: Protocol, wanted: string | undefined, to: string, old = kept[to]): GpioPoolPort['pins'][number] | undefined => {
		const k = `${pool.inst.id}.${pool.name}`;
		const taken = used.get(k) ?? new Set<string>();
		used.set(k, taken);
		const pins = pool.port.pins;
		let pin: GpioPoolPort['pins'][number] | undefined;
		if (wanted) {
			pin = pins.find(p => p.net === wanted);
			if (pin && taken.has(pin.net)) {
				problem('error', 'pin-taken', t(`${pool.inst.id} 的 ${wanted} 已经分给别的了`, `${pool.inst.id} ${wanted} is already used`), [to]);
				return;
			}
			if (pin && !can(pool.port, pin, protocol))
				problem('warning', 'pin-capability', t(`${wanted} 不支持 ${protocol}，换一个脚更稳妥`, `${wanted} does not support ${protocol}`), [to]);
		}
		else {
			const open = pins.filter(p => !taken.has(p.net) && can(pool.port, p, protocol));
			const others = new Set(Object.entries(kept).filter(([who, net]) => net !== old && insts.has(who.split('.')[0]!)).map(([, net]) => net));
			pin = open.find(p => p.net === old)
				?? open.sort((a, b) => Number(others.has(a.net)) - Number(others.has(b.net)) || Number(!!a.avoid) - Number(!!b.avoid))[0];
		}
		if (!pin) {
			problem('error', 'out-of-pins', t(`「${pool.inst.brick.name.zh}」没有空余的能做 ${protocol} 的引脚了`, `${pool.inst.brick.name.en} has no free pin for ${protocol}`), [to], t('减少外设，或者换一个引脚更多的主控积木', 'Use fewer peripherals or a bigger MCU brick'));
			return;
		}
		if (pin.avoid && !wanted)
			problem('warning', 'pin-avoid', t(`${to} 分到了 ${pin.net}：${pin.avoid.zh}`, `${to} got ${pin.net}: ${pin.avoid.en}`), [to]);
		taken.add(pin.net);
		return pin;
	};
	const spiPins = (pool: Endpoint & { kind: 'pool' }, roles: string[], to: string): Record<string, string> | undefined => {
		const taken = used.get(`${pool.inst.id}.${pool.name}`);
		const open = pool.port.pins.filter(p => p.spi && !taken?.has(p.net));
		const line = open.find(p => p.net === pool.pin)?.spi?.slice(-1);
		if (pool.pin && !line)
			return undefined;
		const sets = [...new Set(open.map(p => p.spi!.slice(-1)))].filter(n => !line || n === line).map((n) => {
			const picked = roles.map((role, i) => {
				const fit = open.filter(p => p.spi === `${role}${n}`);
				return fit.find(p => (i === 0 && p.net === pool.pin) || p.net === kept[`${to}.${role}`]) ?? fit[0];
			});
			return { picked, same: picked.filter((p, i) => p && p.net === kept[`${to}.${roles[i]}`]).length };
		}).filter(s => s.picked.every(Boolean));
		const best = sets.sort((a, b) => b.same - a.same)[0];
		return best && Object.fromEntries(roles.map((role, i) => [role, best.picked[i]!.net]));
	};
	const ordered = [...needs].sort((a, b) => Number(!a.pool.pin) - Number(!b.pool.pin) || Number((a.port.port as SignalPort).protocol === 'gpio') - Number((b.port.port as SignalPort).protocol === 'gpio'));
	const i2cPins = new Map<string, Record<string, GpioPoolPort['pins'][number] | undefined>>();
	for (const need of ordered) {
		const sig = need.port.port as SignalPort;
		const to = `${need.port.inst.id}.${need.port.name}`;
		if (sig.protocol === 'i2c') {
			const k = `${need.pool.inst.id}.${need.pool.name}`;
			if (!i2cPins.has(k)) {
				const was = (role: string) => ordered.filter(n => (n.port.port as SignalPort).protocol === 'i2c' && `${n.pool.inst.id}.${n.pool.name}` === k)
					.map(n => kept[`${n.port.inst.id}.${n.port.name}.${role}`])
					.find(Boolean);
				i2cPins.set(k, { SDA: take(need.pool, 'i2c', undefined, `${to}.SDA`, was('SDA')), SCL: take(need.pool, 'i2c', undefined, `${to}.SCL`, was('SCL')) });
			}
			const bus = i2cPins.get(k)!;
			for (const role of ['SDA', 'SCL']) {
				const pin = bus[role];
				if (!pin)
					continue;
				nets.join(key(need.port.inst.id, sig.nets[role]!), key(need.pool.inst.id, pin.net));
			}
			continue;
		}
		const roles = Object.keys(sig.nets);
		const spi = sig.protocol === 'spi' ? spiPins(need.pool, roles, to) : undefined;
		const protocol = sig.protocol === 'spi' && !spi && need.pool.inst.brick.firmware?.arduino ? 'gpio' : sig.protocol;
		for (const [i, role] of roles.entries()) {
			const pin = take(need.pool, spi ? 'gpio' : protocol, spi?.[role] ?? (i === 0 ? need.pool.pin : undefined), roles.length > 1 ? `${to}.${role}` : to);
			if (!pin)
				continue;
			nets.join(key(need.port.inst.id, sig.nets[role]!), key(need.pool.inst.id, pin.net));
		}
		if (spi && need.pool.inst.brick.firmware?.arduino) {
			const { pins } = need.pool.port;
			const taken = used.get(`${need.pool.inst.id}.${need.pool.name}`)!;
			const miso = pins.find(p => p.spi === `MISO${pins.find(q => q.net === spi.SCK)?.spi?.slice(-1)}`);
			if (miso && !taken.has(miso.net)) {
				taken.add(miso.net);
				misoOf.set(need.port.inst.id, miso.gpio);
			}
		}
	}

	interface PowerMember { inst: Inst; name: string; port: PowerInPort | PowerOutPort }
	const powerMembers = allPorts().filter((p): p is PowerMember => p.port.kind === 'power-in' || p.port.kind === 'power-out');
	const groupOf = (m: PowerMember) => nets.find(key(m.inst.id, m.port.net));
	const groups = () => {
		const map = new Map<string, PowerMember[]>();
		for (const m of powerMembers)
			map.set(groupOf(m), [...map.get(groupOf(m)) ?? [], m]);
		return map;
	};
	const sourceOf = (members: PowerMember[]) => members.filter(m => m.port.kind === 'power-out');
	const talksTo = new Map<string, Set<string>>();
	for (const need of needs)
		talksTo.set(need.port.inst.id, new Set([...talksTo.get(need.port.inst.id) ?? [], need.pool.inst.id]));
	for (let pass = 0; pass < 3; pass++) {
		for (const [, members] of groups()) {
			const sources = sourceOf(members);
			const consumers = members.filter(m => m.port.kind === 'power-in' && !m.port.optional);
			if (sources.length > 1) {
				if (pass === 2)
					problem('error', 'two-sources', t(`${sources.map(s => `${s.inst.id}.${s.name}`).join(' 和 ')} 两路电源接在了一起`, `${sources.map(s => `${s.inst.id}.${s.name}`).join(' and ')} are shorted together`), sources.map(s => `${s.inst.id}.${s.name}`));
				continue;
			}
			if (sources.length || !consumers.length)
				continue;
			const lo = Math.max(...consumers.map(m => (m.port as PowerInPort).voltage[0]));
			const hi = Math.min(...consumers.map(m => (m.port as PowerInPort).voltage[1]));
			const own = new Set(members.map(m => m.inst.id));
			const candidates = powerMembers.filter(m => m.port.kind === 'power-out' && !own.has(m.inst.id) && m.port.voltage >= lo && m.port.voltage <= hi);
			let pick = candidates.length === 1 ? candidates[0] : undefined;
			if (!pick && candidates.length > 1) {
				const mcuRails = new Set(members.flatMap(m => [...talksTo.get(m.inst.id) ?? []]).flatMap((mcu) => {
					const inst = insts.get(mcu)!;
					return Object.values(inst.brick.ports).flatMap(p => p.kind === 'gpio-pool' ? [inst.brick.ports[p.supply]] : []).flatMap(s => s && (s.kind === 'power-in' || s.kind === 'power-out') ? [nets.find(key(mcu, s.net))] : []);
				}));
				const preferred = candidates.filter(c => mcuRails.has(groupOf(c)));
				if (preferred.length === 1)
					pick = preferred[0];
			}
			if (pick) {
				const target = consumers[0]!;
				nets.join(key(target.inst.id, target.port.net), key(pick.inst.id, pick.port.net));
				autoLinks.push({ from: `${target.inst.id}.${target.name}`, to: `${pick.inst.id}.${pick.name}`, reason: t(`由「${pick.inst.brick.name.zh}」供 ${pick.port.voltage}V`, `${pick.port.voltage} V from ${pick.inst.brick.name.en}`) });
				continue;
			}
			if (pass < 2)
				continue;
			const at = consumers.map(m => `${m.inst.id}.${m.name}`);
			if (!candidates.length) {
				problem('error', 'no-supply', t(`${at.join('、')} 需要 ${lo}–${hi}V 供电，设计里没有合适的电源`, `${at.join(', ')} need ${lo}–${hi} V and no brick supplies that`), at, t('加一块输出这个电压的电源或稳压积木', 'Add a supply or regulator brick with that output'));
			}
			else {
				problem('error', 'ambiguous-supply', t(`${at.join('、')} 可以由 ${candidates.map(c => `${c.inst.id}.${c.name}`).join(' 或 ')} 供电，要说明用哪路`, `${at.join(', ')} could be powered by ${candidates.map(c => `${c.inst.id}.${c.name}`).join(' or ')}; link one`), at);
			}
		}
	}

	// 每组电压与负载
	const railOf = new Map<string, { voltage: number; source: PowerMember }>();
	for (const [root, members] of groups()) {
		const sources = sourceOf(members);
		if (sources.length === 1)
			railOf.set(root, { voltage: (sources[0]!.port as PowerOutPort).voltage, source: sources[0]! });
	}
	for (const [root, members] of groups()) {
		const rail = railOf.get(root);
		if (!rail)
			continue;
		for (const m of members) {
			if (m.port.kind !== 'power-in')
				continue;
			const [lo, hi] = m.port.voltage;
			if (rail.voltage < lo || rail.voltage > hi)
				problem('error', 'voltage-range', t(`「${m.inst.brick.name.zh}」的 ${m.name} 要 ${lo}–${hi}V，接的是 ${rail.voltage}V`, `${m.inst.brick.name.en} ${m.name} needs ${lo}–${hi} V but gets ${rail.voltage} V`), [`${m.inst.id}.${m.name}`, `${rail.source.inst.id}.${rail.source.name}`]);
		}
	}
	const loadMemo = new Map<string, number>();
	const groupLoad = (root: string, depth = 0): number => {
		if (loadMemo.has(root))
			return loadMemo.get(root)!;
		if (depth > 16)
			return 0;
		let sum = 0;
		for (const m of groups().get(root) ?? []) {
			if (m.port.kind !== 'power-in')
				continue;
			sum += m.port.current * (m.port.perUnit ? m.inst.count : 1);
			for (const [, out] of Object.entries(m.inst.brick.ports)) {
				if (out.kind !== 'power-out' || out.from !== m.name)
					continue;
				const vin = railOf.get(root)?.voltage;
				sum += groupLoad(nets.find(key(m.inst.id, out.net)), depth + 1) * (out.efficiency && vin ? out.voltage / (out.efficiency * vin) : 1);
			}
		}
		loadMemo.set(root, sum);
		return sum;
	};
	const rails: RailBudget[] = [];
	const usedNames = new Set<string>();
	const netName = new Map<string, string>();
	const uniqueName = (name: string) => {
		let n = name;
		for (let i = 2; usedNames.has(n); i++) n = `${name}_${i}`;
		usedNames.add(n);
		return n;
	};
	for (const [root, rail] of railOf) {
		const out = rail.source.port as PowerOutPort;
		const name = uniqueName(out.rail ?? railName(out.voltage));
		netName.set(root, name);
		const load = round(groupLoad(root));
		rails.push({ net: name, voltage: out.voltage, source: `${rail.source.inst.id}.${rail.source.name}`, load, capacity: out.current, ...out.currentMax && { capacityMax: out.currentMax } });
		if (load > (out.currentMax ?? out.current)) {
			problem('error', 'over-current', t(`${name} 最多给 ${out.currentMax ?? out.current}A，接上的积木最多要 ${load}A`, `${name} supplies at most ${out.currentMax ?? out.current} A but the bricks on it may draw ${load} A`), [`${rail.source.inst.id}.${rail.source.name}`], t('减少灯珠数量或在固件里限制亮度，或换一块电流更大的电源积木', 'Use fewer LEDs or cap brightness in firmware, or use a stronger supply brick'));
		}
		else if (load > out.current) {
			problem('warning', 'needs-strong-supply', t(`${name} 满载要 ${load}A，超过保证的 ${out.current}A：${out.label?.zh ?? '要用电流更大的电源'}`, `${name} may draw ${load} A, above the guaranteed ${out.current} A: ${out.label?.en ?? 'use a stronger supply'}`), [`${rail.source.inst.id}.${rail.source.name}`]);
		}
	}

	// ---- 电平 ----
	const supplyVolts = (inst: Inst, supply: string | undefined): number | undefined => {
		const port = supply ? inst.brick.ports[supply] : undefined;
		if (port?.kind === 'power-out')
			return port.voltage;
		if (port?.kind === 'power-in')
			return railOf.get(nets.find(key(inst.id, port.net)))?.voltage;
	};
	const level = (v: number | { ratio: number } | { above: number } | undefined, supply: number | undefined): number | undefined => {
		if (v === undefined)
			return;
		if (typeof v === 'number')
			return v;
		if (supply === undefined)
			return;
		return 'ratio' in v ? round(v.ratio * supply, 2) : round(supply + v.above, 2);
	};
	interface Side { name: string; brick: string; drive?: number; vih?: number; max?: number }
	const sideOfPort = (e: Endpoint & { kind: 'port' }): Side => {
		const sig = e.port as SignalPort;
		const supply = supplyVolts(e.inst, sig.supply);
		return {
			name: `${e.inst.id}.${e.name}`,
			brick: e.inst.brick.name.zh,
			...(sig.direction === 'out' || sig.direction === 'bidir') && { drive: sig.drive ?? supply },
			...(sig.direction === 'in' || sig.direction === 'bidir' || sig.direction === 'od') && { vih: level(sig.vih, supply), max: level(sig.maxInput, supply) },
		};
	};
	const sideOfPool = (e: Endpoint & { kind: 'pool' }): Side => {
		const supply = supplyVolts(e.inst, e.port.supply);
		return { name: `${e.inst.id}`, brick: e.inst.brick.name.zh, drive: supply, vih: level(e.port.vih, supply), max: level(e.port.maxInput, supply) };
	};
	const shifter = (protocol: Protocol) => (lookup('interface.level-shift-5v') && protocol !== 'i2c') ? 'interface.level-shift-5v' : undefined;
	const checkLevels = (a: Side, b: Side, protocol: Protocol) => {
		for (const [from, to] of [[a, b], [b, a]] as const) {
			if (from.drive === undefined)
				continue;
			if (to.vih !== undefined && from.drive < to.vih) {
				const fix = shifter(protocol);
				problem('error', 'level-too-low', t(`${from.brick} 输出的高电平只有 ${from.drive}V，${to.brick} 要 ≥${to.vih}V 才认得出来（${from.name} → ${to.name}）`, `${from.name} drives ${from.drive} V high but ${to.name} needs ≥ ${to.vih} V`), [from.name, to.name], fix
					? t(`在两者之间加「电平转换」积木（${fix}）：${from.name} → ${fix} → ${to.name}`, `Insert the level shifter brick (${fix}) between them`)
					: t('加电平转换，或者给接收端换更低的供电', 'Add a level shifter or lower the receiver\'s supply'));
			}
			if (to.max !== undefined && from.drive > to.max) {
				problem('error', 'level-too-high', t(`${from.brick} 输出 ${from.drive}V，超过 ${to.brick} 能承受的 ${to.max}V，会烧坏引脚（${from.name} → ${to.name}）`, `${from.name} drives ${from.drive} V, above the ${to.max} V that ${to.name} tolerates`), [from.name, to.name], t('加分压或电平转换，或者两边用同一路电', 'Add a divider or level shifter, or power both from the same rail'));
			}
		}
	};
	for (const need of needs) {
		const sig = need.port.port as SignalPort;
		const port = sideOfPort(need.port);
		const pool = sideOfPool(need.pool);
		if (sig.protocol === 'i2c') {
			if (port.max !== undefined && pool.drive !== undefined && pool.drive > port.max)
				checkLevels(pool, port, 'i2c');
			const own = sig.pullups ? supplyVolts(need.port.inst, sig.supply) : undefined;
			if (own !== undefined && pool.max !== undefined && own > pool.max)
				problem('error', 'level-too-high', t(`${port.brick} 自带的 I2C 上拉接在 ${own}V 上，会把 ${pool.brick} 的引脚拉到 ${own}V（最多 ${pool.max}V）`, `${port.name} pulls I2C up to ${own} V, above the ${pool.max} V that ${pool.name} tolerates`), [port.name, pool.name], t('让它和主控用同一路电（连到主控的电源）', 'Power it from the MCU rail'));
			continue;
		}
		checkLevels(pool, port, sig.protocol);
		if (sig.direction === 'od' && sig.needsPullup && !need.pool.port.internalPullup)
			problem('warning', 'needs-pullup', t(`${port.name} 是开漏输出，需要上拉电阻`, `${port.name} is open-drain and needs a pull-up`), [port.name], t('加一个 10kΩ 上拉到主控电源', 'Add a 10 kΩ pull-up to the MCU supply'));
	}
	for (const [a, b] of pairs) {
		// USB 是差分信号，不按逻辑电平比
		if ((a.port as SignalPort).protocol !== 'usb')
			checkLevels(sideOfPort(a), sideOfPort(b), (a.port as SignalPort).protocol);
	}

	if (problems.some(p => p.level === 'error'))
		return { ...empty(), rails };

	// ---- 起网络名 ----
	const members = new Map<string, Array<{ inst: string; net: string }>>();
	const sheetsParts = [...insts.values()].map(inst => ({ inst, parts: expandParts(inst.brick, inst.count) }));
	for (const { inst, parts } of sheetsParts) {
		for (const part of parts) {
			for (const net of Object.values(part.pins)) {
				const root = nets.find(key(inst.id, net));
				const list = members.get(root) ?? [];
				if (!list.some(m => m.inst === inst.id && m.net === net))
					list.push({ inst: inst.id, net });
				members.set(root, list);
			}
		}
	}
	const portByNet = (inst: Inst, net: string) => Object.entries(inst.brick.ports).find(([, p]) =>
		(p.kind === 'signal' && Object.values(p.nets).includes(net)) || (p.kind !== 'signal' && p.kind !== 'gpio-pool' && p.net === net));
	const spanning = new Set<string>();
	for (const [root, list] of members) {
		if (netName.has(root))
			continue;
		const instsOn = new Set(list.map(m => m.inst));
		const ground = list.find(m => portByNet(insts.get(m.inst)!, m.net)?.[1].kind === 'ground');
		if (ground) {
			netName.set(root, 'GND');
			continue;
		}
		if (instsOn.size > 1) {
			spanning.add(root);
			const ports = list.map(m => ({ m, port: portByNet(insts.get(m.inst)!, m.net) })).filter(x => x.port?.[1].kind === 'signal');
			const sig = ports.find(x => (x.port![1] as SignalPort).protocol !== 'gpio') ?? ports[0];
			if (sig) {
				const port = sig.port![1] as SignalPort;
				const role = Object.entries(port.nets).find(([, n]) => n === sig.m.net)![0];
				const name = port.protocol === 'i2c' || port.protocol === 'usb'
					? `${port.protocol.toUpperCase()}_${role}`
					: Object.keys(port.nets).length > 1 ? `${sig.m.inst}_${role}` : `${sig.m.inst}_${sig.port![0]}`;
				netName.set(root, uniqueName(name.toUpperCase()));
				continue;
			}
		}
		const first = list[0]!;
		netName.set(root, uniqueName(`${first.inst}_${first.net}`.toUpperCase().replace(/[^\w+-]/g, '_')));
	}
	const pinCount = new Map<string, number>();
	for (const { inst, parts } of sheetsParts) {
		for (const part of parts) {
			for (const net of Object.values(part.pins)) {
				const root = nets.find(key(inst.id, net));
				pinCount.set(root, (pinCount.get(root) ?? 0) + 1);
			}
		}
	}

	const sorted = [...sheetsParts].sort((a, b) => ORDER.indexOf(a.inst.brick.category) - ORDER.indexOf(b.inst.brick.category));
	const sheets: SheetBlock[] = sorted.map(({ inst, parts }, i) => {
		const interfaces = new Set<string>();
		const sheetParts = parts.map((part): SheetPart => {
			const pinNets: Record<string, string> = {};
			const noConnect = [...part.noConnect];
			for (const [pin, net] of Object.entries(part.pins)) {
				const root = nets.find(key(inst.id, net));
				const name = netName.get(root)!;
				const isPower = railOf.has(root) || name === 'GND';
				if (!isPower && (pinCount.get(root) ?? 0) < 2) {
					noConnect.push(pin);
					continue;
				}
				pinNets[pin] = name;
				if (spanning.has(root) && !isPower)
					interfaces.add(name);
			}
			return {
				key: part.key,
				...part.unit !== undefined && { unit: part.unit },
				lcsc: part.lcsc,
				nets: pinNets,
				...noConnect.length && { noConnect },
				...part.part.placement && { placement: part.part.placement },
				...part.part.rotation !== undefined && { rotation: part.part.rotation },
			};
		});
		return {
			instance: inst.id,
			brick: inst.brick.id,
			title: `${i + 1}. ${inst.title?.replace(/^\s*\d+\s*[.、．]\s*/, '') || inst.brick.name.zh}`,
			...inst.brick.layout && { layout: inst.brick.layout },
			parts: sheetParts,
			interfaces: [...interfaces],
		};
	});

	for (const need of needs) {
		const sig = need.port.port as SignalPort;
		for (const [role, net] of Object.entries(sig.nets)) {
			const root = nets.find(key(need.port.inst.id, net));
			const pin = need.pool.port.pins.find(p => nets.find(key(need.pool.inst.id, p.net)) === root);
			if (pin && !assignments.some(a => a.mcu === need.pool.inst.id && a.pin === pin.net && a.to === `${need.port.inst.id}.${need.port.name}.${role}`))
				assignments.push({ mcu: need.pool.inst.id, pin: pin.net, gpio: pin.gpio, net: netName.get(root)!, to: Object.keys(sig.nets).length > 1 ? `${need.port.inst.id}.${need.port.name}.${role}` : `${need.port.inst.id}.${need.port.name}` });
		}
	}

	const currents: Record<string, number> = Object.fromEntries(rails.filter(r => r.load > 0).map(r => [r.net, r.load]));
	for (const { inst } of sheetsParts) {
		for (const [net, amps] of Object.entries(inst.brick.amps ?? {})) {
			const name = netName.get(nets.find(key(inst.id, net)));
			if (name && name !== 'GND')
				currents[name] = Math.max(currents[name] ?? 0, amps);
		}
	}

	const bom = new Map<string, DesignPlan['bom'][number]>();
	for (const { inst, parts } of sheetsParts) {
		for (const part of parts) {
			const row = bom.get(part.lcsc) ?? { lcsc: part.lcsc, qty: 0, roles: [], ...part.part.value && { value: part.part.value } };
			row.qty++;
			const role = `${inst.id}: ${part.part.role.zh}`;
			if (!row.roles.includes(role))
				row.roles.push(role);
			bom.set(part.lcsc, row);
		}
	}

	const gpioByRoot = new Map<string, number>();
	for (const pool of pools()) {
		for (const pin of pool.port.pins) {
			if (used.get(`${pool.inst.id}.${pool.name}`)?.has(pin.net))
				gpioByRoot.set(nets.find(key(pool.inst.id, pin.net)), pin.gpio);
		}
	}
	for (let pass = 0; pass < 4; pass++) {
		for (const p of allPorts()) {
			if (p.port.kind !== 'signal' || !p.port.follows)
				continue;
			const from = p.inst.brick.ports[p.port.follows];
			const fromNet = from?.kind === 'signal' ? Object.values(from.nets)[0] : undefined;
			const gpio = fromNet ? gpioByRoot.get(nets.find(key(p.inst.id, fromNet))) : undefined;
			const outNet = Object.values(p.port.nets)[0]!;
			if (gpio !== undefined)
				gpioByRoot.set(nets.find(key(p.inst.id, outNet)), gpio);
		}
	}
	const gpioOfPort = (inst: Inst, ref: string): number | undefined => {
		const [portName, role] = ref.split('.');
		const port = inst.brick.ports[portName!];
		if (port?.kind !== 'signal')
			return;
		const net = role ? port.nets[role] : Object.values(port.nets)[0];
		return net ? gpioByRoot.get(nets.find(key(inst.id, net))) : undefined;
	};
	const bus = [...i2cPins.values()][0];
	const devices: SimDevice[] = [...insts.values()].filter(inst => inst.brick.sim).map((inst) => {
		const pins: Record<string, number> = {};
		let address: number | undefined;
		for (const [name, port] of Object.entries(inst.brick.ports)) {
			if (port.kind !== 'signal')
				continue;
			if (port.address?.length)
				address ??= port.address[0];
			const roles = Object.keys(port.nets);
			for (const role of roles) {
				const gpio = gpioOfPort(inst, `${name}.${role}`);
				if (gpio !== undefined)
					pins[roles.length === 1 ? name : `${name}.${role}`] = gpio;
			}
		}
		return { instance: inst.id, brick: inst.brick.id, name: inst.brick.name, count: inst.count, model: inst.brick.sim!.model, ...inst.brick.sim!.params && { params: inst.brick.sim!.params }, pins, ...address !== undefined && { address } };
	});
	const brain = pools().length === 1 ? pools()[0]!.inst : undefined;
	const inArduino = !!brain?.brick.firmware?.arduino;
	const wire = bus?.SDA && bus.SCL ? { sda: bus.SDA.gpio, scl: bus.SCL.gpio } : undefined;
	const firmware = inArduino ? arduino([...insts.values()], gpioOfPort, brain, misoOf, wire) : micropython([...insts.values()], gpioOfPort, brain, wire);
	return {
		ok: !problems.some(p => p.level === 'error'),
		problems,
		added,
		autoLinks,
		assignments,
		rails,
		currents,
		bom: [...bom.values()],
		sheets,
		devices,
		...firmware && { firmware: inArduino ? { arduino: firmware } : { micropython: firmware } },
	};
}

function filler(gpioOf: (inst: Inst, ref: string) => number | undefined, missing: string[], none: string, name: (gpio: number) => string = String) {
	return (inst: Inst, text: string) => text
		.replace(/\{PIN:([A-Z0-9_]+(?:\.[A-Z0-9_]+)?)\}/g, (_, ref: string) => {
			const gpio = gpioOf(inst, ref);
			if (gpio === undefined)
				missing.push(`${inst.id}.${ref}`);
			return gpio === undefined ? none : name(gpio);
		})
		.replaceAll('{COUNT}', String(inst.count))
		.replaceAll('{ID}', inst.id);
}

/** 端口×16+脚 写成 PA5 */
const portName = (gpio: number) => `P${'ABCDEF'[gpio >> 4]}${gpio & 15}`;

function arduino(insts: Inst[], gpioOf: (inst: Inst, ref: string) => number | undefined, mcu: Inst, misoOf: Map<string, number>, i2c?: { sda: number; scl: number }): string {
	const includes = new Set<string>();
	const globals: string[] = [];
	const setup: string[] = [];
	const loop: string[] = [];
	const missing: string[] = [];
	const without: string[] = [];
	const ported = /^(?:stm32|ch32)/.test(mcu.brick.sim?.model ?? '');
	const fill = filler(gpioOf, missing, '-1', ported ? portName : String);
	if (i2c) {
		includes.add('#include <Wire.h>');
		setup.push(ported ? `Wire.setSDA(${portName(i2c.sda)});\nWire.setSCL(${portName(i2c.scl)});\nWire.begin();` : 'Wire.begin();  // SDA = A4, SCL = A5');
	}
	if ((mcu.brick.sim?.model ?? '').startsWith('ch32'))
		setup.push('analogReadResolution(10);\nanalogWriteResolution(8);');
	for (const inst of [mcu, ...insts.filter(i => i !== mcu)]) {
		const snippet = (misoOf.has(inst.id) && inst.brick.firmware?.arduino32) || inst.brick.firmware?.arduino;
		if (!snippet) {
			if (inst.brick.firmware?.micropython)
				without.push(inst.brick.name.zh);
			continue;
		}
		const title = `// ${inst.id}: ${inst.brick.name.zh}`;
		snippet.imports?.forEach(line => includes.add(line));
		if (snippet.globals)
			globals.push(`${title}\n${fill(inst, snippet.globals).replaceAll('{MISO}', portName(misoOf.get(inst.id) ?? 0)).trimEnd()}`);
		if (snippet.setup)
			setup.push(`${title}\n${fill(inst, snippet.setup).trimEnd()}`);
		if (snippet.loop)
			loop.push(`${title}\n${fill(inst, snippet.loop).trimEnd()}`);
	}
	const indent = (text: string) => text.split('\n').map(line => line ? `  ${line}` : line).join('\n');
	return [
		`// 灵鹊积木生成的 Arduino 程序骨架（主控：${mcu.brick.name.zh}）`,
		...missing.length ? [`// 注意：这些引脚没分到：${missing.join(', ')}`] : [],
		...without.length ? [`// 这些积木还没有 Arduino 示例，要自己写：${without.join('、')}`] : [],
		...includes.size ? [[...includes].sort().join('\n')] : [],
		'',
		...globals.length ? [globals.join('\n\n'), ''] : [],
		'void setup() {',
		indent(setup.join('\n\n')),
		'}',
		'',
		'void loop() {',
		indent(loop.join('\n\n')),
		'}',
		'',
	].join('\n');
}

function micropython(insts: Inst[], gpioOf: (inst: Inst, ref: string) => number | undefined, mcu: Inst | undefined, i2c?: { sda: number; scl: number }): string | undefined {
	if (!mcu)
		return;
	const imports = new Set<string>();
	const setup: string[] = [];
	const loop: string[] = [];
	const missing: string[] = [];
	const fill = filler(gpioOf, missing, 'None');
	if (i2c) {
		imports.add('import machine');
		setup.push(`# I2C 总线（SDA=GPIO${i2c.sda}，SCL=GPIO${i2c.scl}）\ni2c = machine.SoftI2C(sda=machine.Pin(${i2c.sda}), scl=machine.Pin(${i2c.scl}), freq=400000)`);
	}
	const ordered = [mcu, ...insts.filter(i => i !== mcu)];
	for (const inst of ordered) {
		const snippet = inst.brick.firmware?.micropython;
		if (!snippet)
			continue;
		snippet.imports?.forEach(line => imports.add(line));
		if (snippet.setup)
			setup.push(`# ${inst.id}: ${inst.brick.name.zh}\n${fill(inst, snippet.setup).trimEnd()}`);
		if (snippet.loop)
			loop.push(`# ${inst.id}\n${fill(inst, snippet.loop).trimEnd()}`);
	}
	if (!setup.length && !loop.length)
		return;
	const indent = (text: string) => text.split('\n').map(line => line ? `    ${line}` : line).join('\n');
	return [
		`# 灵鹊积木生成的 MicroPython 程序骨架（主控：${mcu.brick.name.zh}）`,
		...missing.length ? [`# 注意：这些引脚没分到：${missing.join(', ')}`] : [],
		[...imports].sort().join('\n'),
		'',
		setup.join('\n\n'),
		'',
		'while True:',
		indent(loop.length ? loop.join('\n') : 'time.sleep(1)'),
		'',
	].join('\n');
}
