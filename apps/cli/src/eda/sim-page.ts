import type { DesignHost } from '@jlc-magpie/agent';
import type { BurnJob, Core } from '@jlc-magpie/sim/node';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { burn as burnBoard, compileSketch, CORES, findBurners, installTools, loadSimRuntime, playTest as play, qrPage, sharePage as serve } from '@jlc-magpie/sim/node';
import { netFor } from '../net-for';

export const simRuntime: NonNullable<DesignHost['simRuntime']> = () => loadSimRuntime();

export const playTest: NonNullable<DesignHost['playTest']> = job => play(job);

export const compileProgram: NonNullable<DesignHost['compileProgram']> = async (sketch, chip, onProgress) => compileSketch(sketch, chip, { ...await netFor('https://github.com'), ...onProgress && { onProgress } });

export const installBuildTools: NonNullable<DesignHost['installBuildTools']> = async (core, onProgress) => {
	if (!Object.hasOwn(CORES, core))
		throw new Error(`No build tools for ${core}`);
	await installTools(core as Core, { ...await netFor('https://github.com'), onProgress: ({ what, part }) => onProgress?.(part === undefined ? what : `${what} ${Math.round(part * 100)}%`) });
};

function openInBrowser(path: string): boolean {
	if (process.env.MAGPIE_NO_BROWSER)
		return false;
	const [command, args] = process.platform === 'win32'
		? ['cmd', ['/c', 'start', '""', path]]
		: [process.platform === 'darwin' ? 'open' : 'xdg-open', [path]];
	try {
		spawn(command, args as string[], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
		return true;
	}
	catch {
		return false;
	}
}

/** 局域网里分享这一页，电脑上弹出二维码 */
export async function shareSimulation(html: string, title: string, folder: string): Promise<{ url: string; minutes: number; shown: boolean; path: string }> {
	const { url, minutes } = await serve(html);
	return { url, minutes, ...saveSimulation(qrPage(url, title, minutes), `${title}-手机扫码`, folder) };
}

export function saveSimulation(html: string, title: string, folder: string): { shown: boolean; path: string } {
	const dir = resolve(folder, 'magpie-sim');
	mkdirSync(dir, { recursive: true });
	const name = `${title.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '') || 'board'}.html`;
	const path = join(dir, name);
	writeFileSync(path, html);
	return { shown: openInBrowser(path), path };
}

export const burners: NonNullable<DesignHost['burners']> = chip => findBurners(chip);

/** 写进真板子。只在用户点过头以后叫 */
export const burn: NonNullable<DesignHost['burn']> = async (job, onProgress) => burnBoard(job as BurnJob, { ...await netFor('https://micropython.org'), ...onProgress && { onProgress } });
