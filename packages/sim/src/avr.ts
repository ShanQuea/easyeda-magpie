type SimEvent = import('./engine').SimEvent;
type FirmwareImage = import('./chip').FirmwareImage;
type ChipConfig = import('./chip').ChipConfig;
type Chip = import('./chip').Chip;
type I2cDevice = import('./i2c-devices').I2cDevice;

export function readAvrFirmware(bytes: Uint8Array, name: string, zh: boolean): FirmwareImage | { error: string } {
	const t = (a: string, b: string) => (zh ? a : b);
	const FLASH_SIZE = 0x8000;
	const blocks: FirmwareImage['blocks'] = [];
	let format: FirmwareImage['format'];
	const u16 = (at: number) => bytes[at]! | (bytes[at + 1]! << 8);
	const u32 = (at: number) => (u16(at) | (u16(at + 2) << 16)) >>> 0;
	if (bytes.length >= 52 && u32(0) === 0x464C457F) {
		format = 'elf';
		if (bytes[4] !== 1 || bytes[5] !== 1 || u16(18) !== 83)
			return { error: t('这个 ELF 不是 AVR 的程序，这块板的主控是 ATmega328P', 'this ELF is not an AVR program; the board\'s MCU is an ATmega328P') };
		const phoff = u32(28);
		for (let i = 0; i < u16(44); i++) {
			const ph = phoff + i * u16(42);
			const offset = u32(ph + 4);
			const paddr = u32(ph + 12);
			const filesz = u32(ph + 16);
			if (u32(ph) === 1 && filesz > 0 && paddr < 0x800000)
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
	else {
		return { error: t(`${/\.(?:uf2|bin)$/i.test(name) ? '这种文件不是给 Arduino（AVR）的' : '认不出这个文件'}：支持 Arduino 编译出来的 .hex、.elf（板子选 Arduino Uno 或 Nano）`, 'use the .hex or .elf that Arduino builds for an Uno or Nano') };
	}
	if (!blocks.length)
		return { error: t('文件里没有程序', 'the file contains no program') };
	const end = Math.max(...blocks.map(b => b.address + b.data.length));
	if (blocks.some(b => b.address >= 0x8000000))
		return { error: t('这是 STM32 或 RP2040 这类 ARM 芯片的固件，这块板的主控是 ATmega328P', 'this firmware is for an ARM chip such as an STM32 or RP2040; the board\'s MCU is an ATmega328P') };
	if (end > FLASH_SIZE)
		return { error: t(`程序到 ${(end / 1024).toFixed(1)} KB，ATmega328P 只有 32 KB：编译时板子要选 Arduino Uno 或 Nano`, `the program reaches ${(end / 1024).toFixed(1)} KB but an ATmega328P has 32 KB; select Arduino Uno or Nano when compiling`) };
	const flash = new Uint8Array(FLASH_SIZE).fill(0xFF);
	for (const b of blocks)
		flash.set(b.data, b.address);
	if (flash[0] === 0xFF && flash[1] === 0xFF)
		return { error: t('程序不是从地址 0 开始的（可能只有引导程序）', 'the program does not start at address 0 (maybe only a bootloader)') };
	let vectors = 0;
	while (vectors < 64 && flash[vectors * 4] === 0x0C && flash[vectors * 4 + 1] === 0x94)
		vectors++;
	if (vectors >= 40)
		return { error: t(`这是给 ${vectors >= 50 ? 'Arduino Mega' : 'Arduino Leonardo / Micro'} 编的，这块板的主控是 ATmega328P：板子选 Arduino Uno 或 Nano 重新编译`, `this was built for an Arduino ${vectors >= 50 ? 'Mega' : 'Leonardo / Micro'}; rebuild it for an Uno or Nano`) };
	return { chip: 'atmega328p', format, blocks, size: blocks.reduce((a, b) => a + b.data.length, 0) };
}

export function createAvr(lib: any, image: FirmwareImage, config: ChipConfig, createDevices: typeof import('./i2c-devices').createI2cDevices): Chip {
	const emit = (event: SimEvent) => {
		try {
			config.onEvent?.(event);
		}
		catch {}
	};
	const freq = config.clock ?? 16e6;
	const flash = new Uint8Array(0x8000).fill(0xFF);
	for (const block of image.blocks)
		flash.set(block.data, block.address);
	const cpu = new lib.CPU(new Uint16Array(flash.buffer), 2048);
	const nowMs = () => cpu.cycles / freq * 1000;
	const toNs = 1e9 / freq;
	const clock = new lib.AVRClock(cpu, freq, lib.clockConfig);
	const timers = [lib.timer0Config, lib.timer1Config, lib.timer2Config].map(c => new lib.AVRTimer(cpu, c));
	const eeprom = new lib.AVREEPROM(cpu, new lib.EEPROMMemoryBackend(1024));
	const spi = new lib.AVRSPI(cpu, lib.spiConfig, freq);
	const watchdog = new lib.AVRWatchdog(cpu, lib.watchdogConfig, clock);
	void [timers, eeprom, watchdog];

	const portB = new lib.AVRIOPort(cpu, lib.portBConfig);
	const portC = new lib.AVRIOPort(cpu, lib.portCConfig);
	const portD = new lib.AVRIOPort(cpu, lib.portDConfig);
	const at = (pin: number): { port: any; bit: number } | undefined => {
		if (pin >= 0 && pin <= 7)
			return { port: portD, bit: pin };
		if (pin >= 8 && pin <= 13)
			return { port: portB, bit: pin - 8 };
		if (pin >= 14 && pin <= 19)
			return { port: portC, bit: pin - 14 };
		if (pin === 20 || pin === 21)
			return { port: portB, bit: pin - 14 };
		return undefined;
	};
	const PINS = 22;
	const highs = new Set(config.wired?.highs ?? []);
	const gear = config.kit?.createPinDevices(config.wired, {
		us: () => cpu.cycles / freq * 1e6,
		at: (us, run) => cpu.addClockEvent(run, Math.max(1, Math.round(us * freq / 1e6))),
		drive: (pin, high) => {
			const where = at(pin);
			where?.port.setPin(where.bit, high);
		},
	}, emit, config.kit.createTft);
	spi.onByte = (value: number) => {
		gear?.spi(value);
		cpu.addClockEvent(() => spi.completeTransfer(0), spi.transferCycles);
	};
	const listening = new Set((config.wired?.echoes ?? []).map(e => e.echo));
	const strips = new Set(config.strips ?? []);
	interface Level { value: number; since: number; high: number; toggles: number; sent: number; sentDuty: number }
	const levels = new Map<number, Level>();
	interface Strip { rises: number[]; highs: number[]; rise: number; fall: number; high: boolean }
	const decoders = new Map<number, Strip>();
	const GAP = 200e-6 * freq;
	const latch = (pin: number, d: Strip) => {
		const n = d.highs.length;
		const periods = d.rises.slice(1).map((r, i) => r - d.rises[i]!).sort((a, b) => a - b);
		const typical = periods[Math.floor(periods.length / 2)] ?? 20;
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
	const watch = (pin: number) => {
		const { port, bit } = at(pin)!;
		port.setPin(bit, !highs.has(pin) && !listening.has(pin));
		port.addListener(() => {
			const state = port.pinState(bit);
			const high = state === 1;
			gear?.edge(pin, state === 0 ? 'low' : high ? 'high' : 'free');
			if (gear?.owns(pin))
				return;
			const now = cpu.cycles;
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
					if (d.highs.length && now - d.fall > GAP)
						latch(pin, d);
					d.rises.push(now);
					d.rise = now;
				}
				else {
					d.highs.push(now - d.rise);
					d.fall = now;
				}
				return;
			}
			let level = levels.get(pin);
			if (!level) {
				level = { value: 0, since: now, high: 0, toggles: 0, sent: -1, sentDuty: -1 };
				levels.set(pin, level);
			}
			const value = high ? 1 : 0;
			if (level.value === value)
				return;
			if (level.value)
				level.high += now - level.since;
			level.value = value;
			level.since = now;
			level.toggles++;
		});
	};
	for (let pin = 0; pin < PINS; pin++)
		watch(pin);

	const devices = createDevices((config.i2c ?? []).filter(d => (d.sda ?? 18) === 18 && (d.scl ?? 19) === 19), nowMs, emit, config.clockStart);
	const twi = new lib.AVRTWI(cpu, lib.twiConfig, freq);
	let current: I2cDevice | undefined;
	const after = (clocks: number, done: () => void) => cpu.addClockEvent(done, Math.max(1, Math.round(clocks * freq / twi.sclFrequency)));
	twi.eventHandler = {
		start: () => after(1, () => twi.completeStart()),
		stop: () => {
			current?.stop();
			current = undefined;
			after(1, () => twi.completeStop());
		},
		connectToSlave: (address: number, write: boolean) => {
			current = devices.get(address);
			current?.start(!write);
			const ack = !!current;
			after(9, () => twi.completeConnect(ack));
		},
		writeByte: (value: number) => {
			current?.write(value);
			const ack = !!current;
			after(9, () => twi.completeWrite(ack));
		},
		readByte: () => {
			const value = current ? current.read() : 0xFF;
			after(9, () => twi.completeRead(value));
		},
	};

	const usart = new lib.AVRUSART(cpu, lib.usart0Config, freq);
	const decoder = new TextDecoder();
	let sent: number[] = [];
	usart.onByteTransmit = (value: number) => sent.push(value);
	const incoming: number[] = [];
	const adc = new lib.AVRADC(cpu, lib.adcConfig);

	let sliceStart = 0;
	const flush = () => {
		const now = cpu.cycles;
		const span = now - sliceStart;
		for (const [pin, level] of levels) {
			if (level.value)
				level.high += now - level.since;
			level.since = now;
			if (level.toggles >= 4 && span > 0) {
				const duty = Math.round(level.high / span * 100) / 100;
				if (duty !== level.sentDuty) {
					emit({ type: 'pwm', pin, freq: level.toggles / 2 / (span * toNs / 1e9), duty });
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
			if (!d.high && d.highs.length && now - d.fall > GAP)
				latch(pin, d);
		}
		for (const device of devices.values())
			device.flush();
		gear?.flush();
		if (sent.length) {
			const text = decoder.decode(new Uint8Array(sent), { stream: true });
			sent = [];
			if (text)
				emit({ type: 'uart', id: 0, text });
		}
		sliceStart = now;
	};

	let count = 0;
	const step = lib.avrInstruction;
	return {
		run: (ms, budget) => {
			const begin = cpu.cycles;
			const target = begin + ms * freq / 1000;
			const deadline = performance.now() + budget;
			while (cpu.cycles < target) {
				for (let i = 0; i < 4000 && cpu.cycles < target; i++) {
					step(cpu);
					cpu.tick();
					count++;
				}
				if (incoming.length && usart.rxEnable && !usart.rxBusy)
					usart.writeByte(incoming.shift());
				if (performance.now() > deadline)
					break;
			}
			flush();
			return (cpu.cycles - begin) / freq * 1000;
		},
		now: nowMs,
		press: (pin, down) => {
			const where = at(pin);
			where?.port.setPin(where.bit, highs.has(pin) ? down : !down);
		},
		setAdc: (pin, value) => {
			if (pin >= 14 && pin <= 19)
				adc.channelValues[pin - 14] = Math.max(0, Math.min(65535, value)) / 65535 * 5;
		},
		setSensor: (key, values) => {
			devices.get(key)?.set(values);
			gear?.set(key, values);
		},
		send: text => incoming.push(...new TextEncoder().encode(text)),
		instructions: () => count,
	};
}
