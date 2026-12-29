import type { Proof } from './vet';
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

const MAX_BYTES = 512 * 1024;

export const bricksFolder = (home = homedir()) => process.env.MAGPIE_BRICKS || join(home, '.magpie', 'bricks');

export async function readUserBricks(folder = bricksFolder()): Promise<Array<{ name: string; brick: unknown }>> {
	const names = (await readdir(folder).catch(() => [])).filter(n => n.toLowerCase().endsWith('.json')).sort().slice(0, 500);
	return Promise.all(names.map(async (name) => {
		const path = join(folder, name);
		try {
			if ((await stat(path)).size > MAX_BYTES)
				return { name, brick: undefined };
			return { name, brick: JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')) as unknown };
		}
		catch {
			return { name, brick: undefined };
		}
	}));
}

function safeId(id: string): string {
	if (!/^[a-z]+(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/.test(id))
		throw new Error(`Bad brick id ${id}`);
	return id;
}

export async function saveUserBrick(id: string, json: string, folder = bricksFolder()): Promise<{ path: string }> {
	safeId(id);
	await mkdir(folder, { recursive: true });
	const path = join(folder, `${id}.json`);
	await writeFile(path, json);
	return { path };
}

export async function removeUserBrick(id: string, folder = bricksFolder(), now = Date.now()): Promise<void> {
	for (const { name, brick } of await readUserBricks(folder)) {
		if ((brick as { id?: unknown } | undefined)?.id !== safeId(id))
			continue;
		await mkdir(join(folder, 'removed'), { recursive: true });
		await rename(join(folder, name), join(folder, 'removed', `${now}-${id}.json`));
	}
}

const proofsFile = (id: string, folder: string) => join(folder, 'proofs', `${safeId(id)}.json`);
const MAX_PROOFS = 60;

export async function readProofs(id: string, folder = bricksFolder()): Promise<Proof[]> {
	try {
		const all = JSON.parse(await readFile(proofsFile(id, folder), 'utf8')) as unknown;
		return Array.isArray(all) ? all.filter((p): p is Proof => !!p && typeof p === 'object' && typeof (p as Proof).hash === 'string') : [];
	}
	catch {
		return [];
	}
}

export async function saveProof(id: string, proof: Proof, folder = bricksFolder()): Promise<void> {
	const all = [...await readProofs(id, folder), proof].slice(-MAX_PROOFS);
	const file = proofsFile(id, folder);
	await mkdir(join(folder, 'proofs'), { recursive: true });
	await writeFile(file, `${JSON.stringify(all, null, '\t')}\n`);
}
