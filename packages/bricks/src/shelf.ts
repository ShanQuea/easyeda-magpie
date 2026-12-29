import type { CommunityEntry, CommunityIndex } from './community';
import type { Brick, BrickStatus } from './types';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { builtinLibrary } from './library';
import { screenBrick } from './screen';
import { brickHash } from './vet';

type Standing = Record<string, { level?: BrickStatus; builds?: number; failures?: number; withdrawn?: boolean }>;

const newer = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true }) > 0;

export async function readShelf(folder: string, when: (file: string) => string = () => ''): Promise<{ index: CommunityIndex; problems: string[]; review: string[] }> {
	const problems: string[] = [];
	const review: string[] = [];
	const latest = new Map<string, CommunityEntry>();
	const hashes = new Map<string, string>();
	const standing = JSON.parse(await readFile(join(folder, 'standing.json'), 'utf8').catch(() => '{}')) as Standing;
	const root = join(folder, 'bricks');
	for (const id of (await readdir(root).catch(() => [])).filter(n => !n.startsWith('.')).sort()) {
		for (const name of (await readdir(join(root, id)).catch(() => [])).sort()) {
			const file = `${id}/${name}`;
			const bad = (why: string) => problems.push(`${file}：${why}`);
			const text = await readFile(join(root, id, name), 'utf8');
			let brick: Brick;
			try {
				brick = JSON.parse(text) as Brick;
			}
			catch {
				bad('不是完整的 JSON，重新复制一遍');
				continue;
			}
			const screened = screenBrick(brick);
			if (screened.refused.length) {
				screened.refused.forEach(bad);
				continue;
			}
			if (name !== `${brick.version}.json` || id !== brick.id)
				bad(`应该放在 ${brick.id}/${brick.version}.json`);
			if (builtinLibrary().get(brick.id))
				bad('和内置积木重名，换个名字');
			if (brick.status !== 'draft' || brick.evidence)
				bad('等级不能自己写，status 要是 draft');
			const hash = await brickHash(brick);
			const twin = hashes.get(hash);
			if (twin && twin !== id)
				bad(`和 ${twin} 是同一个电路`);
			hashes.set(hash, id);
			review.push(...screened.review.map(r => `${file}：${r}`));
			const old = latest.get(id);
			if (old && !newer(brick.version, old.version))
				continue;
			const { level = 'draft', builds = 0, failures = 0, withdrawn } = standing[hash] ?? {};
			latest.set(id, { id, version: brick.version, hash, name: brick.name, summary: brick.summary, category: brick.category, ...brick.tags && { tags: brick.tags }, level, builds, failures, ...withdrawn && { withdrawn }, by: 'github', at: when(file) });
		}
	}
	const bricks = [...latest.values()];
	return { index: { updated: bricks.map(b => b.at).sort().at(-1) ?? '', bricks }, problems, review };
}
