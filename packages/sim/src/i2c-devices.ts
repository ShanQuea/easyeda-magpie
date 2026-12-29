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
					const rh = Math.round(Math.min(100, Math.max(0, humidity)) / 100 * 1048576);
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
	const devices = new Map<number, I2cDevice>();
	for (const device of list) {
		if (device.model === 'aht20')
			devices.set(device.address, aht20());
		else if (device.model === 'ssd1306')
			devices.set(device.address, ssd1306(device.address));
		else if (/^(?:ds3231|ds1307|pcf8563)$/.test(device.model))
			devices.set(device.address, clockChip(device.address, device.model));
	}
	return devices;
}
