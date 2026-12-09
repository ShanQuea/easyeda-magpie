import type { Metafile } from 'esbuild';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function thirdPartyNotices(metafiles: Metafile[], cwd: string): Promise<string> {
	const packages = new Set<string>();
	for (const meta of metafiles) {
		for (const input of Object.keys(meta.inputs)) {
			const m = input.replace(/\\/g, '/').match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
			if (m)
				packages.add(m[1]!);
		}
	}
	const sections: string[] = [];
	for (const dir of [...packages].sort()) {
		const abs = join(cwd, dir);
		const pkg = JSON.parse(await readFile(join(abs, 'package.json'), 'utf8')) as { name: string; version: string; license?: string };
		const file = existsSync(abs) ? (await readdir(abs)).find(f => /^(?:LICEN[CS]E|COPYING)/i.test(f)) : undefined;
		const text = file ? (await readFile(join(abs, file), 'utf8')).trim() : `License: ${pkg.license ?? 'unknown'} (no license file in the package)`;
		sections.push(`## ${pkg.name} ${pkg.version}\n\n${text}`);
	}
	return `# Third-party notices\n\nThis build includes the following packages.\n\n${sections.join('\n\n')}\n`;
}
