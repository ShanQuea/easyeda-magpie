import type { Plugin } from 'esbuild';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const RUNTIME_GLOBAL = '__jlcMagpieCliRuntime';

export interface Runtime {
	code: string;
	/** 源码的哈希：会话里装的是不是这一版 */
	id: string;
}

const ENTRY = fileURLToPath(new URL('../../../extension/src/cli-runtime.ts', import.meta.url));

const STUB = `const off = async () => { throw new Error('Datasheets are not available through the EasyEDA CLI'); };
export const extractDatasheet = off, cacheGuidance = off, findCachedGuidance = off;`;

const noDatasheet: Plugin = {
	name: 'magpie-no-datasheet',
	setup(build) {
		build.onResolve({ filter: /^\.\/datasheet(?:-cache)?$/ }, args => ({ path: args.path, namespace: 'magpie-stub' }));
		build.onLoad({ filter: /.*/, namespace: 'magpie-stub' }, () => ({ contents: STUB, loader: 'js' }));
	},
};

let built: Promise<Runtime> | undefined;

export function buildRuntime(): Promise<Runtime> {
	built ??= (async () => {
		const { build } = await import('esbuild');
		const result = await build({
			entryPoints: [ENTRY],
			bundle: true,
			write: false,
			format: 'iife',
			globalName: RUNTIME_GLOBAL,
			platform: 'browser',
			target: 'es2020',
			minify: true,
			legalComments: 'none',
			logLevel: 'warning',
			define: { __PDFJS_WORKER_GZIP__: '""' },
			plugins: [noDatasheet],
		});
		const code = result.outputFiles[0]!.text;
		return { code, id: createHash('sha256').update(code).digest('hex').slice(0, 16) };
	})();
	return built;
}
