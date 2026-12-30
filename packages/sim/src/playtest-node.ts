import type { ChipConfig, FirmwareImage } from './chip';
import type { Hardware, HardwareConfig } from './engine';
import type { PlayJob, PlayResult } from './playtest';
import { Buffer } from 'node:buffer';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { createAvr, readAvrFirmware } from './avr';
import { pinTrouble } from './chips';
import { createCortexM3 } from './cortex-m3';
import { createHardware, runFirmware } from './engine';
import { createI2cDevices } from './i2c-devices';
import { createMcu32, readMcu32Firmware } from './mcu32';
import { isMcu32, MCU32 } from './mcu32-chips';
import { loadSimRuntime } from './node';
import { createPinDevices } from './pin-devices';
import { playThrough } from './playtest';
import { PYTHON_SHIMS } from './python';
import { createRv32 } from './rv32';
import { createTft } from './tft';
import { mapTraceback, prepareFirmware } from './transform';

async function playCompiled(boot: (config: ChipConfig) => import('./chip').Chip, more: ChipConfig, config: HardwareConfig, script: (hw: Hardware) => void, print: (line: string) => void): Promise<{ ok: boolean; error?: string }> {
	let line = '';
	const trouble: { error?: string } = {};
	const chip = boot({ ...more, buttons: config.buttons, i2c: config.i2c, wired: config.wired, clockStart: config.clockStart, onEvent: (e) => {
		if (e.type !== 'uart') {
			config.onEvent?.(e);
			return;
		}
		// 芯片停了，模拟器会在串口里说一声
		trouble.error ??= /\[(程序(?:停在断点|执行到不认识|请求了复位).*?) \//.exec(e.text)?.[1];
		line += e.text;
		const lines = line.split(/\r?\n/);
		line = lines.pop()!;
		lines.filter(Boolean).forEach(print);
	} });
	const tasks: Array<{ t: number; run: () => void }> = [];
	script({ now: chip.now, press: chip.press, setAdc: chip.setAdc, setSensor: chip.setSensor, at: (t: number, run: () => void) => void tasks.push({ t, run }) } as unknown as Hardware);
	tasks.sort((a, b) => a.t - b.t);
	const until = config.until ?? 3000;
	while (chip.now() < until && !trouble.error) {
		while (tasks.length && tasks[0]!.t <= chip.now() + 0.001)
			tasks.shift()!.run();
		chip.run(Math.max(0.01, Math.min(10, (tasks[0]?.t ?? until) - chip.now(), until - chip.now())), 1e9);
	}
	return trouble.error ? { ok: false, error: trouble.error } : { ok: true };
}

export async function playTest(job: PlayJob, timeout = 60_000): Promise<PlayResult | undefined> {
	const { mjs, wasm, rp2040, avr } = await loadSimRuntime();
	const { compiled } = job;
	const spec = isMcu32(compiled?.chip) ? MCU32[compiled.chip] : undefined;
	const shared = `
const __name = f => f;
const { parentPort, workerData } = require('node:worker_threads');
const { job } = workerData;
const createI2cDevices = (${createI2cDevices.toString()});
const createTft = (${createTft.toString()});
const playThrough = (${playThrough.toString()});`;
	let code: string;
	let data: Record<string, unknown>;
	const dir = mkdtempSync(join(tmpdir(), 'magpie-play-'));
	if (compiled) {
		const bytes = new Uint8Array(Buffer.from(compiled.data, 'base64'));
		const image: FirmwareImage | { error: string } = spec ? readMcu32Firmware(bytes, 'program.hex', job.zh, spec) : readAvrFirmware(bytes, 'program.hex', job.zh);
		if ('error' in image) {
			rmSync(dir, { recursive: true, force: true });
			return { ok: false, problems: [image.error], seen: [] };
		}
		const module = spec ? spec.core === 'm0' ? rp2040 : undefined : avr;
		if (module)
			writeFileSync(join(dir, 'chip.mjs'), module);
		const more: ChipConfig = { strips: compiled.strips, ...compiled.clock && { clock: compiled.clock } };
		code = `${shared}
const createPinDevices = (${createPinDevices.toString()});
${spec
	? `const createRv32 = (${createRv32.toString()});
const createCortexM3 = (${createCortexM3.toString()});
const createMcu32 = (${createMcu32.toString()});
const create = (lib, image, config) => createMcu32(lib, image, config, { spec: workerData.spec, createDevices: createI2cDevices, createRv32, createCortexM3 });`
	: `const createAvr = (${createAvr.toString()});
const create = (lib, image, config) => createAvr(lib, image, config, createI2cDevices);`}
const playCompiled = (${playCompiled.toString()});
(async () => {
	const lib = workerData.module && await import(workerData.module);
	const run = (config, script, out) => playCompiled(c => create(lib, workerData.image, c), { ...workerData.more, kit: { createPinDevices, createTft } }, config, script, out);
	parentPort.postMessage(await playThrough(job, run));
})();`;
		data = { job, image, more, spec, module: module && pathToFileURL(join(dir, 'chip.mjs')).href };
	}
	else {
		writeFileSync(join(dir, 'micropython.mjs'), mjs);
		writeFileSync(join(dir, 'micropython.wasm'), Buffer.from(wasm, 'base64'));
		code = `${shared}
// 虚拟时钟只是让一让，不用真等：Windows 上 setTimeout 0 要 15 毫秒，这里一跑就是上千次
globalThis.setTimeout = (run, _ms, ...args) => setImmediate(run, ...args);
const createHardware = (${createHardware.toString()});
const pinTrouble = (${pinTrouble.toString()});
const runFirmware = (${runFirmware.toString()});
const prepareFirmware = (${prepareFirmware.toString()});
const mapTraceback = (${mapTraceback.toString()});
(async () => {
	const { loadMicroPython } = await import(workerData.mjs);
	let print = () => {};
	const mp = await loadMicroPython({ url: workerData.wasm, stdout: line => print(line), stderr: line => print(line) });
	const run = async (config, script, out) => {
		print = out;
		const hw = createHardware({ ...config, createDevices: createI2cDevices, createTft, pinTrouble: (pin, use) => pinTrouble(job.limits, pin, use, job.zh) });
		script(hw);
		return await runFirmware(mp, hw, job.firmware, workerData.shims, prepareFirmware, mapTraceback);
	};
	parentPort.postMessage(await playThrough(job, run));
})();`;
		data = { job, shims: PYTHON_SHIMS, mjs: pathToFileURL(join(dir, 'micropython.mjs')).href, wasm: join(dir, 'micropython.wasm') };
	}
	const worker = new Worker(code, { eval: true, workerData: data });
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await new Promise<PlayResult | undefined>((resolve, reject) => {
			timer = setTimeout(resolve, timeout, undefined);
			worker.once('message', resolve);
			worker.once('error', reject);
			worker.once('exit', () => resolve(undefined));
		});
	}
	finally {
		clearTimeout(timer);
		await worker.terminate();
		rmSync(dir, { recursive: true, force: true });
	}
}
