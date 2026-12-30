import type { Hardware, HardwareConfig, SimEvent } from './engine';

export interface PlayJob {
	firmware: string;
	buttons: Array<{ pin: number; name: string }>;
	/** 旋钮、感光这类模拟输入 */
	knobs: Array<{ pin: number; name: string }>;
	i2c: Array<{ address: number; model: string }>;
	sensors?: Array<{ key: number; name: string; model: string; sliders: Array<{ key: string; name: string; min: number; max: number }> }>;
	/** 人体感应 */
	pirs?: Array<{ pin: number; name: string }>;
	servos?: Array<{ pin: number; name: string }>;
	/** 除了 I2C 和按键，板上还接了什么 */
	wired?: import('./pin-devices').Wired;
	limits?: import('./chips').PinLimits;
	/** 蜂鸣器接的引脚：试闹钟时听它响没响 */
	buzzers?: number[];
	lights: boolean;
	compiled?: { chip: string; data: string; strips: number[]; clock?: number };
	zh: boolean;
}

export interface PlayResult {
	ok: boolean;
	problems: string[];
	/** 看到了什么，给 AI 核对自己说的话 */
	seen: string[];
}

type Run = (config: HardwareConfig, script: (hw: Hardware) => void, print: (line: string) => void) => Promise<{ ok: boolean; error?: string }>;

export async function playThrough(job: PlayJob, run: Run): Promise<PlayResult> {
	const { zh } = job;
	const problems: string[] = [];
	const seen: string[] = [];
	let T = 3000;
	let tapAt = 1000;
	const began = Date.now();
	let clockStart: HardwareConfig['clockStart'] = { at: Date.UTC(2026, 2, 4, 10, 8) };
	let brightest = 0;
	let failure: string | undefined;
	/** 彩屏亮过没有；舵机收到过的频率 */
	let screenOn = false;
	const pulses = new Map<number, number>();

	async function once(level: number, script?: (hw: Hardware) => void, until = T) {
		const looks: string[] = [];
		const prints: string[] = [];
		const now: Record<string, string> = {};
		const lit: Record<string, boolean> = {};
		let on = false;
		let switches = 0;
		const words = new Set<string>();
		const clocks: Array<{ at: number; was: number }> = [];
		/** 蜂鸣器从几毫秒响到几毫秒 */
		const sounds: Array<[number, number]> = [];
		let clock = () => 0;
		const scenes: string[] = [];
		const drawing = new Map<string, { look: string; at: number }>();
		/** 第一屏什么时候画完的 */
		let ready: number | undefined;
		const settle = (at: number) => {
			for (const [id, frame] of drawing) {
				if (at - frame.at < 60)
					continue;
				scenes.push(frame.look);
				ready ??= frame.at;
				drawing.delete(id);
			}
		};
		const result = await run({ clock: 'virtual', clockStart, until, buttons: job.buttons.map(b => b.pin), i2c: job.i2c, wired: job.wired, adcBase: job.limits?.adcBase, onEvent: (e: SimEvent) => {
			if (e.type === 'clock')
				clocks.push(e);
			if (e.type === 'oled')
				e.words?.forEach(w => words.add(w));
			if ('pin' in e && job.buzzers?.includes(e.pin) && (e.type === 'pwm' || e.type === 'pin')) {
				const loud = e.type === 'pwm' ? e.duty > 0 : e.value > 0;
				const last = sounds.at(-1);
				if (last?.[1] === Infinity)
					last[1] = clock();
				if (loud)
					sounds.push([clock(), Infinity]);
			}
			const key = 'pin' in e ? `p${e.pin}` : e.type;
			let look: string;
			let strength: number | undefined;
			if (e.type === 'servo') {
				pulses.set(e.pin, e.us ? e.hz : pulses.get(e.pin) ?? 0);
				look = `${e.us}/${e.hz}`;
			}
			else if (e.type === 'tft') {
				screenOn ||= e.on;
				let hash = 0;
				for (const c of e.pixels)
					hash = (Math.imul(hash, 31) + c) | 0;
				look = `${e.id}${e.on}${hash}`;
				if (now[key] !== look) {
					settle(clock());
					drawing.set(e.id, { look, at: clock() });
				}
			}
			else if (e.type === 'neopixel') {
				look = JSON.stringify(e.colors);
				strength = Math.max(0, ...e.colors.flat()) / 255;
			}
			else if (e.type === 'pin') {
				look = String(e.value);
			}
			else if (e.type === 'pwm') {
				look = `${e.freq}/${e.duty}`;
			}
			else if (e.type === 'oled') {
				look = e.data + e.on;
			}
			else {
				return;
			}
			if (now[key] === look)
				return;
			now[key] = look;
			looks.push(key + look);
			if (strength !== undefined) {
				brightest = Math.max(brightest, strength);
				lit[key] = strength > 0;
				const any = Object.values(lit).includes(true);
				if (any !== on) {
					on = any;
					switches++;
				}
			}
		} }, (hw) => {
			clock = hw.now;
			for (const k of job.knobs)
				hw.setAdc(k.pin, level);
			script?.(hw);
		}, line => prints.push(line));
		if (!result.ok)
			failure ??= result.error ?? 'Error';
		settle(until);
		if (drawing.size)
			scenes.push('...');
		/** a 到 b 毫秒之间一共响了多久 */
		const heard = (a: number, b: number) => sounds.reduce((sum, [from, to]) => sum + Math.max(0, Math.min(to, b) - Math.max(from, a)), 0);
		return { looks, scenes, ready, prints, switches, on, words: [...words], clocks, heard };
	}
	const same = (a: string[], b: string[]) => {
		const n = Math.min(a.length, b.length);
		let i = 0;
		while (i < n && a[i] === b[i])
			i++;
		return i === Math.max(a.length, b.length) || (n >= 20 && i >= n * 0.9);
	};
	const alike = (a: { looks: string[]; scenes: string[] }, b: { looks: string[]; scenes: string[] }) => same(a.looks, b.looks) && a.scenes.join() === b.scenes.join();
	const press = (pin: number, ms: number) => (hw: Hardware) => {
		hw.at(tapAt, () => hw.press(pin, true));
		hw.at(tapAt + ms, () => hw.press(pin, false));
	};
	const finish = (): PlayResult => {
		if (failure)
			problems.unshift(zh ? `程序报错：${failure}` : `The program failed: ${failure}`);
		return { ok: !problems.length, problems, seen };
	};

	const levels = job.knobs.length ? [1000, 64000] : [32768];
	const idle: Array<Awaited<ReturnType<typeof once>>> = [];
	if (job.wired?.screens?.length) {
		const first = await once(levels[0]!, undefined, 8000);
		tapAt = Math.max(1000, Math.ceil((first.ready ?? 0) + 200));
		T = tapAt + 2000;
	}
	for (const level of levels)
		idle.push(await once(level));
	if (failure)
		return finish();
	const steady = alike(await once(levels[0]!), idle[0]!);

	const idleButtons: string[] = [];
	let works = false;
	for (const b of steady ? job.buttons : []) {
		let tap = false;
		let held = false;
		let printed = false;
		for (const [i, level] of levels.entries()) {
			const quick = await once(level, press(b.pin, 100));
			tap ||= !alike(quick, idle[i]!);
			printed ||= quick.prints.length > idle[i]!.prints.length;
			if (!tap)
				held ||= !alike(await once(level, press(b.pin, 1500)), idle[i]!);
		}
		works ||= tap || held || printed;
		if (tap)
			seen.push(zh ? `快按一下 ${b.name}：有反应` : `Quick tap on ${b.name}: reacts`);
		else if (held)
			problems.push(zh ? `${b.name} 快按一下（0.1 秒）没反应，要按住才行。改成检测「刚按下」的那一下` : `A quick tap (0.1 s) on ${b.name} does nothing; it only works when held. React to the moment it goes down`);
		else if (printed)
			seen.push(zh ? `按 ${b.name} 只打印了字，灯、屏幕、声音都没变` : `${b.name} only prints; lights, screen and sound do not change`);
		else
			idleButtons.push(b.name);
	}
	for (const k of steady ? job.knobs : []) {
		const others = (hw: Hardware) => job.knobs.forEach(o => o.pin !== k.pin && hw.setAdc(o.pin, 32768));
		const low = await once(1000, others);
		const high = await once(64000, others);
		if (alike(low, high) && same(low.prints, high.prints))
			problems.push(zh ? `${k.name} 从最低拉到最高，板子没有任何变化` : `Moving ${k.name} from lowest to highest changes nothing`);
		else
			seen.push(zh ? `${k.name} 最低时灯${low.on ? '亮' : '灭'}，最高时灯${high.on ? '亮' : '灭'}` : `${k.name}: lights ${low.on ? 'on' : 'off'} at the lowest, ${high.on ? 'on' : 'off'} at the highest`);
		if (!job.lights || low.on === high.on || low.switches > 1 || high.switches > 1)
			continue;
		const swept = await once(0, (hw) => {
			others(hw);
			for (let i = 0; i < 150; i++)
				hw.at(i * 40, () => hw.setAdc(k.pin, i * 437 + (i % 2 ? 2000 : -2000)));
		}, 6000);
		if (swept.switches > 4)
			problems.push(zh ? `${k.name} 在临界处时灯会来回闪（扫一遍开关了 ${swept.switches} 次）。开和关用两个不同的门槛` : `The lights flicker while ${k.name} is near the threshold (${swept.switches} switches in one sweep). Use separate on and off thresholds`);
	}

	const early = () => Date.now() - began < 25_000;
	const reacts = async (script: (hw: Hardware) => void, base = idle[0]!) => {
		const r = await once(levels[0]!, script);
		return !alike(r, base) || !same(r.prints, base.prints);
	};
	for (const s of steady ? job.sensors ?? [] : []) {
		const works: string[] = [];
		const still: string[] = [];
		for (const k of s.sliders) {
			if (!early())
				break;
			const low = await once(levels[0]!, hw => hw.setSensor(s.key, { [k.key]: k.min }));
			if (await reacts(hw => hw.setSensor(s.key, { [k.key]: k.key === 'angle' ? 180 : k.max }), low))
				works.push(k.name);
			else
				still.push(k.name);
		}
		if (!works.length && s.model === 'mpu6050' && early() && await reacts(hw => [1000, 1700].forEach(t => hw.at(t, () => hw.setSensor(s.key, { shake: 1 })))))
			works.push(zh ? '晃一下' : 'shaking');
		if (works.length) {
			seen.push(zh ? `${s.name}：拖「${works.join('、')}」有反应` : `${s.name}: reacts to ${works.join(', ')}`);
			if (still.length)
				seen.push(zh ? `${s.name}：拖「${still.join('、')}」屏幕、灯、声音都没变，本来要显示它的话就是没显示出来` : `${s.name}: moving ${still.join(', ')} changes nothing; if the board should show it, it does not`);
		}
		else if (early()) {
			problems.push(zh ? `${s.name} 的值从头拖到尾，板子没有任何变化` : `Moving the readings of ${s.name} from end to end changes nothing`);
		}
	}
	for (const p of steady ? job.pirs ?? [] : []) {
		if (!early())
			break;
		if (await reacts(press(p.pin, 1800)))
			seen.push(zh ? `${p.name}：有人走过时有反应` : `${p.name}: reacts when someone walks by`);
		else
			problems.push(zh ? `${p.name} 感应到人，板子没有任何变化。它有人的时候输出高电平` : `Nothing happens when ${p.name} detects someone. Its output goes high`);
	}
	if (job.wired?.screens?.length && !screenOn)
		problems.push(zh ? '彩屏一直是黑的：看看 SPI 的时钟、数据脚和 DC、CS、复位脚是不是板上接的那几只，有没有发 0x11（叫醒）和 0x29（打开显示）' : 'The colour display stays dark: check that the SPI clock and data pins and DC, CS and reset match the board, and that 0x11 (wake) and 0x29 (display on) are sent');
	for (const s of job.servos ?? []) {
		const hz = pulses.get(s.pin);
		if (hz === undefined)
			seen.push(zh ? `${s.name} 一直没收到信号` : `${s.name} never got a signal`);
		else if (hz && (hz < 35 || hz > 350))
			problems.push(zh ? `${s.name} 收到的信号是 ${Math.round(hz)} Hz，舵机只认 50 Hz 左右，不会动：PWM 的 freq 设成 50` : `${s.name} gets ${Math.round(hz)} Hz but a servo needs about 50 Hz: set the PWM freq to 50`);
		else if (hz)
			seen.push(zh ? `${s.name} 会动` : `${s.name} moves`);
	}

	const chip = job.i2c.find(d => /^(?:ds3231|ds1307|pcf8563)$/.test(d.model));
	const handy = chip && early() ? await tryClock(chip.address) : [];
	for (const name of idleButtons.filter(n => !handy.includes(n)))
		(works || handy.length ? seen : problems).push(zh ? `按 ${name} 没有任何反应` : `Pressing ${name} does nothing`);

	async function tryClock(address: number): Promise<string[]> {
		const day = Date.UTC(2026, 2, 4);
		const hm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
		const middle = (script?: (hw: Hardware) => void) => (hw: Hardware) => {
			for (const k of job.knobs)
				hw.setAdc(k.pin, 40000);
			script?.(hw);
		};
		clockStart = { at: day + (21 * 60 + 34) * 60000 };
		const again = await once(0, middle());
		const moved = again.clocks.find(c => Math.abs(c.at - c.was) > 5000);
		if (moved) {
			problems.push(zh ? `重新上电时，程序把时钟芯片从 ${hm(moved.was)} 改成了 ${hm(moved.at)}，电池就白装了。只在芯片自己说停走过（DS3231 读 0x0F 的最高位）的时候才设时间` : `At power-up the program changes the clock chip from ${hm(moved.was)} to ${hm(moved.at)}, so the battery is useless. Only set the time when the chip says it stopped (DS3231: top bit of 0x0F)`);
			return [];
		}
		seen.push(zh ? '断电再上电：时钟芯片的时间没被改动' : 'After a power cut the clock chip keeps its time');

		let seed = 7;
		const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
		const fiddled = await once(0, middle((hw) => {
			for (let t = 500; t < 58_000;) {
				const b = job.buttons[Math.floor(random() * job.buttons.length)];
				const ms = [120, 120, 120, 1200, 3200][Math.floor(random() * 5)]!;
				if (b) {
					hw.at(t, () => hw.press(b.pin, true));
					hw.at(t + ms, () => hw.press(b.pin, false));
				}
				for (const k of job.knobs)
					hw.at(t + ms + 100, () => hw.setAdc(k.pin, Math.floor(random() * 65535)));
				t += ms + 400;
			}
		}), 60_000);
		if (fiddled.clocks.length)
			seen.push(zh ? '按键能校准时间' : 'The buttons can set the time');
		else if (!/ntptime|settime|stdin|input\(/.test(job.firmware))
			problems.push(zh ? '按键、旋钮怎么弄都改不了时间：新板子装上电池，时间是乱的，用的人没法校准。留一个校时的办法，比如长按进入调时间' : 'Nothing on the board can set the time, and a new clock chip starts at a random one. Give the user a way to set it, e.g. hold a button to enter time setting');

		const now = [21 * 60 + 34, 21 * 60 + 35];
		const alarm = again.words.flatMap(w => [...w.matchAll(/(?:^|\D)([01]\d|2[0-3]):([0-5]\d)(?!\d|:\d)/g)].map(m => Number(m[1]) * 60 + Number(m[2]))).find(m => !now.includes(m));
		const setters = fiddled.clocks.length ? job.buttons.map(b => b.name) : [];
		if (alarm === undefined || !job.buzzers?.length)
			return setters;
		const name = hm(day + alarm * 60000);
		const D = 8000;
		clockStart = { at: day + alarm * 60000 - D };
		const tap = (hw: Hardware, pin: number, t: number, ms = 200) => {
			hw.at(t, () => hw.press(pin, true));
			hw.at(t + ms, () => hw.press(pin, false));
		};
		let arm: number | undefined;
		let rings = false;
		for (const pin of [undefined, ...job.buttons.map(b => b.pin)]) {
			const r = await once(0, middle(hw => pin !== undefined && tap(hw, pin, 1000)), D + 4000);
			if (r.heard(D - 500, D + 4000) > 100 && r.heard(2500, D - 700) === 0) {
				rings = true;
				arm = pin;
				break;
			}
		}
		if (!rings) {
			problems.push(zh ? `屏幕上写着 ${name}，把时钟拨到那一刻，蜂鸣器没响。这要是闹钟，查一下到点的判断；不是闹钟就原样再交一次` : `The screen shows ${name}, but nothing sounds when the clock reaches it. If it is the alarm, check how it is triggered; if not, send the same program again`);
			return setters;
		}
		const stops: string[] = [];
		const slow: string[] = [];
		const tomorrow: string[] = [];
		for (const b of job.buttons) {
			for (const ms of [200, 1000]) {
				const jump = D + 14_000;
				const r = await once(0, middle((hw) => {
					if (arm !== undefined)
						tap(hw, arm, 1000);
					tap(hw, b.pin, D + 4000, ms);
					hw.at(jump, () => hw.setSensor(address, { skip: 86400000 - 14_000 - 4000 }));
				}), jump + 9000);
				if (r.heard(D + 5500, jump) > 0)
					continue;
				(ms > 200 ? slow : stops).push(b.name);
				if (r.heard(jump + 3500, jump + 9000) > 100)
					tomorrow.push(b.name);
				break;
			}
		}
		const able = [...stops, ...slow];
		seen.push(zh ? `${name} 的闹钟到点会响${arm === undefined ? '' : '（要先按键打开）'}` : `The ${name} alarm rings${arm === undefined ? '' : ' (after switching it on with a button)'}`);
		if (!able.length)
			problems.push(zh ? '闹钟响了，按哪个键都停不下来，或者停了马上又响。记住这一次已经停过，那一分钟里别再响' : 'No button silences the alarm, or it starts again right away. Remember that this ring was dismissed and stay quiet for the rest of that minute');
		else if (!stops.length)
			problems.push(zh ? `闹钟响的时候快按 ${slow.join('、')} 停不下来，要按住才行：放歌时用了长的 sleep，顾不上看按键。每次只睡几毫秒，边放边看` : `While the alarm rings a quick tap on ${slow.join(', ')} is missed; it must be held. The tune sleeps too long: sleep a few ms at a time and check the button in between`);
		if (able.length && !tomorrow.length)
			problems.push(zh ? `按 ${able.join('、')} 停掉闹钟以后，第二天同一时间不响了。停这一次就好，别把闹钟关掉；记「响过了」要连日期一起记，或者过了那一分钟就清掉` : `After stopping the alarm with ${able.join(', ')} it does not ring the next day. Dismiss only this ring, do not switch the alarm off; remember it with the date or clear it once the minute has passed`);
		else if (stops.length)
			seen.push(zh ? `按 ${stops.join('、')} 能停；按 ${tomorrow.join('、')} 停掉的，第二天照样响` : `${stops.join(', ')} stop it; after ${tomorrow.join(', ')} it still rings the next day`);
		return [...setters, ...able];
	}

	if (job.lights && brightest > 0) {
		seen.push(zh ? `彩灯最亮时是满亮度的 ${Math.round(brightest * 100)}%` : `The brightest the LEDs get is ${Math.round(brightest * 100)}% of full`);
		if (brightest < 0.06)
			problems.push(zh ? `彩灯最亮也只有满亮度的 ${Math.round(brightest * 100)}%，几乎看不见。常用 15%~30%` : `The LEDs never exceed ${Math.round(brightest * 100)}% of full brightness, barely visible. 15-30% is usual`);
	}
	else if (job.lights && !brightest) {
		seen.push(zh ? '彩灯一直没亮过' : 'The addressable LEDs never lit up');
	}
	return finish();
}
