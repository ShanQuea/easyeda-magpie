import type { Core, Net, Tools } from './build-tools';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CORES, findTools, installLibraryFor } from './build-tools';
import { run } from './child';
import { mcu32Of } from './mcu32-chips';

export interface BuildChip { model: string; part?: string; clock?: number }

export interface Target {
	core: Core;
	board: string;
	options: Record<string, string>;
	/** 用调试器烧录时另加的选项 */
	probes?: Record<string, Record<string, string>>;
}

export function targetOf({ model, part = '', clock }: BuildChip): Target | undefined {
	if (model === 'atmega328p')
		return { core: 'avr', board: 'arduino:avr:uno', options: {} };
	const probes = { stlink: { upload_method: 'OpenOCDSTLink' }, daplink: { upload_method: 'OpenOCDDapLink' } };
	// 小芯片装不下，开链接时优化
	const small = { opt: 'oslto' };
	const found = /(?:F103|G030|V203|V003)([A-Z])(\w)/i.exec(part);
	const [pack, size] = [found?.[1]?.toUpperCase(), found?.[2]?.toUpperCase()];
	switch (mcu32Of(part) ?? model) {
		case 'stm32f103': return { core: 'stm32', board: `STMicroelectronics:stm32:GenF1`, options: { pnum: clock === 8e6 ? 'BLUEPILL_F103C8' : pack === 'R' ? 'GENERIC_F103R8TX' : 'GENERIC_F103C8TX' }, probes };
		case 'stm32f103xb': return { core: 'stm32', board: `STMicroelectronics:stm32:GenF1`, options: { pnum: clock === 8e6 ? 'BLUEPILL_F103CB' : pack === 'R' ? 'GENERIC_F103RBTX' : 'GENERIC_F103CBTX' }, probes };
		case 'stm32g030': return { core: 'stm32', board: `STMicroelectronics:stm32:GenG0`, options: { pnum: { K: 'GENERIC_G030K6TX', C: 'GENERIC_G030C6TX', J: 'GENERIC_G030J6MX' }[pack ?? ''] ?? 'GENERIC_G030F6PX', ...small }, probes };
		case 'stm32g030x8': return { core: 'stm32', board: `STMicroelectronics:stm32:GenG0`, options: { pnum: pack === 'K' ? 'GENERIC_G030K8TX' : 'GENERIC_G030C8TX' }, probes };
		// 72M 够用，内部时钟就能跑
		case 'ch32v203': return { core: 'ch32', board: 'WCH:ch32v:CH32V20x_EVT', options: { pnum: pack === 'G' ? 'CH32V203G8' : 'CH32V203C8', clock: '72MHz_HSI' } };
		case 'ch32v203x6': return { core: 'ch32', board: 'WCH:ch32v:CH32V20x_EVT', options: { pnum: pack === 'G' && size === '6' ? 'CH32V203G6' : 'CH32V203C6', clock: '72MHz_HSI', ...small } };
		case 'ch32v003': return { core: 'ch32', board: 'WCH:ch32v:CH32V00x_EVT', options: { pnum: 'CH32V003F4', ...small } };
		default: return undefined;
	}
}

export const fqbn = ({ board, options }: Target, extra: Record<string, string> = {}) => [board, Object.entries({ ...options, ...extra }).map(([k, v]) => `${k}=${v}`).join(',')].filter(Boolean).join(':');

export const printsDecimals = (sketch: string) => /%[-+#0]*(?:[1-9]\d*)?(?:\.(?:\d+|\*))?[efg]/i.test(sketch.replaceAll('%%', ''));

export function tidy(out: string, folder: string): string {
	const lines = out.replaceAll('\\', '/').replaceAll(`${folder.replaceAll('\\', '/')}/sketch/`, '').replaceAll(folder.replaceAll('\\', '/'), '').split(/\r?\n/).filter(l => l.trim() && !/plugin needed to handle lto/.test(l));
	const over = /region [`'"]?(\w+)[`'"]? overflowed by (\d+) bytes/.exec(out);
	if (over)
		return `${/ram/i.test(over[1]!) ? '内存' : '程序'}装不下，超出 ${(Number(over[2]) / 1024).toFixed(1)} KB (does not fit in ${over[1]})：换小一点的库、少用小数和大数组，或者换大一点的主控`;
	const errors = lines.filter(l => /error|no such file|not found|not installed|overflow/i.test(l) && !l.startsWith('Error during build'));
	return (errors.length ? errors : lines).slice(0, 12).join('\n').slice(0, 2000);
}

export type Built
	= | { hex: string; bytes?: number }
		| { error: string }
		/** 还没有这家的编译工具 */
		| { missing: Core; label: string; download: number; disk: number };

export interface CompileOptions extends Net {
	onProgress?: (what: string) => void;
	/** 编好以后趁文件还在接着干（烧录） */
	then?: (output: string, tools: Tools, target: Target) => Promise<void>;
	/** 测试用 */
	tools?: Tools;
}

/** 编一份程序。缺库就自己补上再编 */
export async function compileSketch(sketch: string, chip: BuildChip, options: CompileOptions = {}): Promise<Built> {
	const base = targetOf(chip);
	if (!base)
		return { error: `${chip.part ?? chip.model} 不用编译，或者还编不了` };
	const decimals = base.core !== 'avr' && printsDecimals(sketch);
	const target: Target = decimals && base.core === 'stm32' ? { ...base, options: { ...base.options, rtlib: 'nanofp' } } : base;
	const tools = options.tools ?? await findTools(target.core);
	if (!tools) {
		const { label, download, disk } = CORES[target.core];
		return { missing: target.core, label, download, disk };
	}
	await mkdir(tools.work, { recursive: true });
	const folder = await mkdtemp(join(tools.work, 'ino-'));
	try {
		const source = join(folder, 'sketch');
		const extra = join(folder, 'include');
		const output = join(folder, 'out');
		await mkdir(source);
		await mkdir(extra);
		// 主文件要和文件夹同名
		await writeFile(join(source, 'sketch.ino'), sketch);
		if (target.core !== 'avr')
			await writeFile(join(extra, 'wiring_private.h'), '#pragma once\n');
		const args = ['compile', '--fqbn', fqbn(target), '--jobs', '2', '--output-dir', output, '--no-color', ...target.core === 'avr' ? [] : ['--build-property', `compiler.cpp.extra_flags="-I${extra.replaceAll('\\', '/')}"`], ...decimals && target.core === 'ch32' ? ['--build-property', 'build.ch_extra_lib=-lprintfloat'] : [], source];
		const added = new Set<string>();
		for (;;) {
			const { status, out } = await run(tools.cli, [...tools.args, ...args], { timeout: 600_000 });
			if (status === 0) {
				await options.then?.(output, tools, target);
				const bytes = /uses (\d+) bytes/.exec(out)?.[1];
				return { hex: (await readFile(join(output, 'sketch.ino.hex'))).toString('base64'), ...bytes && { bytes: Number(bytes) } };
			}
			const header = /fatal error: ([\w.\-/]+\.h(?:pp)?): No such file/.exec(out)?.[1];
			if (header && !added.has(header) && added.size < 8) {
				added.add(header);
				options.onProgress?.(`补上 ${header} 这个库`);
				if (await installLibraryFor(header, tools, options))
					continue;
			}
			const error = tidy(out, folder) || `arduino-cli exited with ${status}`;
			return { error: decimals && /overflowed by/.test(out) ? `${error}。最占地方的是用 printf、dtostrf 印小数：改成乘 10 取整，整数和小数两截分开用 %d 印 (split into integers and print with %d)` : error };
		}
	}
	finally {
		await rm(folder, { recursive: true, force: true }).catch(() => {});
	}
}
