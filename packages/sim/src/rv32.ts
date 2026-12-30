/* eslint-disable ts/no-use-before-define, style/max-statements-per-line -- 指令和寄存器的函数互相引用；译码表一条指令一行更好对照手册 */

export interface Rv32Bus {
	read8: (address: number) => number;
	read16: (address: number) => number;
	read32: (address: number) => number;
	write8: (address: number, value: number) => void;
	write16: (address: number, value: number) => void;
	write32: (address: number, value: number) => void;
}

export interface Rv32 {
	/** 执行一条指令，返回花了几个周期 */
	step: () => number;
	/** 有没有睡着（WFI） */
	waiting: boolean;
	pc: number;
	regs: Int32Array;
	canInterrupt: () => boolean;
	/** 进编号为 n 的中断 */
	interrupt: (n: number) => void;
}

export function createRv32(bus: Rv32Bus, stop: (reason: string) => void, full = false): Rv32 {
	const x = new Int32Array(32);
	const csr = new Map<number, number>();
	const { read8, read16, read32, write8, write16, write32 } = bus;
	const saved: number[][] = [];
	const SAVED = [1, 5, 6, 7, 10, 11, 12, 13, 14, 15, ...full ? [16, 17, 28, 29, 30, 31] : []];
	/** LR.W 盯着的地址 */
	let watch = -1;
	let status = 0;
	let inInterrupt = false;

	const readCsr = (n: number) => (n === 0x300 || n === 0x800 ? status : csr.get(n) ?? 0);
	const writeCsr = (n: number, value: number) => {
		if (n === 0x300 || n === 0x800)
			status = value & (full ? 0x7888 : 0x1888);
		else
			csr.set(n, value);
	};
	const bad = (code: number, pc: number) => {
		stop(`0x${(code >>> 0).toString(16)} @ 0x${pc.toString(16)}`);
		return 1;
	};
	const mret = () => {
		cpu.pc = (csr.get(0x341) ?? 0) & ~1;
		status = (status & 0x80 ? 8 : 0) | 0x80 | (status & 0x1800);
		if (inInterrupt) {
			const frame = saved.pop();
			if (frame?.length)
				SAVED.forEach((r, i) => (x[r] = frame[i]!));
			inInterrupt = saved.length > 0;
		}
		return 3;
	};

	/** 无符号乘法的高 32 位 */
	const high = (a: number, b: number): number => {
		const [al, ah, bl, bh] = [a & 0xFFFF, a >>> 16, b & 0xFFFF, b >>> 16];
		const mid = ah * bl + ((al * bl) >>> 16);
		const low = al * bh + (mid % 65536);
		return (ah * bh + Math.floor(mid / 65536) + Math.floor(low / 65536)) | 0;
	};
	/** 乘除法（M 扩展） */
	const multiply = (f3: number, a: number, b: number): number => {
		const [ua, ub] = [a >>> 0, b >>> 0];
		switch (f3) {
			case 0: return Math.imul(a, b);
			case 1: return (high(a, b) - (a < 0 ? b : 0) - (b < 0 ? a : 0)) | 0;
			case 2: return (high(a, b) - (a < 0 ? b : 0)) | 0;
			case 3: return high(a, b);
			case 4: return b ? Math.trunc(a / b) | 0 : -1;
			case 5: return b ? Math.trunc(ua / ub) | 0 : -1;
			case 6: return b ? (a % b) | 0 : a;
			default: return b ? (ua % ub) | 0 : a;
		}
	};
	/** 原子指令（A 扩展） */
	const atomic = (op: number, pc: number, at: number, b: number): number => {
		const rd = (op >> 7) & 31;
		const kind = op >>> 27;
		if (kind === 3) {
			const ok = watch === at;
			if (ok)
				write32(at, b);
			watch = -1;
			x[rd] = ok ? 0 : 1;
			return 2;
		}
		const old = read32(at);
		x[rd] = old;
		if (kind === 2) {
			watch = at;
			return 2;
		}
		let value: number;
		switch (kind) {
			case 0: value = old + b; break;
			case 1: value = b; break;
			case 4: value = old ^ b; break;
			case 8: value = old | b; break;
			case 12: value = old & b; break;
			case 16: value = Math.min(old, b); break;
			case 20: value = Math.max(old, b); break;
			case 24: value = Math.min(old >>> 0, b >>> 0); break;
			case 28: value = Math.max(old >>> 0, b >>> 0); break;
			default: return bad(op, pc);
		}
		write32(at, value | 0);
		return 2;
	};

	/** 32 位指令 */
	const wide = (op: number, pc: number): number => {
		const rd = (op >> 7) & 31;
		const f3 = (op >> 12) & 7;
		const a = x[(op >> 15) & 31]!;
		const rs2 = (op >> 20) & 31;
		const imm = op >> 20;
		cpu.pc = pc + 4;
		switch (op & 0x7F) {
			case 0x37:
				x[rd] = op & 0xFFFFF000;
				return 1;
			case 0x17:
				x[rd] = pc + (op & 0xFFFFF000);
				return 1;
			case 0x6F:
				x[rd] = pc + 4;
				cpu.pc = (pc + (((op >> 31) << 20) | (op & 0xFF000) | (((op >> 20) & 1) << 11) | (((op >> 21) & 0x3FF) << 1))) >>> 0;
				return 3;
			case 0x67:
				x[rd] = pc + 4;
				cpu.pc = ((a + imm) & ~1) >>> 0;
				return 3;
			case 0x63: {
				const b = x[rs2]!;
				let take: boolean;
				switch (f3) {
					case 0: take = a === b; break;
					case 1: take = a !== b; break;
					case 4: take = a < b; break;
					case 5: take = a >= b; break;
					case 6: take = (a >>> 0) < (b >>> 0); break;
					case 7: take = (a >>> 0) >= (b >>> 0); break;
					default: return bad(op, pc);
				}
				if (!take)
					return 1;
				cpu.pc = (pc + (((op >> 31) << 12) | (((op >> 7) & 1) << 11) | (((op >> 25) & 0x3F) << 5) | (((op >> 8) & 15) << 1))) >>> 0;
				return 3;
			}
			case 0x03: {
				const at = (a + imm) >>> 0;
				switch (f3) {
					case 0: x[rd] = (read8(at) << 24) >> 24; break;
					case 1: x[rd] = (read16(at) << 16) >> 16; break;
					case 2: x[rd] = read32(at); break;
					case 4: x[rd] = read8(at); break;
					case 5: x[rd] = read16(at); break;
					default: return bad(op, pc);
				}
				return 2;
			}
			case 0x23: {
				const at = (a + (((op >> 25) << 5) | rd)) >>> 0;
				const b = x[rs2]!;
				if (f3 === 2)
					write32(at, b);
				else if (f3 === 1)
					write16(at, b & 0xFFFF);
				else if (f3 === 0)
					write8(at, b & 0xFF);
				else
					return bad(op, pc);
				return 1;
			}
			case 0x13:
			case 0x33: {
				const register = !!(op & 0x20);
				const f7 = op >>> 25;
				if (register && f7 === 1 && full) {
					x[rd] = multiply(f3, a, x[rs2]!);
					return f3 & 4 ? 9 : 2;
				}
				if (register && f7 !== 0 && f7 !== 0x20)
					return bad(op, pc);
				const b = register ? x[rs2]! : imm;
				switch (f3) {
					case 0: x[rd] = register && f7 ? a - b : a + b; break;
					case 1: x[rd] = a << (b & 31); break;
					case 2: x[rd] = a < b ? 1 : 0; break;
					case 3: x[rd] = (a >>> 0) < (b >>> 0) ? 1 : 0; break;
					case 4: x[rd] = a ^ b; break;
					case 5: x[rd] = f7 & 0x20 ? a >> (b & 31) : a >>> (b & 31); break;
					case 6: x[rd] = a | b; break;
					case 7: x[rd] = a & b; break;
				}
				return 1;
			}
			case 0x2F:
				return full && f3 === 2 ? atomic(op, pc, a >>> 0, x[rs2]!) : bad(op, pc);
			case 0x0F:
				return 1;
			case 0x73: {
				if (f3 === 0) {
					const what = op >>> 20;
					if (what === 0x302)
						return mret();
					if (what === 0x105) {
						cpu.waiting = true;
						return 1;
					}
					return bad(op, pc);
				}
				const n = op >>> 20;
				const value = f3 & 4 ? (op >> 15) & 31 : a;
				const old = readCsr(n);
				if ((f3 & 3) === 1)
					writeCsr(n, value);
				else if ((f3 & 3) === 2 && value)
					writeCsr(n, old | value);
				else if ((f3 & 3) === 3 && value)
					writeCsr(n, old & ~value);
				x[rd] = old;
				return 1;
			}
		}
		return bad(op, pc);
	};

	/** 16 位压缩指令 */
	const compressed = (op: number, pc: number): number => {
		cpu.pc = pc + 2;
		const f3 = op >> 13;
		const rd = (op >> 7) & 31;
		const rs2 = (op >> 2) & 31;
		const low = 8 + ((op >> 2) & 7);
		const high = 8 + ((op >> 7) & 7);
		/** 6 位有符号立即数 */
		const imm6 = (((op >> 12) & 1) ? -32 : 0) | rs2;
		switch (((op & 3) << 3) | f3) {
			case 0: {
				const imm = (((op >> 7) & 15) << 6) | (((op >> 11) & 3) << 4) | (((op >> 5) & 1) << 3) | (((op >> 6) & 1) << 2);
				if (!imm)
					return bad(op, pc);
				x[low] = x[2]! + imm;
				return 1;
			}
			case 1:
				x[low] = read8((x[high]! + (((op >> 12) & 1) | (((op >> 10) & 3) << 3) | (((op >> 5) & 3) << 1))) >>> 0);
				return 2;
			case 4: {
				const near = (((op >> 8) & 7) << 1) | (((op >> 7) & 1) << (op & 0x20 ? 4 : 0));
				const at = (x[2]! + near) >>> 0;
				switch ((op >> 5) & 3) {
					case 0: x[low] = read8(at); return 2;
					case 1: x[low] = read16(at); return 2;
					case 2: write8(at, x[low]! & 0xFF); return 1;
					default: write16(at, x[low]! & 0xFFFF); return 1;
				}
			}
			case 5:
				write8((x[high]! + (((op >> 12) & 1) | (((op >> 10) & 3) << 3) | (((op >> 5) & 3) << 1))) >>> 0, x[low]! & 0xFF);
				return 1;
			case 2:
				x[low] = read32((x[high]! + ((((op >> 10) & 7) << 3) | (((op >> 6) & 1) << 2) | (((op >> 5) & 1) << 6))) >>> 0);
				return 2;
			case 6:
				write32((x[high]! + ((((op >> 10) & 7) << 3) | (((op >> 6) & 1) << 2) | (((op >> 5) & 1) << 6))) >>> 0, x[low]!);
				return 1;
			case 8:
				x[rd] = x[rd]! + imm6;
				return 1;
			case 9:
			case 13: {
				const jump = (((op >> 12) & 1) ? -2048 : 0) | (((op >> 11) & 1) << 4) | (((op >> 9) & 3) << 8) | (((op >> 8) & 1) << 10) | (((op >> 7) & 1) << 6) | (((op >> 6) & 1) << 7) | (((op >> 3) & 7) << 1) | (((op >> 2) & 1) << 5);
				if (f3 === 1)
					x[1] = pc + 2;
				cpu.pc = (pc + jump) >>> 0;
				return 3;
			}
			case 10:
				x[rd] = imm6;
				return 1;
			case 11:
				if (rd === 2)
					x[2] = x[2]! + ((((op >> 12) & 1) ? -512 : 0) | (((op >> 6) & 1) << 4) | (((op >> 5) & 1) << 6) | (((op >> 3) & 3) << 7) | (((op >> 2) & 1) << 5));
				else
					x[rd] = imm6 << 12;
				return 1;
			case 12: {
				const kind = (op >> 10) & 3;
				if (kind === 0) {
					x[high] = x[high]! >>> rs2;
				}
				else if (kind === 1) {
					x[high] = x[high]! >> rs2;
				}
				else if (kind === 2) {
					x[high] = x[high]! & imm6;
				}
				else {
					if (op & 0x1000)
						return bad(op, pc);
					const b = x[low]!;
					const which = (op >> 5) & 3;
					x[high] = which === 0 ? x[high]! - b : which === 1 ? x[high]! ^ b : which === 2 ? x[high]! | b : x[high]! & b;
				}
				return 1;
			}
			case 14:
			case 15: {
				if ((x[high] === 0) !== (f3 === 6))
					return 1;
				const jump = (((op >> 12) & 1) ? -256 : 0) | (((op >> 10) & 3) << 3) | (((op >> 5) & 3) << 6) | (((op >> 3) & 3) << 1) | (((op >> 2) & 1) << 5);
				cpu.pc = (pc + jump) >>> 0;
				return 3;
			}
			case 16:
				x[rd] = x[rd]! << rs2;
				return 1;
			case 17:
				x[low] = read16((x[high]! + ((((op >> 10) & 7) << 3) | (((op >> 5) & 3) << 1))) >>> 0);
				return 2;
			case 21:
				write16((x[high]! + ((((op >> 10) & 7) << 3) | (((op >> 5) & 3) << 1))) >>> 0, x[low]! & 0xFFFF);
				return 1;
			case 18:
				x[rd] = read32((x[2]! + ((((op >> 12) & 1) << 5) | (((op >> 4) & 7) << 2) | (((op >> 2) & 3) << 6))) >>> 0);
				return 2;
			case 22:
				write32((x[2]! + ((((op >> 9) & 15) << 2) | (((op >> 7) & 3) << 6))) >>> 0, x[rs2]!);
				return 1;
			case 20: {
				if (rs2) {
					x[rd] = op & 0x1000 ? x[rd]! + x[rs2]! : x[rs2]!;
					return 1;
				}
				if (!rd)
					return bad(op, pc);
				const target = (x[rd]! & ~1) >>> 0;
				if (op & 0x1000)
					x[1] = pc + 2;
				cpu.pc = target;
				return 3;
			}
		}
		return bad(op, pc);
	};

	const cpu: Rv32 = {
		waiting: false,
		pc: 0,
		regs: x,
		step: () => {
			const pc = cpu.pc;
			const op = read16(pc);
			const cycles = (op & 3) === 3 ? wide((op | (read16(pc + 2) << 16)) | 0, pc) : compressed(op, pc);
			x[0] = 0;
			return cycles;
		},
		canInterrupt: () => !!(status & 8) && !inInterrupt,
		interrupt: (n) => {
			const vector = csr.get(0x305) ?? 0;
			const base = (vector & ~3) >>> 0;
			saved.push((csr.get(0x804) ?? 0) & 1 ? SAVED.map(r => x[r]!) : []);
			inInterrupt = true;
			watch = -1;
			csr.set(0x341, cpu.pc);
			csr.set(0x342, (0x80000000 | n) | 0);
			status = (status & 8 ? 0x80 : 0) | 0x1800;
			cpu.waiting = false;
			cpu.pc = !(vector & 1) ? base : vector & 2 ? read32(base + 4 * n) >>> 0 : base + 4 * n;
		},
	};
	return cpu;
}
