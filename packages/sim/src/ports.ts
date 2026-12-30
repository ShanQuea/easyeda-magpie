import type { Serial } from './serial';
import { Buffer } from 'node:buffer';
import { setTimeout as sleep } from 'node:timers/promises';

/** 把收到的东西攒起来，按需要取 */
export function inbox(port: Pick<Serial, 'onData'>) {
	let held = Buffer.alloc(0);
	let wake: (() => void) | undefined;
	const off = port.onData((data) => {
		held = Buffer.concat([held, data]);
		wake?.();
	});
	const wait = (ms: number) => new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, ms);
		wake = () => {
			clearTimeout(timer);
			resolve();
		};
	});
	return {
		off,
		clear: () => void (held = Buffer.alloc(0)),
		peek: () => held,
		take: async (n: number, ms: number): Promise<Buffer | undefined> => {
			const end = Date.now() + ms;
			while (held.length < n) {
				if (Date.now() >= end)
					return undefined;
				await wait(end - Date.now());
			}
			const out = held.subarray(0, n);
			held = held.subarray(n);
			return out;
		},
		until: async (mark: string, ms: number): Promise<string | undefined> => {
			const end = Date.now() + ms;
			for (;;) {
				const at = held.indexOf(mark);
				if (at >= 0) {
					const out = held.subarray(0, at + mark.length).toString('utf8');
					held = held.subarray(at + mark.length);
					return out;
				}
				if (Date.now() >= end)
					return undefined;
				await wait(end - Date.now());
			}
		},
	};
}

export type Inbox = ReturnType<typeof inbox>;

export async function enterRepl(port: Serial, box: Inbox, ms = 3000): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		box.clear();
		await port.write(Buffer.from('\r\x03\x03'));
		await sleep(80);
		await port.write(Buffer.from('\r\x01'));
		if (await box.until('raw REPL; CTRL-B to exit\r\n>', 700))
			return true;
	}
	return false;
}

async function exec(port: Serial, box: Inbox, code: string, ms = 10_000): Promise<string> {
	const bytes = Buffer.from(code);
	// 板子的接收缓冲小，慢慢送
	for (let i = 0; i < bytes.length; i += 128) {
		await port.write(bytes.subarray(i, i + 128));
		await sleep(6);
	}
	await port.write(Buffer.from('\x04'));
	if (!await box.until('OK', ms))
		throw new Error('板子没有回应');
	const out = await box.until('\x04', ms);
	const error = await box.until('\x04', ms);
	if (out === undefined || error === undefined || !await box.until('>', ms))
		throw new Error('板子没有回应');
	if (error.length > 1)
		throw new Error(error.slice(0, -1).trim().split('\n').at(-1));
	return out.slice(0, -1);
}

/** 板子自己报的型号 */
export const pythonOn = async (port: Serial, box: Inbox): Promise<string> => (await exec(port, box, 'import os\nprint(os.uname().machine)')).trim();

/** 存几个文件，存完读一遍长度和校验核对 */
export async function putFiles(port: Serial, box: Inbox, files: Record<string, string>, onProgress?: (part: number) => void): Promise<void> {
	const all = Object.entries(files).map(([name, text]) => ({ name, bytes: Buffer.from(text) }));
	const total = all.reduce((n, f) => n + f.bytes.length, 0);
	let done = 0;
	for (const { name, bytes } of all) {
		await exec(port, box, `import binascii\nf=open(${JSON.stringify(name)},'wb')\nw=lambda s:f.write(binascii.a2b_base64(s))`);
		for (let i = 0; i < bytes.length; i += 384) {
			await exec(port, box, `w(b'${bytes.subarray(i, i + 384).toString('base64')}')`);
			done += Math.min(384, bytes.length - i);
			onProgress?.(done / total);
		}
		let sum = 0;
		for (const b of bytes)
			sum = (sum * 31 + b) % 1000003;
		const back = await exec(port, box, `f.close()\nn=0\ns=0\nwith open(${JSON.stringify(name)},'rb') as f:\n while True:\n  b=f.read(256)\n  if not b: break\n  n+=len(b)\n  for c in b: s=(s*31+c)%1000003\nprint(n,s)`, 20_000);
		if (back.trim() !== `${bytes.length} ${sum}`)
			throw new Error(`${name} 存进去不对，再试一次`);
	}
}

/** 软重启，程序从头跑，听它说几句 */
export async function rebootAndListen(port: Serial, box: Inbox, ms: number): Promise<string> {
	box.clear();
	await port.write(Buffer.from('\x02'));
	await sleep(100);
	box.clear();
	await port.write(Buffer.from('\x04'));
	await sleep(ms);
	return box.peek().toString('utf8').replace(/\r/g, '').replace(/^[\s\S]*?soft reboot\n?/, '').trim();
}

const ACK = 0x79;
const NACK = 0x1F;

export interface BootOptions {
	onProgress?: (part: number) => void;
	reset?: () => Promise<void>;
	/** 等用户按住 BOOT 键等多久 */
	patience?: number;
}

/** 芯片编号：只列灵鹊认得的 */
const STM32_IDS: Record<number, string> = { 0x410: 'STM32F103', 0x412: 'STM32F103x6', 0x414: 'STM32F103xE', 0x466: 'STM32G030/G031', 0x460: 'STM32G070/G071' };

export async function flashStm32(port: Serial, box: Inbox, image: Uint8Array, expect: string, options: BootOptions = {}): Promise<{ chip: string }> {
	const acked = async (what: string, ms = 2000) => {
		const got = (await box.take(1, ms))?.[0];
		if (got !== ACK)
			throw new Error(got === NACK ? `${what}：芯片不肯，可能开了读保护` : `${what}：芯片没有回应`);
	};
	const send = (...bytes: number[]) => port.write(Uint8Array.from(bytes));
	const command = async (code: number, what: string) => {
		await send(code, code ^ 0xFF);
		await acked(what);
	};
	const checked = (bytes: number[]) => [...bytes, bytes.reduce((a, b) => a ^ b, 0)];
	const address = (at: number) => checked([(at >>> 24) & 255, (at >>> 16) & 255, (at >>> 8) & 255, at & 255]);

	const end = Date.now() + (options.patience ?? 15_000);
	let ready = false;
	while (!ready && Date.now() < end) {
		await options.reset?.();
		await sleep(60);
		box.clear();
		await send(0x7F);
		const got = (await box.take(1, 400))?.[0];
		ready = got === ACK || got === NACK;
	}
	if (!ready)
		throw new Error('芯片没有进下载模式：按住板上的 BOOT 键别松，再点一次烧录');
	box.clear();
	await command(0x02, '认芯片');
	const id = await box.take(3, 1000);
	await acked('认芯片');
	const pid = id ? (id[1]! << 8) | id[2]! : 0;
	const chip = STM32_IDS[pid] ?? `0x${pid.toString(16)}`;
	if (!chip.startsWith(expect.slice(0, 9)))
		throw new Error(`板上是 ${chip}，这个程序是给 ${expect} 编的，没有写进去`);
	await command(0x00, '问版本');
	const count = (await box.take(1, 1000))?.[0] ?? 0;
	const known = await box.take(count + 1, 1000);
	await acked('问版本');
	if (known?.includes(0x44)) {
		await command(0x44, '擦除');
		await send(0xFF, 0xFF, 0x00);
	}
	else {
		await command(0x43, '擦除');
		await send(0xFF, 0x00);
	}
	await acked('擦除', 40_000);
	const BASE = 0x08000000;
	const padded = new Uint8Array(Math.ceil(image.length / 4) * 4).fill(0xFF);
	padded.set(image);
	const blocks = Math.ceil(padded.length / 256);
	for (let i = 0; i < blocks; i++) {
		const part = padded.subarray(i * 256, i * 256 + 256);
		await command(0x31, '写入');
		await send(...address(BASE + i * 256));
		await acked('写入');
		await send(...checked([part.length - 1, ...part]));
		await acked('写入');
		options.onProgress?.((i + 1) / blocks * 0.7);
	}
	for (let i = 0; i < blocks; i++) {
		const part = padded.subarray(i * 256, i * 256 + 256);
		await command(0x11, '核对');
		await send(...address(BASE + i * 256));
		await acked('核对');
		await send(part.length - 1, (part.length - 1) ^ 0xFF);
		await acked('核对');
		const back = await box.take(part.length, 3000);
		if (!back?.equals(part))
			throw new Error('写进去的和读出来的不一样，再试一次');
		options.onProgress?.(0.7 + (i + 1) / blocks * 0.3);
	}
	await command(0x21, '启动程序');
	await send(...address(BASE));
	await acked('启动程序');
	return { chip };
}

export async function flashCh32(port: Serial, box: Inbox, image: Uint8Array, options: BootOptions = {}): Promise<{ chip: string }> {
	const u32 = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
	const ask = async (code: number, body: number[], ms = 1500): Promise<Buffer | undefined> => {
		const raw = [code, body.length & 255, body.length >> 8, ...body];
		box.clear();
		await port.write(Uint8Array.from([0x57, 0xAB, ...raw, raw.reduce((a, b) => a + b, 0) & 255]));
		const end = Date.now() + ms;
		// 复位前后线上会有杂音，找到帧头再读
		while (Date.now() < end) {
			const first = (await box.take(1, end - Date.now()))?.[0];
			if (first === undefined)
				return undefined;
			if (first !== 0x55 || (await box.take(1, 200))?.[0] !== 0xAA)
				continue;
			const head = await box.take(4, 500);
			const rest = head && await box.take(head.readUInt16LE(2) + 1, 1000);
			if (!head || !rest)
				return undefined;
			const all = Buffer.concat([head, rest]);
			const sum = all.subarray(0, -1).reduce((a, b) => a + b, 0) & 255;
			if (sum !== all.at(-1) || head[0] !== code)
				continue;
			return head[1] ? undefined : rest.subarray(0, -1);
		}
		return undefined;
	};
	const need = async (what: string, code: number, body: number[], ms?: number) => {
		const got = await ask(code, body, ms);
		if (!got)
			throw new Error(`${what}：芯片没有回应`);
		return got;
	};
	const hello = async (): Promise<{ id: number; config: Buffer }> => {
		const end = Date.now() + (options.patience ?? 15_000);
		while (Date.now() < end) {
			await options.reset?.();
			await sleep(60);
			const got = await ask(0xA1, [0, 0, ...Buffer.from('MCU ISP & WCH.CN')], 400);
			if (!got)
				continue;
			if (got[1] !== 0x19)
				throw new Error('板上的芯片不是 CH32V20x，这个程序没有写进去');
			return { id: got[0]!, config: (await need('读配置', 0xA7, [0x1F, 0])).subarray(2) };
		}
		throw new Error('芯片没有进下载模式：按住板上的 BOOT 键别松，再点一次烧录');
	};
	let { id, config } = await hello();
	if (config[0] !== 0xA5) {
		const next = [...config.subarray(0, 12)];
		[next[0], next[1]] = [0xA5, 0x5A];
		next.fill(0xFF, 8, 12);
		await need('解开写保护', 0xA8, [0x07, 0, ...next], 5000);
		await ask(0xA2, [1]);
		await sleep(300);
		({ id, config } = await hello());
	}
	const uid = config.subarray(16);
	const sum = uid.reduce((a, b) => a + b, 0) & 255;
	const key = Array.from({ length: 8 }, (_, i) => (i === 7 ? (sum + id) & 255 : sum));
	const lock = async () => {
		const got = await need('对密钥', 0xA3, Array.from({ length: 30 }, () => 0));
		if (got[0] !== (key.reduce((a, b) => a + b, 0) & 255))
			throw new Error('对密钥：和芯片对不上，再试一次');
	};
	const CHUNK = 56;
	const padded = new Uint8Array(Math.ceil(image.length / 8) * 8).fill(0xFF);
	padded.set(image);
	const walk = async (code: number, what: string, from: number, share: number) => {
		for (let at = 0; at < padded.length; at += CHUNK) {
			const part = padded.subarray(at, at + CHUNK);
			const got = await need(what, code, [...u32(at), 0, ...part.map((b, i) => b ^ key[i % 8]!)]);
			if (got[0])
				throw new Error(`${what}：第 ${at} 字节不对，再试一次`);
			options.onProgress?.(from + (at + part.length) / padded.length * share);
		}
	};
	await lock();
	await need('擦除', 0xA4, u32(Math.max(8, Math.ceil(padded.length / 1024))), 10_000);
	await walk(0xA5, '写入', 0, 0.7);
	// 空的一包：告诉它写完了
	await need('写入', 0xA5, [...u32(padded.length), 0]);
	await lock();
	await walk(0xA6, '核对', 0.7, 0.3);
	await ask(0xA2, [0]);
	return { chip: 'CH32V203' };
}

export function hexToImage(hex: string, base: number): Uint8Array {
	let high = 0;
	const parts: Array<[number, number[]]> = [];
	for (const line of hex.split(/\r?\n/)) {
		if (!line.startsWith(':'))
			continue;
		const rec = Array.from({ length: (line.length - 1) >> 1 }, (_, i) => Number.parseInt(line.slice(1 + 2 * i, 3 + 2 * i), 16));
		const data = rec.slice(4, 4 + rec[0]!);
		if (rec[3] === 0)
			parts.push([high + ((rec[1]! << 8) | rec[2]!) - base, data]);
		else if (rec[3] === 2)
			high = ((data[0]! << 8) | data[1]!) * 16;
		else if (rec[3] === 4)
			high = ((data[0]! << 24) | (data[1]! << 16)) >>> 0;
	}
	const out = new Uint8Array(Math.max(0, ...parts.map(([at, d]) => at + d.length))).fill(0xFF);
	for (const [at, data] of parts) {
		if (at < 0)
			throw new Error('程序的地址不对');
		out.set(data, at);
	}
	return out;
}
