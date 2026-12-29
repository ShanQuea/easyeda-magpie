import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { buildRuntime } from '@jlc-magpie/cli/src/eda/runtime';
import { loadSimRuntime } from '@jlc-magpie/sim/node';
import esbuild from 'esbuild';
import { thirdPartyNotices } from '../../../tools/notices';
import { bundleUi, FONT_LICENSE, fontFiles, LOGO } from './ui';

const root = join(import.meta.dirname, '..');
const dist = join(root, 'dist');

function ship(name: string): void {
	const from = join(root, '../../node_modules', name);
	if (!existsSync(from))
		throw new Error(`缺少依赖 ${name}，先 npm install`);
	const copy = (sub: string) => {
		mkdirSync(join(dist, 'node_modules', name, sub), { recursive: true });
		for (const entry of readdirSync(join(from, sub), { withFileTypes: true })) {
			const path = join(sub, entry.name);
			if (entry.isDirectory())
				copy(path);
			else if (!/\.(?:map|d\.m?ts)$/.test(entry.name))
				writeFileSync(join(dist, 'node_modules', name, path), readFileSync(join(from, path)));
		}
	};
	copy('');
}

async function main(): Promise<void> {
	mkdirSync(join(dist, 'ui'), { recursive: true });
	mkdirSync(join(dist, 'runtime'), { recursive: true });
	const ui = await bundleUi(true);
	writeFileSync(join(dist, 'ui/app.js'), ui.js);
	writeFileSync(join(dist, 'ui/app.css'), ui.css);
	writeFileSync(join(dist, 'ui/logo.png'), readFileSync(LOGO));
	writeFileSync(join(dist, 'runtime/sim.json'), JSON.stringify(await loadSimRuntime()));
	writeFileSync(join(dist, 'runtime/eda.json'), JSON.stringify(await buildRuntime()));
	mkdirSync(join(dist, 'schematics'), { recursive: true });
	for (const file of readdirSync(join(root, 'schematics')))
		writeFileSync(join(dist, 'schematics', file), readFileSync(join(root, 'schematics', file)));
	for (const [from, to] of [['shelf', 'ui/shelf'], ['gifts', 'gifts']] as const) {
		mkdirSync(join(dist, to), { recursive: true });
		for (const file of readdirSync(join(root, from)))
			writeFileSync(join(dist, to, file), readFileSync(join(root, from, file)));
	}
	mkdirSync(join(dist, 'ui/fonts'), { recursive: true });
	for (const [file, body] of Object.entries(fontFiles()))
		writeFileSync(join(dist, 'ui/fonts', file), body);
	for (const name of ['@resvg/resvg-js', '@resvg/resvg-js-win32-x64-msvc', '@napi-rs/canvas', '@napi-rs/canvas-win32-x64-msvc', 'pdfjs-dist'])
		ship(name);
	// 安装包自带 node，用户不用装
	if (process.platform === 'win32') {
		mkdirSync(join(root, 'shell/runtime'), { recursive: true });
		writeFileSync(join(root, 'shell/runtime/node.exe'), readFileSync(process.execPath));
	}
	const { metafile } = await esbuild.build({
		entryPoints: [join(root, 'src/server/main.ts')],
		outfile: join(dist, 'server.mjs'),
		bundle: true,
		platform: 'node',
		format: 'esm',
		target: 'node22',
		// 这几个只有从源码跑时才用得到
		external: ['esbuild', 'tsx', 'bufferutil', 'utf-8-validate'],
		banner: { js: 'import { createRequire as magpieBundleRequire } from \'node:module\'; const require = magpieBundleRequire(import.meta.url);' },
		legalComments: 'none',
		metafile: true,
		logLevel: 'warning',
	});
	writeFileSync(join(dist, 'THIRD_PARTY_NOTICES.md'), `${await thirdPartyNotices([metafile], process.cwd())}\n## Noto Sans SC\n\n${readFileSync(FONT_LICENSE, 'utf8').trim()}\n`);
	const tried = spawnSync(process.execPath, [join(dist, 'server.mjs'), '--check'], { encoding: 'utf8', timeout: 60_000 });
	if (tried.status !== 0)
		throw new Error(`打好的包自己试一遍没过：${tried.stderr || tried.stdout}`);
	const heavy = Object.entries(Object.values(metafile.outputs)[0]!.inputs).sort((a, b) => b[1].bytesInOutput - a[1].bytesInOutput).slice(0, 5);
	console.log('dist/server.mjs', heavy.map(([f, i]) => `${f} ${Math.round(i.bytesInOutput / 1024)}K`).join(', '));
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
