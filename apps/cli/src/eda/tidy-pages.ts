import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

const PAGE = /"docType":"SCH_PAGE"[^\n]*?"uuid":"([^"]+)"/;

export function tidyPages(project: string, away = join(homedir(), '.magpie', 'leftover')): string[] {
	try {
		const sch = join(dirname(project), 'sch');
		if (!project.toLowerCase().endsWith('.eprj3') || !existsSync(sch))
			return [];
		const listed = (JSON.parse(readFileSync(project, 'utf8')) as { profile?: { sheets?: Record<string, { title?: string }> } }).profile?.sheets ?? {};
		return readdirSync(sch, { withFileTypes: true }).filter(e => e.isDirectory()).flatMap((dir) => {
			const folder = join(sch, dir.name);
			const pages = new Map<string, string[]>();
			for (const file of readdirSync(folder).filter(f => f.endsWith('.esch2'))) {
				const id = PAGE.exec(readFileSync(join(folder, file), 'utf8'))?.[1];
				if (id)
					pages.set(id, [...pages.get(id) ?? [], file]);
			}
			return [...pages].flatMap(([id, files]) => {
				if (files.length < 2)
					return [];
				const keep = files.find(f => f === `${listed[id]?.title}.esch2`) ?? files.sort((a, b) => statSync(join(folder, b)).mtimeMs - statSync(join(folder, a)).mtimeMs)[0];
				return files.filter(f => f !== keep).map((f) => {
					const to = join(away, `${basename(dirname(project))}-${Date.now()}`);
					mkdirSync(to, { recursive: true });
					copyFileSync(join(folder, f), join(to, f));
					rmSync(join(folder, f));
					return f;
				});
			});
		});
	}
	catch {
		return [];
	}
}
