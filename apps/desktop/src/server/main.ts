import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import process from 'node:process';
import { isRouteWorker } from '@jlc-magpie/cli/src/eda/route';
import { loadAssets } from './assets';
import { selfCheck } from './self-check';
import { startDesktopServer } from './server';

async function main(): Promise<void> {
	if (process.argv.includes('--check')) {
		await selfCheck();
		console.log('ok');
		process.exit(0);
	}
	// 不弹系统浏览器，试玩页都在窗口里
	process.env.MAGPIE_NO_BROWSER = '1';
	const app = await startDesktopServer({ assets: await loadAssets() });
	process.stdout.write(`${JSON.stringify({ magpie: 'desktop', url: app.url })}\n`);
	let closing = false;
	const quit = async () => {
		if (closing)
			return;
		closing = true;
		await app.close().catch(() => {});
		process.exit(0);
	};
	process.on('SIGINT', () => void quit());
	process.on('SIGTERM', () => void quit());
	if (process.argv.includes('--shell')) {
		process.stdin.on('end', () => void quit());
		process.stdin.on('error', () => void quit());
		process.stdin.resume();
	}
	if (process.argv.includes('--open')) {
		const edge = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find(existsSync);
		if (edge)
			spawn(edge, [`--app=${app.url}`, '--window-size=1360,860'], { detached: true, stdio: 'ignore' }).unref();
	}
}

if (!isRouteWorker) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.stack : error);
		process.exit(1);
	});
}
