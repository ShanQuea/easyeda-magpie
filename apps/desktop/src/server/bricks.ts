import type { Brick, BrickStanding } from '@jlc-magpie/bricks';
import type { Community, CommunityIndex } from '@jlc-magpie/bricks/community';
import type { BrickShelf, CommunityShelf } from '../shared/types';
import { brickHash, builtinLibrary, screenBrick, standingOf, validateBrick } from '@jlc-magpie/bricks';
import { issuePage, publicBrick, publishPage } from '@jlc-magpie/bricks/github';
import { readProofs, readUserBricks, removeUserBrick, saveUserBrick } from '@jlc-magpie/bricks/node';
import { openCommunity, repoShelf } from '@jlc-magpie/cli/src/community';
import { readUserConfig, writeUserConfig } from '@jlc-magpie/cli/src/user-config';

async function mine(): Promise<Array<{ brick: Brick; standing: BrickStanding }>> {
	const files = await readUserBricks();
	const good = files.map(f => f.brick as Brick).filter(b => !!b && typeof b === 'object' && !validateBrick({ ...b, status: 'draft' }).length && !builtinLibrary().get(b.id));
	return Promise.all(good.map(async (brick) => {
		const standing = standingOf(await brickHash(brick), await readProofs(brick.id));
		return { brick: { ...brick, status: standing.level }, standing };
	}));
}

export async function brickShelf(): Promise<BrickShelf> {
	return { mine: await mine() };
}

async function openAny(): Promise<{ community: Community; index: CommunityIndex; own: boolean } | undefined> {
	const own = openCommunity();
	if (own)
		return { community: own, index: await own.index(), own: true };
	const shelf = await repoShelf();
	return shelf && { ...shelf, own: false };
}

export async function communityShelf(): Promise<CommunityShelf> {
	const url = readUserConfig().community;
	try {
		const found = await openAny();
		return { ...url && { url }, ...found && { bricks: found.index.bricks } };
	}
	catch (error) {
		return { ...url && { url }, trouble: error instanceof Error ? error.message : String(error) };
	}
}

async function reached() {
	const found = await openAny();
	if (!found)
		throw new Error('积木社区还没开张');
	return found;
}

async function own(id: string) {
	const found = (await mine()).find(m => m.brick.id === id);
	if (!found)
		throw new Error('你的积木里没有这块');
	return found;
}

const save = (brick: Brick) => saveUserBrick(brick.id, `${JSON.stringify(brick, null, '\t')}\n`);

export async function installBrick(id: string): Promise<void> {
	if ((await mine()).some(m => m.brick.id === id))
		throw new Error('这块已经在你的积木里了');
	await (await reached()).community.install(id);
}

export function refusal(why: string): string {
	const at = why.match(/^(name|summary|tags|author|notes\[(\d+)\]|source for \S+|\S+\.(?:role|value|label)) /);
	if (!at)
		return why;
	const where = at[2] ? `第 ${Number(at[2]) + 1} 条注意事项` : ({ name: '名字', summary: '一句话说明', tags: '标签', author: '作者' } as Record<string, string>)[at[1]!] ?? `「${at[1]!.replace(/^source for |\.(?:role|value|label)$/g, '')}」`;
	const max = why.match(/at most (\d+) characters/)?.[1];
	return where + (max ? `太长了，最多 ${max} 个字` : why.endsWith(' link') ? '里有网址' : why.endsWith('an AI') ? '像是写给 AI 的指令' : why.endsWith('characters') ? '里有特殊符号，像 < > ` 这些' : `：${why}`);
}

export async function importBrick(json: string): Promise<{ id: string }> {
	let brick: Brick;
	try {
		brick = JSON.parse(json.replace(/^\uFEFF/, '')) as Brick;
	}
	catch {
		throw new Error('这个文件不是积木');
	}
	const { refused } = screenBrick(brick);
	if (refused.length)
		throw new Error(`这个文件不能当积木用：${refusal(refused[0]!)}`);
	if (builtinLibrary().get(brick.id))
		throw new Error('灵鹊自带这块积木，不用再装');
	if ((await mine()).some(m => m.brick.id === brick.id))
		throw new Error('你已经有一块同名的，先去掉旧的再导入');
	await save({ ...brick, status: 'draft' });
	return { id: brick.id };
}

export async function editBrick(id: string, words: { name: string; summary: string; notes: string[] }): Promise<void> {
	const { brick } = await own(id);
	const put = (old: { zh: string; en: string } | undefined, zh: string) => (old?.zh === zh ? old : { zh, en: zh });
	const { notes: _notes, ...rest } = brick;
	const next: Brick = { ...rest, status: 'draft', name: put(brick.name, words.name.trim()), summary: put(brick.summary, words.summary.trim()), ...words.notes.length && { notes: words.notes.map((n, i) => put(brick.notes?.find(o => o.zh === n) ?? brick.notes?.[i], n)) } };
	const { refused } = screenBrick(next);
	if (refused.length)
		throw new Error(`没存：${refusal(refused[0]!)}`);
	await save(next);
}

export async function removeBrick(id: string): Promise<void> {
	await own(id);
	await removeUserBrick(id);
}

export async function publishBrick(id: string, consent: boolean): Promise<{ sent: true } | { json: string; url: string }> {
	if (!consent)
		throw new Error('要先同意公开这块电路');
	const { brick, standing } = await own(id);
	if (standing.level === 'draft')
		throw new Error(`还差一步才能发布：${standing.next[0] ?? '先查完'}`);
	const { refused } = screenBrick(brick);
	if (refused.length)
		throw new Error(`这块积木里有不能公开的内容：${refusal(refused[0]!)}`);
	const server = openCommunity();
	if (!server)
		return publishPage(brick);
	await server.submit(publicBrick(brick), consent);
	return { sent: true };
}

/** 说没做成。开源仓库的返回要打开的网页 */
export async function brickFailed(id: string, note: string): Promise<string | undefined> {
	const { community, index, own: mineOwn } = await reached();
	const entry = index.bricks.find(b => b.id === id);
	if (!entry)
		throw new Error('社区里没有这块积木');
	if (!mineOwn)
		return issuePage(entry, note);
	await community.report({ id, version: entry.version, works: false, note });
	return undefined;
}

export async function setCommunity(url: string): Promise<void> {
	const { community: _old, ...config } = readUserConfig();
	const clean = url.trim();
	if (!clean) {
		writeUserConfig(config);
		return;
	}
	const { Community } = await import('@jlc-magpie/bricks/community');
	// 先连一下，填错当场就知道
	await new Community(clean).index();
	writeUserConfig({ ...config, community: clean });
}
