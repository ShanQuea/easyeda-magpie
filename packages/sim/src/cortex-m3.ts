/* eslint-disable ts/no-use-before-define, style/max-statements-per-line -- 指令和异常的函数互相引用；译码表一条指令一行更好对照手册 */

type Bus = import('./rv32').Rv32Bus;

export interface CortexM3 {
	step: () => number;
	/** 有没有睡着（WFI） */
	waiting: boolean;
	/** r0–r15 */
	regs: Int32Array;
	marks: () => number;
	/** 从中断向量表启动 */
	reset: (vectors: number) => void;
	/** 编号为 n 的外设中断线的电平 */
	setInterrupt: (n: number, level: boolean) => void;
	/** 系统定时器到点了 */
	tick: () => void;
	read: (offset: number) => number | undefined;
	write: (offset: number, value: number) => boolean;
}

export function createCortexM3(bus: Bus, stop: (reason: string) => void, onReset: () => void): CortexM3 {
	const r = new Int32Array(16);
	const { read8, read16, write8, write16 } = bus;
	// M3 的普通读写不要求对齐
	const read32 = (a: number) => (a & 3 ? (read8(a) | (read8(a + 1) << 8) | (read8(a + 2) << 16) | (read8(a + 3) << 24)) : bus.read32(a));
	const half = (a: number) => (a & 1 ? read8(a) | (read8(a + 1) << 8) : read16(a));
	const write32 = (a: number, value: number) => {
		if (a & 3) {
			for (let i = 0; i < 4; i++)
				write8(a + i, (value >>> (8 * i)) & 0xFF);
		}
		else {
			bus.write32(a, value);
		}
	};
	const writeHalf = (a: number, value: number) => {
		if (a & 1) {
			write8(a, value & 0xFF);
			write8(a + 1, (value >>> 8) & 0xFF);
		}
		else {
			write16(a, value & 0xFFFF);
		}
	};

	let n = false;
	let z = false;
	let c = false;
	let v = false;
	let q = false;
	let it = 0;
	/** 移位器的进位 */
	let sc = false;
	/** 另一个栈指针：r13 是正在用的那个 */
	let banked = 0;
	let control = 0;
	let primask = 0;
	let faultmask = 0;
	let basepri = 0;
	let ipsr = 0;
	let vtor = 0;
	let group = 0;
	let monitor = -1;

	const COUNT = 16 + 68;
	const pending = new Uint8Array(COUNT);
	const active = new Uint8Array(COUNT);
	const enabled = new Uint8Array(COUNT).fill(1, 0, 16);
	const priority = new Uint8Array(COUNT);
	const lines = new Uint8Array(COUNT);
	let dirty = false;
	const pend = (e: number) => {
		pending[e] = 1;
		dirty = true;
		if (enabled[e])
			cpu.waiting = false;
	};
	/** WFI：已经有中断等着就不睡 */
	const sleep = () => {
		cpu.waiting = !pending.some((p, e) => p && enabled[e]);
	};
	const groupOf = (level: number) => level & (0xFF << (group + 1)) & 0xFF;
	const running = () => {
		let level = 256;
		for (let e = 1; e < COUNT; e++) {
			if (active[e])
				level = Math.min(level, e < 4 ? e - 4 : groupOf(priority[e]!));
		}
		if (basepri)
			level = Math.min(level, groupOf(basepri));
		if (primask)
			level = Math.min(level, 0);
		if (faultmask)
			level = -1;
		return level;
	};
	const next = (): number => {
		let best = 0;
		let level = 256;
		for (let e = 2; e < COUNT; e++) {
			const p = e < 4 ? e - 4 : priority[e]!;
			if (pending[e] && enabled[e] && p < level) {
				best = e;
				level = p;
			}
		}
		return best && (best < 4 ? level : groupOf(level)) < running() ? best : 0;
	};
	const xpsr = () => ((n ? 0x80000000 : 0) | (z ? 0x40000000 : 0) | (c ? 0x20000000 : 0) | (v ? 0x10000000 : 0) | (q ? 0x8000000 : 0) | ((it & 3) << 25) | 0x1000000 | ((it >> 2) << 10) | ipsr) | 0;
	const flags = (value: number) => {
		n = value < 0;
		z = !!(value & 0x40000000);
		c = !!(value & 0x20000000);
		v = !!(value & 0x10000000);
		q = !!(value & 0x8000000);
	};
	const enter = (e: number) => {
		const psp = !ipsr && !!(control & 2);
		const align = r[13]! & 4;
		const sp = ((r[13]! - 32) & ~7) >>> 0;
		const state = xpsr() | (align ? 0x200 : 0);
		for (let i = 0; i < 4; i++)
			write32(sp + 4 * i, r[i]!);
		write32(sp + 16, r[12]!);
		write32(sp + 20, r[14]!);
		write32(sp + 24, r[15]!);
		write32(sp + 28, state);
		if (psp) {
			r[13] = banked;
			banked = sp;
		}
		else {
			r[13] = sp;
		}
		r[14] = ipsr ? 0xFFFFFFF1 : psp ? 0xFFFFFFFD : 0xFFFFFFF9;
		ipsr = e;
		it = 0;
		monitor = -1;
		pending[e] = 0;
		active[e] = 1;
		r[15] = read32((vtor + 4 * e) >>> 0) & ~1;
	};
	const leave = (how: number) => {
		const e = ipsr;
		active[e] = 0;
		faultmask = 0;
		// 外设的请求还在，出去之后再进来一次
		if (lines[e])
			pending[e] = 1;
		dirty = true;
		const psp = (how & 0xF) === 0xD;
		if (psp) {
			const main = r[13]!;
			r[13] = banked;
			banked = main;
		}
		const sp = r[13]! >>> 0;
		for (let i = 0; i < 4; i++)
			r[i] = read32(sp + 4 * i);
		r[12] = read32(sp + 16);
		r[14] = read32(sp + 20);
		r[15] = read32(sp + 24) & ~1;
		const state = read32(sp + 28);
		r[13] = sp + 32 + (state & 0x200 ? 4 : 0);
		flags(state);
		it = ((state >>> 25) & 3) | (((state >>> 10) & 0x3F) << 2);
		ipsr = state & 0x1FF;
		control = psp ? control | 2 : control & ~2;
		monitor = -1;
	};
	const jump = (to: number) => {
		if (ipsr && (to >>> 28) === 15)
			leave(to);
		else
			r[15] = to & ~1;
	};

	const add = (a: number, b: number, carry: number, set: boolean): number => {
		const sum = (a >>> 0) + (b >>> 0) + carry;
		const value = sum | 0;
		if (set) {
			n = value < 0;
			z = value === 0;
			c = sum > 0xFFFFFFFF;
			v = ((a ^ value) & (b ^ value)) < 0;
		}
		return value;
	};
	const logic = (value: number, set: boolean): number => {
		if (set) {
			n = value < 0;
			z = value === 0;
			c = sc;
		}
		return value;
	};
	const shift = (value: number, type: number, amount: number): number => {
		if (!amount) {
			sc = c;
			return value;
		}
		if (type === 0) {
			sc = amount <= 32 && !!((amount === 32 ? value : value >>> (32 - amount)) & 1);
			return amount < 32 ? value << amount : 0;
		}
		if (type === 1) {
			sc = amount <= 32 && !!((value >>> (amount - 1)) & 1);
			return amount < 32 ? (value >>> amount) | 0 : 0;
		}
		if (type === 2) {
			sc = amount < 32 ? !!((value >> (amount - 1)) & 1) : value < 0;
			return amount < 32 ? value >> amount : value >> 31;
		}
		const turn = amount & 31;
		const out = turn ? (value >>> turn) | (value << (32 - turn)) : value;
		sc = out < 0;
		return out;
	};
	const shiftBy = (value: number, type: number, amount: number): number => {
		if (type === 3 && !amount) {
			sc = !!(value & 1);
			return (c ? 0x80000000 : 0) | (value >>> 1);
		}
		return shift(value, type, type && !amount ? 32 : amount);
	};
	/** 无符号乘法的高 32 位 */
	const high = (a: number, b: number): number => {
		const [al, ah, bl, bh] = [a & 0xFFFF, a >>> 16, b & 0xFFFF, b >>> 16];
		const mid = ah * bl + ((al * bl) >>> 16);
		const low = al * bh + (mid % 65536);
		return (ah * bh + Math.floor(mid / 65536) + Math.floor(low / 65536)) | 0;
	};
	const signedHigh = (a: number, b: number) => (high(a, b) - (a < 0 ? b : 0) - (b < 0 ? a : 0)) | 0;
	const holds = (cond: number): boolean => {
		switch (cond) {
			case 0: return z;
			case 1: return !z;
			case 2: return c;
			case 3: return !c;
			case 4: return n;
			case 5: return !n;
			case 6: return v;
			case 7: return !v;
			case 8: return c && !z;
			case 9: return !c || z;
			case 10: return n === v;
			case 11: return n !== v;
			case 12: return !z && n === v;
			case 13: return z || n !== v;
			default: return true;
		}
	};
	const bad = (op: number, pc: number) => {
		stop(`0x${(op >>> 0).toString(16)} @ 0x${pc.toString(16)}`);
		return 1;
	};
	const reverse = (value: number) => ((value << 24) | ((value & 0xFF00) << 8) | ((value >>> 8) & 0xFF00) | (value >>> 24)) | 0;
	const reverse16 = (value: number) => (((value & 0xFF00FF) << 8) | ((value >>> 8) & 0xFF00FF)) | 0;
	const reverseSigned = (value: number) => ((((value & 0xFF) << 8) | ((value >>> 8) & 0xFF)) << 16) >> 16;

	/** 存一串寄存器，返回花了几个周期 */
	const storeMany = (list: number, at: number) => {
		let count = 0;
		for (let i = 0; i < 16; i++) {
			if ((list >>> i) & 1)
				write32((at + 4 * count++) >>> 0, r[i]!);
		}
		return count + 1;
	};
	const loadMany = (list: number, at: number, base: number, back: number | undefined) => {
		let count = 0;
		const values: number[] = [];
		for (let i = 0; i < 16; i++) {
			if ((list >>> i) & 1)
				values.push(read32((at + 4 * count++) >>> 0));
		}
		if (back !== undefined)
			r[base] = back;
		count = 0;
		for (let i = 0; i < 15; i++) {
			if ((list >>> i) & 1)
				r[i] = values[count++]!;
		}
		if (list & 0x8000)
			jump(values[count]!);
		return values.length + (list & 0x8000 ? 4 : 1);
	};
	const bits = (list: number) => {
		let count = 0;
		for (let rest = list; rest; rest &= rest - 1)
			count++;
		return count;
	};

	const readSpecial = (which: number): number => {
		const thread = !ipsr;
		switch (which) {
			case 0: case 1: case 2: case 3: return (xpsr() & 0xF8000000) | (which & 1 ? ipsr : 0);
			case 5: case 7: return ipsr;
			case 8: return thread && control & 2 ? banked : r[13]!;
			case 9: return thread && control & 2 ? r[13]! : banked;
			case 16: return primask;
			case 17: case 18: return basepri;
			case 19: return faultmask;
			case 20: return control;
			default: return 0;
		}
	};
	const writeSpecial = (which: number, value: number) => {
		const psp = !ipsr && !!(control & 2);
		if (which < 4) {
			flags(value);
		}
		else if (which === 8 || which === 9) {
			(which === 9) === psp ? r[13] = value & ~3 : banked = value & ~3;
		}
		else if (which === 16) {
			primask = value & 1;
		}
		else if (which === 17) {
			basepri = value & 0xF0;
		}
		else if (which === 18 && value & 0xF0 && (!basepri || (value & 0xF0) < basepri)) {
			basepri = value & 0xF0;
		}
		else if (which === 19) {
			faultmask = value & 1;
		}
		else if (which === 20) {
			const next = value & 3;
			if (!ipsr && (next ^ control) & 2) {
				const other = banked;
				banked = r[13]!;
				r[13] = other;
			}
			control = ipsr ? (control & 2) | (next & 1) : next;
		}
		dirty = true;
	};

	const narrow = (op: number, pc: number, inIt: boolean): number => {
		r[15] = pc + 2;
		const rd = op & 7;
		const rm = (op >> 3) & 7;
		const rx = (op >> 8) & 7;
		const imm5 = (op >> 6) & 31;
		const imm8 = op & 0xFF;
		const set = !inIt;
		switch (op >> 11) {
			case 0: case 1: case 2:
				r[rd] = logic(shiftBy(r[rm]!, op >> 11, imm5), set);
				return 1;
			case 3: {
				const b = op & 0x400 ? imm5 & 7 : r[imm5 & 7]!;
				r[rd] = op & 0x200 ? add(r[rm]!, ~b, 1, set) : add(r[rm]!, b, 0, set);
				return 1;
			}
			case 4:
				sc = c;
				r[rx] = logic(imm8, set);
				return 1;
			case 5:
				add(r[rx]!, ~imm8, 1, true);
				return 1;
			case 6:
				r[rx] = add(r[rx]!, imm8, 0, set);
				return 1;
			case 7:
				r[rx] = add(r[rx]!, ~imm8, 1, set);
				return 1;
			case 8: {
				const a = r[rd]!;
				const b = r[rm]!;
				if (op & 0x400) {
					const target = rd | ((op >> 4) & 8);
					const from = (op >> 3) & 15;
					const value = from === 15 ? pc + 4 : r[from]!;
					const mine = target === 15 ? pc + 4 : r[target]!;
					switch ((op >> 8) & 3) {
						case 0:
							if (target === 15) {
								r[15] = (mine + value) & ~1;
								return 3;
							}
							r[target] = target === 13 ? (mine + value) & ~3 : mine + value;
							return 1;
						case 1:
							add(mine, ~value, 1, true);
							return 1;
						case 2:
							if (target === 15) {
								r[15] = value & ~1;
								return 3;
							}
							r[target] = target === 13 ? value & ~3 : value;
							return 1;
						default:
							if (op & 0x80)
								r[14] = (pc + 2) | 1;
							jump(value);
							return 3;
					}
				}
				sc = c;
				switch ((op >> 6) & 15) {
					case 0: r[rd] = logic(a & b, set); break;
					case 1: r[rd] = logic(a ^ b, set); break;
					case 2: r[rd] = logic(shift(a, 0, b & 0xFF), set); break;
					case 3: r[rd] = logic(shift(a, 1, b & 0xFF), set); break;
					case 4: r[rd] = logic(shift(a, 2, b & 0xFF), set); break;
					case 5: r[rd] = add(a, b, c ? 1 : 0, set); break;
					case 6: r[rd] = add(a, ~b, c ? 1 : 0, set); break;
					case 7: r[rd] = logic(shift(a, 3, b & 0xFF), set); break;
					case 8: logic(a & b, true); break;
					case 9: r[rd] = add(~b, 0, 1, set); break;
					case 10: add(a, ~b, 1, true); break;
					case 11: add(a, b, 0, true); break;
					case 12: r[rd] = logic(a | b, set); break;
					case 13: r[rd] = logic(Math.imul(a, b), set); break;
					case 14: r[rd] = logic(a & ~b, set); break;
					case 15: r[rd] = logic(~b, set); break;
				}
				return 1;
			}
			case 9:
				r[rx] = read32((((pc + 4) & ~3) + imm8 * 4) >>> 0);
				return 2;
			case 10: case 11: {
				const at = (r[rm]! + r[imm5 & 7]!) >>> 0;
				switch ((op >> 9) & 7) {
					case 0: write32(at, r[rd]!); return 2;
					case 1: writeHalf(at, r[rd]!); return 2;
					case 2: write8(at, r[rd]! & 0xFF); return 2;
					case 3: r[rd] = (read8(at) << 24) >> 24; return 2;
					case 4: r[rd] = read32(at); return 2;
					case 5: r[rd] = half(at); return 2;
					case 6: r[rd] = read8(at); return 2;
					default: r[rd] = (half(at) << 16) >> 16; return 2;
				}
			}
			case 12: write32((r[rm]! + imm5 * 4) >>> 0, r[rd]!); return 2;
			case 13: r[rd] = read32((r[rm]! + imm5 * 4) >>> 0); return 2;
			case 14: write8((r[rm]! + imm5) >>> 0, r[rd]! & 0xFF); return 2;
			case 15: r[rd] = read8((r[rm]! + imm5) >>> 0); return 2;
			case 16: writeHalf((r[rm]! + imm5 * 2) >>> 0, r[rd]!); return 2;
			case 17: r[rd] = half((r[rm]! + imm5 * 2) >>> 0); return 2;
			case 18: write32((r[13]! + imm8 * 4) >>> 0, r[rx]!); return 2;
			case 19: r[rx] = read32((r[13]! + imm8 * 4) >>> 0); return 2;
			case 20: r[rx] = ((pc + 4) & ~3) + imm8 * 4; return 1;
			case 21: r[rx] = r[13]! + imm8 * 4; return 1;
			case 22: case 23: return misc(op, pc);
			case 24: {
				const at = r[rx]!;
				const cycles = storeMany(imm8, at);
				r[rx] = at + 4 * bits(imm8);
				return cycles;
			}
			case 25: {
				const at = r[rx]!;
				return loadMany(imm8, at, rx, (imm8 >> rx) & 1 ? undefined : at + 4 * bits(imm8));
			}
			case 26: case 27: {
				const cond = (op >> 8) & 15;
				if (cond === 15) {
					pend(11);
					return 1;
				}
				if (cond === 14)
					return bad(op, pc);
				if (!holds(cond))
					return 1;
				r[15] = pc + 4 + ((op << 24) >> 23);
				return 3;
			}
			case 28:
				r[15] = pc + 4 + ((op << 21) >> 20);
				return 3;
		}
		return bad(op, pc);
	};
	const misc = (op: number, pc: number): number => {
		const rd = op & 7;
		const b = r[(op >> 3) & 7]!;
		if ((op & 0xF500) === 0xB100) {
			// CBZ / CBNZ
			if ((r[rd] === 0) !== !!(op & 0x800)) {
				r[15] = pc + 4 + (((op >> 3) & 31) << 1) + ((op >> 9) & 1) * 64;
				return 3;
			}
			return 1;
		}
		if ((op & 0xFE00) === 0xB400) {
			const list = (op & 0xFF) | (op & 0x100 ? 0x4000 : 0);
			const at = r[13]! - 4 * bits(list);
			const cycles = storeMany(list, at);
			r[13] = at;
			return cycles;
		}
		if ((op & 0xFE00) === 0xBC00) {
			const list = (op & 0xFF) | (op & 0x100 ? 0x8000 : 0);
			const at = r[13]!;
			return loadMany(list, at, 13, at + 4 * bits(list));
		}
		switch ((op >> 8) & 15) {
			case 0:
				r[13] = r[13]! + (op & 0x80 ? -4 : 4) * (op & 0x7F);
				return 1;
			case 2:
				switch ((op >> 6) & 3) {
					case 0: r[rd] = (b << 16) >> 16; break;
					case 1: r[rd] = (b << 24) >> 24; break;
					case 2: r[rd] = b & 0xFFFF; break;
					default: r[rd] = b & 0xFF; break;
				}
				return 1;
			case 6:
				if ((op & 0xE8) !== 0x60)
					return bad(op, pc);
				if (op & 2)
					primask = (op >> 4) & 1;
				if (op & 1)
					faultmask = (op >> 4) & 1;
				dirty = true;
				return 1;
			case 10: {
				const kind = (op >> 6) & 3;
				if (kind === 2)
					return bad(op, pc);
				r[rd] = kind === 0 ? reverse(b) : kind === 1 ? reverse16(b) : reverseSigned(b);
				return 1;
			}
			case 14:
				stop(`BKPT @ 0x${pc.toString(16)}`);
				return 1;
			case 15:
				if (op & 15)
					it = op & 0xFF;
				else if ((op & 0xF0) === 0x30)
					sleep();
				return 1;
		}
		return bad(op, pc);
	};

	const compute = (kind: number, set: boolean, rn: number, b: number, rd: number, op: number, pc: number): number => {
		const a = rn === 15 ? 0 : r[rn]!;
		let value: number;
		const only = rd === 15 && set;
		switch (kind) {
			case 0: value = logic(a & b, set); break;
			case 1: value = logic(a & ~b, set); break;
			case 2: value = logic(a | b, set); break;
			case 3: value = logic(rn === 15 ? ~b : a | ~b, set); break;
			case 4: value = logic(a ^ b, set); break;
			case 8: value = add(a, b, 0, set); break;
			case 10: value = add(a, b, c ? 1 : 0, set); break;
			case 11: value = add(a, ~b, c ? 1 : 0, set); break;
			case 13: value = add(a, ~b, 1, set); break;
			case 14: value = add(~a, b, 1, set); break;
			default: return bad(op, pc);
		}
		if (!only)
			r[rd] = value;
		return 1;
	};
	const wide = (h1: number, h2: number, pc: number): number => {
		const op = (h1 << 16) | h2;
		const rn = h1 & 15;
		const rd = (h2 >> 8) & 15;
		const rt = h2 >> 12;
		const rm = h2 & 15;
		r[15] = pc + 4;
		if ((h1 & 0xFE40) === 0xE800) {
			const down = !!(h1 & 0x100);
			const size = 4 * bits(h2);
			const base = r[rn]!;
			const at = down ? base - size : base;
			const back = h1 & 0x20 ? (down ? base - size : base + size) : undefined;
			if (h1 & 0x10)
				return loadMany(h2, at, rn, (h2 >> rn) & 1 ? undefined : back);
			const cycles = storeMany(h2, at);
			if (back !== undefined)
				r[rn] = back;
			return cycles;
		}
		if ((h1 & 0xFE40) === 0xE840) {
			const base = rn === 15 ? (pc + 4) & ~3 : r[rn]!;
			const load = !!(h1 & 0x10);
			if (h1 & 0x120) {
				// LDRD、STRD
				const offset = (h1 & 0x80 ? 4 : -4) * (h2 & 0xFF);
				const at = (h1 & 0x100 ? base + offset : base) >>> 0;
				if (load) {
					const [low, top] = [read32(at), read32(at + 4)];
					if (h1 & 0x20)
						r[rn] = base + offset;
					r[rt] = low;
					r[rd] = top;
				}
				else {
					write32(at, r[rt]!);
					write32(at + 4, r[rd]!);
					if (h1 & 0x20)
						r[rn] = base + offset;
				}
				return 3;
			}
			if (!(h1 & 0x80)) {
				const at = (base + 4 * (h2 & 0xFF)) >>> 0;
				if (load) {
					r[rt] = read32(at);
					monitor = at;
				}
				else {
					if (monitor === at)
						write32(at, r[rt]!);
					r[rd] = monitor === at ? 0 : 1;
					monitor = -1;
				}
				return 2;
			}
			const kind = (h2 >> 4) & 15;
			if (load && kind < 2) {
				// 查表跳转
				const at = ((rn === 15 ? pc + 4 : r[rn]!) + (kind ? 2 : 1) * r[rm]!) >>> 0;
				r[15] = pc + 4 + 2 * (kind ? half(at) : read8(at));
				return 4;
			}
			if (kind !== 4 && kind !== 5)
				return bad(op, pc);
			const at = base >>> 0;
			if (load) {
				r[rt] = kind === 4 ? read8(at) : half(at);
				monitor = at;
			}
			else {
				if (monitor === at)
					kind === 4 ? write8(at, r[rt]! & 0xFF) : writeHalf(at, r[rt]!);
				r[rm] = monitor === at ? 0 : 1;
				monitor = -1;
			}
			return 2;
		}
		if ((h1 & 0xFE00) === 0xEA00) {
			const b = shiftBy(rm === 15 ? 0 : r[rm]!, (h2 >> 4) & 3, ((h2 >> 10) & 0x1C) | ((h2 >> 6) & 3));
			return compute((h1 >> 5) & 15, !!(h1 & 0x10), rn, b, rd, op, pc);
		}
		if ((h1 & 0xF800) === 0xF000)
			return h2 & 0x8000 ? branch(h1, h2, pc, op) : h1 & 0x200 ? plain(h1, h2, pc, op) : immediate(h1, h2, pc, op);
		if ((h1 & 0xFE00) === 0xF800)
			return single(h1, h2, pc, op);
		if ((h1 & 0xFF00) === 0xFA00) {
			const kind = (h1 >> 4) & 15;
			const how = (h2 >> 4) & 15;
			const b = r[rm]!;
			if (kind < 8 && how === 0) {
				r[rd] = logic(shift(r[rn]!, kind >> 1, b & 0xFF), !!(kind & 1));
				return 1;
			}
			if (how >= 8 && rn === 15 && [0, 1, 4, 5].includes(kind)) {
				const turned = how & 3 ? (b >>> (8 * (how & 3))) | (b << (32 - 8 * (how & 3))) : b;
				r[rd] = kind === 0 ? (turned << 16) >> 16 : kind === 1 ? turned & 0xFFFF : kind === 4 ? (turned << 24) >> 24 : turned & 0xFF;
				return 1;
			}
			if (kind === 9 && how >= 8 && how < 12) {
				if (how === 10) {
					let out = 0;
					for (let i = 0; i < 32; i++)
						out = (out << 1) | ((b >>> i) & 1);
					r[rd] = out;
				}
				else {
					r[rd] = how === 8 ? reverse(b) : how === 9 ? reverse16(b) : reverseSigned(b);
				}
				return 1;
			}
			if (kind === 11 && how === 8) {
				r[rd] = Math.clz32(b);
				return 1;
			}
			return bad(op, pc);
		}
		if ((h1 & 0xFF00) === 0xFB00)
			return multiply(h1, h2, pc, op);
		return bad(op, pc);
	};
	const immediate = (h1: number, h2: number, pc: number, op: number): number => {
		const code = ((h1 & 0x400) << 1) | ((h2 >> 4) & 0x700) | (h2 & 0xFF);
		const byte = code & 0xFF;
		let b: number;
		if (code < 0x400) {
			sc = c;
			const twice = (byte << 16) | byte;
			b = code < 0x100 ? byte : code < 0x200 ? twice : code < 0x300 ? twice << 8 : (twice << 8) | twice;
		}
		else {
			const turn = code >> 7;
			const value = 0x80 | (code & 0x7F);
			b = (value >>> turn) | (value << (32 - turn));
			sc = b < 0;
		}
		return compute((h1 >> 5) & 15, !!(h1 & 0x10), h1 & 15, b, (h2 >> 8) & 15, op, pc);
	};
	const plain = (h1: number, h2: number, pc: number, op: number): number => {
		const rn = h1 & 15;
		const rd = (h2 >> 8) & 15;
		const low = ((h2 >> 10) & 0x1C) | ((h2 >> 6) & 3);
		const imm12 = ((h1 & 0x400) << 1) | ((h2 >> 4) & 0x700) | (h2 & 0xFF);
		const a = rn === 15 ? (pc + 4) & ~3 : r[rn]!;
		const width = h2 & 31;
		switch ((h1 >> 4) & 31) {
			case 0: r[rd] = a + imm12; return 1;
			case 10: r[rd] = a - imm12; return 1;
			case 4: r[rd] = (rn << 12) | imm12; return 1;
			case 12: r[rd] = (r[rd]! & 0xFFFF) | (((rn << 12) | imm12) << 16); return 1;
			case 20: r[rd] = (a << (31 - low - width)) >> (31 - width); return 1;
			case 28: r[rd] = (a << (31 - low - width)) >>> (31 - width); return 1;
			case 22: {
				const mask = ((0xFFFFFFFF >>> (31 - (width - low))) << low) | 0;
				r[rd] = (r[rd]! & ~mask) | ((rn === 15 ? 0 : a << low) & mask);
				return 1;
			}
			case 16: case 18: case 24: case 26: {
				const signed = !(h1 & 0x80);
				const value = h1 & 0x20 ? a >> (low || 31) : a << low;
				const [min, max] = signed ? [-(2 ** width), 2 ** width - 1] : [0, 2 ** width - 1];
				const out = Math.max(min, Math.min(max, value));
				if (out !== value)
					q = true;
				r[rd] = out;
				return 1;
			}
		}
		return bad(op, pc);
	};
	const branch = (h1: number, h2: number, pc: number, op: number): number => {
		const s = (h1 >> 10) & 1;
		const j1 = (h2 >> 13) & 1;
		const j2 = (h2 >> 11) & 1;
		if (h2 & 0x1000) {
			// B.W、BL
			const to = pc + 4 + ((s ? -(1 << 24) : 0) + ((j1 ^ s ^ 1) << 23) + ((j2 ^ s ^ 1) << 22) + ((h1 & 0x3FF) << 12) + ((h2 & 0x7FF) << 1));
			if (h2 & 0x4000)
				r[14] = (pc + 4) | 1;
			r[15] = to;
			return 3;
		}
		if (h2 & 0x4000)
			return bad(op, pc);
		const cond = (h1 >> 6) & 15;
		if (cond < 14) {
			if (!holds(cond))
				return 1;
			r[15] = pc + 4 + ((s ? -(1 << 20) : 0) + (j2 << 19) + (j1 << 18) + ((h1 & 0x3F) << 12) + ((h2 & 0x7FF) << 1));
			return 3;
		}
		switch ((h1 >> 4) & 0x7F) {
			case 0x38: writeSpecial(h2 & 0xFF, r[h1 & 15]!); return 2;
			case 0x3E: r[(h2 >> 8) & 15] = readSpecial(h2 & 0xFF); return 2;
			case 0x3A:
				if ((h2 & 0xFF) === 3)
					sleep();
				return 1;
			case 0x3B:
				if ((h2 & 0xF0) === 0x20)
					monitor = -1;
				return 1;
		}
		return bad(op, pc);
	};
	/** 单个数据的读写 */
	const single = (h1: number, h2: number, pc: number, op: number): number => {
		const rn = h1 & 15;
		const rt = h2 >> 12;
		const size = (h1 >> 5) & 3;
		const load = !!(h1 & 0x10);
		const signed = !!(h1 & 0x100);
		if (size === 3 || (signed && (!load || size === 2)))
			return bad(op, pc);
		let at: number;
		let back: number | undefined;
		if (rn === 15) {
			at = ((pc + 4) & ~3) + (h1 & 0x80 ? 1 : -1) * (h2 & 0xFFF);
		}
		else if (h1 & 0x80) {
			at = r[rn]! + (h2 & 0xFFF);
		}
		else if (h2 & 0x800) {
			const moved = r[rn]! + (h2 & 0x200 ? 1 : -1) * (h2 & 0xFF);
			at = h2 & 0x400 ? moved : r[rn]!;
			if (h2 & 0x100)
				back = moved;
		}
		else {
			at = r[rn]! + (r[h2 & 15]! << ((h2 >> 4) & 3));
		}
		at = at >>> 0;
		if (load) {
			if (rt === 15 && size < 2)
				return 1;
			let value = size === 0 ? read8(at) : size === 1 ? half(at) : read32(at);
			if (signed)
				value = size === 0 ? (value << 24) >> 24 : (value << 16) >> 16;
			if (back !== undefined)
				r[rn] = back;
			if (rt === 15) {
				jump(value);
				return 4;
			}
			r[rt] = value;
			return 2;
		}
		const value = r[rt]!;
		if (size === 0)
			write8(at, value & 0xFF);
		else if (size === 1)
			writeHalf(at, value);
		else
			write32(at, value);
		if (back !== undefined)
			r[rn] = back;
		return 2;
	};
	const multiply = (h1: number, h2: number, pc: number, op: number): number => {
		const a = r[h1 & 15]!;
		const b = r[h2 & 15]!;
		const rd = (h2 >> 8) & 15;
		const ra = h2 >> 12;
		const kind = (h1 >> 4) & 15;
		if (kind === 0) {
			const product = Math.imul(a, b);
			r[rd] = h2 & 0x10 ? r[ra]! - product : ra === 15 ? product : r[ra]! + product;
			return 2;
		}
		if (kind === 9 || kind === 11) {
			if (!b)
				r[rd] = 0;
			else
				r[rd] = kind === 9 ? Math.trunc(a / b) : Math.trunc((a >>> 0) / (b >>> 0));
			return 6;
		}
		if ([8, 10, 12, 14].includes(kind)) {
			let low = Math.imul(a, b);
			let top = kind & 2 ? high(a, b) : signedHigh(a, b);
			if (kind & 4) {
				const sum = (low >>> 0) + (r[ra]! >>> 0);
				low = sum | 0;
				top = (top + r[rd]! + (sum > 0xFFFFFFFF ? 1 : 0)) | 0;
			}
			r[ra] = low;
			r[rd] = top;
			return 4;
		}
		return bad(op, pc);
	};

	const cpu: CortexM3 = {
		waiting: false,
		regs: r,
		marks: () => xpsr() ^ (primask << 9),
		step: () => {
			if (dirty) {
				const e = next();
				if (e) {
					enter(e);
					return 12;
				}
				dirty = false;
			}
			const pc = r[15]! >>> 0;
			const op = read16(pc);
			const long = op >= 0xE800;
			let inIt = false;
			if (it) {
				inIt = true;
				const go = holds(it >> 4);
				it = it & 7 ? (it & 0xE0) | ((it << 1) & 0x1F) : 0;
				if (!go) {
					r[15] = pc + (long ? 4 : 2);
					return 1;
				}
			}
			return long ? wide(op, read16(pc + 2), pc) : narrow(op, pc, inIt);
		},
		reset: (vectors) => {
			vtor = vectors;
			r[13] = read32(vectors) & ~3;
			r[14] = -1;
			r[15] = read32(vectors + 4) & ~1;
		},
		setInterrupt: (line, level) => {
			const e = 16 + line;
			const was = lines[e];
			lines[e] = level ? 1 : 0;
			if (level && !was && !active[e])
				pend(e);
		},
		tick: () => pend(15),
		read: (o) => {
			if (o >= 0x100 && o < 0x300) {
				const from = 16 + ((o & 0x1C) >> 2) * 32;
				const table = o & 0x200 ? pending : enabled;
				let value = 0;
				for (let i = 0; i < 32; i++) {
					if (table[from + i])
						value |= 1 << i;
				}
				return value;
			}
			switch (o) {
				case 0xD00: return 0x411FC231;
				case 0xD04: return ipsr | (next() << 12) | (pending[15] ? 0x4000000 : 0) | (pending[14] ? 0x10000000 : 0);
				case 0xD08: return vtor;
				case 0xD0C: return 0xFA050000 | (group << 8);
			}
			return undefined;
		},
		write: (o, value) => {
			if (o >= 0x100 && o < 0x300) {
				const from = 16 + ((o & 0x1C) >> 2) * 32;
				const table = o & 0x200 ? pending : enabled;
				for (let i = 0; i < 32 && from + i < COUNT; i++) {
					if ((value >>> i) & 1)
						table[from + i] = o & 0x80 ? (o & 0x200 && lines[from + i] ? 1 : 0) : 1;
				}
				dirty = true;
				return true;
			}
			if (o >= 0x400 && o < 0x400 + COUNT - 16) {
				for (let i = 0; i < 4 && 16 + o - 0x400 + i < COUNT; i++)
					priority[16 + o - 0x400 + i] = (value >>> (8 * i)) & 0xF0;
				dirty = true;
				return false;
			}
			if (o >= 0xD18 && o < 0xD24) {
				for (let i = 0; i < 4; i++)
					priority[4 + o - 0xD18 + i] = (value >>> (8 * i)) & 0xF0;
				dirty = true;
				return false;
			}
			if (o === 0xD04) {
				if (value & 0x10000000)
					pend(14);
				if (value & 0x8000000)
					pending[14] = 0;
				if (value & 0x4000000)
					pend(15);
				if (value & 0x2000000)
					pending[15] = 0;
				return true;
			}
			if (o === 0xD08) {
				vtor = value & ~0x7F;
				return true;
			}
			if (o === 0xD0C) {
				if (value >>> 16 === 0x5FA) {
					group = (value >>> 8) & 7;
					dirty = true;
					if (value & 4)
						onReset();
				}
				return true;
			}
			if (o === 0xF00) {
				pend(16 + (value & 0x3F));
				return true;
			}
			return false;
		},
	};
	return cpu;
}
