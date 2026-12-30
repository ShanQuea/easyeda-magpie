type SimEvent = import('./engine').SimEvent;
type ScreenWiring = import('./tft').ScreenWiring;

/** 除了 I2C 和按键，板上还接了什么 */
export interface Wired {
	highs?: number[];
	echoes?: Array<{ trig: number; echo: number }>;
	dhts?: Array<{ pin: number; model: 'dht11' | 'dht22' }>;
	servos?: number[];
	screens?: ScreenWiring[];
}

export interface PinDevices {
	edge: (pin: number, state: 'low' | 'high' | 'free') => void;
	/** 这只脚归这里管，不用再当普通输出报 */
	owns: (pin: number) => boolean;
	spi: (byte: number, from?: number[]) => void;
	/** 一段跑完：彩屏变了才发出去 */
	flush: () => void;
	set: (key: number, values: Record<string, number>) => void;
}

export function createPinDevices(wired: Wired | undefined, io: { us: () => number; at: (us: number, run: () => void) => void; drive: (pin: number, high: boolean) => void }, emit: (event: SimEvent) => void, createTft: typeof import('./tft').createTft): PinDevices {
	const values = new Map<number, Record<string, number>>();
	const servos = new Map((wired?.servos ?? []).map(pin => [pin, { rise: -1, last: -1, sent: -1 }]));
	const trigs = new Map((wired?.echoes ?? []).map(e => [e.trig, { ...e, busy: false, high: false }]));
	const dhts = new Map((wired?.dhts ?? []).map(d => [d.pin, { ...d, low: -1, busy: false }]));
	const screens = (wired?.screens ?? []).map(wiring => ({ wiring, tft: createTft(wiring, emit), byte: 0, bits: 0 }));
	const states = new Map<number, 'low' | 'high' | 'free'>();
	const feed = (s: (typeof screens)[number], byte: number) => {
		if (s.wiring.cs === undefined || states.get(s.wiring.cs) !== 'high')
			s.tft.write(byte, states.get(s.wiring.dc) === 'high');
	};
	for (const e of trigs.values())
		io.drive(e.echo, false);
	const bytesOf = (model: string, v: Record<string, number>) => {
		const t = v.temperature ?? 25;
		const h = Math.max(0, Math.min(100, v.humidity ?? 50));
		const tenth = Math.round(Math.abs(t) * 10);
		const out = model === 'dht11'
			? [Math.round(h), 0, Math.floor(tenth / 10), (tenth % 10) | (t < 0 ? 0x80 : 0)]
			: [Math.round(h * 10) >> 8, Math.round(h * 10) & 255, (tenth >> 8) | (t < 0 ? 0x80 : 0), tenth & 255];
		return [...out, out.reduce((a, b) => a + b, 0) & 255];
	};
	return {
		owns: pin => servos.has(pin),
		set: (key, v) => values.set(key, { ...values.get(key), ...v }),
		spi: (byte, from) => screens.forEach(s => (!from || s.wiring.mosi === undefined || from.includes(s.wiring.mosi)) && feed(s, byte)),
		flush: () => screens.forEach(s => s.tft.flush()),
		edge: (pin, state) => {
			if (states.get(pin) === state)
				return;
			states.set(pin, state);
			for (const s of screens) {
				const { sck, mosi, dc, cs, rst } = s.wiring;
				if (pin === rst && state === 'low')
					s.tft.reset();
				if (pin === dc || pin === cs)
					s.bits = 0;
				// 程序自己翻引脚发的：时钟上升沿收一位
				if (pin === sck && state === 'high' && mosi !== undefined) {
					s.byte = ((s.byte << 1) | (states.get(mosi) === 'high' ? 1 : 0)) & 255;
					if (++s.bits === 8) {
						s.bits = 0;
						feed(s, s.byte);
					}
				}
			}
			const now = io.us();
			const servo = servos.get(pin);
			if (servo) {
				if (state === 'high') {
					if (servo.rise >= 0)
						servo.last = now - servo.rise;
					servo.rise = now;
				}
				else if (servo.rise >= 0 && now > servo.rise) {
					const us = Math.round(now - servo.rise);
					if (servo.last > 0 && Math.abs(us - servo.sent) > 2) {
						servo.sent = us;
						emit({ type: 'servo', pin, us, hz: Math.round(1e6 / servo.last) });
					}
				}
				return;
			}
			const sonar = trigs.get(pin);
			if (sonar) {
				if (sonar.high && state === 'low' && !sonar.busy) {
					sonar.busy = true;
					const cm = values.get(256 + sonar.echo)?.distance ?? 50;
					io.at(450, () => io.drive(sonar.echo, true));
					io.at(450 + cm * 58.3, () => {
						io.drive(sonar.echo, false);
						sonar.busy = false;
					});
				}
				sonar.high = state === 'high';
				return;
			}
			const dht = dhts.get(pin);
			if (!dht || dht.busy)
				return;
			if (state === 'low') {
				if (dht.low < 0)
					dht.low = now;
				return;
			}
			const held = dht.low < 0 ? 0 : now - dht.low;
			dht.low = -1;
			// 主机拉低够久再放开，它才应答
			if (held < 800)
				return;
			dht.busy = true;
			let t = 30;
			const put = (us: number, high: boolean) => {
				io.at(t, () => io.drive(pin, high));
				t += us;
			};
			put(80, false);
			put(80, true);
			for (const byte of bytesOf(dht.model, values.get(256 + pin) ?? {})) {
				for (let bit = 7; bit >= 0; bit--) {
					put(50, false);
					put((byte >> bit) & 1 ? 70 : 26, true);
				}
			}
			put(50, false);
			put(0, true);
			io.at(t, () => {
				dht.busy = false;
			});
		},
	};
}
