import type { BuildChip } from './arduino';
import type { Net } from './build-tools';
import type { BootOptions } from './ports';
import type { Serial, UsbDevice } from './serial';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { findTools, toolsHome } from './build-tools';
import { run } from './child';
import { mcu32Of } from './mcu32-chips';
import { enterRepl, flashCh32, flashStm32, hexToImage, inbox, putFiles, pythonOn, rebootAndListen } from './ports';
import { canSerial, openSerial, usbDevices } from './serial';

export type BurnWay = 'python' | 'uf2' | 'uno' | 'stm32-serial' | 'ch32-serial' | 'stlink' | 'daplink' | 'wchlink';

/** 一种现在就能用的烧录办法 */
export interface Burner {
	way: BurnWay;
	label: string;
	port?: string;
}

export interface BurnJob {
	chip: BuildChip;
	firmware: string;
	/** 编译好的 .hex，base64 */
	hex?: string;
	burner: Burner;
}

export interface BurnOptions extends Net {
	onProgress?: (what: string, part?: number) => void;
	/** 测试用 */
	open?: typeof openSerial;
	devices?: () => Promise<UsbDevice[]>;
	image?: Uint8Array;
}

export interface Burnt {
	/** 写完以后程序在串口里说的话 */
	said: string;
	notes: string[];
}

const PYTHON = 'https://micropython.org/resources/firmware/';
/** 官方固件：文件名、写到哪、校验 */
const FIRMWARE: Record<string, { file: string; at?: number; sha256: string; name: string }> = {
	'esp32': { name: 'ESP32', file: 'ESP32_GENERIC-20260824-v1.29.0.bin', at: 0x1000, sha256: 'e67ad6015a0a504c1fec9aa9bbf589d0432ed28e62546f4f8dd8a147f8bd95f6' },
	'esp32-s2': { name: 'ESP32-S2', file: 'ESP32_GENERIC_S2-20260824-v1.29.0.bin', at: 0x1000, sha256: 'c7e30ea6978437432cbb6233886a8037db766e84d6ae844acb6ed20d00cf5873' },
	'esp32-s3': { name: 'ESP32-S3', file: 'ESP32_GENERIC_S3-20260824-v1.29.0.bin', at: 0, sha256: '1dd9dcd27ba2d6a1cb7f7b49a063f46d3d807d68b0151161233920228285e300' },
	'esp32-c3': { name: 'ESP32-C3', file: 'ESP32_GENERIC_C3-20260824-v1.29.0.bin', at: 0, sha256: 'bf72ed9eb88ad3a8f49d02c3d371f9ea34c90a8a303aeb9e324d8efd4a2a655a' },
	'esp32-c6': { name: 'ESP32-C6', file: 'ESP32_GENERIC_C6-20260824-v1.29.0.bin', at: 0, sha256: '3688ba4e2c3949e639f5772e99fdb0efa1258b162a496133f78c108434195c89' },
	'rp2040': { name: 'RP2040', file: 'RPI_PICO-20260824-v1.29.0.uf2', sha256: 'e1160e602e277d85920adb5fe741435edccba9ba6ecadc85fdab75252eeff4e9' },
	'rp2350': { name: 'RP2350', file: 'RPI_PICO2-20260824-v1.29.0.uf2', sha256: '6bfc5d110f293870f60150468dfeec8aec5323b57415a0b9a86e6c334e876e93' },
};

type Family = 'esp' | 'rp' | 'uno' | 'stm32' | 'ch32';
function familyOf(model: string): Family | undefined {
	return model.startsWith('esp32') ? 'esp' : model.startsWith('rp2') ? 'rp' : model === 'atmega328p' ? 'uno' : model.startsWith('stm32') ? 'stm32' : model.startsWith('ch32') ? 'ch32' : undefined;
}

const BRIDGES = new Set(['1A86', '10C4', '0403', '067B']);
const WCH_LINK = new Set(['8010', '8012']);
const isBridge = (d: UsbDevice) => !!d.com && BRIDGES.has(d.vid) && !(d.vid === '1A86' && WCH_LINK.has(d.pid));

export const canBurn = (model: string): boolean => canSerial && !!familyOf(model);

export async function findBurners(chip: BuildChip, look: () => Promise<UsbDevice[]> = usbDevices): Promise<{ found: Burner[]; hint: string }> {
	const family = familyOf(chip.model);
	if (!family)
		return { found: [], hint: '这颗主控灵鹊还不会烧' };
	const devices = await look();
	const found: Burner[] = [];
	const port = (d: UsbDevice, way: BurnWay) => found.push({ way, port: d.com!, label: `${d.com}（${d.name.replace(/\s*\(COM\d+\)/i, '')}）` });
	const once = (way: BurnWay, label: string, has: boolean) => has && found.push({ way, label });
	if (family === 'esp') {
		devices.filter(d => d.com && d.vid === '303A').forEach(d => port(d, 'python'));
		devices.filter(isBridge).forEach(d => port(d, 'python'));
		return { found, hint: '用能传数据的 USB 线把板子插到电脑上；还是没有，就按住 BOOT 键再插一次' };
	}
	if (family === 'rp') {
		devices.filter(d => d.com && d.vid === '2E8A').forEach(d => port(d, 'python'));
		once('uf2', '下载模式的板子（U 盘）', devices.some(d => d.vid === '2E8A' && /^(?:0003|000F)$/.test(d.pid)));
		return { found, hint: '按住板上的 BOOTSEL 键，插上 USB 再松手' };
	}
	if (family === 'uno') {
		devices.filter(d => d.com && (d.vid === '2341' || isBridge(d))).forEach(d => port(d, 'uno'));
		return { found, hint: '用能传数据的 USB 线把板子插到电脑上' };
	}
	if (family === 'stm32') {
		once('stlink', 'ST-Link', devices.some(d => d.vid === '0483' && /^37(?:4|5)/.test(d.pid)));
		once('daplink', 'DAPLink', devices.some(d => /CMSIS-DAP|DAPLink/i.test(d.name)));
		devices.filter(isBridge).forEach(d => port(d, 'stm32-serial'));
		return { found, hint: '插上板子的 USB（板上要有 USB 转串口），或者接一个 ST-Link' };
	}
	once('wchlink', 'WCH-LinkE', devices.some(d => d.vid === '1A86' && d.pid === '8010'));
	if (chip.model !== 'ch32v003')
		devices.filter(isBridge).forEach(d => port(d, 'ch32-serial'));
	return { found, hint: chip.model === 'ch32v003' ? '接一个 WCH-LinkE（调成 RISC-V 模式）' : '插上板子的 USB（板上要有 USB 转串口），或者接一个 WCH-LinkE' };
}

async function fetchFirmware(model: string, { fetch: get = fetch, onProgress, image }: BurnOptions): Promise<Uint8Array> {
	if (image)
		return image;
	const { file, sha256, name } = FIRMWARE[model]!;
	const folder = join(homedir(), '.magpie', 'firmware');
	const path = join(folder, file);
	const good = (b: Buffer) => createHash('sha256').update(b).digest('hex') === sha256;
	if (existsSync(path)) {
		const kept = await readFile(path);
		if (good(kept))
			return kept;
	}
	onProgress?.(`下载 ${name} 的 MicroPython`);
	const res = await get(PYTHON + file).catch((error: Error) => {
		throw new Error(`MicroPython 固件没下下来（${error.message}），多半是网络问题，在设置里填上代理再试`);
	});
	if (!res.ok)
		throw new Error(`MicroPython 固件没下下来：HTTP ${res.status}`);
	const bytes = Buffer.from(await res.arrayBuffer());
	if (!good(bytes))
		throw new Error('MicroPython 固件下载坏了，再试一次');
	await mkdir(folder, { recursive: true });
	await writeFile(path, bytes);
	return bytes;
}

async function waitPort(fits: (d: UsbDevice) => boolean, options: BurnOptions, what: string, ms = 25_000): Promise<string> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		const found = (await (options.devices ?? usbDevices)()).find(d => d.com && fits(d));
		if (found)
			return found.com!;
		await sleep(800);
	}
	throw new Error(what);
}

/** 有的板子刚重启，口还没好：多试几次 */
async function openSoon(open: typeof openSerial, path: string): Promise<Serial> {
	for (let i = 0; ; i++) {
		try {
			return await open(path, 115200);
		}
		catch (error) {
			if (i >= 4)
				throw error;
			await sleep(1200);
		}
	}
}

/** esptool 要的那种串口 */
class WebPort {
	readable: ReadableStream<Uint8Array> | null = null;
	writable: WritableStream<Uint8Array> | null = null;
	private port?: Serial;
	private off?: () => void;
	private dtr = false;
	private rts = false;

	constructor(private readonly open_: () => Promise<Serial>, private readonly ids: { vid: string; pid: string }) {}

	getInfo() {
		return { usbVendorId: Number.parseInt(this.ids.vid, 16), usbProductId: Number.parseInt(this.ids.pid, 16) };
	}

	async open({ baudRate }: { baudRate: number }) {
		const port = this.port = await this.open_();
		if (baudRate !== 115200)
			await port.baud(baudRate);
		this.readable = new ReadableStream<Uint8Array>({ start: (c) => {
			this.off = port.onData(data => c.enqueue(data));
			void port.closed.then(() => {
				try {
					c.close();
				}
				catch {}
			});
		}, cancel: () => this.off?.() });
		this.writable = new WritableStream<Uint8Array>({ write: data => port.write(data) });
	}

	setSignals({ dataTerminalReady: dtr, requestToSend: rts }: { dataTerminalReady?: boolean; requestToSend?: boolean }) {
		this.dtr = dtr ?? this.dtr;
		this.rts = rts ?? this.rts;
		return this.port!.signals(this.dtr, this.rts);
	}

	setBaudRate(rate: number) {
		return this.port!.baud(rate);
	}

	async close() {
		await this.port?.close();
		this.port = undefined;
		this.readable = this.writable = null;
	}
}

async function installEsp(model: string, path: string, ids: { vid: string; pid: string }, options: BurnOptions): Promise<void> {
	const { at, name } = FIRMWARE[model]!;
	const data = new Uint8Array(await fetchFirmware(model, options));
	const { ESPLoader, Transport } = await import('esptool-js');
	const { onProgress } = options;
	const transport = new Transport(new WebPort(() => (options.open ?? openSerial)(path, 115200), ids) as never, false);
	Object.assign(transport, { trace: () => {} });
	let done = false;
	try {
		const loader = new ESPLoader({ transport, baudrate: ids.vid === '303A' ? 115200 : 460800, romBaudrate: 115200, terminal: { clean() {}, writeLine() {}, write() {} } });
		onProgress?.('连接板子');
		const chip = await loader.main().catch(() => {
			throw new Error('板子没有进下载模式：按住 BOOT 键，按一下复位键（或者重新插 USB），再松开 BOOT 键，然后再点一次烧录');
		});
		if (loader.chip.CHIP_NAME !== name)
			throw new Error(`板上是 ${chip.split(' (')[0]}，这个程序是给 ${name} 写的，没有写进去`);
		onProgress?.('先装上 MicroPython（只有第一次要装）', 0);
		await loader.writeFlash({ fileArray: [{ data, address: at! }], flashMode: 'keep', flashFreq: 'keep', flashSize: 'keep', eraseAll: true, compress: true, reportProgress: (_, written, total) => onProgress?.('先装上 MicroPython（只有第一次要装）', written / total) });
		await loader.after('hard_reset');
		done = true;
	}
	finally {
		await transport.disconnect().catch((error) => {
			if (!done)
				throw error;
		});
	}
}

async function copyUf2(model: string, options: BurnOptions): Promise<void> {
	const drive = 'DEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(l => `${l}:\\`).find(d => existsSync(`${d}INFO_UF2.TXT`));
	if (!drive)
		throw new Error('没找到下载模式的 U 盘：按住 BOOTSEL 键，重新插上 USB 再松手');
	const info = await readFile(`${drive}INFO_UF2.TXT`, 'utf8');
	const { name, file } = FIRMWARE[model]!;
	if (/RP2350/i.test(info) !== (model === 'rp2350'))
		throw new Error(`板上是 ${/RP2350/i.test(info) ? 'RP2350' : 'RP2040'}，这个程序是给 ${name} 写的，没有写进去`);
	await fetchFirmware(model, options);
	options.onProgress?.('先装上 MicroPython（只有第一次要装）');
	await copyFile(join(homedir(), '.magpie', 'firmware', file), join(drive, file)).catch((error: NodeJS.ErrnoException) => {
		if (existsSync(`${drive}INFO_UF2.TXT`))
			throw error;
	});
}

const SSD1306 = `import framebuf

class SSD1306(framebuf.FrameBuffer):
    def __init__(self, width, height, external_vcc=False):
        self.width = width
        self.height = height
        self.external_vcc = external_vcc
        self.pages = height // 8
        self.buffer = bytearray(self.pages * width)
        super().__init__(self.buffer, width, height, framebuf.MONO_VLSB)
        self.init_display()

    def init_display(self):
        com = 0x02 if self.width > 2 * self.height else 0x12
        pump = 0x10 if self.external_vcc else 0x14
        for c in (0xAE, 0x20, 0x00, 0x40, 0xA1, 0xA8, self.height - 1, 0xC8, 0xD3, 0x00, 0xDA, com,
                  0xD5, 0x80, 0xD9, 0xF1, 0xDB, 0x30, 0x81, 0xFF, 0xA4, 0xA6, 0x8D, pump, 0xAF):
            self.write_cmd(c)
        self.fill(0)
        self.show()

    def poweroff(self):
        self.write_cmd(0xAE)

    def poweron(self):
        self.write_cmd(0xAF)

    def contrast(self, c):
        self.write_cmd(0x81)
        self.write_cmd(c)

    def invert(self, i):
        self.write_cmd(0xA6 | (i & 1))

    def rotate(self, r):
        self.write_cmd(0xC0 | ((r & 1) << 3))
        self.write_cmd(0xA0 | (r & 1))

    def show(self):
        x = (128 - self.width) // 2
        for c in (0x21, x, x + self.width - 1, 0x22, 0, self.pages - 1):
            self.write_cmd(c)
        self.write_data(self.buffer)

class SSD1306_I2C(SSD1306):
    def __init__(self, width, height, i2c, addr=0x3C, external_vcc=False):
        self.i2c = i2c
        self.addr = addr
        self.temp = bytearray(2)
        super().__init__(width, height, external_vcc)

    def write_cmd(self, cmd):
        self.temp[0] = 0x80
        self.temp[1] = cmd
        self.i2c.writeto(self.addr, self.temp)

    def write_data(self, buf):
        self.i2c.writeto(self.addr, b'\\x40' + buf)

class SSD1306_SPI(SSD1306):
    def __init__(self, width, height, spi, dc, res, cs, external_vcc=False):
        import time
        self.spi = spi
        self.dc = dc
        self.cs = cs
        for p in (dc, res, cs):
            p.init(p.OUT, value=1)
        res(0)
        time.sleep_ms(10)
        res(1)
        super().__init__(width, height, external_vcc)

    def _send(self, dc, buf):
        self.dc(dc)
        self.cs(0)
        self.spi.write(buf)
        self.cs(1)

    def write_cmd(self, cmd):
        self._send(0, bytes([cmd]))

    def write_data(self, buf):
        self._send(1, buf)
`;

async function burnPython({ chip, firmware, burner }: BurnJob, options: BurnOptions): Promise<Burnt> {
	const { onProgress, open = openSerial } = options;
	const model = chip.model.replace(/^rp2350b$/, 'rp2350');
	const { name } = FIRMWARE[model]!;
	const notes: string[] = [];
	const rp = model.startsWith('rp');
	const mine = (d: UsbDevice) => d.vid === '2E8A' && !/^(?:0003|000F)$/.test(d.pid);
	let path = burner.port;
	if (burner.way === 'uf2') {
		await copyUf2(model, options);
		path = await waitPort(mine, options, 'MicroPython 装上了，但板子没有重新连上：拔下 USB 再插一次，然后再点一次烧录');
		notes.push('装了 MicroPython');
	}
	onProgress?.('连接板子');
	let port = await openSoon(open, path!);
	let box = inbox(port);
	try {
		if (!await enterRepl(port, box)) {
			if (rp)
				throw new Error('这块板子里还没有 MicroPython：按住 BOOTSEL 键，重新插上 USB 再松手，然后再点一次烧录');
			await port.close();
			const device = (await (options.devices ?? usbDevices)()).find(d => d.com === path);
			const ids = { vid: device?.vid ?? '0000', pid: device?.pid ?? '0000' };
			await installEsp(model, path!, ids, options);
			notes.push('装了 MicroPython');
			await sleep(1500);
			if (ids.vid === '303A')
				path = await waitPort(d => d.vid === '303A', options, 'MicroPython 装上了，但板子没有重新连上：拔下 USB 再插一次，然后再点一次烧录');
			port = await openSoon(open, path!);
			box = inbox(port);
			if (!await enterRepl(port, box, 12_000))
				throw new Error('MicroPython 装上了，但板子没有回应：按一下复位键，然后再点一次烧录');
		}
		const machine = await pythonOn(port, box);
		const on = /with\s+([\w-]+)/.exec(machine)?.[1] ?? machine;
		const plain = (s: string) => s.replace(/[^a-z0-9]/gi, '').toUpperCase();
		const same = name === 'ESP32' ? /^ESP32(?![SCH]|P4)/.test(plain(on)) : plain(on).startsWith(plain(name));
		if (!same)
			throw new Error(`板上是 ${on}，这个程序是给 ${name} 写的，没有写进去`);
		const files: Record<string, string> = {};
		if (/^\s*(?:from|import)\s+ssd1306\b/m.test(firmware))
			files['ssd1306.py'] = SSD1306;
		files['main.py'] = firmware;
		await putFiles(port, box, files, part => onProgress?.('写进板子', part));
		onProgress?.('重启，听它说几句');
		return { said: (await rebootAndListen(port, box, 2500)).slice(0, 2000), notes };
	}
	finally {
		box.off();
		await port.close().catch(() => {});
	}
}

function resetter(port: Serial): () => Promise<void> {
	let turn = 0;
	const ways: Array<Array<[boolean, boolean]>> = [[[false, true], [false, false]], [[true, false], [false, false]], [[true, true], [false, true]]];
	return async () => {
		for (const [dtr, rts] of ways[turn++ % ways.length]!) {
			await port.signals(dtr, rts);
			await sleep(40);
		}
	};
}

async function burnSerial({ chip, hex, burner }: BurnJob, options: BurnOptions): Promise<Burnt> {
	const { onProgress, open = openSerial } = options;
	const stm = burner.way === 'stm32-serial';
	const image = hexToImage(Buffer.from(hex!, 'base64').toString('latin1'), stm ? 0x08000000 : 0);
	const port = await open(burner.port!, 115200, stm ? 'even' : 'none');
	const box = inbox(port);
	try {
		onProgress?.('按住板上的 BOOT 键，等进度条动了再松手');
		const how: BootOptions = { patience: 25_000, reset: resetter(port), onProgress: part => onProgress?.(part < 0.7 ? '写进板子，可以松开 BOOT 键了' : '核对', part) };
		await (stm ? flashStm32(port, box, image, /g030/.test(mcu32Of(chip.part ?? '') ?? chip.model) ? 'STM32G030' : 'STM32F103', how) : flashCh32(port, box, image, how));
		await port.signals(false, false);
	}
	finally {
		box.off();
		await port.close().catch(() => {});
	}
	return { said: await listen(burner.port!, open, options), notes: [] };
}

/** 听板子在串口里说什么 */
async function listen(path: string, open: typeof openSerial, { onProgress }: BurnOptions, ms = 2500): Promise<string> {
	onProgress?.('听它说几句');
	const port = await openSoon(open, path);
	const box = inbox(port);
	await sleep(ms);
	const said = box.peek().toString('utf8');
	box.off();
	await port.close().catch(() => {});
	return said.replace(/\r/g, '').trim().slice(0, 2000);
}

async function withHex<T>(hex: string, work: (path: string) => Promise<T>): Promise<T> {
	const folder = join(toolsHome(), 'work');
	await mkdir(folder, { recursive: true });
	const path = join(folder, 'burn.hex');
	await writeFile(path, Buffer.from(hex, 'base64'));
	return work(path);
}

/** 支持包里自带的 openocd */
function openocd(vendor: string, tool: string): { exe: string; root: string } | undefined {
	for (const data of [join(toolsHome(), 'data'), join(process.env.LOCALAPPDATA ?? homedir(), 'Arduino15')]) {
		const folder = join(data, 'packages', vendor, 'tools', tool);
		for (const version of existsSync(folder) ? readdirSync(folder) : []) {
			const exe = join(folder, version, 'bin', process.platform === 'win32' ? 'openocd.exe' : 'openocd');
			if (existsSync(exe))
				return { exe, root: join(folder, version) };
		}
	}
	return undefined;
}

async function burnProbe({ chip, hex, burner }: BurnJob, { onProgress }: BurnOptions): Promise<Burnt> {
	const wch = burner.way === 'wchlink';
	const tool = wch ? openocd('WCH', 'openocd-wch') : openocd('STMicroelectronics', 'xpack-openocd');
	if (!tool)
		throw new Error(`没有 ${burner.label} 的烧录工具，先试玩一次，让灵鹊把编译工具装上`);
	onProgress?.('写进板子');
	const { status, out } = await withHex(hex!, (path) => {
		const file = path.replaceAll('\\', '/');
		const args = wch
			? ['-f', join(tool.root, 'bin', 'wch-riscv.cfg'), '-c', 'init', '-c', 'halt', '-c', `program {${file}} verify; wlink_reset_resume; exit;`]
			: ['-s', join(tool.root, 'openocd', 'scripts'), '-f', `interface/${burner.way === 'stlink' ? 'stlink' : 'cmsis-dap'}.cfg`, ...burner.way === 'daplink' ? ['-c', 'transport select swd'] : [], '-c', 'set CPUTAPID 0', '-f', `target/${/g030/.test(chip.model) ? 'stm32g0x' : 'stm32f1x'}.cfg`, '-c', `program {${file}} verify reset exit`];
		return run(tool.exe, args, { timeout: 90_000 });
	});
	if (status !== 0) {
		const why = /open failed|unable to find|No device|no adapter/i.test(out) ? `没连上 ${burner.label}，拔下来重新插一次` : /unknown code|target voltage|not halted|unable to connect|Error connecting|init mode failed/i.test(out) ? `${burner.label} 连上了，但没找到芯片：看看那几根线有没有接反、板子有没有电` : out.split(/\r?\n/).filter(l => /error/i.test(l)).slice(-3).join('\n');
		throw new Error(why || '没写进去');
	}
	return { said: '', notes: [] };
}

async function burnUno({ hex, burner }: BurnJob, options: BurnOptions): Promise<Burnt> {
	const { onProgress, open = openSerial } = options;
	const tools = await findTools('avr');
	if (!tools)
		throw new Error('还没有 Arduino 的编译工具，先试玩一次，让灵鹊装上');
	let out = '';
	for (const fqbn of ['arduino:avr:uno', 'arduino:avr:nano:cpu=atmega328old']) {
		onProgress?.('写进板子');
		const ran = await withHex(hex!, path => run(tools.cli, [...tools.args, 'upload', '-p', burner.port!, '--fqbn', fqbn, '--input-file', path], { timeout: 60_000 }));
		if (ran.status === 0)
			return { said: await listen(burner.port!, open, options), notes: [] };
		out = ran.out;
	}
	throw new Error(/denied|拒绝|busy/i.test(out) ? `${burner.port} 正被别的软件占着（串口助手、Arduino IDE 之类），关掉它再试` : /not in sync|programmer is not responding|timed? ?out/i.test(out) ? '板子没有回应：新的 ATmega328P 要先烧一次引导程序；已经烧过的，看看选的是不是这块板子的口' : out.trim().split(/\r?\n/).slice(-3).join('\n'));
}

export async function burn(job: BurnJob, options: BurnOptions = {}): Promise<Burnt> {
	const { way } = job.burner;
	if (way === 'python' || way === 'uf2')
		return burnPython(job, options);
	if (!job.hex)
		throw new Error('程序还没编译好');
	return way === 'uno' ? burnUno(job, options) : way === 'stm32-serial' || way === 'ch32-serial' ? burnSerial(job, options) : burnProbe(job, options);
}
