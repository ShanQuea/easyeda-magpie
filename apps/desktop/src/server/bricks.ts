import type { Brick, BrickStanding } from '@jlc-magpie/bricks';
import type { BrickShelf } from '../shared/types';
import { brickHash, builtinLibrary, screenBrick, standingOf, validateBrick } from '@jlc-magpie/bricks';
import { readProofs, readUserBricks } from '@jlc-magpie/bricks/node';
import { openCommunity } from '@jlc-magpie/cli/src/community';
import { readUserConfig, writeUserConfig } from '@jlc-magpie/cli/src/user-config';

async function mine(): Promise<Array<{ brick: Brick; standing: BrickStanding }>> {
	const files = await readUserBricks();
	const good = files.map(f => f.brick as Brick).filter(b => !!b && typeof b === 'object' && !validateBrick({ ...b, status: 'draft' }).length && !builtinLibrary().get(b.id));
	return Promise.all(good.map(async (brick) => {
		const standing = standingOf(await brickHash(brick), await readProofs(brick.id));
		return { brick: { ...brick, status: standing.level }, standing };
	}));
}

/** 社区连不上不影响看自己的 */
export async function brickShelf(): Promise<BrickShelf> {
	const own = await mine();
	const url = readUserConfig().community;
	try {
		const community = openCommunity();
		return { mine: own, ...url && { url }, ...community && { community: (await community.index()).bricks } };
	}
	catch (error) {
		return { mine: own, ...url && { url }, trouble: error instanceof Error ? error.message : String(error) };
	}
}

function community() {
	const found = openCommunity();
	if (!found)
		throw new Error('还没填积木社区的网址，到设置里填');
	return found;
}

export async function installBrick(id: string): Promise<void> {
	if ((await mine()).some(m => m.brick.id === id))
		throw new Error('这块已经在你的积木里了');
	await community().install(id);
}

export async function shareBrick(id: string, consent: boolean): Promise<{ state: string }> {
	const found = (await mine()).find(m => m.brick.id === id);
	if (!found)
		throw new Error('你的积木里没有这块');
	if (found.standing.level === 'draft')
		throw new Error(`还差一步才能分享：${found.standing.next[0] ?? '先查完'}`);
	const { refused } = screenBrick(found.brick);
	if (refused.length)
		throw new Error(`这块积木里有不能公开的内容：${refused[0]}`);
	const { author: _author, ...anonymous } = found.brick;
	return community().submit(anonymous, consent);
}

export async function brickFailed(id: string, note: string): Promise<void> {
	const c = community();
	const entry = (await c.index()).bricks.find(b => b.id === id);
	if (!entry)
		throw new Error('社区里没有这块积木');
	await c.report({ id, version: entry.version, works: false, note });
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
