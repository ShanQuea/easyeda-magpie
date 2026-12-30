import type { Buffer } from 'node:buffer';
import type { SimRuntime } from './page';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);

export const bundleRp2040 = () => bundle('export { ConsoleLogger, I2CMode, LogLevel, Simulator, USBCDC } from \'rp2040js\';', 'rp2040js (MIT) https://github.com/wokwi/rp2040js');

export const bundleAvr = () => bundle('export * from \'avr8js\';', 'avr8js (MIT) https://github.com/wokwi/avr8js');

async function bundle(contents: string, credit: string): Promise<string> {
	const esbuild = await import('esbuild');
	const result = await esbuild.build({
		stdin: {
			contents,
			resolveDir: import.meta.dirname,
			loader: 'js',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		target: 'es2020',
		minify: true,
		write: false,
		legalComments: 'none',
		logLevel: 'silent',
	});
	return `/* ${credit} */\n${result.outputFiles[0]!.text}`;
}

/** MicroPython 的两个文件 */
export function micropythonFiles(): { mjs: Buffer; wasm: Buffer } {
	const dir = dirname(require.resolve('@micropython/micropython-webassembly-pyscript/package.json'));
	return { mjs: readFileSync(join(dir, 'micropython.mjs')), wasm: readFileSync(join(dir, 'micropython.wasm')) };
}

let cached: Promise<SimRuntime> | undefined;

export function loadSimRuntime(): Promise<SimRuntime> {
	cached ??= (async () => {
		const packed = join(import.meta.dirname, 'runtime', 'sim.json');
		if (existsSync(packed))
			return JSON.parse(readFileSync(packed, 'utf8')) as SimRuntime;
		const { mjs, wasm } = micropythonFiles();
		return { mjs: mjs.toString('utf8'), wasm: wasm.toString('base64'), rp2040: await bundleRp2040(), avr: await bundleAvr() };
	})();
	return cached.catch((error) => {
		cached = undefined;
		throw error;
	});
}

export type { BuildChip, Built, Target } from './arduino';
export { compileSketch, targetOf } from './arduino';
export type { Core, InstallProgress, Net } from './build-tools';
export { CORES, findArduinoCli, findTools, hasBuildTools, hasCore, installTools, removeTools, toolsHome } from './build-tools';
export { burn, type Burner, type BurnJob, type BurnOptions, type Burnt, canBurn, findBurners } from './burn';
export { playTest } from './playtest-node';
export { lanAddress, qrPage, qrSvg, sharePage } from './share';
