import type { Serial, UsbDevice } from '../src/serial';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { burn, findBurners, micropythonFiles } from '../src/node';
import { parseUsb } from '../src/serial';

function board(hear: (data: Uint8Array, say: (reply: Uint8Array | string) => void) => void, signals: (dtr: boolean, rts: boolean) => void = () => {}): Serial {
	const ears = new Set<(d: Uint8Array) => void>();
	const say = (reply: Uint8Array | string) => {
		const bytes = typeof reply === 'string' ? new TextEncoder().encode(reply) : reply;
		// 真串口一段一段地来，不会刚好一包
		setTimeout(() => {
			for (let i = 0; i < bytes.length; i += 7)
				ears.forEach(ear => ear(bytes.slice(i, i + 7)));
		}, 0);
	};
	return {
		write: async data => hear(data, say),
		onData: (ear) => {
			ears.add(ear);
			return () => void ears.delete(ear);
		},
		signals: async (dtr, rts) => signals(dtr, rts),
		baud: async () => {},
		close: async () => {},
		closed: new Promise(() => {}),
	};
}

const device = (vid: string, pid: string, name: string, com?: string): UsbDevice => ({ vid, pid, name, ...com && { com } });
const PORT = { way: 'python' as const, label: 'COM5', port: 'COM5' };

async function pythonBoard(machine: string) {
	const { mjs, wasm } = micropythonFiles();
	const dir = process.env.TMPDIR ?? '/tmp';
	const { mkdtempSync, writeFileSync } = await import('node:fs');
	const { join } = await import('node:path');
	const folder = mkdtempSync(join((await import('node:os')).tmpdir() || dir, 'mpy-'));
	writeFileSync(join(folder, 'm.mjs'), mjs);
	writeFileSync(join(folder, 'm.wasm'), wasm);
	let out: string[] = [];
	const mp = await (await import(/* @vite-ignore */ pathToFileURL(join(folder, 'm.mjs')).href)).loadMicroPython({ url: join(folder, 'm.wasm'), stdout: (l: string) => out.push(l), stderr: (l: string) => out.push(l) });
	mp.runPython(`import os\nclass _U:\n    machine = ${JSON.stringify(machine)}\nos.uname = lambda: _U`);
	let raw = false;
	let held = '';
	const serial = board((data, say) => {
		for (const c of new TextDecoder('latin1').decode(data)) {
			if (c === '\x01') {
				raw = true;
				held = '';
				say('\r\nraw REPL; CTRL-B to exit\r\n>');
			}
			else if (c === '\x02') {
				raw = false;
				say('\r\n>>> ');
			}
			else if (c === '\x03') {
				held = '';
			}
			else if (c === '\x04' && raw) {
				out = [];
				let error = '';
				try {
					mp.runPython(held);
				}
				catch (e) {
					error = `Traceback (most recent call last):\r\n${(e as Error).message}\r\n`;
				}
				held = '';
				say(`OK${out.map(l => `${l}\r\n`).join('')}\x04${error}\x04>`);
			}
			else if (c === '\x04') {
				out = [];
				mp.runPython('exec(open("main.py").read(), {})');
				say(`\r\nMPY: soft reboot\r\n${out.join('\r\n')}\r\n`);
			}
			else {
				held += c;
			}
		}
	});
	return { serial, file: (name: string) => mp.FS.readFile(name, { encoding: 'utf8' }) as string };
}

describe('把程序写进板子', () => {
	it('认得出插着的是什么', async () => {
		const devices = parseUsb('USB\\VID_1A86&PID_7523\\5&1\tUSB-SERIAL CH340 (COM5)\r\nUSB\\VID_1A86&PID_8010&MI_00\\6&1\tWCH-LinkRV\r\nUSB\\VID_1A86&PID_8010&MI_01\\6&2\tWCH-Link SERIAL (COM7)\r\nUSB\\VID_0483&PID_374B&MI_00\\1\tST-Link Debug\r\nUSB\\VID_0483&PID_374B&MI_02\\1\tSTMicroelectronics STLink Virtual COM Port (COM8)\r\nUSB\\VID_303A&PID_1001&MI_00\\1\tUSB 串行设备 (COM9)\r\nUSB\\ROOT_HUB30\\4\tUSB 根集线器\r\n');
		expect(devices).toHaveLength(6);
		const ways = async (model: string) => (await findBurners({ model }, async () => devices)).found.map(f => [f.way, f.port].filter(Boolean).join(' '));
		expect(await ways('stm32f103')).toEqual(['stlink', 'stm32-serial COM5']);
		expect(await ways('ch32v203')).toEqual(['wchlink', 'ch32-serial COM5']);
		expect(await ways('ch32v003')).toEqual(['wchlink']);
		expect(await ways('esp32-c3')).toEqual(['python COM9', 'python COM5']);
		expect(await ways('rp2040')).toEqual([]);
		expect((await findBurners({ model: 'rp2040' }, async () => devices)).hint).toContain('BOOTSEL');
	});

	it('板子上有 MicroPython：把程序和屏幕驱动存进去，重启后听得到它说话', async () => {
		const { serial, file } = await pythonBoard('ESP32C3 module with ESP32C3');
		const firmware = `import ssd1306\n${'# 占地方的中文注释\n'.repeat(60)}print('你好', ssd1306.SSD1306_I2C.__name__)\n`;
		const done = await burn({ chip: { model: 'esp32-c3' }, firmware, burner: PORT }, { open: async () => serial });
		expect(file('main.py')).toBe(firmware);
		expect(file('ssd1306.py')).toContain('class SSD1306_I2C');
		expect(done.said).toBe('你好 SSD1306_I2C');
	}, 60_000);

	it('板子不是方案里的那颗就不写', async () => {
		const { serial } = await pythonBoard('Generic ESP32S3 module with ESP32S3');
		await expect(burn({ chip: { model: 'esp32' }, firmware: 'print(1)', burner: PORT }, { open: async () => serial })).rejects.toThrow('板上是 ESP32S3');
	}, 60_000);

	function esp() {
		const flash = new Uint8Array(1 << 16).fill(0);
		let [io0, booted, stub, erased] = [false, false, false, false];
		let at = 0;
		let packed: number[] = [];
		let held: number[] | undefined;
		const serial = board((data, say) => {
			const slip = (bytes: number[]) => say(Uint8Array.from([0xC0, ...bytes.flatMap(b => (b === 0xC0 ? [0xDB, 0xDC] : b === 0xDB ? [0xDB, 0xDD] : [b])), 0xC0]));
			for (const b of data) {
				if (b !== 0xC0) {
					held?.push(b);
					continue;
				}
				if (!held?.length) {
					held = [];
					continue;
				}
				const raw = held;
				held = undefined;
				if (!booted)
					continue;
				const p: number[] = [];
				for (let i = 0; i < raw.length; i++)
					p.push(raw[i] === 0xDB ? raw[++i] === 0xDC ? 0xC0 : 0xDB : raw[i]!);
				const op = p[1]!;
				const body = p.slice(8);
				const word = (i: number) => (body[i]! | (body[i + 1]! << 8) | (body[i + 2]! << 16) | (body[i + 3]! << 24)) >>> 0;
				const reply = (more: number[] = [], value = 0) => slip([1, op, (more.length + 2) & 255, 0, value & 255, (value >>> 8) & 255, (value >>> 16) & 255, value >>> 24, ...more, 0, 0]);
				if (op === 0x08) {
					for (let i = 0; i < 8; i++)
						reply([], stub ? 0 : 0x20120707);
				}
				else if (op === 0x14) {
					reply([...Array.from({ length: 12 }, () => 0), 5, 0, 0, 0, 0, 0, 0, 0]);
				}
				else if (op === 0x06) {
					reply();
					stub = true;
					slip([...'OHAI'].map(c => c.charCodeAt(0)));
				}
				else if (op === 0xD0) {
					erased = true;
					flash.fill(0xFF);
					reply();
				}
				else if (op === 0x10) {
					at = word(12);
					packed = [];
					reply();
				}
				else if (op === 0x11) {
					packed.push(...body.slice(16));
					reply();
				}
				else if (op === 0x13) {
					flash.set(inflateSync(Uint8Array.from(packed)), at);
					reply([...createHash('md5').update(flash.subarray(word(0), word(0) + word(4))).digest()]);
				}
				else {
					reply();
				}
			}
		}, (dtr, rts) => {
			if (rts && !dtr)
				booted = stub = false;
			else if (dtr && !rts)
				io0 = true;
			if (io0 && !booted && !rts)
				booted = true;
			if (!dtr && !rts)
				io0 = false;
		});
		return { serial, flash, erased: () => erased };
	}

	it('空的 ESP32：先擦掉、装上 MicroPython、核对，再存程序', async () => {
		const blank = esp();
		const { serial, file } = await pythonBoard('ESP32C3 module with ESP32C3');
		const image = Uint8Array.from({ length: 20000 }, (_, i) => (i ? (i * 31 + (i >> 7)) & 255 : 0xE9));
		let opened = 0;
		const steps: string[] = [];
		const done = await burn({ chip: { model: 'esp32-c3' }, firmware: 'print(7)\n', burner: PORT }, {
			open: async () => (++opened <= 2 ? blank.serial : serial),
			devices: async () => [device('1A86', '7523', 'CH340', 'COM5')],
			image,
			onProgress: what => steps.at(-1) !== what && steps.push(what),
		});
		expect(blank.erased()).toBe(true);
		expect(blank.flash.slice(0, image.length)).toEqual(image);
		expect(file('main.py')).toBe('print(7)\n');
		expect(done).toEqual({ said: '7', notes: ['装了 MicroPython'] });
		expect(steps).toEqual(['连接板子', '先装上 MicroPython（只有第一次要装）', '写进板子', '重启，听它说几句']);
	}, 60_000);

	it('板子上的 ESP32 不是那颗就不擦', async () => {
		const blank = esp();
		await expect(burn({ chip: { model: 'esp32-s3' }, firmware: '', burner: PORT }, { open: async () => blank.serial, devices: async () => [], image: new Uint8Array(16) })).rejects.toThrow('没有写进去');
		expect(blank.erased()).toBe(false);
	}, 60_000);

	function stm32(pid: number, erase: number) {
		const flash = new Uint8Array(65536).fill(0);
		let boot = false;
		let started = false;
		let state = 'idle';
		let at = 0;
		let want = 0;
		let held: number[] = [];
		const serial = board((data, say) => {
			const ack = (...more: number[]) => say(Uint8Array.of(0x79, ...more));
			for (const b of data) {
				held.push(b);
				if (state === 'idle') {
					if (held.length === 1 && b === 0x7F) {
						if (boot)
							ack();
						held = [];
					}
					else if (held.length === 2) {
						const [code] = held as [number, number];
						held = [];
						if (code === 0x02)
							ack(1, pid >> 8, pid & 255, 0x79);
						else if (code === 0x00)
							ack(3, 0x31, 0x00, 0x31, erase, 0x79);
						else if (code === erase)
							[state, want] = ['erase', erase === 0x44 ? 3 : 2];
						else if (code === 0x31 || code === 0x11 || code === 0x21)
							[state, want] = [`addr${code}`, 5];
						if (state !== 'idle')
							ack();
					}
				}
				else if (state === 'write' && held.length === 1) {
					want = b + 3;
				}
				if (state !== 'idle' && held.length === want && want) {
					const got = held;
					held = [];
					if (state === 'erase') {
						flash.fill(0xFF);
						state = 'idle';
					}
					else if (state.startsWith('addr')) {
						at = (((got[0]! << 24) | (got[1]! << 16) | (got[2]! << 8) | got[3]!) >>> 0) - 0x08000000;
						const next = state;
						[state, want] = next === 'addr49' ? ['write', 0] : next === 'addr17' ? ['read', 2] : ['idle', 0];
						started ||= next === 'addr33';
					}
					else if (state === 'write') {
						flash.set(got.slice(1, -1), at);
						state = 'idle';
					}
					else {
						state = 'idle';
						ack(...flash.slice(at, at + got[0]! + 1));
						continue;
					}
					ack();
				}
			}
		}, (_, rts) => (boot ||= rts));
		return { serial, flash, started: () => started };
	}
	const image = Uint8Array.from({ length: 3001 }, (_, i) => (i * 7 + (i >> 8)) & 255);
	const toHex = (base: number) => {
		const line = (type: number, a: number, d: number[]) => {
			const rec = [d.length, a >> 8, a & 255, type, ...d];
			return `:${[...rec, -rec.reduce((x, y) => x + y, 0) & 255].map(x => x.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
		};
		const rows = Array.from({ length: Math.ceil(image.length / 16) }, (_, i) => line(0, i * 16, [...image.slice(i * 16, i * 16 + 16)]));
		return Buffer.from([line(4, 0, [base >>> 24, (base >>> 16) & 255]), ...rows, ':00000001FF'].join('\n')).toString('base64');
	};

	it.each([['F103', 0x410, 0x43, 'stm32f103'], ['G030', 0x466, 0x44, 'stm32g030']])('sTM32%s 用出厂的串口下载：擦、写、读回来核对、启动', async (_, pid, erase, model) => {
		const chip = stm32(pid as number, erase as number);
		const parts: number[] = [];
		await burn({ chip: { model: model as string }, firmware: '', hex: toHex(0x08000000), burner: { way: 'stm32-serial', label: 'COM5', port: 'COM5' } }, { open: async () => chip.serial, onProgress: (_what, part) => part !== undefined && parts.push(part) });
		expect(chip.flash.slice(0, image.length)).toEqual(image);
		expect(chip.started()).toBe(true);
		expect(parts.at(-1)).toBe(1);
	}, 60_000);

	it('sTM32 型号不对不写', async () => {
		const chip = stm32(0x466, 0x44);
		await expect(burn({ chip: { model: 'stm32f103' }, firmware: '', hex: toHex(0x08000000), burner: { way: 'stm32-serial', label: 'COM5', port: 'COM5' } }, { open: async () => chip.serial })).rejects.toThrow('没有写进去');
		expect(chip.flash[0]).toBe(0);
	}, 60_000);

	it('cH32V203 用出厂的串口下载：先解开读保护，再擦写核对', async () => {
		const uid = [0x12, 0x34, 0x56, 0x78, 0x9A, 0xBC, 0xDE, 0xF0];
		const sum = uid.reduce((a, b) => a + b, 0) & 255;
		const key = Array.from({ length: 8 }, (_, i) => (i === 7 ? (sum + 0x31) & 255 : sum));
		const flash = new Uint8Array(65536);
		let config = [0xFF, 0x00, 0xFF, 0x00, 0xFF, 0x00, 0xFF, 0x00, 0xFF, 0xFF, 0xFF, 0xFF];
		let ended = 0;
		let held: number[] = [];
		const serial = board((data, say) => {
			held.push(...data);
			while (held.length >= 6) {
				const size = held[3]! | (held[4]! << 8);
				if (held.length < size + 6)
					return;
				const [frame, body] = [held.slice(2, size + 5), held.slice(5, size + 5)];
				expect(held[size + 5]).toBe(frame.reduce((a, b) => a + b, 0) & 255);
				held = held.slice(size + 6);
				const code = frame[0]!;
				const reply = (...d: number[]) => {
					const raw = [code, 0, d.length & 255, d.length >> 8, ...d];
					say(Uint8Array.from([0x55, 0xAA, ...raw, raw.reduce((a, b) => a + b, 0) & 255]));
				};
				const at = body[0]! | (body[1]! << 8) | (body[2]! << 16);
				const plain = body.slice(5).map((b, i) => b ^ key[i % 8]!);
				if (code === 0xA1) {
					reply(0x31, 0x19);
				}
				else if (code === 0xA7) {
					reply(0x1F, 0, ...config, 0, 2, 7, 0, ...uid);
				}
				else if (code === 0xA8) {
					config = body.slice(2);
					reply(0, 0);
				}
				else if (code === 0xA3) {
					reply(key.reduce((a, b) => a + b, 0) & 255, 0);
				}
				else if (code === 0xA5) {
					expect(config[0]).toBe(0xA5);
					flash.set(plain, at);
					reply(0, 0);
				}
				else if (code === 0xA6) {
					reply(plain.every((b, i) => flash[at + i] === b) ? 0 : 0xF5, 0);
				}
				else {
					ended += Number(code === 0xA2);
					reply(0, 0);
				}
			}
		});
		await burn({ chip: { model: 'ch32v203' }, firmware: '', hex: toHex(0), burner: { way: 'ch32-serial', label: 'COM5', port: 'COM5' } }, { open: async () => serial });
		expect(flash.slice(0, image.length)).toEqual(image);
		expect(ended).toBe(2);
	}, 60_000);
});
