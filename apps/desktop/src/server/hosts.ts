import type { DesignHost } from '@jlc-magpie/agent';
import type { UserConfig } from '@jlc-magpie/cli/src/user-config';
import process from 'node:process';
import { readProofs, readUserBricks, saveProof, saveUserBrick } from '@jlc-magpie/bricks/node';
import { anyCommunity } from '@jlc-magpie/cli/src/community';
import { datasheetOptions } from '@jlc-magpie/cli/src/datasheet';
import { autoLceda } from '@jlc-magpie/cli/src/detect';
import { CliHost, readImageFile } from '@jlc-magpie/cli/src/eda/cli-host';
import { openWhenReady } from '@jlc-magpie/cli/src/eda/open-ready';
import { buildRuntime } from '@jlc-magpie/cli/src/eda/runtime';
import { burn, burners, compileProgram, installBuildTools, playTest, simRuntime } from '@jlc-magpie/cli/src/eda/sim-page';
import { cachePins } from './pin-cache';

export interface OpenBoard {
	host: DesignHost;
	board: string;
	/** 嘉立创导出的原理图，一页一张 SVG */
	sheets?: () => Promise<Array<{ name: string; svg: string }>>;
	/** 每画完一块就把图送过来 */
	watch?: (on: (pages: Array<{ name: string; svg: string }>) => void) => void;
	save: () => Promise<void>;
	close: () => Promise<void>;
}

export type Opener = (project: string, options: { fresh: boolean; board?: string }) => Promise<OpenBoard>;

export async function lcedaPath(config: UserConfig): Promise<string | undefined> {
	return config.lceda || process.env.MAGPIE_LCEDA || await autoLceda();
}

export function edaOpener(executable: () => Promise<string | undefined>): Opener {
	const attempt = async (project: string, { fresh, board }: Parameters<Opener>[1], waits?: number[]): ReturnType<Opener> => {
		const lceda = await executable();
		if (!lceda)
			throw new Error('找不到嘉立创EDA 命令行 / EasyEDA Pro CLI not found');
		const host = await CliHost.open(project, { runtime: await buildRuntime(), confirm: async () => false, executable: lceda, ...datasheetOptions() });
		host.partPins = cachePins(host.partPins);
		try {
			let name = board;
			if (fresh)
				name = await host.createBoard().then(b => b.pcb ?? b.board);
			if (!name) {
				const all = await openWhenReady(async () => {
					const list = await host.boards();
					if (!list.length)
						throw new Error('The project did not finish opening');
					return list;
				}, undefined, waits);
				name = all[0]!.pcb ?? all[0]!.board;
			}
			const opened = await openWhenReady(() => host.openBoard(name), undefined, waits);
			const label = opened.pcb ?? opened.board;
			return { host, board: label, sheets: () => host.sheets(label), watch: on => void (host.onSheets = on), save: async () => void await host.save(label), close: () => host.close() };
		}
		catch (error) {
			await host.close().catch(() => {});
			throw error;
		}
	};
	return (project, options) => attempt(project, options, [5_000]).catch((error) => {
		const { code, message } = error as { code?: string; message?: string };
		const stuck = code === 'REQUEST_TIMEOUT' || /did not finish opening/.test(message ?? '');
		if (code === 'ENOENT' || (!options.fresh && !stuck))
			throw error;
		return attempt(project, options);
	});
}

async function offline(): Promise<never> {
	throw new Error('No board project yet: start_project (or build_board for a gift) creates one');
}

/** 所有还没画板时的事都在本机做 */
export function offlineHost(): DesignHost {
	const cannot = ['readNetlist', 'searchParts', 'replacePart', 'renameNet', 'connectPin'] as const;
	return {
		...Object.fromEntries(cannot.map(k => [k, offline])),
		locate: async () => false,
		confirm: async () => false,
		simRuntime,
		compileProgram,
		installBuildTools,
		burners,
		burn,
		playTest,
		readImage: async (path?: string) => {
			if (!path)
				throw new Error('No picture was given');
			return readImageFile(path);
		},
		userBricks: () => readUserBricks(),
		saveBrick: (id: string, json: string) => saveUserBrick(id, json),
		brickProofs: (id: string) => readProofs(id),
		saveProof,
		community: anyCommunity,
		supports: (method: string) => ['community', 'userBricks', 'saveBrick', 'brickProofs', 'saveProof', 'simRuntime', 'compileProgram', 'installBuildTools', 'burners', 'burn', 'playTest', 'readImage', 'showSimulation', 'sharePage', 'confirm', 'ask'].includes(method),
	} as unknown as DesignHost;
}

export function switchHost(current: () => DesignHost, own: Partial<DesignHost>): DesignHost {
	return new Proxy({} as DesignHost, {
		get: (_, key) => key in own ? (own as Record<PropertyKey, unknown>)[key] : (current() as unknown as Record<PropertyKey, unknown>)[key],
		has: (_, key) => key in own || key in current(),
	});
}
