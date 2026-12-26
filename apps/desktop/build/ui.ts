import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
export const LOGO = join(root, '../extension/images/logo.png');

const FONT = join(root, '../../node_modules/@fontsource-variable/noto-sans-sc');
export const FONT_LICENSE = join(FONT, 'LICENSE');
export function fontFiles(): Record<string, Uint8Array | string> {
	const css = readFileSync(join(FONT, 'index.css'), 'utf8').replaceAll('./files/', '').replaceAll('font-display: swap', 'font-display: block');
	return { 'index.css': css, ...Object.fromEntries(readdirSync(join(FONT, 'files')).filter(f => css.includes(`(${f})`)).map(f => [f, readFileSync(join(FONT, 'files', f))])) };
}

export async function bundleUi(minify: boolean): Promise<{ js: string; css: string }> {
	const { build } = await import('esbuild');
	const out = await build({ entryPoints: [join(root, 'src/ui/main.ts')], bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022', minify, legalComments: 'none', logLevel: 'warning' });
	return { js: out.outputFiles[0]!.text, css: readFileSync(join(root, 'src/ui/style.css'), 'utf8') };
}
