export type SimEvent
	= | { type: 'pin'; pin: number; value: number }
		| { type: 'pwm'; pin: number; freq: number; duty: number }
		| { type: 'neopixel'; pin: number; colors: number[][] }
		| { type: 'oled'; address: number; width: number; height: number; data: string; on: boolean; contrast: number; invert: boolean; words?: string[] }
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
	onEvent?: (event: SimEvent) => void;
}

export interface Hardware {
	simhw: Record<string, (...args: any[]) => unknown>;
	now: () => number;
	press: (pin: number, down: boolean) => void;
	setAdc: (pin: number, value: number) => void;
	setSensor: (address: number, values: { temperature?: number; humidity?: number; time?: number; skip?: number }) => void;
	/** 虚拟时钟到 t 毫秒时执行 */
	at: (t: number, run: () => void) => void;
	stop: () => void;
	stopped: () => boolean;
	pins: Map<number, { mode: number; pull: number; out: number; edges: string; watched: boolean }>;
	neopixels: Map<number, number[][]>;
}

export function createHardware(config: HardwareConfig): Hardware {
	const virtual = config.clock === 'virtual';
	const start = Date.now();
	let virtualNow = 0;
	let lastPause = 0;
	let halted = false;
	const now = () => (virtual ? virtualNow : Date.now() - start);
	const emit = (event: SimEvent) => {
		try {
			config.onEvent?.(event);
		}
		catch {}
	};
	const pins: Hardware['pins'] = new Map();
	const pressed = new Set<number>();
	const buttons = new Set(config.buttons ?? []);
	const adc = new Map<number, number>();
	const neopixels = new Map<number, number[][]>();
	const timers: Array<{ t: number; run: () => void }> = [];
	const sensors = new Map<number, { model: string; temperature: number; humidity: number; measuring: number; reg: number }>();
	for (const device of config.i2c ?? [])
		sensors.set(device.address, { model: device.model, temperature: 25, humidity: 50, measuring: -1, reg: 0 });
	const clocks = config.createDevices?.((config.i2c ?? []).filter(d => /^(?:ds3231|ds1307|pcf8563)$/.test(d.model)), now, emit, config.clockStart);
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
			if (virtual) {
				virtualNow += Math.max(0, Number(ms) || 0);
				runTimers();
				return new Promise(resolve => setTimeout(resolve, 0));
			}
			return new Promise(resolve => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
		},
		pause: () => {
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
			emit({ type: 'pin', pin: id, value: p.out });
		},
		pin_read: (id: number) => level(id),
		pin_edges: (id: number) => {
			const p = pin(id);
			p.watched = true;
			const edges = p.edges;
			p.edges = '';
			return edges;
		},
		pwm: (id: number, freq: number, duty: number) => emit({ type: 'pwm', pin: id, freq, duty }),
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
				const rh = Math.round(Math.min(100, Math.max(0, device.humidity)) / 100 * 1048576);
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
			const device = sensors.get(address);
			if (device)
				Object.assign(device, values);
			clocks?.get(address)?.set(values as Record<string, number>);
		},
		at: (t, run) => {
			timers.push({ t, run });
		},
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
		return { ok: true };
	}
	catch (error) {
		const text = String((error as { message?: string })?.message ?? error);
		if (/KeyboardInterrupt/.test(text) && hw.stopped())
			return { ok: true };
		return { ok: false, error: mapLines(text, prepared.lineMap) };
	}
}
