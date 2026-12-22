import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { constants, homedir, setPriority, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import process from 'node:process';

interface Ran { status: number | null; out: string }

function run(command: string, args: string[], timeout: number): Promise<Ran> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
		try {
			if (child.pid)
				setPriority(child.pid, constants.priority.PRIORITY_LOW);
		}
		catch {}
		const chunks: Buffer[] = [];
		const timer = setTimeout(() => child.kill(), timeout);
		child.stdout.on('data', (c: Buffer) => chunks.push(c));
		child.stderr.on('data', (c: Buffer) => chunks.push(c));
		child.on('error', (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on('close', (status) => {
			clearTimeout(timer);
			resolve({ status, out: Buffer.concat(chunks).toString('utf8') });
		});
	});
}

const BUNDLED = join('resources', 'app', 'lib', 'backend', 'resources');

async function fromRegistry(): Promise<string[]> {
	const found: string[] = [];
	for (const root of ['HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall']) {
		const { out } = await run('reg', ['query', root, '/s', '/f', 'Arduino IDE', '/d'], 8000).catch(() => ({ out: '' }));
		for (const [, exe] of out.matchAll(/REG_(?:EXPAND_)?SZ\s+"?([A-Z]:\\[^"\r\n]+?\.exe)/gi))
			found.push(dirname(exe!));
		for (const [, folder] of out.matchAll(/InstallLocation\s+REG_(?:EXPAND_)?SZ\s+"?([A-Z]:\\[^"\r\n]+)/gi))
			found.push(folder!.trim());
	}
	return found;
}

let known: Promise<string | undefined> | undefined;

export function findArduinoCli(): Promise<string | undefined> {
	known ??= (async () => {
		const exe = process.platform === 'win32' ? 'arduino-cli.exe' : 'arduino-cli';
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

function tidy(out: string, folder: string): string {
	const lines = out.replaceAll(join(folder, 'sketch'), '').replaceAll(folder, '').split(/\r?\n/).filter(l => l.trim());
	const errors = lines.filter(l => /error|no such file|not found|not installed|overflow/i.test(l));
	return (errors.length ? errors : lines).slice(0, 12).join('\n').slice(0, 2000);
}

export async function compileArduino(sketch: string): Promise<{ hex: string } | { error: string } | undefined> {
	const cli = await findArduinoCli();
	if (!cli)
		return undefined;
	const folder = await mkdtemp(join(tmpdir(), 'magpie-ino-'));
	try {
		const source = join(folder, 'sketch');
		await mkdir(source);
		// 主文件要和文件夹同名
		await writeFile(join(source, 'sketch.ino'), sketch);
		const output = join(folder, 'out');
		const { status, out } = await run(cli, ['compile', '--fqbn', 'arduino:avr:uno', '--jobs', '1', '--output-dir', output, '--no-color', source], 180_000);
		if (status !== 0)
			return { error: tidy(out, folder) || `arduino-cli exited with ${status}` };
		return { hex: (await readFile(join(output, 'sketch.ino.hex'))).toString('base64') };
	}
	finally {
		await rm(folder, { recursive: true, force: true }).catch(() => {});
	}
}
