import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import process from 'node:process';
import { run } from './child';

export type Core = 'avr' | 'stm32' | 'ch32';

export interface CoreInfo {
	id: string;
	/** 给人看的名字 */
	label: string;
	/** 大概要下多少、装好占多少，MB */
	download: number;
	disk: number;
	index?: string;
	spare?: string;
}

export const CORES: Record<Core, CoreInfo> = {
	avr: { id: 'arduino:avr', label: 'Arduino', download: 50, disk: 250 },
	stm32: { id: 'STMicroelectronics:stm32', label: 'STM32', download: 390, disk: 2200, index: 'https://github.com/stm32duino/BoardManagerFiles/raw/main/package_stmicroelectronics_index.json', spare: 'STM32_SVD' },
	ch32: { id: 'WCH:ch32v', label: 'CH32', download: 240, disk: 1000, index: 'https://raw.githubusercontent.com/openwch/board_manager_files/main/package_ch32v_index.json' },
};

const VERSION = '1.6.1';
const PACKAGES: Record<string, { file: string; sha256: string }> = {
	'win32-x64': { file: 'Windows_64bit.zip', sha256: 'af2575009a30a0e7963985322857c8ec2439f8ed026c06f293219ee314f99d87' },
	'linux-x64': { file: 'Linux_64bit.tar.gz', sha256: 'dfc19ec8da960ac5ab8b527a8964ce1ba9252b29bf025971c496efc3294f24c4' },
	'darwin-x64': { file: 'macOS_64bit.tar.gz', sha256: 'b8573ef13a7bac853028d70dcb286df98ca925f5f747c03f3f3adebf012c8271' },
	'darwin-arm64': { file: 'macOS_ARM64.tar.gz', sha256: 'cd697d98d9ae4453e20d3858cb10526180a6cf1d56bf410894ffaee74a8e1c72' },
};

export interface Net {
	/** 代理地址，没有就直连 */
	proxy?: string;
	fetch?: typeof fetch;
}

/** 一套能用的 arduino-cli */
export interface Tools {
	cli: string;
	args: string[];
	/** 灵鹊自己的那套：能替用户补库 */
	own: boolean;
	/** 编译时放临时文件的地方 */
	work: string;
}

export function toolsHome(): string {
	const { env } = process;
	if (env.MAGPIE_TOOLS)
		return env.MAGPIE_TOOLS;
	const home = join(homedir(), '.magpie', 'arduino');
	return process.platform === 'win32' && /[^\x20-\x7E]/.test(home) ? join(env.ProgramData ?? 'C:\\ProgramData', 'magpie', 'arduino') : home;
}

const exe = process.platform === 'win32' ? 'arduino-cli.exe' : 'arduino-cli';

function ownTools(home = toolsHome()): Tools {
	return { cli: join(home, exe), args: ['--config-file', join(home, 'arduino-cli.yaml')], own: true, work: join(home, 'work') };
}

/** 自己那套里装好了这个支持包没有 */
export function hasCore(core: Core, home = toolsHome()): boolean {
	const [vendor, arch] = CORES[core].id.split(':') as [string, string];
	const folder = join(home, 'data', 'packages', vendor, 'hardware', arch);
	// 装到一半断了的不算：装完才写这个记号
	return existsSync(join(home, exe)) && existsSync(join(home, `${core}.ok`)) && existsSync(folder) && readdirSync(folder).length > 0;
}

const BUNDLED = join('resources', 'app', 'lib', 'backend', 'resources');

async function fromRegistry(): Promise<string[]> {
	const found: string[] = [];
	for (const root of ['HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall']) {
		const { out } = await run('reg', ['query', root, '/s', '/f', 'Arduino IDE', '/d'], { timeout: 8000 }).catch(() => ({ out: '' }));
		for (const [, path] of out.matchAll(/REG_(?:EXPAND_)?SZ\s+"?([A-Z]:\\[^"\r\n]+?\.exe)/gi))
			found.push(dirname(path!));
		for (const [, folder] of out.matchAll(/InstallLocation\s+REG_(?:EXPAND_)?SZ\s+"?([A-Z]:\\[^"\r\n]+)/gi))
			found.push(folder!.trim());
	}
	return found;
}

let known: Promise<string | undefined> | undefined;

export function findArduinoCli(): Promise<string | undefined> {
	known ??= (async () => {
		const { env } = process;
		const direct = [env.MAGPIE_ARDUINO_CLI, ...(env.PATH ?? '').split(delimiter).filter(Boolean).map(p => join(p, exe))].find(p => p && existsSync(p));
		if (direct)
			return direct;
		const homes = process.platform === 'win32'
			? [env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', 'Arduino IDE'), env.ProgramFiles && join(env.ProgramFiles, 'Arduino IDE'), ...await fromRegistry()]
			: process.platform === 'darwin'
				? ['/Applications/Arduino IDE.app/Contents', join(homedir(), 'Applications/Arduino IDE.app/Contents')]
				: ['/opt/arduino-ide', '/usr/share/arduino-ide'];
		return homes.flatMap(h => h ? [join(h, BUNDLED, exe), join(h, 'Resources', 'app', 'lib', 'backend', 'resources', exe)] : []).find(p => existsSync(p));
	})();
	return known;
}

let listed: { at: number; out: Promise<string> } | undefined;

function coresOf(cli: string): Promise<string> {
	if (!listed || Date.now() - listed.at > 60_000)
		listed = { at: Date.now(), out: run(cli, ['core', 'list'], { timeout: 30_000 }).then(({ status, out }) => (status === 0 ? out.toLowerCase() : ''), () => '') };
	return listed.out;
}

export async function findTools(core: Core): Promise<Tools | undefined> {
	if (hasCore(core))
		return ownTools();
	const cli = await findArduinoCli();
	if (!cli)
		return undefined;
	return (await coresOf(cli)).includes(CORES[core].id.toLowerCase()) ? { cli, args: [], own: false, work: join(toolsHome(), 'work') } : undefined;
}

/** 这家的程序现在能不能编 */
export const hasBuildTools = async (core: Core): Promise<boolean> => !!await findTools(core);

export interface InstallProgress {
	/** 正在做什么 */
	what: string;
	/** 0 到 1，不知道就没有 */
	part?: number;
}

export interface InstallOptions extends Net {
	onProgress?: (p: InstallProgress) => void;
	signal?: AbortSignal;
}

async function fetchCli(home: string, options: InstallOptions): Promise<void> {
	if (existsSync(join(home, exe)))
		return;
	const pack = PACKAGES[`${process.platform}-${process.arch}`];
	if (!pack)
		throw new Error(`没有适合这台电脑的编译工具（${process.platform} ${process.arch}）`);
	options.onProgress?.({ what: '下载编译工具' });
	const res = await (options.fetch ?? fetch)(`https://downloads.arduino.cc/arduino-cli/arduino-cli_${VERSION}_${pack.file}`, { signal: options.signal });
	if (!res.ok)
		throw new Error(`下载编译工具失败：HTTP ${res.status}`);
	const bytes = new Uint8Array(await res.arrayBuffer());
	if (createHash('sha256').update(bytes).digest('hex') !== pack.sha256)
		throw new Error('下载到的编译工具不完整，再试一次');
	const file = join(home, `cli-${pack.file}`);
	await writeFile(file, bytes);
	const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
	const { status, out } = await run(tar, ['-xf', file, '-C', home, exe], { timeout: 60_000 });
	await rm(file, { force: true });
	if (status !== 0)
		throw new Error(`解不开编译工具：${out.slice(0, 200)}`);
	if (process.platform !== 'win32')
		await chmod(join(home, exe), 0o755);
}

const proxied = (net: Net): Record<string, string> => net.proxy ? { ARDUINO_NETWORK_PROXY: net.proxy, HTTPS_PROXY: net.proxy, HTTP_PROXY: net.proxy } : {};

const reason = (out: string) => out.split(/\r?\n|\r/).map(l => l.trim()).filter(l => /error|fail|timeout|refused|unable|forbidden/i.test(l)).slice(-3).join('\n').slice(0, 500);

export async function installTools(core: Core, options: InstallOptions = {}): Promise<void> {
	const home = toolsHome();
	const info = CORES[core];
	await mkdir(join(home, 'work'), { recursive: true });
	await fetchCli(home, options);
	const path = (name: string) => JSON.stringify(join(home, name).replaceAll('\\', '/'));
	await writeFile(join(home, 'arduino-cli.yaml'), [
		'board_manager:',
		'    additional_urls:',
		...Object.values(CORES).flatMap(c => c.index ? [`        - ${c.index}`] : []),
		'build_cache:',
		`    path: ${path('cache')}`,
		'directories:',
		`    data: ${path('data')}`,
		`    downloads: ${path('data/staging')}`,
		`    user: ${path('user')}`,
		'updater:',
		'    enable_notification: false',
		'',
	].join('\n'));
	const { cli, args } = ownTools(home);
	const env = proxied(options);
	options.onProgress?.({ what: '取芯片目录' });
	const index = await run(cli, [...args, 'core', 'update-index', '--no-color'], { timeout: 180_000, env, signal: options.signal });
	if (options.signal?.aborted)
		throw new Error('已停下');
	if (index.status !== 0 && !existsSync(join(home, 'data', 'package_index.json')))
		throw new Error(`取不到芯片目录：${reason(index.out)}`);
	const what = `下载 ${info.label} 的编译器`;
	const got = await run(cli, [...args, 'core', 'install', info.id, '--skip-post-install', '--no-color'], {
		timeout: 3_600_000,
		env,
		signal: options.signal,
		onText: (text) => {
			const at = [...text.matchAll(/([\d.]+) ([KM])iB \/ ([\d.]+) ([KM])iB/g)].at(-1);
			if (at) {
				const size = (n: string, unit: string) => Number(n) * (unit === 'K' ? 1 / 1024 : 1);
				const total = size(at[3]!, at[4]!);
				options.onProgress?.({ what: `${what}（这一件 ${total.toFixed(0)} MB）`, part: Math.min(1, size(at[1]!, at[2]!) / total) });
			}
			else if (/Installing/i.test(text)) {
				options.onProgress?.({ what: `解开 ${info.label} 的编译器，要一两分钟` });
			}
		},
	});
	if (options.signal?.aborted)
		throw new Error('已停下');
	if (got.status !== 0)
		throw new Error(`${info.label} 的编译器没装上：${reason(got.out) || got.out.slice(-300)}`);
	if (info.spare) {
		const folder = join(home, 'data', 'packages', info.id.split(':')[0]!, 'tools', info.spare);
		for (const version of existsSync(folder) ? readdirSync(folder) : []) {
			await rm(join(folder, version), { recursive: true, force: true });
			await mkdir(join(folder, version), { recursive: true });
		}
	}
	await rm(join(home, 'data', 'staging'), { recursive: true, force: true });
	await writeFile(join(home, `${core}.ok`), new Date().toISOString());
}

export async function removeTools(core: Core, home = toolsHome()): Promise<void> {
	const gone = { recursive: true, force: true, maxRetries: 5, retryDelay: 300 };
	await rm(join(home, `${core}.ok`), { force: true });
	await rm(join(home, 'data', 'packages', CORES[core].id.split(':')[0]!), gone);
	if (!(Object.keys(CORES) as Core[]).some(c => hasCore(c, home)))
		await rm(join(home, 'cache'), gone);
}

const LIBRARIES: Record<string, string> = {
	'Adafruit_NeoPixel.h': 'Adafruit NeoPixel',
	'Adafruit_SSD1306.h': 'Adafruit SSD1306',
	'Adafruit_GFX.h': 'Adafruit GFX Library',
	'Adafruit_ST7789.h': 'Adafruit ST7735 and ST7789 Library',
	'Adafruit_ST7735.h': 'Adafruit ST7735 and ST7789 Library',
	'Adafruit_MPU6050.h': 'Adafruit MPU6050',
	'Adafruit_AHTX0.h': 'Adafruit AHTX0',
	'Adafruit_BME280.h': 'Adafruit BME280 Library',
	'Adafruit_Sensor.h': 'Adafruit Unified Sensor',
	'DHT.h': 'DHT sensor library',
	'Servo.h': 'Servo',
	'RTClib.h': 'RTClib',
	'AS5600.h': 'AS5600',
	'U8g2lib.h': 'U8g2',
	'FastLED.h': 'FastLED',
	'OneWire.h': 'OneWire',
	'DallasTemperature.h': 'DallasTemperature',
	'PID_v1.h': 'PID',
	'SimpleFOC.h': 'Simple FOC',
};

export async function installLibraryFor(header: string, tools: Tools, net: Net = {}): Promise<boolean> {
	if (!tools.own)
		return false;
	const env = proxied(net);
	const cli = (...args: string[]) => run(tools.cli, [...tools.args, ...args], { timeout: 180_000, env });
	let name = LIBRARIES[header];
	if (!name) {
		const { out } = await cli('lib', 'search', header.replace(/\.h(?:pp)?$/, ''), '--json', '--omit-releases-details');
		const list = (() => {
			try {
				return (JSON.parse(out.slice(out.indexOf('{'))) as { libraries?: Array<{ name: string; latest?: { provides_includes?: string[] } }> }).libraries ?? [];
			}
			catch {
				return [];
			}
		})();
		// 有的库没登记头文件，名字对得上也算
		const plain = (text: string) => text.replace(/\.h(?:pp)?$/, '').replace(/[^a-z0-9]/gi, '').toLowerCase();
		name = (list.filter(l => l.latest?.provides_includes?.includes(header)).sort((a, b) => a.name.length - b.name.length)[0] ?? list.find(l => plain(l.name) === plain(header)))?.name;
	}
	if (!name)
		return false;
	return (await cli('lib', 'install', name)).status === 0;
}
