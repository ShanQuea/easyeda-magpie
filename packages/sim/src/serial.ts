import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import process from 'node:process';
import { run } from './child';

export interface PortInfo {
	/** COM5 */
	path: string;
	/** 设备管理器里的名字 */
	name: string;
	vid?: string;
	pid?: string;
}

export type Parity = 'none' | 'even';

/** 一条打开的串口 */
export interface Serial {
	write: (data: Uint8Array) => Promise<void>;
	/** 收到东西就叫；返回取消的函数 */
	onData: (hear: (data: Uint8Array) => void) => () => void;
	signals: (dtr: boolean, rts: boolean) => Promise<void>;
	baud: (rate: number) => Promise<void>;
	close: () => Promise<void>;
	closed: Promise<string | undefined>;
}

export const canSerial = process.platform === 'win32';

const POWERSHELL = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

/** 插着的 USB 设备里和烧录有关的 */
export interface UsbDevice { name: string; vid: string; pid: string; com?: string }

export async function usbDevices(): Promise<UsbDevice[]> {
	if (process.platform !== 'win32')
		return [];
	const script = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_PnPEntity -Filter "PNPDeviceID LIKE \'USB%\' AND ConfigManagerErrorCode = 0" | ForEach-Object { "$($_.PNPDeviceID)`t$($_.Name)" }';
	const { out } = await run('powershell.exe', [...POWERSHELL, '-Command', script], { timeout: 20_000 });
	return parseUsb(out);
}

export function parseUsb(out: string): UsbDevice[] {
	return out.split(/\r?\n/).flatMap((line) => {
		const [id = '', name = ''] = line.split('\t');
		const at = /VID_([0-9A-F]{4})&PID_([0-9A-F]{4})/i.exec(id);
		const com = /\((COM\d+)\)/i.exec(name)?.[1]?.toUpperCase();
		return at ? [{ name: name.trim(), vid: at[1]!.toUpperCase(), pid: at[2]!.toUpperCase(), ...com && { com } }] : [];
	});
}

export const portsOf = (devices: UsbDevice[]): PortInfo[] => devices.filter(d => d.com).map(d => ({ path: d.com!, name: d.name, vid: d.vid, pid: d.pid }));

const BRIDGE = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System; using System.IO; using System.IO.Ports; using System.Threading;
public static class MagpieBridge {
	static byte[] Take(Stream s, int n) { var b = new byte[n]; int at = 0; while (at < n) { int k = s.Read(b, at, n - at); if (k <= 0) return null; at += k; } return b; }
	public static void Run(string name, int rate, string parity) {
		var port = new SerialPort(name, rate, parity == "even" ? Parity.Even : Parity.None, 8, StopBits.One);
		port.ReadBufferSize = 1 << 20; port.WriteBufferSize = 1 << 16; port.WriteTimeout = 10000; port.DtrEnable = false; port.RtsEnable = false;
		var input = Console.OpenStandardInput(); var output = Console.OpenStandardOutput(); var note = new StreamWriter(Console.OpenStandardError(), new System.Text.UTF8Encoding(false));
		try { port.Open(); } catch (Exception e) { note.WriteLine("lost " + e.GetType().Name + " " + e.Message); note.Flush(); Environment.Exit(3); }
		note.WriteLine("open"); note.Flush();
		var reader = new Thread(() => {
			var buf = new byte[16384];
			try { while (true) { int n = port.BaseStream.Read(buf, 0, buf.Length); if (n > 0) { output.Write(buf, 0, n); output.Flush(); } } }
			catch (TimeoutException) { }
			catch (Exception e) { note.WriteLine("lost " + e.Message); note.Flush(); Environment.Exit(3); }
		});
		reader.IsBackground = true; reader.Start();
		while (true) {
			var head = Take(input, 5); if (head == null) break;
			int size = BitConverter.ToInt32(head, 1); var body = size > 0 ? Take(input, size) : new byte[0]; if (body == null) break;
			try {
				if (head[0] == 'W') { port.BaseStream.Write(body, 0, size); port.BaseStream.Flush(); }
				else if (head[0] == 'S') { port.DtrEnable = body[0] == 1; port.RtsEnable = body[1] == 1; }
				else if (head[0] == 'B') { port.BaudRate = BitConverter.ToInt32(body, 0); }
				note.WriteLine("ok");
			}
			catch (Exception e) { note.WriteLine("bad " + e.Message); }
			note.Flush();
		}
		try { port.Close(); } catch { }
	}
}
'@
[MagpieBridge]::Run($env:MAGPIE_PORT, [int]$env:MAGPIE_BAUD, $env:MAGPIE_PARITY)
`;

export function openSerial(path: string, rate: number, parity: Parity = 'none'): Promise<Serial> {
	if (!canSerial)
		return Promise.reject(new Error('直接烧录目前只支持 Windows'));
	if (!/^COM\d{1,3}$/i.test(path))
		return Promise.reject(new Error(`不认识的串口：${path}`));
	return new Promise((resolve, reject) => {
		const child = spawn('powershell.exe', [...POWERSHELL, '-EncodedCommand', Buffer.from(BRIDGE, 'utf16le').toString('base64')], { windowsHide: true, env: { ...process.env, MAGPIE_PORT: path.toUpperCase(), MAGPIE_BAUD: String(rate), MAGPIE_PARITY: parity } });
		const ears = new Set<(data: Uint8Array) => void>();
		const waiting: Array<{ done: () => void; fail: (e: Error) => void }> = [];
		let opened = false;
		let said = '';
		let why: string | undefined;
		let ended: (reason: string | undefined) => void;
		const closed = new Promise<string | undefined>(r => (ended = r));
		const timer = setTimeout(() => {
			if (!opened) {
				child.kill();
				reject(new Error(`${path} 打不开：等了太久`));
			}
		}, 20_000);
		const send = (kind: string, body: Uint8Array) => new Promise<void>((done, fail) => {
			if (child.exitCode !== null || !child.stdin.writable)
				return fail(new Error(why ?? `${path} 断开了`));
			waiting.push({ done, fail });
			const head = Buffer.alloc(5);
			head.write(kind, 0, 'latin1');
			head.writeInt32LE(body.length, 1);
			child.stdin.write(Buffer.concat([head, body]));
		});
		child.stdin.on('error', () => {});
		child.stdout.on('data', (data: Buffer) => ears.forEach(hear => hear(new Uint8Array(data))));
		child.stderr.on('data', (data: Buffer) => {
			said += data.toString('utf8');
			const lines = said.split(/\r?\n/);
			said = lines.pop()!;
			for (const line of lines) {
				if (line === 'open') {
					opened = true;
					clearTimeout(timer);
					resolve({
						write: data => send('W', data),
						onData: (hear) => {
							ears.add(hear);
							return () => void ears.delete(hear);
						},
						signals: (dtr, rts) => send('S', Uint8Array.of(dtr ? 1 : 0, rts ? 1 : 0)),
						baud: (next) => {
							const body = Buffer.alloc(4);
							body.writeInt32LE(next, 0);
							return send('B', body);
						},
						close: async () => {
							child.stdin.end();
							const slow = setTimeout(() => child.kill(), 3000);
							await closed;
							clearTimeout(slow);
						},
						closed,
					});
				}
				else if (line === 'ok') {
					waiting.shift()?.done();
				}
				else if (line.startsWith('bad ')) {
					waiting.shift()?.fail(new Error(line.slice(4)));
				}
				else if (line.trim() && !/^#< CLIXML|^<Objs/.test(line)) {
					why ??= line.replace(/^lost /, '');
				}
			}
		});
		child.on('error', reject);
		child.on('close', () => {
			clearTimeout(timer);
			const denied = /UnauthorizedAccess|denied|拒绝/i.test(why ?? said);
			const missing = /FileNotFound|does not exist|不存在/i.test(why ?? said);
			const reason = denied ? `${path} 正被别的软件占着（串口助手、Arduino IDE 之类），关掉它再试` : missing ? `没有 ${path} 这个口，是不是拔掉了` : why;
			if (!opened)
				reject(new Error(reason ?? `${path} 打不开`));
			waiting.splice(0).forEach(w => w.fail(new Error(reason ?? `${path} 断开了`)));
			ended(reason);
		});
	});
}
