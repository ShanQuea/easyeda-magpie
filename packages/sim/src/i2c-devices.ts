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

export function createI2cDevices(list: Array<{ address: number; model: string }>, nowMs: () => number, emit: (event: SimEvent) => void): Map<number, I2cDevice> {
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
	}
	return devices;
}
