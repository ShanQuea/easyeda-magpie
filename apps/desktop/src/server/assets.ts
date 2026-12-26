import type { DesktopServerOptions } from './server';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';

const PAGE = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>灵鹊</title>
<link rel="icon" href="/logo.png">
<link rel="stylesheet" href="/fonts/index.css">
<link rel="stylesheet" href="/app.css">
</head>
<body><div id="app"></div><script type="module" src="/app.js"></script></body>
</html>`;

const TYPES: Record<string, string> = { '.webp': 'image/webp', '.woff2': 'font/woff2', '.json': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8' };
function folder(dir: string, at: string): NonNullable<DesktopServerOptions['assets']> {
	return Object.fromEntries(readdirSync(dir).filter(f => TYPES[extname(f)]).map(f => [`${at}/${f}`, { type: TYPES[extname(f)]!, body: readFileSync(join(dir, f)) as never }]));
}

export async function loadAssets(): Promise<DesktopServerOptions['assets']> {
	const packed = join(import.meta.dirname, 'ui');
	const make = (js: string, css: string, logo: Uint8Array): DesktopServerOptions['assets'] => ({
		'/': { type: 'text/html; charset=utf-8', body: PAGE },
		'/app.js': { type: 'text/javascript; charset=utf-8', body: js },
		'/app.css': { type: 'text/css; charset=utf-8', body: css },
		'/logo.png': { type: 'image/png', body: logo as never },
	});
	if (existsSync(join(packed, 'app.js')))
		return { ...make(readFileSync(join(packed, 'app.js'), 'utf8'), readFileSync(join(packed, 'app.css'), 'utf8'), readFileSync(join(packed, 'logo.png'))), ...folder(join(packed, 'shelf'), '/shelf'), ...folder(join(packed, 'fonts'), '/fonts') };
	const { bundleUi, fontFiles, LOGO } = await import('../../build/ui');
	const { js, css } = await bundleUi(false);
	return { ...make(js, css, readFileSync(LOGO)), ...folder(join(import.meta.dirname, '../../shelf'), '/shelf'), ...Object.fromEntries(Object.entries(fontFiles()).map(([f, body]) => [`/fonts/${f}`, { type: TYPES[extname(f)]!, body: body as never }])) };
}
