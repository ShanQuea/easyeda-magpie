export type SimEvent
	= | { type: 'pin'; pin: number; value: number }
		| { type: 'pwm'; pin: number; freq: number; duty: number }
		| { type: 'neopixel'; pin: number; colors: number[][] }
		| { type: 'oled'; address: number; width: number; height: number; data: string; on: boolean; contrast: number; invert: boolean; words?: string[] }
		| { type: 'tft'; id: string; width: number; height: number; pixels: Uint16Array; on: boolean; round?: boolean }
		| { type: 'servo'; pin: number; us: number; hz: number }
		| { type: 'clock'; address: number; at: number; was: number }
		| { type: 'uart'; id: number; text: string }
		| { type: 'reset' };

export interface HardwareConfig {
	/** I2C 上挂的设备 */
	i2c?: Array<{ address: number; model: string }>;
	/** 接了按键的引脚：按下拉到地 */
	buttons?: number[];
	clock?: 'real' | 'virtual';
	/** 虚拟时钟到这个毫秒数就停 */
	until?: number;
	/** 时钟芯片这类按字节模拟的设备 */
	createDevices?: typeof import('./i2c-devices').createI2cDevices;
	/** 上电时时钟芯片走到哪了 */
	clockStart?: import('./i2c-devices').ClockStart;
	/** 除了 I2C 和按键，板上还接了什么 */
	wired?: import('./pin-devices').Wired;
	createTft?: typeof import('./tft').createTft;
	pinTrouble?: (pin: number, use: 'in' | 'out' | 'adc') => string | undefined;
	adcBase?: number;
	onEvent?: (event: SimEvent) => void;
}

export type SensorValues = Record<string, number>;

export interface Hardware {
	simhw: Record<string, (...args: any[]) => unknown>;
	now: () => number;
	press: (pin: number, down: boolean) => void;
	setAdc: (pin: number, value: number) => void;
	setSensor: (key: number, values: SensorValues) => void;
	/** 虚拟时钟到 t 毫秒时执行 */
	at: (t: number, run: () => void) => void;
	/** 彩屏还没发出去的画面发出去 */
	flush: () => void;
	stop: () => void;
	stopped: () => boolean;
	pins: Map<number, { mode: number; pull: number; out: number; edges: string; watched: boolean }>;
	neopixels: Map<number, number[][]>;
}

export function createHardware(config: HardwareConfig): Hardware {
	const virtual = config.clock === 'virtual';
	const start = performance.now();
	let virtualNow = 0;
	let lastPause = 0;
	let halted = false;
	let skew = 0;
	const real = () => performance.now() - start + skew;
	let echo: { pin: number; t: number; rise: number; fall: number; idle: number } | undefined;
	const now = () => (echo ? echo.t : virtual ? virtualNow : real());
	const endEcho = (t: number) => {
		echo = undefined;
		if (virtual)
			virtualNow = Math.max(virtualNow, t);
		else
			skew += t - real();
	};
	const emit = (event: SimEvent) => {
		try {
			config.onEvent?.(event);
		}
		catch {}
	};
	const pins: Hardware['pins'] = new Map();
	const pressed = new Set<number>();
	const highs = new Set(config.wired?.highs ?? []);
	const buttons = new Set([...config.buttons ?? [], ...highs]);
	const echoes = new Map((config.wired?.echoes ?? []).map(e => [e.trig, e.echo]));
	const dhts = new Map((config.wired?.dhts ?? []).map(d => [d.pin, d.model]));
	const servos = new Set(config.wired?.servos ?? []);
	/** 接在引脚上的传感器现在的值 */
	const ambient = new Map<number, SensorValues>();
	const screens = (config.wired?.screens ?? []).flatMap(wiring => (config.createTft ? [{ wiring, tft: config.createTft(wiring, emit) }] : []));
	let painted = -1e9;
	const flush = (force = false) => {
		if (!screens.length || (!force && now() - painted < 30))
			return;
		painted = now();
		for (const s of screens)
			s.tft.flush();
	};
	const adc = new Map<number, number>();
	const neopixels = new Map<number, number[][]>();
	const timers: Array<{ t: number; run: () => void }> = [];
	const sensors = new Map<number, { model: string; temperature: number; humidity: number; measuring: number; reg: number }>();
	for (const device of config.i2c ?? [])
		sensors.set(device.address, { model: device.model, temperature: 25, humidity: 50, measuring: -1, reg: 0 });
	const clocks = config.createDevices?.((config.i2c ?? []).filter(d => d.model !== 'aht20' && d.model !== 'ssd1306'), now, emit, config.clockStart);
	/** 这一屏写了哪些字 */
	let words: string[] = [];

	const pin = (id: number) => {
		let p = pins.get(id);
		if (!p) {
			p = { mode: -1, pull: -1, out: 0, edges: '', watched: false };
			pins.set(id, p);
		}
		return p;
	};
	const level = (id: number) => {
		const p = pin(id);
		if (p.mode === 3 || p.mode === 7)
			return p.out;
		if (echo?.pin === id)
			return echo.t >= echo.rise && echo.t < echo.fall ? 1 : 0;
		if (highs.has(id))
			return pressed.has(id) ? 1 : 0;
		if (buttons.has(id) && pressed.has(id))
			return 0;
		if (p.pull === 2)
			return 1;
		if (p.pull === 1)
			return 0;
		return buttons.has(id) ? 1 : 0;
	};
	const runTimers = () => {
		timers.sort((a, b) => a.t - b.t);
		while (timers.length && timers[0]!.t <= now())
			timers.shift()!.run();
		if (config.until !== undefined && now() >= config.until)
			halted = true;
	};
	const hexToBytes = (hex: string) => {
		const out: number[] = [];
		for (let i = 0; i + 1 < hex.length; i += 2)
			out.push(Number.parseInt(hex.slice(i, i + 2), 16));
		return out;
	};
	const toHex = (bytes: number[]) => bytes.map(b => (b & 255).toString(16).padStart(2, '0')).join('');

	const simhw: Hardware['simhw'] = {
		now,
		epoch: () => Date.now(),
		stopped: () => halted,
		reset: () => emit({ type: 'reset' }),
		sleep: (ms: number) => {
			flush();
			if (echo && !pin(echo.pin).watched) {
				echo.t += Math.max(0, Number(ms) || 0);
				if (echo.t >= echo.fall)
					endEcho(echo.t);
			}
			if (virtual) {
				virtualNow += Math.max(0, Number(ms) || 0);
				runTimers();
				return new Promise(resolve => setTimeout(resolve, 0));
			}
			return new Promise(resolve => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
		},
		pause: () => {
			flush();
			if (echo) {
				if (++echo.idle < 400)
					return null;
				endEcho(Math.max(echo.t, echo.fall));
			}
			if (virtual) {
				virtualNow += 1;
				runTimers();
				return virtualNow - lastPause >= 30 ? (lastPause = virtualNow, new Promise(resolve => setTimeout(resolve, 0))) : null;
			}
			if (now() - lastPause < 30)
				return null;
			lastPause = now();
			return new Promise(resolve => setTimeout(resolve, 0));
		},
		/** 引脚能不能这么用：能就是空串 */
		pin_check: (id: number, use: 'in' | 'out' | 'adc') => config.pinTrouble?.(id, use) ?? '',
		adc_pin: (id: number) => (config.adcBase !== undefined && id < 4 ? config.adcBase + id : id),
		pin_mode: (id: number, mode: number, pull: number) => {
			const p = pin(id);
			if (mode !== -1)
				p.mode = mode;
			if (pull !== -1)
				p.pull = pull;
		},
		pin_write: (id: number, value: number) => {
			const p = pin(id);
			const before = level(id);
			p.out = value ? 1 : 0;
			if (p.mode !== 3 && p.mode !== 7)
				p.mode = 3;
			if (before !== p.out && p.watched)
				p.edges += p.out ? 'R' : 'F';
			const listen = echoes.get(id);
			if (listen !== undefined && before && !p.out && !echo) {
				const rise = now() + 0.45;
				echo = { pin: listen, t: now(), rise, fall: rise + (ambient.get(256 + listen)?.distance ?? 50) * 0.0583, idle: 0 };
			}
			for (const s of screens) {
				if (s.wiring.rst === id && !p.out)
					s.tft.reset();
			}
			emit({ type: 'pin', pin: id, value: p.out });
		},
		pin_read: (id: number) => {
			const value = level(id);
			if (echo?.pin === id) {
				echo.idle = 0;
				const edge = echo.t < echo.rise ? echo.rise : echo.fall;
				if (echo.t >= echo.fall)
					endEcho(echo.t);
				else
					echo.t += Math.max(0.004, (edge - echo.t) / 50);
			}
			return value;
		},
		pulse: (id: number, want: number, timeout: number) => {
			if (echo?.pin !== id || !want)
				return -2;
			const { rise, fall } = echo;
			const us = Math.round((fall - rise) * 1000);
			endEcho(Math.min(fall, rise + timeout / 1000));
			return us > timeout ? -1 : us;
		},
		dht: (id: number) => {
			const model = dhts.get(id);
			if (!model)
				return null;
			const { temperature: t = 25, humidity = 50 } = ambient.get(256 + id) ?? {};
			const h = Math.max(0, Math.min(100, humidity));
			const tenth = Math.round(Math.abs(t) * 10);
			const out = model === 'dht11'
				? [Math.round(h), 0, Math.floor(tenth / 10), (tenth % 10) | (t < 0 ? 0x80 : 0)]
				: [Math.round(h * 10) >> 8, Math.round(h * 10) & 255, (tenth >> 8) | (t < 0 ? 0x80 : 0), tenth & 255];
			return toHex([...out, out.reduce((a, b) => a + b, 0) & 255]);
		},
		spi_write: (sck: number, mosi: number, hex: string) => {
			for (const { wiring, tft } of screens) {
				const other = (mine: number | undefined, used: number) => mine !== undefined && used >= 0 && mine !== used;
				if (other(wiring.sck, sck) || other(wiring.mosi, mosi) || (wiring.cs !== undefined && pin(wiring.cs).mode === 3 && pin(wiring.cs).out))
					continue;
				const data = !!pin(wiring.dc).out;
				const text = String(hex);
				const digit = (i: number) => {
					const c = text.charCodeAt(i);
					return c < 58 ? c - 48 : c - 87;
				};
				for (let i = 0; i + 1 < text.length; i += 2)
					tft.write((digit(i) << 4) | digit(i + 1), data);
			}
		},
		pin_edges: (id: number) => {
			const p = pin(id);
			p.watched = true;
			if (echo?.pin === id) {
				if (echo.t < echo.rise) {
					echo.t = echo.rise;
					return 'R';
				}
				endEcho(echo.fall);
				return 'F';
			}
			const edges = p.edges;
			p.edges = '';
			return edges;
		},
		pwm: (id: number, freq: number, duty: number) => emit(servos.has(id) ? { type: 'servo', pin: id, us: Math.round(duty / freq * 1e6), hz: freq } : { type: 'pwm', pin: id, freq, duty }),
		adc: (id: number) => adc.get(id) ?? 32768,
		neopixel_init: (id: number, n: number) => {
			neopixels.set(id, Array.from({ length: n }, () => [0, 0, 0]));
		},
		neopixel_write: (id: number, hex: string, bpp: number) => {
			const bytes = hexToBytes(String(hex));
			const colors: number[][] = [];
			for (let i = 0; i + bpp <= bytes.length; i += bpp)
				colors.push(bytes.slice(i, i + bpp));
			neopixels.set(id, colors);
			emit({ type: 'neopixel', pin: id, colors });
		},
		i2c_scan: () => [...sensors.keys()].sort((a, b) => a - b),
		i2c_write: (address: number, hex: string) => {
			const device = sensors.get(address);
			if (!device)
				return -1;
			const bytes = hexToBytes(String(hex));
			const clock = clocks?.get(address);
			if (clock) {
				clock.start(false);
				bytes.forEach(clock.write);
				clock.stop();
				return bytes.length;
			}
			if (device.model === 'aht20' && bytes[0] === 0xAC)
				device.measuring = now();
			if (bytes.length)
				device.reg = bytes[0]!;
			return bytes.length;
		},
		i2c_read: (address: number, n: number) => {
			const device = sensors.get(address);
			if (!device)
				return null;
			const clock = clocks?.get(address);
			if (clock) {
				clock.start(true);
				return toHex(Array.from({ length: n }, clock.read));
			}
			if (device.model === 'aht20') {
				const busy = device.measuring >= 0 && now() - device.measuring < 75 ? 0x80 : 0;
				const rh = Math.min(0xFFFFF, Math.round(Math.min(100, Math.max(0, device.humidity)) / 100 * 1048576));
				const t = Math.round((Math.min(85, Math.max(-40, device.temperature)) + 50) / 200 * 1048576);
				const raw = [busy | 0x18, (rh >> 12) & 255, (rh >> 4) & 255, ((rh & 15) << 4) | ((t >> 16) & 15), (t >> 8) & 255, t & 255];
				let crc = 0xFF;
				for (const b of raw) {
					crc ^= b;
					for (let k = 0; k < 8; k++)
						crc = crc & 0x80 ? ((crc << 1) ^ 0x31) & 255 : (crc << 1) & 255;
				}
				return toHex([...raw, crc, ...Array.from({ length: 16 }, () => 0)].slice(0, n));
			}
			return toHex(Array.from({ length: n }, () => 0));
		},
		oled_show: (address: number, width: number, height: number, hex: string, on: number, contrast: number, invert: number) => {
			emit({ type: 'oled', address, width, height, data: String(hex), on: !!on, contrast, invert: !!invert, ...words.length && { words } });
			words = [];
		},
		oled_text: (text: string) => {
			words.push(String(text));
		},
		uart: (id: number, hex: string) => {
			const text = hexToBytes(String(hex)).map(b => String.fromCharCode(b)).join('');
			emit({ type: 'uart', id, text });
		},
	};

	return {
		simhw,
		now,
		pins,
		neopixels,
		press: (id, down) => {
			const before = level(id);
			if (down)
				pressed.add(id);
			else
				pressed.delete(id);
			const after = level(id);
			const p = pin(id);
			if (before !== after && p.watched)
				p.edges += after ? 'R' : 'F';
		},
		setAdc: (id, value) => {
			adc.set(id, Math.max(0, Math.min(65535, Math.round(value))));
		},
		setSensor: (address, values) => {
			ambient.set(address, { ...ambient.get(address), ...values });
			const device = sensors.get(address);
			if (device)
				Object.assign(device, values);
			clocks?.get(address)?.set(values);
		},
		at: (t, run) => {
			timers.push({ t, run });
		},
		flush: () => flush(true),
		stop: () => {
			halted = true;
		},
		stopped: () => halted,
	};
}

export interface RunResult {
	ok: boolean;
	error?: string;
}

export async function runFirmware(
	mp: { FS: { writeFile: (path: string, data: string) => void }; registerJsModule: (name: string, module: object) => void; runPython: (code: string) => unknown; runPythonAsync: (code: string) => Promise<unknown> },
	hw: Hardware,
	source: string,
	shims: Record<string, string>,
	prepare: (source: string) => { code: string; lineMap: number[] },
	mapLines: (text: string, lineMap: number[]) => string,
): Promise<RunResult> {
	mp.runPython([
		'def __sim_reset__():',
		'    import sys',
		`    for k in (${[...Object.keys(shims).map(name => name.replace(/\.py$/, '')), 'simhw'].map(name => `'${name}'`).join(', ')}):`,
		'        if k in sys.modules:',
		'            del sys.modules[k]',
		'    g = globals()',
		'    for k in [k for k in g if not k.startswith(\'__\')]:',
		'        del g[k]',
		'__sim_reset__()',
	].join('\n'));
	for (const [name, text] of Object.entries(shims))
		mp.FS.writeFile(`/${name}`, text);
	mp.registerJsModule('simhw', hw.simhw);
	let prepared: { code: string; lineMap: number[] };
	try {
		prepared = prepare(source);
	}
	catch (error) {
		return { ok: false, error: String(error) };
	}
	try {
		await mp.runPythonAsync(prepared.code);
		hw.flush();
		return { ok: true };
	}
	catch (error) {
		const text = String((error as { message?: string })?.message ?? error);
		if (/KeyboardInterrupt/.test(text) && hw.stopped())
			return { ok: true };
		return { ok: false, error: mapLines(text, prepared.lineMap) };
	}
}
