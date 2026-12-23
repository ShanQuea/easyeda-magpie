import type { Hardware, HardwareConfig, SimEvent } from './engine';

export interface PlayJob {
	firmware: string;
	buttons: Array<{ pin: number; name: string }>;
	/** 旋钮、感光这类模拟输入 */
	knobs: Array<{ pin: number; name: string }>;
	i2c: Array<{ address: number; model: string }>;
	lights: boolean;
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
	const T = 3000;
	let brightest = 0;
	let failure: string | undefined;

	async function once(level: number, script?: (hw: Hardware) => void, until = T) {
		const looks: string[] = [];
		const prints: string[] = [];
		const now: Record<string, string> = {};
		const lit: Record<string, boolean> = {};
		let on = false;
		let switches = 0;
		const result = await run({ clock: 'virtual', until, buttons: job.buttons.map(b => b.pin), i2c: job.i2c, onEvent: (e: SimEvent) => {
			const key = 'pin' in e ? `p${e.pin}` : e.type;
			let look: string;
			let strength: number | undefined;
			if (e.type === 'neopixel') {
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
			for (const k of job.knobs)
				hw.setAdc(k.pin, level);
			script?.(hw);
		}, line => prints.push(line));
		if (!result.ok)
			failure ??= result.error ?? 'Error';
		return { looks, prints, switches, on };
	}
	const same = (a: string[], b: string[]) => {
		const n = Math.min(a.length, b.length);
		let i = 0;
		while (i < n && a[i] === b[i])
			i++;
		return i === Math.max(a.length, b.length) || (n >= 20 && i >= n * 0.9);
	};
	const press = (pin: number, ms: number) => (hw: Hardware) => {
		hw.at(1000, () => hw.press(pin, true));
		hw.at(1000 + ms, () => hw.press(pin, false));
	};
	const finish = (): PlayResult => {
		if (failure)
			problems.unshift(zh ? `程序报错：${failure}` : `The program failed: ${failure}`);
		return { ok: !problems.length, problems, seen };
	};

	const levels = job.knobs.length ? [1000, 64000] : [32768];
	const idle = [];
	for (const level of levels)
		idle.push(await once(level));
	if (failure)
		return finish();
	const steady = same((await once(levels[0]!)).looks, idle[0]!.looks);

	const idleButtons: string[] = [];
	let works = false;
	for (const b of steady ? job.buttons : []) {
		let tap = false;
		let held = false;
		let printed = false;
		for (const [i, level] of levels.entries()) {
			const quick = await once(level, press(b.pin, 100));
			tap ||= !same(quick.looks, idle[i]!.looks);
			printed ||= quick.prints.length > idle[i]!.prints.length;
			if (!tap)
				held ||= !same((await once(level, press(b.pin, 1500))).looks, idle[i]!.looks);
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
	for (const name of idleButtons)
		(works ? seen : problems).push(zh ? `按 ${name} 没有任何反应` : `Pressing ${name} does nothing`);

	for (const k of steady ? job.knobs : []) {
		const others = (hw: Hardware) => job.knobs.forEach(o => o.pin !== k.pin && hw.setAdc(o.pin, 32768));
		const low = await once(1000, others);
		const high = await once(64000, others);
		if (same(low.looks, high.looks) && same(low.prints, high.prints))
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
