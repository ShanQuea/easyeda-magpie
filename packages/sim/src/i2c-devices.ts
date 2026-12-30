type SimEvent = import('./engine').SimEvent;

export interface I2cDevice {
	start: (read: boolean) => void;
	write: (byte: number) => void;
	read: () => number;
	stop: () => void;
	/** 一段跑完：屏幕内容变了才发出去 */
	flush: () => void;
	set: (values: Record<string, number>) => void;
}

export interface ClockStart { at: number; lost?: boolean }

export function createI2cDevices(list: Array<{ address: number; model: string }>, nowMs: () => number, emit: (event: SimEvent) => void, clock?: ClockStart): Map<number, I2cDevice> {
	const clockChip = (address: number, model: string): I2cDevice => {
		const pcf = model === 'pcf8563';
		const base = pcf ? 2 : 0;
		const [DAY, WEEK] = pcf ? [3, 4] : [4, 3];
		const size = pcf ? 16 : model === 'ds1307' ? 64 : 19;
		const regs = new Uint8Array(size);
		let offset = (clock?.lost ? Date.UTC(2000, 0, 1) : clock?.at ?? Date.now() - new Date().getTimezoneOffset() * 60000) - nowMs();
		let lost = !!clock?.lost;
		let weekShift = 0;
		let half = false;
		let at = 0;
		let first = true;
		let pending: number[] | undefined;
		/** 读的时候先锁住，免得读到一半进位 */
		let latched: number[] = [];
		if (model === 'ds3231') {
			regs[0x0E] = 0x1C;
			regs[0x11] = 25;
		}
		const bcd = (n: number) => (Math.floor(n / 10) << 4) | (n % 10);
		const num = (b: number) => (b >> 4) * 10 + (b & 15);
		const fields = () => {
			const d = new Date(offset + nowMs());
			const h = d.getUTCHours();
			const out = [bcd(d.getUTCSeconds()), bcd(d.getUTCMinutes()), half ? 0x40 | (h >= 12 ? 0x20 : 0) | bcd(h % 12 || 12) : bcd(h), 0, 0, bcd(d.getUTCMonth() + 1), bcd(d.getUTCFullYear() % 100)];
			out[DAY] = bcd(d.getUTCDate());
			out[WEEK] = pcf ? (d.getUTCDay() + weekShift) % 7 : (d.getUTCDay() + weekShift) % 7 + 1;
			if (lost && pcf)
				out[0]! |= 0x80;
			return out;
		};
		const commit = () => {
			if (!pending)
				return;
			const f = pending;
			pending = undefined;
			const hour = f[2]!;
			half = !pcf && !!(hour & 0x40);
			const h = half ? num(hour & 0x1F) % 12 + (hour & 0x20 ? 12 : 0) : num(hour & 0x3F);
			const was = offset + nowMs();
			const next = Date.UTC(2000 + num(f[6]!), Math.max(1, num(f[5]! & 0x1F)) - 1, Math.max(1, num(f[DAY]! & 0x3F)), h, num(f[1]! & 0x7F), num(f[0]! & 0x7F));
			offset = next - nowMs();
			const day = new Date(next).getUTCDay();
			weekShift = ((pcf ? f[WEEK]! & 7 : (f[WEEK]! & 7) - 1) - day + 14) % 7;
			if (pcf || model === 'ds1307')
				lost = false;
			emit({ type: 'clock', address, at: next, was });
		};
		return {
			start: (read) => {
				commit();
				if (read)
					latched = fields();
				else
					first = true;
			},
			write: (byte) => {
				if (first) {
					at = byte % size;
					first = false;
					return;
				}
				const k = at - base;
				if (k >= 0 && k < 7) {
					pending ??= fields();
					pending[k] = byte;
				}
				else {
					regs[at] = byte;
					if (model === 'ds3231' && at === 0x0F && !(byte & 0x80))
						lost = false;
				}
				at = (at + 1) % size;
			},
			read: () => {
				const k = at - base;
				let out = k >= 0 && k < 7 ? latched[k]! : regs[at]!;
				if (model === 'ds3231' && at === 0x0F)
					out = (out & 0x7F) | (lost ? 0x80 : 0);
				if (model === 'ds1307' && at === 0 && lost)
					out |= 0x80;
				at = (at + 1) % size;
				return out;
			},
			stop: commit,
			flush: () => {},
			set: (values) => {
				if (values.time !== undefined) {
					const now = offset + nowMs();
					offset += Math.floor(now / 86400000) * 86400000 + values.time * 1000 - now;
				}
				offset += values.skip ?? 0;
			},
		};
	};
	const aht20 = (): I2cDevice => {
		let temperature = 25;
		let humidity = 50;
		let measuring = -1;
		let out: number[] = [];
		let at = 0;
		let first = true;
		return {
			start: (read) => {
				first = true;
				if (read) {
					const busy = measuring >= 0 && nowMs() - measuring < 75 ? 0x80 : 0;
					const rh = Math.min(0xFFFFF, Math.round(Math.min(100, Math.max(0, humidity)) / 100 * 1048576));
					const tc = Math.round((Math.min(85, Math.max(-40, temperature)) + 50) / 200 * 1048576);
					const raw = [busy | 0x18, (rh >> 12) & 255, (rh >> 4) & 255, ((rh & 15) << 4) | ((tc >> 16) & 15), (tc >> 8) & 255, tc & 255];
					let crc = 0xFF;
					for (const b of raw) {
						crc ^= b;
						for (let k = 0; k < 8; k++)
							crc = crc & 0x80 ? ((crc << 1) ^ 0x31) & 255 : (crc << 1) & 255;
					}
					out = [...raw, crc];
					at = 0;
				}
			},
			write: (byte) => {
				if (first && byte === 0xAC)
					measuring = nowMs();
				first = false;
			},
			read: () => out[at++] ?? 0,
			stop: () => {},
			flush: () => {},
			set: (values) => {
				temperature = values.temperature ?? temperature;
				humidity = values.humidity ?? humidity;
			},
		};
	};
	const ssd1306 = (address: number): I2cDevice => {
		const width = 128;
		let height = 64;
		const ram = new Uint8Array(width * 8);
		let on = false;
		let contrast = 0x7F;
		let invert = false;
		let mode = 2;
		let col = 0;
		let page = 0;
		let colStart = 0;
		let colEnd = 127;
		let pageStart = 0;
		let pageEnd = 7;
		let dirty = false;
		let control = true;
		let data = false;
		let co = false;
		let command: number[] = [];
		const args: Record<number, number> = { 0x81: 1, 0x20: 1, 0x21: 2, 0x22: 2, 0xA8: 1, 0xD3: 1, 0xD5: 1, 0xD9: 1, 0xDA: 1, 0xDB: 1, 0x8D: 1, 0xA3: 2, 0x26: 6, 0x27: 6, 0x29: 5, 0x2A: 5 };
		const runCommand = (c: number[]) => {
			const op = c[0]!;
			if (op === 0xAE || op === 0xAF) {
				on = op === 0xAF;
			}
			else if (op === 0xA6 || op === 0xA7) {
				invert = op === 0xA7;
			}
			else if (op === 0x81) {
				contrast = c[1]!;
			}
			else if (op === 0x20) {
				mode = c[1]! & 3;
			}
			else if (op === 0x21) {
				colStart = c[1]! & 127;
				colEnd = c[2]! & 127;
				col = colStart;
			}
			else if (op === 0x22) {
				pageStart = c[1]! & 7;
				pageEnd = c[2]! & 7;
				page = pageStart;
			}
			else if (op === 0xA8) {
				height = (c[1]! & 63) + 1 > 32 ? 64 : 32;
			}
			else if (op >= 0xB0 && op <= 0xB7) {
				page = op & 7;
			}
			else if (op <= 0x0F) {
				col = (col & 0xF0) | op;
			}
			else if (op >= 0x10 && op <= 0x1F) {
				col = (col & 0x0F) | ((op & 15) << 4);
			}
			dirty = true;
		};
		const writeData = (byte: number) => {
			ram[page * width + col] = byte;
			dirty = true;
			if (mode === 0) {
				if (col >= colEnd) {
					col = colStart;
					page = page >= pageEnd ? pageStart : page + 1;
				}
				else {
					col++;
				}
			}
			else if (mode === 1) {
				if (page >= pageEnd) {
					page = pageStart;
					col = col >= colEnd ? colStart : col + 1;
				}
				else {
					page++;
				}
			}
			else {
				col = (col + 1) & 127;
			}
		};
		return {
			start: () => {
				control = true;
			},
			write: (byte) => {
				if (control) {
					co = !!(byte & 0x80);
					data = !!(byte & 0x40);
					control = false;
					return;
				}
				if (data) {
					writeData(byte);
				}
				else {
					command.push(byte);
					if (command.length > (args[command[0]!] ?? 0)) {
						runCommand(command);
						command = [];
					}
				}
				if (co)
					control = true;
			},
			read: () => 0,
			stop: () => {},
			flush: () => {
				if (!dirty)
					return;
				dirty = false;
				const pages = height / 8;
				let hex = '';
				for (let i = 0; i < pages * width; i++)
					hex += ram[i]!.toString(16).padStart(2, '0');
				emit({ type: 'oled', address, width, height, data: hex, on, contrast, invert });
			},
			set: () => {},
		};
	};
	/** 先写寄存器号、再接着读写的那一类 */
	const registers = (size: number, hooks: { read: (at: number) => number; write?: (at: number, byte: number) => void; next?: (at: number) => number; set: (values: Record<string, number>) => void }): I2cDevice => {
		let at = 0;
		let first = true;
		const step = () => {
			at = (hooks.next?.(at) ?? at + 1) % size;
		};
		return {
			start: (read) => {
				first = !read;
			},
			write: (byte) => {
				if (first) {
					at = byte % size;
					first = false;
					return;
				}
				hooks.write?.(at, byte);
				step();
			},
			read: () => {
				const out = hooks.read(at) & 255;
				step();
				return out;
			},
			stop: () => {},
			flush: () => {},
			set: hooks.set,
		};
	};
	const mpu6050 = (): I2cDevice => {
		const regs = new Uint8Array(128);
		const reset = () => {
			regs.fill(0);
			regs[0x6B] = 0x40;
			regs[0x75] = 0x68;
		};
		reset();
		const TAU = 120;
		const axes = { tiltX: { from: 0, to: 0, at: 0 }, tiltY: { from: 0, to: 0, at: 0 } };
		let shaken = -1e9;
		let frame: number[] = [];
		const measure = () => {
			const now = nowMs();
			const angle = (a: { from: number; to: number; at: number }) => a.to - (a.to - a.from) * Math.exp(-(now - a.at) / TAU);
			const rate = (a: { from: number; to: number; at: number }) => (a.to - angle(a)) / TAU * 1000;
			const [roll, pitch] = [angle(axes.tiltX) * Math.PI / 180, angle(axes.tiltY) * Math.PI / 180];
			const since = now - shaken;
			const shake = since < 600 ? Math.sin(since / 600 * Math.PI) * 1.6 * Math.sin(since / 14) : 0;
			const g = 16384 >> ((regs[0x1C]! >> 3) & 3);
			const dps = 131 / (1 << ((regs[0x1B]! >> 3) & 3));
			const word = (v: number) => {
				const n = Math.max(-32768, Math.min(32767, Math.round(v)));
				return [(n >> 8) & 255, n & 255];
			};
			frame = [
				...word((-Math.sin(pitch) + shake) * g),
				...word((Math.sin(roll) * Math.cos(pitch) + shake * 0.6) * g),
				...word((Math.cos(roll) * Math.cos(pitch) + shake * 0.4) * g),
				...word((28 - 36.53) * 340),
				...word(rate(axes.tiltX) * dps),
				...word(rate(axes.tiltY) * dps),
				...word(0),
			];
		};
		return registers(128, {
			read: (at) => {
				if (at === 0x3A)
					return 1;
				if (at < 0x3B || at > 0x48)
					return regs[at]!;
				if (regs[0x6B]! & 0x40)
					return 0;
				if (at % 2 || !frame.length)
					measure();
				return frame[at - 0x3B]!;
			},
			write: (at, byte) => {
				if (at === 0x6B && byte & 0x80)
					reset();
				else if (at !== 0x75)
					regs[at] = byte;
			},
			set: (values) => {
				for (const key of ['tiltX', 'tiltY'] as const) {
					const a = axes[key];
					const now = nowMs();
					if (values[key] !== undefined)
						axes[key] = { from: a.to - (a.to - a.from) * Math.exp(-(now - a.at) / TAU), to: values[key], at: now };
				}
				if (values.shake)
					shaken = nowMs();
			},
		});
	};
	const as5600 = (): I2cDevice => {
		const regs = new Uint8Array(32);
		let angle = 0;
		return registers(32, {
			read: (at) => {
				const raw = Math.floor((((angle % 360) + 360) % 360) / 360 * 4096) & 4095;
				if (at === 0x0B)
					return 0x20;
				if (at === 0x0C || at === 0x0E)
					return raw >> 8;
				if (at === 0x0D || at === 0x0F)
					return raw & 255;
				return at === 0x1A ? 64 : at === 0x1B ? 7 : at === 0x1C ? 0xD0 : regs[at]!;
			},
			write: (at, byte) => {
				regs[at] = byte;
			},
			next: at => (at === 0x0D || at === 0x0F || at === 0x1C ? at - 1 : at + 1),
			set: (values) => {
				angle = values.angle ?? angle;
			},
		});
	};
	const sht3x = (): I2cDevice => {
		let temperature = 25;
		let humidity = 50;
		let command: number[] = [];
		let out: number[] = [];
		let at = 0;
		const crc = (a: number, b: number) => {
			let c = 0xFF;
			for (const byte of [a, b]) {
				c ^= byte;
				for (let k = 0; k < 8; k++)
					c = c & 0x80 ? ((c << 1) ^ 0x31) & 255 : (c << 1) & 255;
			}
			return [a, b, c];
		};
		return {
			start: (read) => {
				if (!read) {
					command = [];
					return;
				}
				at = 0;
				const t = Math.round((Math.max(-45, Math.min(130, temperature)) + 45) / 175 * 65535);
				const h = Math.round(Math.max(0, Math.min(100, humidity)) / 100 * 65535);
				out = command[0] === 0xF3 ? crc(0, 0) : [...crc(t >> 8, t & 255), ...crc(h >> 8, h & 255)];
			},
			write: byte => void command.push(byte),
			read: () => out[at++] ?? 0xFF,
			stop: () => {},
			flush: () => {},
			set: (values) => {
				temperature = values.temperature ?? temperature;
				humidity = values.humidity ?? humidity;
			},
		};
	};
	const bh1750 = (): I2cDevice => {
		let lux = 300;
		let double = false;
		let low = false;
		return {
			start: () => {
				low = false;
			},
			write: (byte) => {
				if (byte >= 0x10 && byte <= 0x23)
					double = (byte & 0x0F) === 1;
			},
			read: () => {
				const raw = Math.min(65535, Math.round(lux * (double ? 2.4 : 1.2)));
				low = !low;
				return low ? raw >> 8 : raw & 255;
			},
			stop: () => {},
			flush: () => {},
			set: (values) => {
				lux = values.lux ?? lux;
			},
		};
	};
	const devices = new Map<number, I2cDevice>();
	const plain: Record<string, () => I2cDevice> = { aht20, mpu6050, as5600, sht3x, bh1750 };
	for (const device of list) {
		if (plain[device.model])
			devices.set(device.address, plain[device.model]!());
		else if (device.model === 'ssd1306')
			devices.set(device.address, ssd1306(device.address));
		else if (/^(?:ds3231|ds1307|pcf8563)$/.test(device.model))
			devices.set(device.address, clockChip(device.address, device.model));
	}
	return devices;
}
