import type { PlayJob, PlayResult } from './playtest';
import { Buffer } from 'node:buffer';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { createHardware, runFirmware } from './engine';
import { createI2cDevices } from './i2c-devices';
import { loadSimRuntime } from './node';
import { playThrough } from './playtest';
import { PYTHON_SHIMS } from './python';
import { mapTraceback, prepareFirmware } from './transform';

export async function playTest(job: PlayJob, timeout = 60_000): Promise<PlayResult | undefined> {
	const { mjs, wasm } = await loadSimRuntime();
	const dir = mkdtempSync(join(tmpdir(), 'magpie-play-'));
	writeFileSync(join(dir, 'micropython.mjs'), mjs);
	writeFileSync(join(dir, 'micropython.wasm'), Buffer.from(wasm, 'base64'));
	const code = `
const __name = f => f;
const { parentPort, workerData } = require('node:worker_threads');
// 虚拟时钟只是让一让，不用真等：Windows 上 setTimeout 0 要 15 毫秒，这里一跑就是上千次
globalThis.setTimeout = (run, _ms, ...args) => setImmediate(run, ...args);
const createHardware = (${createHardware.toString()});
const createI2cDevices = (${createI2cDevices.toString()});
const runFirmware = (${runFirmware.toString()});
const prepareFirmware = (${prepareFirmware.toString()});
const mapTraceback = (${mapTraceback.toString()});
const playThrough = (${playThrough.toString()});
(async () => {
	const { loadMicroPython } = await import(workerData.mjs);
	let print = () => {};
	const mp = await loadMicroPython({ url: workerData.wasm, stdout: line => print(line), stderr: line => print(line) });
	const run = async (config, script, out) => {
		print = out;
		const hw = createHardware({ ...config, createDevices: createI2cDevices });
		script(hw);
		return await runFirmware(mp, hw, workerData.job.firmware, workerData.shims, prepareFirmware, mapTraceback);
	};
	parentPort.postMessage(await playThrough(workerData.job, run));
})();`;
	const worker = new Worker(code, { eval: true, workerData: { job, shims: PYTHON_SHIMS, mjs: pathToFileURL(join(dir, 'micropython.mjs')).href, wasm: join(dir, 'micropython.wasm') } });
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
