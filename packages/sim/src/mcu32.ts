/* eslint-disable ts/no-use-before-define, no-unmodified-loop-condition -- 外设和 CPU 互相引用，回调在 cpu 建好之后才会跑 */

type SimEvent = import('./engine').SimEvent;
type FirmwareImage = import('./chip').FirmwareImage;
type ChipConfig = import('./chip').ChipConfig;
type Chip = import('./chip').Chip;
type I2cDevice = import('./i2c-devices').I2cDevice;
type Mcu32Spec = import('./mcu32-chips').Mcu32Spec;

/** 模拟芯片要的几样零件 */
export interface Mcu32Kit {
	spec: Mcu32Spec;
	createDevices: typeof import('./i2c-devices').createI2cDevices;
	/** RISC-V 的芯片要这个 */
	createRv32?: typeof import('./rv32').createRv32;
	/** STM32F103 要这个 */
	createCortexM3?: typeof import('./cortex-m3').createCortexM3;
}

export function readMcu32Firmware(bytes: Uint8Array, name: string, zh: boolean, spec: Mcu32Spec): FirmwareImage | { error: string } {
	const t = (a: string, b: string) => (zh ? a : b);
	const stm = spec.core.startsWith('m');
	const { id: chip, label, flash: FLASH_SIZE } = spec;
	const RAM_END = 0x20000000 + spec.ram;
	const blocks: FirmwareImage['blocks'] = [];
	let format: FirmwareImage['format'];
	const u16 = (at: number) => bytes[at]! | (bytes[at + 1]! << 8);
	const u32 = (at: number) => (u16(at) | (u16(at + 2) << 16)) >>> 0;
	if (bytes.length >= 52 && u32(0) === 0x464C457F) {
		format = 'elf';
		const machine = u16(18);
		if (bytes[4] !== 1 || bytes[5] !== 1 || machine !== (stm ? 40 : 243))
			return { error: t(`这个 ELF 是给${machine === 40 ? ' ARM ' : machine === 243 ? ' RISC-V ' : '别的'}芯片编的，这块板的主控是 ${label}`, `this ELF was built for ${machine === 40 ? 'an ARM' : machine === 243 ? 'a RISC-V' : 'another'} chip; the board's MCU is a ${label}`) };
		const phoff = u32(28);
		for (let i = 0; i < u16(44); i++) {
			const ph = phoff + i * u16(42);
			const offset = u32(ph + 4);
			const paddr = u32(ph + 12);
			const filesz = u32(ph + 16);
			if (u32(ph) === 1 && filesz > 0 && paddr < 0x20000000)
				blocks.push({ address: paddr, data: bytes.slice(offset, offset + filesz) });
		}
	}
	else if (bytes.length && bytes[0] === 0x3A) {
		format = 'hex';
		let base = 0;
		for (const [index, raw] of new TextDecoder().decode(bytes).split(/\r?\n/).entries()) {
			const line = raw.trim();
			if (!line)
				continue;
			if (!/^:(?:[0-9a-f]{2})+$/i.test(line))
				return { error: t(`HEX 文件第 ${index + 1} 行看不懂`, `cannot read line ${index + 1} of the HEX file`) };
			const rec = Array.from({ length: (line.length - 1) / 2 }, (_, k) => Number.parseInt(line.slice(1 + 2 * k, 3 + 2 * k), 16));
			const count = rec[0]!;
			if (rec.length !== count + 5 || rec.reduce((a, b) => a + b, 0) & 255)
				return { error: t(`HEX 文件第 ${index + 1} 行校验不对`, `checksum error on line ${index + 1} of the HEX file`) };
			const data = rec.slice(4, 4 + count);
			if (rec[3] === 0)
				blocks.push({ address: base + ((rec[1]! << 8) | rec[2]!), data: new Uint8Array(data) });
			else if (rec[3] === 1)
				break;
			else if (rec[3] === 2)
				base = ((data[0]! << 8) | data[1]!) * 16;
			else if (rec[3] === 4)
				base = ((data[0]! << 24) | (data[1]! << 16)) >>> 0;
		}
	}
	else if (/\.bin$/i.test(name) && bytes.length) {
		format = 'bin';
		blocks.push({ address: stm ? 0x08000000 : 0, data: bytes.slice() });
	}
	else {
		return { error: t(`认不出这个文件：支持 .hex、.elf、.bin（按 ${label} 编译出来的）`, `unknown file: use a .hex, .elf or .bin built for the ${label}`) };
	}
	if (!blocks.length)
		return { error: t('文件里没有程序', 'the file contains no program') };
	if (!stm) {
		for (const b of blocks) {
			if (b.address >= 0x08000000)
				b.address -= 0x08000000;
		}
	}
	const start = stm ? 0x08000000 : 0;
	const flash = new Uint8Array(FLASH_SIZE);
	for (const b of blocks) {
		if (b.address < start || b.address - start >= 0x1000000)
			return { error: t(`程序有一段在 0x${b.address.toString(16)}，不在 ${label} 的 flash 里，像是给别的芯片编的`, `part of the program goes to 0x${b.address.toString(16)}, outside the ${label} flash; it looks built for another chip`) };
		const end = b.address - start + b.data.length;
		if (end > FLASH_SIZE)
			return { error: t(`程序到 ${(end / 1024).toFixed(1)} KB，${label} 只有 ${FLASH_SIZE / 1024} KB flash`, `the program reaches ${(end / 1024).toFixed(1)} KB but the ${label} has ${FLASH_SIZE / 1024} KB of flash`) };
		flash.set(b.data, b.address - start);
	}
	const word = (at: number) => (flash[at]! | (flash[at + 1]! << 8) | (flash[at + 2]! << 16) | (flash[at + 3]! << 24)) >>> 0;
	if (stm) {
		// ARM 程序开头是栈顶和复位入口
		const sp = word(0);
		if (sp < 0x20000000 || sp > 0x20100000 || !(word(4) & 1))
			return { error: t(`这不像 STM32 的程序（开头不是中断向量表）`, 'this does not look like an STM32 program (no vector table at the start)') };
		if (sp > RAM_END)
			return { error: t(`这个程序是给内存更大的型号编的（栈顶在 0x${sp.toString(16)}，${label} 只有 ${spec.ram / 1024} KB 内存）：编译时芯片选 ${label}`, `this was built for a chip with more RAM (stack at 0x${sp.toString(16)}; the ${label} has ${spec.ram / 1024} KB): select ${label} when compiling`) };
	}
	else if (word(0) >>> 16 === 0x2000 && word(4) >>> 24 === 8) {
		return { error: t(`这是 ARM 芯片（像 STM32）的程序，这块板的主控是 ${label}（RISC-V）`, `this is a program for an ARM chip such as an STM32; the board's MCU is a ${label} (RISC-V)`) };
	}
	return { chip, format, blocks, size: blocks.reduce((a, b) => a + b.data.length, 0) };
}

export function createMcu32(lib: any, image: FirmwareImage, config: ChipConfig, kit: Mcu32Kit): Chip {
	const { spec, createDevices } = kit;
	const emit = (event: SimEvent) => {
		try {
			config.onEvent?.(event);
		}
		catch {}
	};
	/** ARM 内核；不是就是 RISC-V */
	const arm = spec.core.startsWith('m');
	/** 新一代寄存器布局（STM32G0） */
	const g0 = spec.layout === 'g0';
	const tiny = spec.core === 'rv32ec';
	const flash = new Uint8Array(spec.flash).fill(0xFF);
	for (const b of image.blocks)
		flash.set(b.data, b.address & 0xFFFFFF);
	const ram = new Uint8Array(2 ** Math.ceil(Math.log2(spec.ram)));
	const flash16 = new Uint16Array(flash.buffer);
	const flash32 = new Int32Array(flash.buffer);
	const ram16 = new Uint16Array(ram.buffer);
	const ram32 = new Int32Array(ram.buffer);
	const ramMask = ram.length - 1;
	const flashMask = flash.length - 1;

	let cycles = 0;
	let hz = spec.hz;
	let baseCycles = 0;
	let baseNs = 0;
	const nsAt = (c: number) => baseNs + (c - baseCycles) * 1e9 / hz;
	const nowMs = () => nsAt(cycles) / 1e6;
	const setClock = (next: number) => {
		if (next === hz)
			return;
		baseNs = nsAt(cycles);
		baseCycles = cycles;
		hz = next;
	};
	interface Timer { at: number; run: () => void }
	let queue: Timer[] = [];
	let nextAt = Infinity;
	const after = (delay: number, run: () => void): Timer => {
		const timer = { at: cycles + Math.max(1, delay), run };
		queue.push(timer);
		if (timer.at < nextAt)
			nextAt = timer.at;
		return timer;
	};
	const cancel = (timer: Timer | undefined) => {
		if (timer)
			queue = queue.filter(q => q !== timer);
	};
	const fire = () => {
		while (nextAt <= cycles) {
			let first: Timer | undefined;
			for (const q of queue) {
				if (!first || q.at < first.at)
					first = q;
			}
			if (!first || first.at > cycles) {
				nextAt = first?.at ?? Infinity;
				return;
			}
			queue.splice(queue.indexOf(first), 1);
			nextAt = -1;
			stir();
			first.run();
		}
	};
	const us = (n: number) => n * hz / 1e6;

	let touched = 0;
	let acts = 0;
	const stir = () => {
		touched++;
		acts++;
	};
	/** 碰了几次外设（不算系统定时器） */
	let used = 0;
	let where: () => number = () => 0;
	const look = { pc: -1, used: -1, times: 0, since: 0 };
	/** 看表多走的周期，这条指令执行完再加上 */
	let skipped = 0;
	const glance = () => {
		const pc = where();
		const again = pc === look.pc && used === look.used;
		look.times = again ? look.times + 1 : 0;
		if (!again)
			look.since = cycles;
		look.pc = pc;
		look.used = used;
		if (look.times > 50)
			skipped = Math.max(0, Math.min(us(100), Math.floor((cycles - look.since) / 100), nextAt - cycles));
	};

	const lines = new Set<number>();
	/** 程序自己挂起的 */
	const soft = new Set<number>();
	const enabled = new Set<number>();
	let irqDirty = false;
	let core: any;
	const irq = (n: number, level: unknown) => {
		if (level)
			lines.add(n);
		else
			lines.delete(n);
		if (core)
			core.setInterrupt(n, !!level);
		irqDirty = true;
	};

	const store = new Map<number, number>();
	const reg = (address: number) => store.get(address) ?? 0;
	interface Block { read?: (offset: number) => number | undefined; write?: (offset: number, value: number, size: number) => boolean | void }
	const blocks = new Map<number, Block>();
	const calm = new Set(spec.ports);
	const status = new Set([0x40020000, 0x40012400, 0x40021000, 0x40021004, ...spec.uarts.map(u => u.base + (g0 ? 0x1C : 0)), ...spec.spis.map(u => u.base + 8), ...spec.i2cs.flatMap(u => (g0 ? [u.base + 0x18] : [u.base + 0x14, u.base + 0x18]))]);
	const dataRegs = new Set<number>();
	const wait = { pc: -1, acts: -1, count: 0, times: 0 };
	const poll = () => {
		const pc = where();
		wait.times = pc === wait.pc && acts === wait.acts && count - wait.count < 60 ? wait.times + 1 : 0;
		wait.pc = pc;
		wait.acts = acts;
		wait.count = count;
		if (wait.times > 3 && nextAt < Infinity)
			skipped = Math.max(0, nextAt - cycles);
	};
	const ioRead = (address: number): number => {
		if (address >= 0x42000000 && address < 0x44000000) {
			const byte = 0x40000000 + ((address - 0x42000000) >>> 5);
			return (ioRead(byte) >>> (8 * (byte & 3) + ((address >>> 2) & 7))) & 1;
		}
		const at = (address & ~3) >>> 0;
		const block = blocks.get((at & ~0x3FF) >>> 0);
		if (at < 0xE0000000)
			used++;
		if (status.has(at))
			poll();
		else if (!calm.has((at & ~0x3FF) >>> 0))
			stir();
		return block?.read?.(at & 0x3FF) ?? reg(at);
	};
	const ioWrite = (address: number, value: number, size: number) => {
		if (address >= 0x42000000 && address < 0x44000000) {
			const at = (0x40000000 + ((address - 0x42000000) >>> 5) & ~3) >>> 0;
			const bit = 1 << (((address - 0x42000000) >>> 2) & 31);
			ioWrite(at, value & 1 ? ioRead(at) | bit : ioRead(at) & ~bit, 4);
			return;
		}
		const at = (address & ~3) >>> 0;
		stir();
		if (address < 0xE0000000)
			used++;
		let v = value >>> 0;
		if (size < 4 && !dataRegs.has(at)) {
			const shift = (address & 3) * 8;
			const mask = (size === 1 ? 0xFF : 0xFFFF) << shift;
			v = ((reg(at) & ~mask) | ((value << shift) & mask)) >>> 0;
		}
		const block = blocks.get((at & ~0x3FF) >>> 0);
		if (!block?.write?.(at & 0x3FF, v, size))
			store.set(at, v);
	};
	/** 内存的位带区 */
	const band = (a: number) => (ram[((a - 0x22000000) >>> 5) & ramMask]! >>> ((a >>> 2) & 7)) & 1;
	const bandWrite = (a: number, value: number) => {
		const at = ((a - 0x22000000) >>> 5) & ramMask;
		const bit = 1 << ((a >>> 2) & 7);
		ram[at] = value & 1 ? ram[at]! | bit : ram[at]! & ~bit;
		touched++;
	};
	const bus = {
		read8: (a: number) => (a >= 0x40000000 ? (ioRead(a) >>> ((a & 3) * 8)) & 0xFF : a >= 0x20000000 ? (a >= 0x22000000 ? band(a) : ram[a & ramMask]!) : a < 0x10000000 ? flash[a & flashMask]! : 0xFF),
		read16: (a: number) => (a >= 0x40000000 ? (ioRead(a) >>> ((a & 2) * 8)) & 0xFFFF : a >= 0x20000000 ? (a >= 0x22000000 ? band(a) : ram16[(a & ramMask) >> 1]!) : a < 0x10000000 ? flash16[(a & flashMask) >> 1]! : 0xFFFF),
		read32: (a: number) => (a >= 0x40000000 ? ioRead(a) | 0 : a >= 0x20000000 ? (a >= 0x22000000 ? band(a) : ram32[(a & ramMask) >> 2]!) : a < 0x10000000 ? flash32[(a & flashMask) >> 2]! : -1),
		write8: (a: number, v: number) => {
			if (a >= 0x40000000) {
				ioWrite(a, v, 1);
			}
			else if (a >= 0x22000000) {
				bandWrite(a, v);
			}
			else if (a >= 0x20000000 && ram[a & ramMask] !== v) {
				ram[a & ramMask] = v;
				touched++;
			}
		},
		write16: (a: number, v: number) => {
			if (a >= 0x40000000) {
				ioWrite(a, v, 2);
			}
			else if (a >= 0x22000000) {
				bandWrite(a, v);
			}
			else if (a >= 0x20000000 && ram16[(a & ramMask) >> 1] !== v) {
				ram16[(a & ramMask) >> 1] = v;
				touched++;
			}
		},
		write32: (a: number, v: number) => {
			if (a >= 0x40000000) {
				ioWrite(a, v, 4);
			}
			else if (a >= 0x22000000) {
				bandWrite(a, v);
			}
			else if (a >= 0x20000000 && ram32[(a & ramMask) >> 2] !== (v | 0)) {
				ram32[(a & ramMask) >> 2] = v;
				touched++;
			}
		},
	};

	const strips = new Set(config.strips ?? []);
	const buttons = new Set(config.buttons ?? []);
	const pressed = new Set<number>();
	const highs = new Set(config.wired?.highs ?? []);
	const servos = new Set(config.wired?.servos ?? []);
	let started = false;
	const outside = new Map<number, boolean>();
	const gear = config.kit?.createPinDevices(config.wired, {
		us: () => nsAt(cycles) / 1000,
		at: (n, run) => void after(us(n), run),
		drive: (pin, high) => {
			const before = outside.has(pin) && input(pin);
			outside.set(pin, high);
			if (started && input(pin) !== before)
				pinEdge(pin, !before);
		},
	}, emit, config.kit.createTft);
	interface Strip { rises: number[]; highs: number[]; rise: number; fall: number; high: boolean }
	const decoders = new Map<number, Strip>();
	interface Level { value: number; since: number; high: number; toggles: number; sent: number; sentDuty: number }
	const levels = new Map<number, Level>();
	const GAP = 200000;
	const latch = (pin: number, d: Strip) => {
		const n = d.highs.length;
		const periods = d.rises.slice(1).map((r, i) => r - d.rises[i]!).sort((a, b) => a - b);
		const typical = periods[Math.floor(periods.length / 2)] ?? 1250;
		const bits = d.highs.map((h, i) => (h / Math.min(i + 1 < n ? d.rises[i + 1]! - d.rises[i]! : typical, typical * 1.5) > 0.5 ? 1 : 0));
		const colors: number[][] = [];
		for (let i = 0; i + 24 <= n; i += 24) {
			const byte = (k: number) => bits.slice(i + 8 * k, i + 8 * k + 8).reduce<number>((a, b) => (a << 1) | b, 0);
			// 线上的顺序是 G、R、B
			colors.push([byte(1), byte(0), byte(2)]);
		}
		if (colors.length)
			emit({ type: 'neopixel', pin, colors });
		d.rises = [];
		d.highs = [];
	};
	/** 引脚在 at（纳秒）变成 high */
	const edge = (pin: number, high: boolean, at: number) => {
		if (strips.has(pin)) {
			let d = decoders.get(pin);
			if (!d) {
				d = { rises: [], highs: [], rise: 0, fall: 0, high: false };
				decoders.set(pin, d);
			}
			if (high === d.high)
				return;
			d.high = high;
			if (high) {
				if (d.highs.length && at - d.fall > GAP)
					latch(pin, d);
				d.rises.push(at);
				d.rise = at;
			}
			else {
				d.highs.push(at - d.rise);
				d.fall = at;
			}
			return;
		}
		let level = levels.get(pin);
		// 没用到的脚一直是低，不用记
		if (!level && !high && pins.get(pin)?.mode !== 'out')
			return;
		if (!level) {
			level = { value: 0, since: at, high: 0, toggles: 0, sent: -1, sentDuty: -1 };
			levels.set(pin, level);
		}
		const value = high ? 1 : 0;
		if (level.value === value)
			return;
		if (level.value)
			level.high += at - level.since;
		level.value = value;
		level.since = at;
		level.toggles++;
	};
	interface Pin { mode: 'in' | 'out' | 'af' | 'analog'; drain: boolean; pull: number; af: number; out: boolean }
	const pins = new Map<number, Pin>();
	const pinOf = (n: number): Pin => {
		let p = pins.get(n);
		if (!p) {
			p = { mode: g0 ? 'analog' : 'in', drain: false, pull: 0, af: 0, out: false };
			pins.set(n, p);
		}
		return p;
	};
	const input = (n: number): boolean => {
		const p = pinOf(n);
		if (pressed.has(n))
			return highs.has(n);
		if (p.mode === 'out' && (!p.drain || !p.out))
			return p.out;
		if (outside.has(n))
			return outside.get(n)!;
		if (highs.has(n))
			return false;
		return buttons.has(n) || p.drain || p.pull > 0;
	};
	const drive = (n: number) => {
		const p = pinOf(n);
		if (p.mode !== 'af')
			gear?.edge(n, p.mode !== 'out' || (p.drain && p.out) ? 'free' : p.out ? 'high' : 'low');
		if (gear?.owns(n))
			return;
		if (p.mode === 'out')
			edge(n, p.out, nsAt(cycles));
		else if (p.mode !== 'af')
			edge(n, p.pull > 0, nsAt(cycles));
	};
	spec.ports.forEach((base, port) => {
		if (!base)
			return;
		const first = port * 16;
		const setOut = (n: number, on: boolean) => {
			const p = pinOf(first + n);
			if (p.out === on)
				return;
			p.out = on;
			if (p.mode === 'out')
				drive(first + n);
			else if (p.mode === 'in' && !g0)
				configure();
		};
		const odr = () => {
			let v = 0;
			for (let n = 0; n < 16; n++) {
				if (pins.get(first + n)?.out)
					v |= 1 << n;
			}
			return v;
		};
		const idr = () => {
			let v = 0;
			for (let n = 0; n < 16; n++) {
				if (input(first + n))
					v |= 1 << n;
			}
			return v;
		};
		const configure = () => {
			for (let n = 0; n < 16; n++) {
				const p = pinOf(first + n);
				if (g0) {
					p.mode = (['in', 'out', 'af', 'analog'] as const)[(reg(base) >>> (2 * n)) & 3]!;
					p.drain = !!((reg(base + 4) >>> n) & 1);
					p.pull = [0, 1, -1, 0][(reg(base + 0xC) >>> (2 * n)) & 3]!;
					p.af = (reg(base + (n < 8 ? 0x20 : 0x24)) >>> (4 * (n & 7))) & 15;
				}
				else {
					const c = n < 8 || !tiny ? (reg(base + (n < 8 ? 0 : 4)) >>> (4 * (n & 7))) & 15 : 4;
					p.mode = c & 3 ? (c & 8 ? 'af' : 'out') : c >> 2 ? 'in' : 'analog';
					p.drain = !!(c & 3) && !!(c & 4);
					p.pull = c === 8 ? (p.out ? 1 : -1) : 0;
				}
				drive(first + n);
			}
		};
		if (g0) {
			store.set(base, port ? 0xFFFFFFFF : 0xEBFFFFFF);
			blocks.set(base, {
				read: o => (o === 0x10 ? idr() : o === 0x14 ? odr() : undefined),
				write: (o, v) => {
					if (o === 0x18 || o === 0x28 || o === 0x14) {
						for (let n = 0; n < 16; n++) {
							if (o === 0x14)
								setOut(n, !!((v >>> n) & 1));
							else if (o === 0x18 && (v >>> n) & 1)
								setOut(n, true);
							else if ((o === 0x18 ? v >>> (n + 16) : v >>> n) & 1)
								setOut(n, false);
						}
						return true;
					}
					store.set(base + o, v);
					if (o <= 0x24)
						configure();
					return true;
				},
			});
		}
		else {
			store.set(base, 0x44444444);
			store.set(base + 4, 0x44444444);
			blocks.set(base, {
				read: o => (o === 8 ? idr() : o === 0xC ? odr() : undefined),
				write: (o, v) => {
					if (o === 0xC || o === 0x10 || o === 0x14) {
						for (let n = 0; n < 16; n++) {
							if (o === 0xC)
								setOut(n, !!((v >>> n) & 1));
							else if (o === 0x10 && (v >>> n) & 1)
								setOut(n, true);
							else if ((o === 0x10 ? v >>> (n + 16) : v >>> n) & 1)
								setOut(n, false);
						}
						return true;
					}
					store.set(base + o, v);
					if (o <= 4)
						configure();
					return true;
				},
			});
		}
	});

	const EXTI = g0 ? 0x40021800 : 0x40010400;
	const pendingEdges = { rise: 0, fall: 0 };
	const extiIrq = () => {
		const active = (pendingEdges.rise | pendingEdges.fall) & reg(EXTI + (g0 ? 0x80 : 0));
		for (const n of new Set(spec.exti))
			irq(n, spec.exti.some((k, line) => k === n && (active >>> line) & 1));
	};
	const extiPort = (line: number) => (g0
		? (reg(EXTI + 0x60 + (line & ~3)) >>> (8 * (line & 3))) & 0xFF
		: tiny ? (reg(0x40010008) >>> (2 * line)) & 3 : (reg(0x40010008 + (line & ~3)) >>> (4 * (line & 3))) & 15);
	const pinEdge = (pin: number, rising: boolean) => {
		const line = pin & 15;
		if (extiPort(line) !== pin >> 4)
			return;
		const rtsr = reg(EXTI + (g0 ? 0 : 8));
		const ftsr = reg(EXTI + (g0 ? 4 : 0xC));
		if ((rising ? rtsr : ftsr) >>> line & 1) {
			pendingEdges[rising || !g0 ? 'rise' : 'fall'] |= 1 << line;
			extiIrq();
		}
	};
	blocks.set(EXTI, {
		read: o => (g0 ? (o === 0xC ? pendingEdges.rise : o === 0x10 ? pendingEdges.fall : undefined) : o === 0x14 ? pendingEdges.rise : undefined),
		write: (o, v) => {
			if (o === (g0 ? 0xC : 0x14))
				pendingEdges.rise &= ~v;
			else if (g0 && o === 0x10)
				pendingEdges.fall &= ~v;
			else
				store.set(EXTI + o, v);
			extiIrq();
			return true;
		},
	});

	const RCC = 0x40021000;
	const clocks = () => {
		const hse = config.clock ?? spec.hse;
		if (g0) {
			const cfgr = reg(RCC + 8);
			const pll = reg(RCC + 0xC);
			const source = (pll & 3) === 3 ? hse : 16e6;
			const rate = [16e6 / (1 << ((reg(RCC) >>> 11) & 7)), hse, source / (((pll >>> 4) & 7) + 1) * ((pll >>> 8) & 0x7F) / ((pll >>> 29) + 1), 32000, 32768][cfgr & 7] ?? 16e6;
			const h = (cfgr >>> 8) & 15;
			setClock((rate || 16e6) / (h < 8 ? 1 : [2, 4, 8, 16, 64, 128, 256, 512][h - 8]!));
			return;
		}
		const cfgr = reg(RCC + 4);
		const h = (cfgr >>> 4) & 15;
		if (tiny) {
			const rate = [spec.hsi, hse, (cfgr & 0x10000 ? hse : spec.hsi) * 2][cfgr & 3] ?? spec.hsi;
			setClock(rate / (h < 8 ? h + 1 : 1 << (h - 7)));
			return;
		}
		const inner = arm || !(reg(0x40023800) & 0x10) ? spec.hsi / 2 : spec.hsi;
		const times = (cfgr >>> 18) & 15;
		const pll = (cfgr & 0x10000 ? hse / (cfgr & 0x20000 ? 2 : 1) : inner) * (times === 15 ? (arm ? 16 : 18) : times + 2);
		const rate = [spec.hsi, hse, pll][cfgr & 3] ?? spec.hsi;
		setClock(rate / (h < 8 ? 1 : [2, 4, 8, 16, 64, 128, 256, 512][h - 8]!));
	};
	store.set(RCC, g0 ? 0x500 : 0x83);
	store.set(RCC + 4, tiny ? 0x20 : 0);
	if (g0)
		store.set(RCC + 0xC, 0x1000);
	blocks.set(RCC, {
		// 就绪标志跟着开关走：打开就算好了
		read: (o) => {
			const v = reg(RCC + o);
			if (o === 0)
				return g0 ? (v & ~0x2020400) | (v & 0x1010100) | (v & 0x100 ? 0x400 : 0) | (v & 0x10000 ? 0x20000 : 0) | (v & 0x1000000 ? 0x2000000 : 0) : (v & ~0x2020002) | (v & 1 ? 2 : 0) | (v & 0x10000 ? 0x20000 : 0) | (v & 0x1000000 ? 0x2000000 : 0);
			if (g0 && o === 8)
				return (v & ~0x38) | ((v & 7) << 3);
			if (!g0 && o === 4)
				return (v & ~0xC) | ((v & 3) << 2);
			// 低速时钟
			if (g0 ? o === 0x5C || o === 0x60 : o === 0x20 || o === 0x24)
				return (v & ~2) | (v & 1 ? 2 : 0);
			return undefined;
		},
		write: (o, v) => {
			store.set(RCC + o, v);
			clocks();
			return true;
		},
	});
	if (!g0 && !tiny && !arm) {
		blocks.set(0x40023800, { write: (o, v) => {
			store.set(0x40023800 + o, v);
			clocks();
			return true;
		} });
	}

	const DMA = 0x40020000;
	const MUX = 0x40020800;
	interface Channel { left: number; total: number; from: number; to: number; on: boolean }
	const channels = new Map<number, Channel>();
	let dmaFlags = 0;
	const dmaIrq = () => {
		for (const n of new Set(spec.dma))
			irq(n, spec.dma.some((k, i) => k === n && reg(DMA + 8 + 20 * i) & 0xE & (dmaFlags >>> (4 * i))));
	};
	const move = (n: number): boolean => {
		const c = channels.get(n);
		if (!c?.on || !c.left)
			return false;
		const ccr = reg(DMA + 8 + 20 * (n - 1));
		const psize = 1 << ((ccr >>> 8) & 3);
		const msize = 1 << ((ccr >>> 10) & 3);
		const toPeripheral = !!(ccr & 0x10);
		const [fromSize, toSize] = toPeripheral ? [msize, psize] : [psize, msize];
		const value = fromSize === 1 ? bus.read8(c.from) : fromSize === 2 ? bus.read16(c.from) : bus.read32(c.from);
		const target = c.to;
		if (ccr & (toPeripheral ? 0x80 : 0x40))
			c.from += fromSize;
		if (ccr & (toPeripheral ? 0x40 : 0x80))
			c.to += toSize;
		c.left--;
		const bit = 4 * (n - 1);
		if (c.left === c.total >> 1)
			dmaFlags |= 5 << bit;
		if (!c.left) {
			dmaFlags |= 3 << bit;
			if (ccr & 0x20)
				load(n, c);
		}
		if (toSize === 1)
			bus.write8(target, value & 0xFF);
		else if (toSize === 2)
			bus.write16(target, value & 0xFFFF);
		else
			bus.write32(target, value);
		dmaIrq();
		return true;
	};
	const load = (n: number, c: Channel) => {
		const at = DMA + 8 + 20 * (n - 1);
		const [peripheral, memory] = [reg(at + 8) >>> 0, reg(at + 12) >>> 0];
		c.total = c.left = reg(at + 4) & 0xFFFF;
		[c.from, c.to] = reg(at) & 0x10 ? [memory, peripheral] : [peripheral, memory];
	};
	const request = (line: number): boolean => {
		if (!g0)
			return move(line);
		for (const n of channels.keys()) {
			if ((reg(MUX + 4 * (n - 1)) & 0x3F) === line && move(n))
				return true;
		}
		return false;
	};
	const kicks: Array<() => void> = [];
	blocks.set(DMA, {
		read: (o) => {
			if (o === 0)
				return dmaFlags;
			if (o >= 8 && (o - 8) % 20 === 4)
				return channels.get((o - 12) / 20 + 1)?.left ?? reg(DMA + o);
			return undefined;
		},
		write: (o, v) => {
			if (o === 4) {
				for (let n = 0; n < 8; n++) {
					const flags = (v >>> (4 * n)) & 15;
					dmaFlags &= ~((flags & 1 ? 15 : flags) << (4 * n));
				}
				dmaIrq();
				return true;
			}
			store.set(DMA + o, v);
			if (o < 8)
				return true;
			const n = Math.floor((o - 8) / 20) + 1;
			let c = channels.get(n);
			if (!c) {
				c = { left: 0, total: 0, from: 0, to: 0, on: false };
				channels.set(n, c);
			}
			if ((o - 8) % 20 === 4)
				c.left = v & 0xFFFF;
			if ((o - 8) % 20 !== 0)
				return true;
			const on = !!(v & 1);
			if (on && !c.on)
				load(n, c);
			c.on = on;
			// 内存到内存：一口气搬完
			if (on && v & 0x4000) {
				for (let left = c.left; left > 0; left--)
					move(n);
			}
			dmaIrq();
			for (const kick of kicks)
				kick();
			return true;
		},
	});

	interface Tim { n: number; base: number; start: number; frozen: number; on: boolean; flags: number; event?: Timer }
	const tims: Tim[] = spec.timers.map(({ n, base }) => ({ n, base, start: 0, frozen: 0, on: false, flags: 0 }));
	const period = (tim: Tim) => ((reg(tim.base + 0x28) & 0xFFFF) + 1) * ((reg(tim.base + 0x2C) & 0xFFFF) + 1);
	const timIrq = (tim: Tim) => {
		const active = tim.flags & reg(tim.base + 0xC);
		const { irq: line, compare } = spec.timers.find(q => q.n === tim.n)!;
		irq(line, active & (compare ? 1 : 0x1F));
		if (compare)
			irq(compare, active & 0x1E);
	};
	const duty = (tim: Tim, ch: number, negative: boolean): number | undefined => {
		const ccer = reg(tim.base + 0x20) >>> (4 * (ch - 1));
		if (!tim.on || !(ccer & (negative ? 4 : 1)))
			return undefined;
		if ((tim.n === 1 || tim.n > 14) && !(reg(tim.base + 0x44) & 0x8000))
			return undefined;
		const ccmr = reg(tim.base + (ch <= 2 ? 0x18 : 0x1C)) >>> (ch & 1 ? 0 : 8);
		const mode = (ccmr >>> 4) & 7;
		const top = (reg(tim.base + 0x2C) & 0xFFFF) + 1;
		const on = Math.min(1, (reg(tim.base + 0x34 + 4 * (ch - 1)) & 0xFFFF) / top);
		let d = mode === 6 ? on : mode === 7 ? 1 - on : mode === 5 ? 1 : mode === 3 ? 0.5 : 0;
		if (ccer & (negative ? 8 : 2))
			d = 1 - d;
		return negative ? 1 - d : d;
	};
	const channelAt = (pin: number): { tim: Tim; ch: number; negative: boolean } | undefined => {
		const p = pins.get(pin);
		if (p?.mode !== 'af')
			return undefined;
		const name = `P${'ABCDEF'[pin >> 4]}${pin & 15}`;
		if (g0) {
			const found = ({
				'PA6/1': [3, 1],
				'PA7/1': [3, 2],
				'PB0/1': [3, 3],
				'PB1/1': [3, 4],
				'PB4/1': [3, 1],
				'PB5/1': [3, 2],
				'PC6/1': [3, 1],
				'PC7/1': [3, 2],
				'PA8/2': [1, 1],
				'PA9/2': [1, 2],
				'PA10/2': [1, 3],
				'PA11/2': [1, 4],
				'PB3/1': [1, 2],
				'PB6/1': [1, 3],
				'PA7/2': [1, 1, 1],
				'PB0/2': [1, 2, 1],
				'PB1/2': [1, 3, 1],
				'PA4/4': [14, 1],
				'PA7/4': [14, 1],
				'PB1/0': [14, 1],
				'PA6/5': [16, 1],
				'PB8/2': [16, 1],
				'PA7/5': [17, 1],
				'PB9/2': [17, 1],
			} as Record<string, number[]>)[`${name}/${p.af}`];
			const tim = tims.find(q => q.n === found?.[0]);
			return tim && { tim, ch: found![1]!, negative: !!found![2] };
		}
		const map = reg(0x40010004);
		for (const { n, shift, mask, pins: tables } of spec.remap ?? []) {
			const at = tables[(map >>> shift) & mask]!.indexOf(name);
			const tim = tims.find(q => q.n === n)!;
			if (at >= 0 && duty(tim, at > 3 ? at - 3 : at + 1, at > 3) !== undefined)
				return { tim, ch: at > 3 ? at - 3 : at + 1, negative: at > 3 };
		}
		return undefined;
	};
	const restart = (tim: Tim) => {
		cancel(tim.event);
		tim.event = undefined;
		if (tim.on)
			tim.event = after(tim.start + period(tim) - cycles, () => overflow(tim));
	};
	const pulse = (tim: Tim) => {
		for (const pin of strips) {
			const out = channelAt(pin);
			if (out?.tim !== tim)
				continue;
			const d = duty(tim, out.ch, out.negative) ?? 0;
			const at = nsAt(tim.start);
			edge(pin, d > 0, at);
			if (d > 0 && d < 1)
				edge(pin, false, at + d * period(tim) * 1e9 / hz);
		}
	};
	const overflow = (tim: Tim) => {
		tim.start += period(tim);
		if (tim.start + period(tim) <= cycles)
			tim.start = cycles;
		const dier = reg(tim.base + 0xC);
		tim.flags |= 0x1F;
		pulse(tim);
		if (reg(tim.base) & 8) {
			tim.on = false;
			store.set(tim.base, reg(tim.base) & ~1);
		}
		spec.timers.find(q => q.n === tim.n)!.dma.forEach((line, i) => {
			if (dier & (0x100 << i))
				request(line);
		});
		timIrq(tim);
		restart(tim);
	};
	const counter = (tim: Tim) => (tim.on ? Math.floor((cycles - tim.start) / ((reg(tim.base + 0x28) & 0xFFFF) + 1)) & 0xFFFF : tim.frozen);
	for (const tim of tims) {
		store.set(tim.base + 0x2C, 0xFFFF);
		blocks.set(tim.base, {
			read: (o) => {
				if (o === 0x24)
					glance();
				return o === 0x10 ? tim.flags : o === 0x24 ? counter(tim) : undefined;
			},
			write: (o, v) => {
				if (o === 0x10) {
					tim.flags &= v;
					timIrq(tim);
					return true;
				}
				const count = counter(tim);
				const scale = () => (reg(tim.base + 0x28) & 0xFFFF) + 1;
				if (o === 0x24) {
					tim.frozen = v & 0xFFFF;
					tim.start = cycles - tim.frozen * scale();
					restart(tim);
					return true;
				}
				if (o === 0x14) {
					if (v & 1) {
						tim.frozen = 0;
						tim.start = cycles;
						if (!(reg(tim.base) & 4))
							tim.flags |= 1;
						restart(tim);
						timIrq(tim);
					}
					return true;
				}
				store.set(tim.base + o, v);
				if (o === 0) {
					const on = !!(v & 1);
					if (on !== tim.on) {
						tim.frozen = count;
						tim.on = on;
						tim.start = cycles - count * scale();
						if (on)
							pulse(tim);
						restart(tim);
					}
				}
				else if (o === 0x28 || o === 0x2C) {
					tim.start = cycles - Math.min(count, reg(tim.base + 0x2C) & 0xFFFF) * scale();
					restart(tim);
				}
				else if (o === 0xC) {
					timIrq(tim);
				}
				return true;
			},
		});
	}

	for (const port of spec.spis) {
		const { base } = port;
		const spi = { out: [] as number[], in: [] as number[], busy: false };
		dataRegs.add(base + 0xC);
		const room = g0 ? 2 : 1;
		const mosi = () => [...strips].find((pin) => {
			const p = pins.get(pin);
			return p?.mode === 'af' && port.mosi.includes(pin) && (!g0 || p.af === 0);
		});
		const status = () => (spi.in.length ? 1 : 0) | (spi.out.length < room ? 2 : 0) | (spi.busy ? 0x80 : 0) | (g0 ? (Math.min(3, spi.in.length) << 9) | (Math.min(3, spi.out.length) << 11) : 0);
		const update = () => {
			const cr2 = reg(base + 4);
			const sr = status();
			irq(port.irq, ((cr2 & 0x80) && (sr & 2)) || ((cr2 & 0x40) && (sr & 1)));
		};
		const shift = () => {
			if (spi.busy || !spi.out.length || !(reg(base) & 0x40))
				return;
			const value = spi.out.shift()!;
			const cr1 = reg(base);
			const width = g0 ? ((reg(base + 4) >>> 8) & 15) + 1 : cr1 & 0x800 ? 16 : 8;
			const bit = 2 << ((cr1 >>> 3) & 7);
			const pin = mosi();
			if (pin !== undefined) {
				for (let i = 0; i < width; i++)
					edge(pin, !!((value >>> (cr1 & 0x80 ? i : width - 1 - i)) & 1), nsAt(cycles + i * bit));
			}
			if (width > 8)
				gear?.spi((value >>> 8) & 255, port.mosi);
			gear?.spi(value & 255, port.mosi);
			spi.busy = true;
			after(width * bit, () => {
				spi.busy = false;
				if (spi.in.length < 4)
					spi.in.push(width > 8 ? 0xFFFF : 0xFF);
				kick();
				update();
			});
		};
		const kick = () => {
			const cr2 = reg(base + 4);
			if (!(reg(base) & 0x40))
				return;
			if (cr2 & 1) {
				while (spi.in.length && request(port.rx)) { /* DMA 一次取一个，取到空为止 */ }
			}
			shift();
			if (cr2 & 2) {
				for (let guard = 0; guard < 4 && spi.out.length < room && request(port.tx); guard++)
					shift();
			}
		};
		kicks.push(kick);
		store.set(base + 4, g0 ? 0x700 : 0);
		blocks.set(base, {
			read: (o) => {
				if (o === 8)
					return status();
				if (o === 0xC) {
					const v = spi.in.shift() ?? 0;
					update();
					return v;
				}
				return undefined;
			},
			write: (o, v, size) => {
				if (o === 0xC) {
					const width = g0 ? ((reg(base + 4) >>> 8) & 15) + 1 : 16;
					if (width <= 8 && size > 1)
						spi.out.push(v & 0xFF, (v >>> 8) & 0xFF);
					else
						spi.out.push(v & 0xFFFF);
					shift();
				}
				else {
					store.set(base + o, v);
					kick();
				}
				update();
				return true;
			},
		});
	}

	const decoder = new TextDecoder();
	let sent: number[] = [];
	interface Uart { base: number; hold: boolean; busy: boolean; done: boolean; rx: number[]; got: boolean; last: number }
	const uarts: Uart[] = spec.uarts.map(({ base }) => ({ base, hold: false, busy: false, done: true, rx: [], got: false, last: 0 }));
	for (const [index, uart] of uarts.entries()) {
		const { base } = uart;
		const port = spec.uarts[index]!;
		const [CR1, CR3, BRR, TX, RX] = g0 ? [0, 8, 0xC, 0x28, 0x24] : [0xC, 0x14, 8, 4, 4];
		dataRegs.add(base + TX!);
		const cr1 = () => reg(base + CR1!);
		const on = () => !!(cr1() & (g0 ? 1 : 0x2000));
		const byteTime = () => 10 * Math.max(8, reg(base + BRR!) & 0xFFFF);
		const status = () => (uart.got ? 0x20 : 0) | (uart.done && !uart.hold ? 0x40 : 0) | (uart.hold ? 0 : 0x80) | (g0 ? ((cr1() & 8) << 18) | ((cr1() & 4) << 20) : 0);
		const update = () => irq(port.irq, status() & cr1() & 0xE0);
		const kick = () => {
			if (on() && reg(base + CR3!) & 0x80 && !uart.hold)
				request(port.tx);
		};
		const send = (v: number) => {
			if (uart.busy) {
				uart.hold = true;
				uart.last = v;
				return;
			}
			sent.push(v & 0xFF);
			uart.busy = true;
			uart.done = false;
			after(byteTime(), () => {
				uart.busy = false;
				uart.done = true;
				if (uart.hold) {
					uart.hold = false;
					send(uart.last);
				}
				kick();
				update();
			});
			kick();
		};
		const receive = () => {
			if (uart.got || !uart.rx.length || !on() || !(cr1() & 4))
				return;
			uart.got = true;
			if (reg(base + CR3!) & 0x40)
				request(port.rx);
			update();
		};
		kicks.push(kick, receive);
		blocks.set(base, {
			read: (o) => {
				if (o === (g0 ? 0x1C : 0))
					return status();
				if (o === RX) {
					const v = uart.got ? uart.rx.shift()! : uart.rx[0] ?? 0;
					if (uart.got) {
						uart.got = false;
						after(byteTime(), receive);
						update();
					}
					return v;
				}
				return undefined;
			},
			write: (o, v) => {
				if (o === TX) {
					if (on())
						send(v);
				}
				else if (g0 || o !== 0) {
					store.set(base + o, v);
					kick();
					receive();
				}
				update();
				return true;
			},
		});
	}

	const devices = createDevices(config.i2c ?? [], nowMs, emit, config.clockStart);
	const wired = new Map((config.i2c ?? []).map(d => [d.address, d]));
	const BYTE = 22;
	const reachFrom = (port: (typeof spec.i2cs)[number]) => (address: number): I2cDevice | undefined => {
		const d = wired.get(address);
		if (!d)
			return undefined;
		const ready = (pin: number | undefined, allowed: number[]) => pin === undefined || (allowed.includes(pin) && pins.get(pin)?.mode === 'af' && (!g0 || pins.get(pin)!.af === 6));
		return ready(d.sda, port.sda) && ready(d.scl, port.scl) ? devices.get(address) : undefined;
	};
	const newI2c = (port: (typeof spec.i2cs)[number]) => {
		const I2C = port.base;
		const reach = reachFrom(port);
		let current: I2cDevice | undefined;
		let flags = 1;
		let left = 0;
		let reading = false;
		let incoming = 0;
		let ahead: number | undefined;
		const [TXIS, RXNE, NACKF, STOPF, TC, TCR, BUSY] = [2, 4, 0x10, 0x20, 0x40, 0x80, 0x8000];
		const update = () => {
			const cr1 = reg(I2C);
			if (flags & TXIS && cr1 & 0x4000)
				request(port.tx);
			if (flags & RXNE && cr1 & 0x8000)
				request(port.rx);
			irq(port.irq, (flags & cr1 & 6) || (flags & NACKF && cr1 & 0x10) || (flags & STOPF && cr1 & 0x20) || (flags & (TC | TCR) && cr1 & 0x40));
		};
		const stop = () => {
			current?.stop();
			current = undefined;
			flags = (flags | STOPF) & ~(BUSY | TC | TCR | TXIS);
		};
		const next = () => {
			if (left > 0) {
				if (reading) {
					incoming = current?.read() ?? 0xFF;
					flags |= RXNE;
				}
				else if (ahead !== undefined) {
					current?.write(ahead);
					ahead = undefined;
					left--;
					after(us(BYTE), next);
				}
				else {
					flags |= TXIS;
				}
			}
			else if (reg(I2C + 4) & 0x1000000) {
				flags |= TCR;
			}
			else if (reg(I2C + 4) & 0x2000000) {
				stop();
			}
			else {
				flags |= TC;
			}
			update();
		};
		dataRegs.add(I2C + 0x28);
		kicks.push(update);
		blocks.set(I2C, {
			read: (o) => {
				if (o === 0x18)
					return flags;
				if (o === 0x24) {
					if (flags & RXNE) {
						flags &= ~RXNE;
						left--;
						after(us(BYTE), next);
					}
					return incoming;
				}
				return undefined;
			},
			write: (o, v) => {
				if (o === 0x1C) {
					flags &= ~(v & 0x3F38);
				}
				else if (o === 0x28) {
					if (flags & TXIS) {
						flags &= ~TXIS;
						current?.write(v & 0xFF);
						left--;
						after(us(BYTE), next);
					}
					else {
						ahead = v & 0xFF;
					}
				}
				else if (o === 4) {
					store.set(I2C + 4, v & ~0x6000);
					if (v & 0x2000) {
						left = (v >>> 16) & 0xFF;
						reading = !!(v & 0x400);
						flags = (flags | BUSY) & ~(TC | TCR | STOPF | NACKF);
						const device = reach((v >>> 1) & 0x7F);
						after(us(BYTE), () => {
							if (device) {
								current = device;
								device.start(reading);
								next();
							}
							else {
								flags |= NACKF;
								stop();
								update();
							}
						});
					}
					else if (v & 0x4000) {
						stop();
					}
					else if (flags & TCR && (v >>> 16) & 0xFF) {
						flags &= ~TCR;
						left = (v >>> 16) & 0xFF;
						next();
					}
				}
				else if (o === 0x18) {
					if (v & 1)
						ahead = undefined;
				}
				else {
					store.set(I2C + o, v);
					if (o === 0 && !(v & 1))
						flags = 1;
				}
				update();
				return true;
			},
		});
	};
	const oldI2c = (port: (typeof spec.i2cs)[number]) => {
		const I2C = port.base;
		const reach = reachFrom(port);
		let current: I2cDevice | undefined;
		let sr1 = 0;
		let sr2 = 0;
		let reading = false;
		let incoming = 0;
		/** 收好了、还没挪进数据寄存器的字节 */
		let waiting: number | undefined;
		/** 正在线上收 */
		let receiving = false;
		let more = false;
		let first = false;
		const [SB, ADDR, BTF, RXNE, TXE, AF] = [1, 2, 4, 0x40, 0x80, 0x400];
		const update = () => {
			const cr2 = reg(I2C + 4);
			if (cr2 & 0x800 && sr1 & TXE && !reading)
				request(port.tx);
			if (cr2 & 0x800 && sr1 & RXNE)
				request(port.rx);
			irq(port.irq, cr2 & 0x200 && (sr1 & (SB | ADDR | BTF) || (cr2 & 0x400 && sr1 & (RXNE | TXE))));
			irq(port.error, cr2 & 0x100 && sr1 & AF);
		};
		const fetch = () => {
			if (receiving || waiting !== undefined || !current || !reading)
				return;
			receiving = true;
			after(us(BYTE), () => {
				receiving = false;
				if (!current)
					return;
				const byte = current.read();
				more = !!(reg(I2C) & 0x400) || (first && !!(reg(I2C) & 0x800));
				first = false;
				if (sr1 & RXNE) {
					waiting = byte;
					sr1 |= BTF;
				}
				else {
					incoming = byte;
					sr1 |= RXNE;
					if (more)
						fetch();
				}
				update();
			});
		};
		const halt = () => {
			current?.stop();
			current = undefined;
		};
		dataRegs.add(I2C + 0x10);
		kicks.push(update);
		blocks.set(I2C, {
			read: (o) => {
				if (o === 0x14)
					return sr1;
				if (o === 0x18) {
					const v = sr2;
					if (sr1 & ADDR) {
						stir();
						sr1 &= ~ADDR;
						if (reading)
							fetch();
						update();
					}
					return v;
				}
				if (o === 0x10) {
					const v = incoming;
					if (sr1 & RXNE) {
						sr1 &= ~(RXNE | BTF);
						if (waiting !== undefined) {
							incoming = waiting;
							waiting = undefined;
							sr1 |= RXNE;
						}
						if (more)
							fetch();
						update();
					}
					return v;
				}
				return undefined;
			},
			write: (o, v) => {
				if (o === 0x14) {
					sr1 &= v | 0xFF;
				}
				else if (o === 0x10) {
					if (sr1 & SB) {
						sr1 &= ~SB;
						reading = !!(v & 1);
						const device = reach((v >>> 1) & 0x7F);
						after(us(BYTE), () => {
							current = device;
							device?.start(reading);
							first = true;
							more = false;
							waiting = undefined;
							sr1 |= device ? ADDR | (reading ? 0 : TXE) : AF;
							sr2 = device && !reading ? sr2 | 4 : sr2 & ~4;
							update();
						});
					}
					else if (current && !reading) {
						current.write(v & 0xFF);
						sr1 &= ~(TXE | BTF);
						after(us(BYTE), () => {
							if (sr2 & 1)
								sr1 |= TXE | BTF;
							update();
						});
					}
				}
				else {
					store.set(I2C + o, o === 0 ? v & ~0x300 : v);
					if (o === 0 && v & 0x200) {
						if (reading && current) {
							more = false;
							const device = current;
							after(us(2 * BYTE), () => {
								if (current === device && !(sr2 & 1))
									halt();
							});
						}
						else {
							halt();
						}
						sr1 &= ~(TXE | ADDR | (reading ? 0 : BTF));
						sr2 = 0;
					}
					else if (o === 0 && v & 0x100) {
						halt();
						after(us(3), () => {
							sr1 = (sr1 & ~(TXE | BTF)) | SB;
							sr2 |= 3;
							update();
						});
					}
				}
				update();
				return true;
			},
		});
	};
	spec.i2cs.forEach(g0 ? newI2c : oldI2c);

	const ADC = 0x40012400;
	const analog = new Map<number, number>();
	const analogPins = spec.adc.pins;
	const adc = { flags: 0, value: 0, run: 0 };
	const adcIrq = () => irq(spec.adc.irq, g0 ? adc.flags & reg(ADC + 4) & 0x1F : adc.flags & 2 && reg(ADC + 4) & 0x20);
	const convert = () => {
		const cfg = reg(ADC + 0xC);
		const list: number[] = [];
		if (g0) {
			const chsel = reg(ADC + 0x28);
			for (let i = 0; i < (cfg & 0x200000 ? 8 : 19); i++) {
				const c = cfg & 0x200000 ? (chsel >>> (4 * i)) & 15 : i;
				if (cfg & 0x200000 && c === 15)
					break;
				if (cfg & 0x200000 || (chsel >>> i) & 1)
					list.push(c);
			}
		}
		else {
			for (let i = 0; i <= ((reg(ADC + 0x2C) >>> 20) & 15); i++)
				list.push((reg(ADC + (i < 6 ? 0x34 : i < 12 ? 0x30 : 0x2C)) >>> (5 * (i % 6))) & 31);
		}
		const run = ++adc.run;
		const step = (i: number) => {
			if (run !== adc.run || !list.length)
				return;
			const raw = analog.get(analogPins[list[i]!] ?? -1) ?? 0;
			adc.value = g0 ? (raw >>> 4) >>> (2 * ((cfg >>> 3) & 3)) : raw >>> (16 - spec.adc.bits);
			adc.flags |= g0 ? 6 : 2;
			const last = i + 1 === list.length;
			if (g0 && last)
				adc.flags |= 8;
			if (g0 ? cfg & 1 : reg(ADC + 8) & 0x100)
				request(g0 ? 5 : 1);
			adcIrq();
			if (!last)
				after(us(2), () => step(i + 1));
			else if (g0 ? cfg & 0x2000 : reg(ADC + 8) & 2)
				after(us(2), () => step(0));
			else if (g0)
				store.set(ADC + 8, reg(ADC + 8) & ~4);
		};
		after(us(2), () => step(0));
	};
	blocks.set(ADC, {
		read: (o) => {
			if (o === 0)
				return adc.flags;
			if (o === (g0 ? 0x40 : 0x4C)) {
				adc.flags &= g0 ? ~4 : ~2;
				adcIrq();
				return adc.value;
			}
			return undefined;
		},
		write: (o, v) => {
			if (o === 0) {
				adc.flags &= g0 ? ~v : v;
			}
			else if (o === 8 && g0) {
				let next = v & ~0x80000012;
				if (v & 1)
					adc.flags |= 1;
				if (v & 2)
					next &= ~1;
				if (v & 0x10) {
					next &= ~4;
					adc.run++;
				}
				store.set(ADC + 8, next);
				if (v & 4)
					convert();
			}
			else if (o === 8) {
				store.set(ADC + 8, v & ~0x40000C);
				if (v & 1 && v & 0x400000)
					convert();
			}
			else {
				store.set(ADC + o, v);
				if (g0 && (o === 0x28 || o === 0xC))
					adc.flags |= 0x2000;
			}
			adcIrq();
			return true;
		},
	});

	let halted = false;
	const text = (s: string) => emit({ type: 'uart', id: 0, text: s });
	let step: () => number;
	let asleep: () => boolean;
	/** 判断空转要看的：寄存器和标志位 */
	let regs: Int32Array | Uint32Array;
	let marks: () => number = () => 0;
	if (arm) {
		const tick = { start: 0, reload: 0xFFFFFF, control: 0, wrapped: false, event: undefined as Timer | undefined };
		const scale = () => (tick.control & 4 ? 1 : 8);
		const begin = () => {
			cancel(tick.event);
			tick.event = undefined;
			if (tick.control & 1 && tick.reload)
				tick.event = after(tick.start + (tick.reload + 1) * scale() - cycles, wrap);
		};
		const wrap = () => {
			tick.start = Math.max(tick.start + (tick.reload + 1) * scale(), cycles - (tick.reload + 1) * scale());
			tick.wrapped = true;
			if (tick.control & 2)
				ring();
			begin();
		};
		const readTick = (o: number): number | undefined => {
			if (o === 0x10) {
				const v = tick.control | (tick.wrapped ? 0x10000 : 0);
				tick.wrapped = false;
				return v;
			}
			if (o === 0x14)
				return tick.reload;
			if (o === 0x18)
				glance();
			if (o === 0x18)
				return tick.control & 1 ? Math.max(0, tick.reload - Math.floor((cycles - tick.start) / scale())) : 0;
			return undefined;
		};
		const writeTick = (o: number, v: number): boolean => {
			if (o === 0x10) {
				if (v & 1 && !(tick.control & 1))
					tick.start = cycles;
				tick.control = v & 7;
			}
			else if (o === 0x14) {
				tick.reload = v & 0xFFFFFF;
			}
			else if (o === 0x18) {
				tick.start = cycles;
				tick.wrapped = false;
			}
			else {
				return false;
			}
			begin();
			return true;
		};
		const restarted = () => {
			halted = true;
			text('\n[程序请求了复位 / the program asked for a reset]\n');
		};
		let ring: () => void;
		if (spec.core === 'm3') {
			const cpu = kit.createCortexM3!(bus, (reason) => {
				halted = true;
				text(reason.startsWith('BKPT') ? '\n[程序停在断点指令上 / stopped at a breakpoint instruction]\n' : `\n[程序执行到不认识的指令，停了：${reason} / stopped at an unknown instruction]\n`);
			}, restarted);
			ring = cpu.tick;
			core = cpu;
			for (const page of [0, 0x400, 0x800, 0xC00]) {
				blocks.set(0xE000E000 + page, {
					read: o => readTick(page + o) ?? cpu.read(page + o),
					write: (o, v) => writeTick(page + o, v) || cpu.write(page + o, v),
				});
			}
			let zero = 0;
			blocks.set(0xE0001000, {
				read: (o) => {
					if (o === 4)
						glance();
					return o === 4 ? (cycles - zero) >>> 0 : undefined;
				},
				write: (o, v) => {
					if (o === 4)
						zero = cycles - v;
					return o === 4;
				},
			});
			store.set(0xE0042000, 0x20036410);
			cpu.reset(0x08000000);
			step = cpu.step;
			asleep = () => cpu.waiting;
			where = () => cpu.regs[15]!;
			regs = cpu.regs;
			marks = cpu.marks;
		}
		else {
			ring = () => {
				core.pendingSystick = true;
				core.interruptsUpdated = true;
				core.waiting = false;
			};
			const host = {
				logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
				onBreak: () => {
					halted = true;
					text('\n[程序停在断点指令上 / stopped at a breakpoint instruction]\n');
				},
				readUint32: (a: number) => bus.read32(a) >>> 0,
				readUint16: bus.read16,
				readUint8: bus.read8,
				writeUint32: bus.write32,
				writeUint16: bus.write16,
				writeUint8: bus.write8,
			};
			const Core = new lib.Simulator().rp2040.core.constructor;
			core = new Core(host);
			core.VTOR = 0x08000000;
			core.interruptPriorities = [0xFFFFFFFF, 0, 0, 0];
			core.reset();
			blocks.set(0xE000E000, {
				read: (o) => {
					if (o === 0x100 || o === 0x180)
						return core.enabledInterrupts;
					if (o === 0x200 || o === 0x280)
						return core.pendingInterrupts;
					return readTick(o);
				},
				write: (o, v) => {
					if (writeTick(o, v))
						return true;
					if (o === 0x100) {
						core.enabledInterrupts |= v;
					}
					else if (o === 0x180) {
						core.enabledInterrupts &= ~v;
					}
					else if (o === 0x200) {
						core.pendingInterrupts |= v;
					}
					else if (o === 0x280) {
						core.pendingInterrupts &= ~v;
						for (const n of lines)
							core.pendingInterrupts |= 1 << n;
					}
					else {
						store.set(0xE000E000 + o, v);
					}
					core.interruptsUpdated = true;
					return true;
				},
			});
			// 优先级寄存器和系统控制块在后两页
			const priority = (o: number, v: number) => {
				for (let i = 0; i < 4; i++) {
					const bit = 1 << (o + i);
					for (let level = 0; level < 4; level++)
						core.interruptPriorities[level] &= ~bit;
					core.interruptPriorities[(v >>> (8 * i + 6)) & 3] |= bit;
				}
				core.interruptsUpdated = true;
			};
			blocks.set(0xE000E400, {
				write: (o, v) => {
					store.set(0xE000E400 + o, v);
					if (o < 32)
						priority(o, v);
					return true;
				},
			});
			store.set(0xE000ED00, 0x410CC601);
			blocks.set(0xE000EC00, {
				read: o => (o === 0x108 ? core.VTOR : o === 0x104 ? core.IPSR : undefined),
				write: (o, v) => {
					store.set(0xE000EC00 + o, v);
					if (o === 0x108) {
						core.VTOR = v;
					}
					else if (o === 0x104) {
						if (v & 0x10000000)
							core.pendingPendSV = true;
						core.interruptsUpdated = true;
					}
					else if (o === 0x10C && v & 4) {
						restarted();
					}
					else if (o === 0x11C) {
						core.SHPR2 = v;
					}
					else if (o === 0x120) {
						core.SHPR3 = v;
					}
					return true;
				},
			});
			step = () => {
				if (core.interruptsUpdated) {
					for (const n of lines)
						core.pendingInterrupts |= 1 << n;
				}
				return core.executeInstruction();
			};
			asleep = () => core.waiting;
			where = () => core.registers[15];
			regs = core.registers;
			marks = () => (core.N ? 1 : 0) | (core.Z ? 2 : 0) | (core.C ? 4 : 0) | (core.V ? 8 : 0);
		}
	}
	else {
		const cpu = kit.createRv32!(bus, (reason) => {
			halted = true;
			text(`\n[程序执行到不认识的指令，停了：${reason} / stopped at an unknown instruction]\n`);
		}, !tiny);
		const tick = { start: 0, base: 0, event: undefined as Timer | undefined, flag: 0 };
		const STK = 0xE000F000;
		const scale = () => (reg(STK) & 4 ? 1 : 8);
		const down = () => !tiny && !!(reg(STK) & 0x10);
		const elapsed = () => Math.floor((cycles - tick.start) / scale());
		const count = () => {
			if (!(reg(STK) & 1))
				return tick.base;
			const n = down() ? tick.base - elapsed() : tick.base + elapsed();
			return tiny ? n >>> 0 : n < 0 ? n + 2 ** 64 : n;
		};
		const target = () => (reg(STK + 0x10) >>> 0) + (tiny ? 0 : (reg(STK + 0x14) >>> 0) * 2 ** 32);
		const update = () => irq(12, tick.flag && reg(STK) & 2);
		const arm = () => {
			cancel(tick.event);
			tick.event = undefined;
			if (!(reg(STK) & 1) || (tiny && !(reg(STK) & 0xA)))
				return;
			const left = down() ? count() : tiny ? ((target() - count()) >>> 0) || 2 ** 32 : target() - count();
			if (left < 0)
				return;
			tick.event = after(tick.start + (elapsed() + left) * scale() - cycles, () => {
				tick.flag = 1;
				if (reg(STK) & 8) {
					tick.base = down() ? target() : 0;
					tick.start = cycles;
					arm();
				}
				else if (tiny) {
					arm();
				}
				update();
			});
		};
		blocks.set(STK, {
			read: o => (o === 4 ? tick.flag : o === 8 ? (glance(), count() % 2 ** 32) : o === 0xC && !tiny ? Math.floor(count() / 2 ** 32) : undefined),
			write: (o, v) => {
				if (o === 4) {
					tick.flag = v & 1;
				}
				else {
					const now = count();
					const high = Math.floor(now / 2 ** 32) * 2 ** 32;
					store.set(STK + o, o === 0 && !tiny ? v & ~0x20 : v);
					tick.base = o === 8 ? high + v : o === 0xC && !tiny ? v * 2 ** 32 + now % 2 ** 32 : o === 0 && v & 0x20 && !tiny ? (down() ? target() : 0) : now;
					tick.start = cycles;
					irq(14, reg(STK) & 0x80000000);
					arm();
				}
				update();
				return true;
			},
		});
		const each = (o: number, base: number, v: number, run: (n: number) => void) => {
			for (let i = 0; i < 32; i++) {
				if ((v >>> i) & 1)
					run((o - base) * 8 + i);
			}
			irqDirty = true;
		};
		const mask = (set: Set<number>, o: number) => [...set].reduce((v, n) => (n >> 5 === o >> 2 ? v | (1 << (n & 31)) : v), 0);
		blocks.set(0xE000E000, {
			read: o => (o < 0x10 ? mask(enabled, o) : o >= 0x20 && o < 0x30 ? mask(new Set([...lines, ...soft]), o - 0x20) : undefined),
			write: (o, v) => {
				if (o >= 0x100 && o < 0x110)
					each(o, 0x100, v, n => enabled.add(n));
				else if (o >= 0x180 && o < 0x190)
					each(o, 0x180, v, n => enabled.delete(n));
				else if (o >= 0x200 && o < 0x210)
					each(o, 0x200, v, n => soft.add(n));
				else if (o >= 0x280 && o < 0x290)
					each(o, 0x280, v, n => soft.delete(n));
				else if (o === 0x48 && v >>> 16 === 0xBEEF && v & 0x80)
					halted = true;
				else
					store.set(0xE000E000 + o, v);
				return true;
			},
		});
		const DATA = tiny ? 0xF4 : 0x380;
		blocks.set(0xE0000000, {
			write: (o, v) => {
				store.set(0xE0000000 + o, v);
				if (o === DATA && v & 0x80) {
					const n = Math.min(7, (v & 0xF) - 4);
					const words = [v, reg(0xE0000004 + DATA)];
					for (let i = 0; i < n; i++)
						sent.push((words[(i + 1) >> 2]! >>> (8 * ((i + 1) & 3))) & 0xFF);
					store.set(0xE0000000 + DATA, 0);
				}
				return true;
			},
		});
		step = () => {
			if (irqDirty) {
				if (cpu.canInterrupt() || cpu.waiting) {
					let first = -1;
					for (const n of [...lines, ...soft]) {
						if (enabled.has(n) && (first < 0 || n < first))
							first = n;
					}
					if (first < 0) {
						irqDirty = false;
					}
					else {
						cpu.waiting = false;
						if (cpu.canInterrupt()) {
							soft.delete(first);
							cpu.interrupt(first);
							return 6;
						}
					}
				}
			}
			return cpu.waiting ? 0 : cpu.step();
		};
		asleep = () => cpu.waiting;
		where = () => cpu.pc;
		regs = cpu.regs;
	}
	const seen = { pc: -1, touched: -1, marks: 0, others: 0, regs: new Int32Array(regs.length) };
	const spinning = (pc: number): boolean => {
		if (seen.pc !== pc && seen.touched === touched && ++seen.others < 64)
			return false;
		if (seen.pc !== pc || seen.touched !== touched) {
			seen.others = 0;
			seen.pc = pc;
			seen.touched = touched;
			seen.marks = -1;
			return false;
		}
		const now = marks();
		let same = seen.marks === now;
		for (let i = 0; i < regs.length; i++) {
			if (seen.regs[i] !== (regs[i]! | 0)) {
				same = false;
				seen.regs[i] = regs[i]!;
			}
		}
		seen.marks = now;
		seen.others = 0;
		return same;
	};

	const flush = () => {
		const now = nsAt(cycles);
		const span = now - sliceStart;
		for (const [pin, p] of pins) {
			if (p.mode !== 'af' || strips.has(pin))
				continue;
			const out = channelAt(pin);
			const d = out && duty(out.tim, out.ch, out.negative);
			if (d === undefined)
				continue;
			let level = levels.get(pin);
			if (!level) {
				level = { value: 0, since: now, high: 0, toggles: 0, sent: -1, sentDuty: -1 };
				levels.set(pin, level);
			}
			const rounded = Math.round(d * 1000) / 1000;
			const freq = Math.round(hz / period(out!.tim));
			if (servos.has(pin)) {
				const wide = Math.round(d * period(out!.tim) / hz * 1e6);
				if (wide !== level.sentDuty || freq !== level.sent)
					emit({ type: 'servo', pin, us: wide, hz: freq });
				level.sentDuty = wide;
				level.sent = freq;
				continue;
			}
			if (rounded !== level.sentDuty || freq !== level.sent) {
				emit({ type: 'pwm', pin, freq, duty: rounded });
				level.sentDuty = rounded;
				// 借 sent 记上次发的频率
				level.sent = freq;
			}
		}
		for (const [pin, level] of levels) {
			if (pins.get(pin)?.mode === 'af')
				continue;
			if (level.value)
				level.high += now - level.since;
			level.since = now;
			if (level.toggles >= 4 && span > 0) {
				const d = Math.round(level.high / span * 100) / 100;
				if (d !== level.sentDuty) {
					emit({ type: 'pwm', pin, freq: level.toggles / 2 / (span / 1e9), duty: d });
					level.sentDuty = d;
					level.sent = -1;
				}
			}
			else if (level.value !== level.sent) {
				emit({ type: 'pin', pin, value: level.value });
				level.sent = level.value;
				level.sentDuty = -1;
			}
			level.high = 0;
			level.toggles = 0;
		}
		for (const [pin, d] of decoders) {
			if (!d.high && d.highs.length && now - d.fall > GAP)
				latch(pin, d);
		}
		for (const device of devices.values())
			device.flush();
		gear?.flush();
		if (sent.length) {
			const out = decoder.decode(new Uint8Array(sent), { stream: true });
			sent = [];
			if (out)
				text(out);
		}
		sliceStart = now;
	};
	let sliceStart = 0;
	let count = 0;
	started = true;
	return {
		run: (ms, budget) => {
			const begin = nsAt(cycles);
			const target = begin + ms * 1e6;
			const deadline = performance.now() + budget;
			while (nsAt(cycles) < target) {
				const rate = hz;
				const end = cycles + Math.max(1, Math.ceil((target - nsAt(cycles)) * hz / 1e9));
				for (let i = 0; i < 20000 && cycles < end && hz === rate; i++) {
					if (halted || asleep()) {
						cycles = Math.max(cycles, Math.min(end, halted ? end : nextAt));
						if (nextAt <= cycles)
							fire();
						if (!halted && irqDirty && !arm)
							step();
						i += 20;
						continue;
					}
					const from = where();
					const spent = step();
					cycles += spent + skipped;
					skipped = 0;
					count++;
					const to = where();
					if (to <= from && spinning(to))
						cycles = Math.max(cycles, Math.min(end, nextAt));
					if (nextAt <= cycles)
						fire();
				}
				if (performance.now() > deadline)
					break;
			}
			flush();
			return (nsAt(cycles) - begin) / 1e6;
		},
		now: nowMs,
		press: (pin, down) => {
			stir();
			const before = input(pin);
			if (down)
				pressed.add(pin);
			else
				pressed.delete(pin);
			if (input(pin) !== before)
				pinEdge(pin, !before);
		},
		setAdc: (pin, value) => void analog.set(pin, Math.max(0, Math.min(65535, Math.round(value)))),
		setSensor: (key, values) => {
			stir();
			devices.get(key)?.set(values);
			gear?.set(key, values);
		},
		send: (line) => {
			stir();
			const uart = uarts.find(u => reg(u.base + (g0 ? 0 : 0xC)) & 4) ?? uarts[0]!;
			uart.rx.push(...new TextEncoder().encode(line));
			for (const kick of kicks)
				kick();
		},
		instructions: () => count,
	};
}
