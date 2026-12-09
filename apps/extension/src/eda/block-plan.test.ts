import type { BlockPlan, FlagKind, PinRef, PlanInput, PlanPart, Point, Pose, Rect } from './block-plan';
import { describe, expect, it } from 'vitest';
import { conflicts, nextSlot, planBlock, POWER_NET, turned } from './block-plan';

const GROUND = /^(?:[ADP]?GND\w*|VSS\w*)$/i;
const railOf = (net: string): FlagKind | undefined => GROUND.test(net) ? 'Ground' : POWER_NET.test(net) ? 'Power' : undefined;

function passive(a: string, b: string): PlanPart {
	const p0: Pose = { pins: [{ number: '1', x: -20, y: 0, rotation: 180 }, { number: '2', x: 20, y: 0, rotation: 0 }], body: [-20, -5, 20, 8] };
	const p90: Pose = { pins: [{ number: '1', x: 0, y: -20, rotation: 270 }, { number: '2', x: 0, y: 20, rotation: 90 }], body: [-8, -20, 5, 20] };
	return { nets: { 1: a, 2: b }, poses: { 0: p0, 90: p90, 180: turned(p0), 270: turned(p90) } };
}

function chip(sides: { left?: string[]; right?: string[]; top?: string[]; bottom?: string[] }, connector = false): PlanPart {
	const { left = [], right = [], top = [], bottom = [] } = sides;
	const bw = Math.max(30, Math.ceil((Math.max(top.length, bottom.length) + 1) * 5 / 10) * 10);
	const bh = Math.max(20, Math.ceil((Math.max(left.length, right.length) + 1) * 5 / 10) * 10);
	const pins: Pose['pins'] = [];
	const nets: Record<string, string> = {};
	let number = 0;
	const add = (list: string[], at: (k: number, n: number) => [number, number], rotation: number) => {
		list.forEach((net, k) => {
			const [x, y] = at(k, list.length);
			pins.push({ number: String(++number), x, y, rotation });
			if (net)
				nets[String(number)] = net;
		});
	};
	add(left, (k, n) => [-bw, (n - 1) * 5 - k * 10], 180);
	add(bottom, (k, n) => [k * 10 - (n - 1) * 5, -bh], 270);
	add(right, (k, n) => [bw, (n - 1) * 5 - k * 10], 0);
	add(top, (k, n) => [k * 10 - (n - 1) * 5, bh], 90);
	return { nets, poses: { 0: { pins, body: [-bw, -bh, bw, bh] } }, connector };
}

function plan(parts: PlanPart[], extra: Partial<PlanInput> = {}): BlockPlan {
	return planBlock({ parts, railOf, ...extra });
}

function pinPoint(p: BlockPlan, ref: PinRef): Point {
	const pin = p.parts[ref.part]!.pins.find(q => q.number === ref.pin)!;
	return [pin.x, pin.y];
}

function joined(p: BlockPlan, a: PinRef, b: PinRef): boolean {
	const k = (q: Point) => q.join(',');
	const edges = new Map<string, string[]>();
	for (const w of p.wires) {
		for (const [s, t] of w.lines) {
			edges.set(k(s), [...edges.get(k(s)) ?? [], k(t)]);
			edges.set(k(t), [...edges.get(k(t)) ?? [], k(s)]);
		}
	}
	const seen = new Set([k(pinPoint(p, a))]);
	const queue = [...seen];
	while (queue.length) {
		const at = queue.pop()!;
		for (const n of edges.get(at) ?? []) {
			if (!seen.has(n)) {
				seen.add(n);
				queue.push(n);
			}
		}
	}
	return seen.has(k(pinPoint(p, b)));
}

function inside(r: Rect, [x, y]: Point) {
	return x > r[0] && x < r[2] && y > r[1] && y < r[3];
}

function sound(p: BlockPlan, parts: PlanPart[]) {
	expect(conflicts(p, parts.map(q => q.nets))).toEqual([]);
	for (const [i, a] of p.parts.entries()) {
		for (const b of p.parts.slice(i + 1)) {
			const apart = a.body[2] <= b.body[0] || b.body[2] <= a.body[0] || a.body[3] <= b.body[1] || b.body[3] <= a.body[1];
			expect(apart, `器件 ${i} 和别的器件叠在一起`).toBe(true);
		}
	}
	for (const w of p.wires) {
		for (const [s, t] of w.lines) {
			expect(s[0] === t[0] || s[1] === t[1]).toBe(true);
			for (let x = Math.min(s[0], t[0]); x <= Math.max(s[0], t[0]); x += 5) {
				for (let y = Math.min(s[1], t[1]); y <= Math.max(s[1], t[1]); y += 5) {
					for (const part of p.parts)
						expect(inside(part.body, [x, y]), `${w.net} 的线穿过器件`).toBe(false);
				}
			}
		}
	}
	const coords = [
		...p.parts.flatMap(q => [q.x, q.y, ...q.pins.flatMap(pin => [pin.x, pin.y])]),
		...p.wires.flatMap(w => w.lines.flat(2)),
		...p.flags.flatMap(f => f.at),
		...p.labels.flatMap(l => l.at),
	];
	expect(coords.every(v => v % 5 === 0)).toBe(true);
	expect(p.warnings).toEqual([]);
}

const labelsOf = (p: BlockPlan) => p.labels.map(l => l.net).sort();
const flagsOf = (p: BlockPlan, net: string) => p.flags.filter(f => f.net === net).length;

describe('功能块排版连线', () => {
	it('lDO：输入输出电容贴着脚接上去，另一头挂地，电源用符号', () => {
		const parts = [
			chip({ left: ['+5V'], right: ['+3V3'], bottom: ['GND'] }),
			passive('+5V', 'GND'),
			passive('+3V3', 'GND'),
		];
		const p = plan(parts);
		sound(p, parts);
		expect(p.labels).toEqual([]);
		expect(joined(p, { part: 1, pin: '1' }, { part: 0, pin: '1' })).toBe(true);
		expect(joined(p, { part: 2, pin: '1' }, { part: 0, pin: '3' })).toBe(true);
		expect(flagsOf(p, '+5V')).toBe(1);
		expect(flagsOf(p, '+3V3')).toBe(1);
		expect(flagsOf(p, 'GND')).toBe(3);
		// 电容竖着放，地脚朝下
		for (const i of [1, 2]) {
			const ground = p.parts[i]!.pins.find(pin => pin.number === '2')!;
			expect(ground.rotation).toBe(270);
		}
	});

	it('降压：SW、BST、FB 分压都在块内连线，不挂标签', () => {
		const parts = [
			chip({ left: ['+12V', 'EN', 'GND'], right: ['BST', 'SW', 'FB'] }),
			passive('SW', '+5V'), // 电感
			passive('BST', 'SW'), // 自举电容
			passive('+5V', 'FB'), // 上分压
			passive('FB', 'GND'), // 下分压
			passive('+12V', 'GND'), // 输入电容
			passive('+5V', 'GND'), // 输出电容
			passive('+12V', 'EN'), // 使能上拉
		];
		const p = plan(parts);
		sound(p, parts);
		expect(p.labels).toEqual([]);
		expect(joined(p, { part: 0, pin: '5' }, { part: 1, pin: '1' })).toBe(true);
		expect(joined(p, { part: 0, pin: '5' }, { part: 2, pin: '2' })).toBe(true);
		expect(joined(p, { part: 0, pin: '4' }, { part: 2, pin: '1' })).toBe(true);
		expect(joined(p, { part: 0, pin: '6' }, { part: 3, pin: '2' })).toBe(true);
		expect(joined(p, { part: 0, pin: '6' }, { part: 4, pin: '1' })).toBe(true);
		expect(joined(p, { part: 0, pin: '2' }, { part: 7, pin: '2' })).toBe(true);
	});

	it('单片机：去耦电容分到各个电源脚，晶振、负载电容、复位 RC 连线，只有出块的串口挂标签', () => {
		const parts = [
			chip({
				left: ['+3V3', 'GND', 'XIN', 'XOUT', 'NRST', '', '+3V3', 'GND'],
				right: ['UART_TX', 'UART_RX', '', 'SWDIO', 'SWCLK', '', '+3V3', 'GND'],
				top: ['+3V3', 'GND'],
			}),
			passive('+3V3', 'GND'),
			passive('+3V3', 'GND'),
			passive('+3V3', 'GND'),
			passive('+3V3', 'GND'),
			passive('XIN', 'XOUT'), // 晶振
			passive('XIN', 'GND'),
			passive('XOUT', 'GND'),
			passive('+3V3', 'NRST'),
			passive('NRST', 'GND'),
		];
		const p = plan(parts, { interfaces: ['UART_TX', 'UART_RX'] });
		sound(p, parts);
		expect(labelsOf(p)).toEqual(['SWCLK', 'SWDIO', 'UART_RX', 'UART_TX']);
		expect(joined(p, { part: 0, pin: '3' }, { part: 5, pin: '1' })).toBe(true);
		expect(joined(p, { part: 0, pin: '4' }, { part: 5, pin: '2' })).toBe(true);
		expect(joined(p, { part: 0, pin: '3' }, { part: 6, pin: '1' })).toBe(true);
		expect(joined(p, { part: 0, pin: '4' }, { part: 7, pin: '1' })).toBe(true);
		expect(joined(p, { part: 0, pin: '5' }, { part: 8, pin: '2' })).toBe(true);
		expect(joined(p, { part: 0, pin: '5' }, { part: 9, pin: '1' })).toBe(true);
		for (const c of [2, 3, 4])
			expect(joined(p, { part: 1, pin: '1' }, { part: c, pin: '1' })).toBe(true);
		const tops = [1, 2, 3, 4].map(c => p.parts[c]!.pins.find(pin => pin.number === '1')!);
		expect(new Set(tops.map(pin => pin.y)).size).toBe(1);
		expect(tops.every(pin => pin.rotation === 90)).toBe(true);
	});

	it('uSB：差分对从连接器经 ESD 连过去，只在出块那头标一次；CC 下拉连线不标', () => {
		const parts = [
			chip({ right: ['VBUS', 'CC1', 'DP', 'DN', 'CC2', 'GND', 'GND'] }, true),
			chip({ left: ['DP', 'GND', 'DN'], right: ['DP', 'VBUS', 'DN'] }), // USBLC6
			passive('CC1', 'GND'),
			passive('CC2', 'GND'),
		];
		const p = plan(parts);
		sound(p, parts);
		expect(labelsOf(p)).toEqual(['DN', 'DP']);
		// 标签在 ESD 朝外的那一侧
		for (const l of p.labels)
			expect(l.direction).toBe(0);
		expect(joined(p, { part: 0, pin: '3' }, { part: 1, pin: '1' })).toBe(true);
		expect(joined(p, { part: 0, pin: '4' }, { part: 1, pin: '3' })).toBe(true);
		expect(joined(p, { part: 0, pin: '2' }, { part: 2, pin: '1' })).toBe(true);
		expect(joined(p, { part: 0, pin: '5' }, { part: 3, pin: '1' })).toBe(true);
		expect(flagsOf(p, 'GND')).toBe(1 + 1 + 2);
	});

	it('lED 串电阻：没有芯片也连成一串，电源朝上、地朝下', () => {
		const parts = [passive('+3V3', 'LED_A'), passive('LED_A', 'GND')];
		const p = plan(parts);
		sound(p, parts);
		expect(p.labels).toEqual([]);
		expect(joined(p, { part: 0, pin: '2' }, { part: 1, pin: '1' })).toBe(true);
		const power = p.flags.find(f => f.net === '+3V3')!;
		const ground = p.flags.find(f => f.net === 'GND')!;
		expect(power.at[1]).toBeGreaterThan(ground.at[1]);
	});

	it('横排：串联件从左到右接成一条线，搭在线上的电容挂在线下', () => {
		const parts = [
			chip({ right: ['VBUS', 'GND'] }, true),
			passive('VBUS', 'VBUS_F'), // 保险丝
			passive('VBUS_F', 'GND'), // TVS
			passive('VBUS_F', 'GND'), // 电容
			chip({ left: ['VBUS_F'], right: ['+3V3'], bottom: ['GND'] }),
			passive('+3V3', 'GND'),
		];
		const p = plan(parts, { layout: 'horizontal' });
		sound(p, parts);
		const xs = p.parts.map(q => q.x);
		expect(xs[1]).toBeGreaterThan(xs[0]!);
		expect(xs[4]).toBeGreaterThan(xs[1]!);
		expect(joined(p, { part: 0, pin: '1' }, { part: 1, pin: '1' })).toBe(true);
		expect(joined(p, { part: 1, pin: '2' }, { part: 4, pin: '1' })).toBe(true);
		expect(joined(p, { part: 2, pin: '1' }, { part: 4, pin: '1' })).toBe(true);
		expect(joined(p, { part: 3, pin: '1' }, { part: 4, pin: '1' })).toBe(true);
		expect(joined(p, { part: 5, pin: '1' }, { part: 4, pin: '3' })).toBe(true);
		// 保险丝横着
		expect(p.parts[1]!.pins.every(pin => pin.rotation % 180 === 0)).toBe(true);
	});

	it('点名直连的地脚连成一根线，只挂一个地符号', () => {
		const parts = [chip({ left: ['IN', 'GND'], right: ['OUT', 'GND'] }), passive('IN', 'OUT')];
		const p = plan(parts, { connections: [{ from: { part: 0, pin: '2' }, to: { part: 0, pin: '4' } }] });
		sound(p, parts);
		expect(joined(p, { part: 0, pin: '2' }, { part: 0, pin: '4' })).toBe(true);
		expect(flagsOf(p, 'GND')).toBe(1);
	});

	it('点名的接口网络在块内连线的同时挂一个标签', () => {
		const parts = [chip({ left: ['SDA'], right: ['SCL'] }), passive('+3V3', 'SDA'), passive('+3V3', 'SCL')];
		const p = plan(parts, { interfaces: ['SDA', 'SCL'] });
		sound(p, parts);
		expect(labelsOf(p)).toEqual(['SCL', 'SDA']);
		expect(joined(p, { part: 0, pin: '1' }, { part: 1, pin: '2' })).toBe(true);
	});

	it('随机功能块也不会让不同网络的线头碰在一起', () => {
		let seed = 7;
		const random = () => {
			seed = (seed * 1103515245 + 12345) % 2 ** 31;
			return seed / 2 ** 31;
		};
		const pick = <T>(list: T[]) => list[Math.floor(random() * list.length)]!;
		for (let round = 0; round < 25; round++) {
			const signals = Array.from({ length: 6 }, (_, k) => `S${round}_${k}`);
			const pool = [...signals, '+3V3', '+5V', 'GND'];
			const parts: PlanPart[] = [];
			for (let c = 0; c < 1 + Math.floor(random() * 2); c++) {
				const side = () => Array.from({ length: 1 + Math.floor(random() * 5) }, () => random() < 0.15 ? '' : pick(pool));
				parts.push(chip({ left: side(), right: side(), ...random() < 0.4 && { bottom: ['GND'] } }, random() < 0.2));
			}
			for (let k = 0; k < 2 + Math.floor(random() * 6); k++) {
				const a = pick(pool);
				let b = pick(pool);
				while (b === a)
					b = pick(pool);
				parts.push(passive(a, b));
			}
			const p = plan(parts, { layout: random() < 0.2 ? 'horizontal' : 'auto' });
			expect(conflicts(p, parts.map(q => q.nets)), `第 ${round} 个块`).toEqual([]);
		}
	});
});

describe('块在图纸上的位置', () => {
	const area: Rect = [0, 0, 2000, 1400];
	it('空图纸从左上角开始', () => {
		expect(nextSlot([300, 200], [], area, [])).toEqual([0, 1400]);
	});

	it('接着已有块框的右边、顶对齐', () => {
		const frame: Rect = [0, 1100, 400, 1400];
		expect(nextSlot([300, 200], [frame], area, [frame])).toEqual([440, 1400]);
	});

	it('这一行放不下就换到下一行最左', () => {
		const frames: Rect[] = [[0, 1100, 900, 1400], [940, 1200, 1800, 1400]];
		expect(nextSlot([400, 200], frames, area, frames)).toEqual([0, 1060]);
	});
});
