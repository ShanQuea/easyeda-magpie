type SimEvent = import('./engine').SimEvent;
type Device = import('./i2c-devices').I2cDevice;

export interface FirmwareImage {
	chip: 'rp2040' | 'atmega328p' | import('./mcu32-chips').Mcu32;
	format: 'uf2' | 'hex' | 'elf' | 'bin';
	blocks: Array<{ address: number; data: Uint8Array }>;
	/** 一共多少字节 */
	size: number;
}

export function readFirmware(bytes: Uint8Array, name: string, zh: boolean): FirmwareImage | { error: string } {
	const t = (a: string, b: string) => (zh ? a : b);
	const FLASH = 0x10000000;
	const FLASH_END = FLASH + 16 * 1024 * 1024;
	const u32 = (at: number) => (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24)) >>> 0;
	const u16 = (at: number) => bytes[at]! | (bytes[at + 1]! << 8);
	const blocks: FirmwareImage['blocks'] = [];
	let format: FirmwareImage['format'];
	const families: Record<number, string> = {
		0xE48BFF56: 'RP2040',
		0xE48BFF59: 'RP2350',
		0xE48BFF5A: 'RP2350',
		0xE48BFF5B: 'RP2350',
		0xD42BA06C: 'ESP32-C3',
		0x1C5F21B0: 'ESP32',
		0xBFDD4EEE: 'ESP32-S2',
		0xC47E5767: 'ESP32-S3',
		0x57755A57: 'STM32F4',
		0x5EE21072: 'STM32F1',
		0x16573617: 'ATmega32',
	};
	if (bytes.length >= 512 && u32(0) === 0x0A324655 && u32(4) === 0x9E5D5157) {
		format = 'uf2';
		for (let at = 0; at + 512 <= bytes.length; at += 512) {
			if (u32(at) !== 0x0A324655 || u32(at + 4) !== 0x9E5D5157 || u32(at + 508) !== 0x0AB16F30)
				return { error: t(`UF2 文件第 ${at / 512 + 1} 块坏了`, `UF2 block ${at / 512 + 1} is corrupt`) };
			const flags = u32(at + 8);
			if (flags & 1)
				continue;
			if (flags & 0x2000) {
				const family = u32(at + 28);
				if (family !== 0xE48BFF56) {
					const chip = families[family];
					return { error: chip ? t(`这是 ${chip} 的固件，这块板的主控是 RP2040`, `this firmware is for ${chip}; the board's MCU is an RP2040`) : t('这个 UF2 不是给 RP2040 的', 'this UF2 is not for the RP2040') };
				}
			}
			const size = u32(at + 16);
			if (size > 476)
				return { error: t('UF2 文件格式不对', 'malformed UF2 file') };
			blocks.push({ address: u32(at + 12), data: bytes.slice(at + 32, at + 32 + size) });
		}
	}
	else if (bytes.length >= 52 && u32(0) === 0x464C457F) {
		format = 'elf';
		if (bytes[4] !== 1 || bytes[5] !== 1)
			return { error: t('只认 32 位小端的 ELF', 'only 32-bit little-endian ELF files are supported') };
		if (u16(18) !== 40)
			return { error: t('这个 ELF 不是 ARM 的程序（RP2040 是 ARM Cortex-M0+）', 'this ELF is not an ARM program (the RP2040 is a Cortex-M0+)') };
		const phoff = u32(28);
		const phentsize = u16(42);
		const phnum = u16(44);
		for (let i = 0; i < phnum; i++) {
			const ph = phoff + i * phentsize;
			const type = u32(ph);
			const offset = u32(ph + 4);
			const paddr = u32(ph + 12);
			const filesz = u32(ph + 16);
			if (type === 1 && filesz > 0 && paddr >= FLASH && paddr < FLASH_END)
				blocks.push({ address: paddr, data: bytes.slice(offset, offset + filesz) });
		}
	}
	else if (bytes.length && bytes[0] === 0x3A) {
		format = 'hex';
		const text = new TextDecoder().decode(bytes);
		let base = 0;
		for (const [index, raw] of text.split(/\r?\n/).entries()) {
			const line = raw.trim();
			if (!line)
				continue;
			if (!/^:(?:[0-9a-f]{2})+$/i.test(line))
				return { error: t(`HEX 文件第 ${index + 1} 行看不懂`, `cannot read line ${index + 1} of the HEX file`) };
			const rec = Array.from({ length: (line.length - 1) / 2 }, (_, k) => Number.parseInt(line.slice(1 + 2 * k, 3 + 2 * k), 16));
			const count = rec[0]!;
			if (rec.length !== count + 5 || rec.reduce((a, b) => a + b, 0) & 255)
				return { error: t(`HEX 文件第 ${index + 1} 行校验不对`, `checksum error on line ${index + 1} of the HEX file`) };
			const type = rec[3]!;
			const data = rec.slice(4, 4 + count);
			if (type === 0)
				blocks.push({ address: base + ((rec[1]! << 8) | rec[2]!), data: new Uint8Array(data) });
			else if (type === 1)
				break;
			else if (type === 2)
				base = ((data[0]! << 8) | data[1]!) * 16;
			else if (type === 4)
				base = ((data[0]! << 24) | (data[1]! << 16)) >>> 0;
		}
		if (blocks.length && blocks.every(b => b.address < 0x40000))
			return { error: t('这个 HEX 从地址 0 开始，像是 Arduino（AVR）之类单片机的固件，这块板的主控是 RP2040', 'this HEX starts at address 0, like an Arduino (AVR) firmware; the board\'s MCU is an RP2040') };
	}
	else if (/\.bin$/i.test(name)) {
		format = 'bin';
		if (bytes[0] === 0xE9)
			return { error: t('这是 ESP32 的固件（.bin 开头是 0xE9），ESP32 跑不了编译好的固件，请用 MicroPython 程序', 'this is an ESP32 firmware (starts with 0xE9); compiled ESP32 firmware cannot be simulated, use a MicroPython program') };
		blocks.push({ address: FLASH, data: bytes.slice() });
	}
	else {
		return { error: t('认不出这个文件：支持 .uf2、.hex、.elf、.bin（RP2040 编译出来的固件）', 'unknown file: use a .uf2, .hex, .elf or .bin built for the RP2040') };
	}
	const outside = blocks.find(b => b.address < FLASH || b.address + b.data.length > FLASH_END);
	if (outside)
		return { error: t(`固件有一段写到 0x${outside.address.toString(16)}，不在 RP2040 的 flash 里`, `part of the firmware goes to 0x${outside.address.toString(16)}, outside the RP2040 flash`) };
	if (!blocks.some(b => b.address === FLASH))
		return { error: t('固件不是从 flash 开头（0x10000000）开始的，不像 RP2040 的程序', 'the firmware does not start at the beginning of flash (0x10000000); it does not look like an RP2040 program') };
	return { chip: 'rp2040', format, blocks, size: blocks.reduce((a, b) => a + b.data.length, 0) };
}

export interface ChipConfig {
	clock?: number;
	buttons?: number[];
	/** 接了 WS2812 灯串的引脚 */
	strips?: number[];
	i2c?: Array<{ address: number; model: string; sda?: number; scl?: number }>;
	/** 上电时时钟芯片走到哪了 */
	clockStart?: import('./i2c-devices').ClockStart;
	wired?: import('./pin-devices').Wired;
	kit?: { createPinDevices: typeof import('./pin-devices').createPinDevices; createTft: typeof import('./tft').createTft };
	onEvent?: (event: SimEvent) => void;
}

export interface Chip {
	run: (ms: number, budget: number) => number;
	/** 模拟时间，毫秒 */
	now: () => number;
	press: (pin: number, down: boolean) => void;
	setAdc: (pin: number, value: number) => void;
	setSensor: (key: number, values: import('./engine').SensorValues) => void;
	/** 往 USB 虚拟串口和串口 0 送字 */
	send: (text: string) => void;
	/** 执行了多少条指令（测速用） */
	instructions: () => number;
}

export function createRp2040(lib: any, bootrom: string, image: FirmwareImage, config: ChipConfig, createDevices: typeof import('./i2c-devices').createI2cDevices): Chip {
	const emit = (event: SimEvent) => {
		try {
			config.onEvent?.(event);
		}
		catch {}
	};
	const sim = new lib.Simulator();
	const mcu = sim.rp2040;
	const clock = sim.clock;
	mcu.logger = new lib.ConsoleLogger(lib.LogLevel.Error);
	const rom = Uint8Array.from(atob(bootrom), c => c.charCodeAt(0));
	mcu.loadBootrom(new Uint32Array(rom.buffer));
	for (const block of image.blocks)
		mcu.flash.set(block.data, block.address - 0x10000000);
	mcu.core.PC = 0x10000000;
	const nowMs = () => clock.nanos / 1e6;

	const pios: any[] = mcu.pio;
	for (const pio of pios)
		pio.run = () => {};
	let pioCycles = 0;
	let pioNow = 0;
	const due = new Map<any, number>();
	const stepPio = (cycles: number) => {
		const end = pioCycles + cycles;
		for (const pio of pios) {
			if (pio.stopped)
				continue;
			for (const machine of pio.machines) {
				if (!machine.enabled)
					continue;
				const div = (machine.clockDivInt || 65536) + machine.clockDivFrac / 256;
				let at = Math.max(due.get(machine) ?? pioCycles, pioCycles);
				while (at < end) {
					const before = machine.cycles;
					pioNow = at;
					machine.step();
					pio.checkChangedPins();
					at += Math.max(1, machine.cycles - before) * div;
				}
				due.set(machine, at);
			}
		}
		pioCycles = end;
	};
	const pioRunning = () => !pios[0].stopped || !pios[1].stopped;

	let devices = new Map<number, Device>();
	const strips = new Set(config.strips ?? []);
	const buttons = new Set(config.buttons ?? []);
	const pressed = new Set<number>();
	const cycleNs = () => 1e9 / (mcu.clkSys || 125e6);
	let owed = 0;
	let ns = cycleNs();
	Object.defineProperty(clock, 'nanos', { get: () => clock.nanosCounter + owed * ns });
	const exactNanos = () => clock.nanos;
	const timer = Object.values(mcu.peripherals as Record<string, any>).find(p => Array.isArray(p?.alarms) && typeof p.fireAlarm === 'function');
	if (timer) {
		const write = timer.writeUint32.bind(timer);
		timer.writeUint32 = (offset: number, value: number) => {
			write(offset, value);
			if (offset >= 0x10 && offset <= 0x1C && !(offset & 3)) {
				const now = clock.nanos;
				const micros = Math.floor(now / 1000);
				timer.alarms[(offset - 0x10) / 4].clockAlarm.schedule(Math.max(0, ((value - micros) >>> 0) * 1000 - (now - micros * 1000)));
			}
		};
	}
	const settle = () => {
		const cycles = owed;
		owed = 0;
		if (cycles) {
			clock.tick(cycles * ns);
			if (pioRunning())
				stepPio(cycles);
		}
	};
	const levels = new Map<number, { value: number; since: number; high: number; toggles: number; sent: number; sentDuty: number }>();
	const decoders = new Map<number, { rises: number[]; highs: number[]; rise: number; fall: number; high: boolean }>();
	const latch = (pin: number) => {
		const d = decoders.get(pin)!;
		const n = d.highs.length;
		if (n >= 8) {
			const periods = d.rises.slice(1).map((r, i) => r - d.rises[i]!).sort((a, b) => a - b);
			const typical = periods[Math.floor(periods.length / 2)] ?? 1;
			const bits = d.highs.map((h, i) => {
				const period = i + 1 < n ? d.rises[i + 1]! - d.rises[i]! : typical;
				return h / Math.min(period, typical * 1.5) > 0.5 ? 1 : 0;
			});
			const colors: number[][] = [];
			for (let i = 0; i + 24 <= bits.length; i += 24) {
				const byte = (k: number) => bits.slice(i + 8 * k, i + 8 * k + 8).reduce<number>((a, b) => (a << 1) | b, 0);
				colors.push([byte(1), byte(0), byte(2)]);
			}
			if (colors.length)
				emit({ type: 'neopixel', pin, colors });
		}
		d.rises = [];
		d.highs = [];
	};
	const GAP = 200000;
	const gpios: any[] = mcu.gpio;
	const highs = new Set(config.wired?.highs ?? []);
	const gear = config.kit?.createPinDevices(config.wired, {
		us: () => exactNanos() / 1000,
		at: (us, run) => clock.createAlarm(run).schedule(Math.max(0, us * 1000)),
		drive: (pin, high) => gpios[pin]?.setInputValue(high),
	}, emit, config.kit.createTft);
	for (const { pin } of config.wired?.dhts ?? [])
		gpios[pin]?.setInputValue(true);
	for (const spi of mcu.spi as any[]) {
		spi.onTransmit = (value: number) => {
			if (spi.dataBits > 8)
				gear?.spi((value >> 8) & 255);
			gear?.spi(value & 255);
			spi.completeTransmit(0);
		};
	}
	gpios.forEach((gpio, pin) => {
		if (buttons.has(pin))
			gpio.setInputValue(!highs.has(pin));
		gpio.addListener((state: number) => {
			gear?.edge(pin, state === 0 ? 'low' : state === 1 ? 'high' : 'free');
			if ((state !== 0 && state !== 1) || gear?.owns(pin))
				return;
			const value = state;
			if (strips.has(pin)) {
				const usesPio = gpio.functionSelect === 6 || gpio.functionSelect === 7;
				const at = usesPio ? pioNow * cycleNs() : exactNanos();
				let d = decoders.get(pin);
				if (!d) {
					d = { rises: [], highs: [], rise: 0, fall: 0, high: false };
					decoders.set(pin, d);
				}
				if (value && !d.high) {
					if (d.highs.length && at - d.fall > GAP)
						latch(pin);
					d.rises.push(at);
					d.rise = at;
					d.high = true;
				}
				else if (!value && d.high) {
					d.highs.push(at - d.rise);
					d.fall = at;
					d.high = false;
				}
				return;
			}
			let level = levels.get(pin);
			if (!level) {
				level = { value: 0, since: exactNanos(), high: 0, toggles: 0, sent: -1, sentDuty: -1 };
				levels.set(pin, level);
			}
			if (level.value === value)
				return;
			const now = exactNanos();
			if (level.value)
				level.high += now - level.since;
			level.value = value;
			level.since = now;
			level.toggles++;
		});
	});
	let sliceStart = clock.nanos;
	const flush = () => {
		const span = clock.nanos - sliceStart;
		for (const [pin, level] of levels) {
			if (level.value)
				level.high += clock.nanos - level.since;
			level.since = clock.nanos;
			if (level.toggles >= 4 && span > 0) {
				const duty = Math.round(level.high / span * 100) / 100;
				if (duty !== level.sentDuty) {
					emit({ type: 'pwm', pin, freq: level.toggles / 2 / (span / 1e9), duty });
					level.sentDuty = duty;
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
			const at = gpios[pin].functionSelect === 6 || gpios[pin].functionSelect === 7 ? pioCycles * cycleNs() : clock.nanos;
			if (!d.high && d.highs.length && at - d.fall > GAP)
				latch(pin);
		}
		for (const device of devices.values())
			device.flush();
		gear?.flush();
		sliceStart = clock.nanos;
	};

	devices = createDevices(config.i2c ?? [], nowMs, emit, config.clockStart);
	for (const i2c of mcu.i2c as any[]) {
		let current: Device | undefined;
		i2c.onStart = () => i2c.completeStart();
		i2c.onConnect = (address: number, mode: number) => {
			current = devices.get(address);
			current?.start(mode === lib.I2CMode.Read);
			i2c.completeConnect(!!current);
		};
		i2c.onWriteByte = (value: number) => {
			current?.write(value);
			i2c.completeWrite(!!current);
		};
		i2c.onReadByte = () => i2c.completeRead(current ? current.read() : 0xFF);
		i2c.onStop = () => {
			current?.stop();
			current = undefined;
			i2c.completeStop();
		};
	}

	const softBuses = new Map<string, { sda: number; scl: number }>();
	for (const device of config.i2c ?? []) {
		if (device.sda !== undefined && device.scl !== undefined)
			softBuses.set(`${device.sda}/${device.scl}`, { sda: device.sda, scl: device.scl });
	}
	for (const { sda, scl } of softBuses.values()) {
		const driven = (pin: number) => gpios[pin].value === 0;
		/** 设备有没有拉低 SDA */
		let pull = false;
		let sclWas = true;
		let sdaWas = true;
		let mode: 'off' | 'address' | 'write' | 'read' = 'off';
		let phase: 'bits' | 'ack' = 'bits';
		let count = 0;
		let byte = 0;
		let device: Device | undefined;
		let masterAck = true;
		const level = (pin: number) => !driven(pin) && !(pin === sda && pull);
		const sendBit = () => {
			pull = !((byte >> (7 - count)) & 1);
			count++;
		};
		const onChange = () => {
			const sclNow = level(scl);
			const sdaNow = level(sda);
			if (sclNow && sclWas && sdaNow !== sdaWas) {
				pull = false;
				if (!sdaNow) {
					mode = 'address';
					phase = 'bits';
					count = 0;
					byte = 0;
				}
				else {
					device?.stop();
					device = undefined;
					mode = 'off';
				}
			}
			else if (sclNow && !sclWas) {
				if (phase === 'bits' && (mode === 'address' || mode === 'write')) {
					byte = ((byte << 1) | (sdaNow ? 1 : 0)) & 255;
					count++;
				}
				else if (phase === 'ack' && mode === 'read') {
					masterAck = !sdaNow;
				}
			}
			else if (!sclNow && sclWas && mode !== 'off') {
				// SCL 下降：设备在这时候改 SDA
				if (phase === 'bits' && mode === 'read') {
					if (count < 8) {
						sendBit();
					}
					else {
						pull = false;
						phase = 'ack';
					}
				}
				else if (phase === 'bits' && count === 8) {
					// 收满一个字节：在第九位拉低应答
					if (mode === 'address') {
						device?.stop();
						device = devices.get(byte >> 1);
						device?.start(!!(byte & 1));
					}
					else {
						device?.write(byte);
					}
					pull = !!device;
					phase = 'ack';
					if (!device)
						mode = 'off';
				}
				else if (phase === 'ack') {
					pull = false;
					phase = 'bits';
					count = 0;
					if (mode === 'address')
						mode = byte & 1 ? 'read' : 'write';
					else if (mode === 'read' && !masterAck)
						mode = 'off';
					if (mode === 'read') {
						byte = device!.read();
						sendBit();
					}
					byte = mode === 'read' ? byte : 0;
				}
			}
			sclWas = sclNow;
			sdaWas = level(sda);
			gpios[sda].setInputValue(sdaWas);
			gpios[scl].setInputValue(sclNow);
		};
		gpios[sda].addListener(onChange);
		gpios[scl].addListener(onChange);
		gpios[sda].setInputValue(true);
		gpios[scl].setInputValue(true);
	}

	const decoder = new TextDecoder();
	const say = (bytes: Uint8Array, id: number) => {
		const text = decoder.decode(bytes, { stream: true });
		if (text)
			emit({ type: 'uart', id, text });
	};
	(mcu.uart as any[]).forEach((uart, id) => {
		uart.onByte = (value: number) => say(new Uint8Array([value]), id);
	});
	const cdc = new lib.USBCDC(mcu.usbCtrl);
	const SOF = 1 << 17;
	const port = mcu.usbCtrl;
	let framing = false;
	const frame = clock.createAlarm(() => {
		framing = !!(port.intEnable & SOF);
		if (!framing)
			return;
		port.sofFrameNumber = (port.sofFrameNumber + 1) & 0x7FF;
		port.intRaw |= SOF;
		port.checkInterrupts();
		frame.schedule(1e6);
	});
	const [readUsb, writeUsb] = [port.readUint32.bind(port), port.writeUint32.bind(port)];
	port.readUint32 = (offset: number) => {
		// 读一次帧号，中断就清掉
		if (offset === 0x48 && port.intRaw & SOF) {
			port.intRaw &= ~SOF;
			port.checkInterrupts();
		}
		return readUsb(offset);
	};
	port.writeUint32 = (offset: number, value: number) => {
		writeUsb(offset, value);
		if (offset === 0x90 && port.intEnable & SOF && !framing) {
			framing = true;
			frame.schedule(1e6);
		}
	};
	let usb = false;
	cdc.onDeviceConnected = () => {
		usb = true;
	};
	cdc.onSerialData = (buffer: Uint8Array) => say(buffer, 0);

	let count = 0;
	const run = (ms: number, budget: number) => {
		const begin = clock.nanos;
		const target = begin + ms * 1e6;
		const deadline = performance.now() + budget;
		const core = mcu.core;
		ns = cycleNs();
		owed = 0;
		while (clock.nanos < target) {
			for (let i = 0; i < 20000 && clock.nanos < target; i++) {
				if (core.waiting) {
					settle();
					const next = clock.nanosToNextAlarm;
					const jump = next > 0 ? Math.min(next, target - clock.nanos) : 0;
					if (pioRunning())
						stepPio(Math.min(65536, Math.ceil(jump / ns)));
					clock.tick(jump);
					if (next <= 0 && core.waiting && clock.nanosToNextAlarm <= 0)
						clock.tick(target - clock.nanos);
					i += 50;
				}
				else {
					owed += core.executeInstruction();
					count++;
					if (owed >= 32)
						settle();
				}
			}
			ns = cycleNs();
			if (performance.now() > deadline)
				break;
		}
		settle();
		flush();
		return (clock.nanos - begin) / 1e6;
	};

	return {
		run,
		now: nowMs,
		press: (pin, down) => {
			if (down)
				pressed.add(pin);
			else
				pressed.delete(pin);
			gpios[pin]?.setInputValue(highs.has(pin) ? down : !down);
		},
		setAdc: (pin, value) => {
			if (pin >= 26 && pin <= 29)
				mcu.adc.channelValues[pin - 26] = Math.max(0, Math.min(4095, Math.round(value / 16)));
		},
		setSensor: (key, values) => {
			devices.get(key)?.set(values);
			gear?.set(key, values);
		},
		send: (text) => {
			for (const byte of new TextEncoder().encode(text)) {
				if (usb)
					cdc.sendSerialByte(byte);
				mcu.uart[0].feedByte(byte);
			}
		},
		instructions: () => count,
	};
}
