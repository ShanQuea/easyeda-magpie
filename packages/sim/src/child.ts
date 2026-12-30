import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { constants, setPriority } from 'node:os';
import process from 'node:process';

export interface Ran { status: number | null; out: string }

export interface RunOptions {
	timeout: number;
	env?: Record<string, string>;
	cwd?: string;
	/** 每说一段话叫一次 */
	onText?: (text: string) => void;
	signal?: AbortSignal;
}

export function run(command: string, args: string[], { timeout, env, cwd, onText, signal }: RunOptions): Promise<Ran> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...cwd && { cwd }, ...env && { env: { ...process.env, ...env } } });
		// 在后台慢慢跑，不抢用户正在用的程序
		try {
			if (child.pid)
				setPriority(child.pid, constants.priority.PRIORITY_LOW);
		}
		catch {}
		const chunks: Buffer[] = [];
		const stop = () => void child.kill();
		const timer = setTimeout(stop, timeout);
		signal?.addEventListener('abort', stop, { once: true });
		const hear = (c: Buffer) => {
			chunks.push(c);
			onText?.(c.toString('utf8'));
		};
		child.stdout.on('data', hear);
		child.stderr.on('data', hear);
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', stop);
		};
		child.on('error', (error) => {
			done();
			reject(error);
		});
		child.on('close', (status) => {
			done();
			resolve({ status, out: Buffer.concat(chunks).toString('utf8') });
		});
	});
}
