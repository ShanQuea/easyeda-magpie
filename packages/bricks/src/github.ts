import type { CommunityIndex } from './community';
import type { Brick } from './types';
import { Community, CommunityError } from './community';

export const COMMUNITY_REPO = 'ShanQuea/easyeda-magpie';
const FOLDER = 'community';
/** 两个地址是同一份，哪个先通用哪个 */
const SHELVES = [`https://raw.githubusercontent.com/${COMMUNITY_REPO}/main/${FOLDER}`, `https://cdn.jsdelivr.net/gh/${COMMUNITY_REPO}@main/${FOLDER}`];

export class GithubCommunity extends Community {
	override submit(): Promise<never> {
		return Promise.reject(new Error('发布在灵鹊的「积木库」里点：选中这块积木，按「发布到社区」 / Publish from the brick library page of the Magpie app: select the brick and press 发布到社区'));
	}

	override challenge(): Promise<never> {
		return Promise.reject(new Error('这个社区还不能在线领自检口令，做成了就到 GitHub 上说一声 / This community has no self-test codes yet; tell others on GitHub'));
	}

	override report(): Promise<never> {
		return Promise.reject(new Error(`到 https://github.com/${COMMUNITY_REPO}/issues 说一声做没做成 / Report it on GitHub Issues`));
	}
}

export async function openShelf(get: typeof fetch = fetch): Promise<{ community: Community; index: CommunityIndex } | undefined> {
	try {
		return await Promise.any(SHELVES.map(async (url) => {
			const community = new GithubCommunity(url, undefined, get);
			return { community, index: await community.index() };
		}));
	}
	catch (error) {
		const all = error instanceof AggregateError ? error.errors as unknown[] : [error];
		if (all.some(e => e instanceof CommunityError && e.status === 404))
			return undefined;
		throw new Error('连不上 GitHub，检查一下网络或代理');
	}
}

export function publicBrick(brick: Brick): Brick {
	const { status: _status, evidence: _evidence, author: _author, ...rest } = brick;
	return { ...rest, status: 'draft' };
}

export const brickPath = (brick: Pick<Brick, 'id' | 'version'>) => `${FOLDER}/bricks/${brick.id}/${brick.version}.json`;

export function publishPage(brick: Brick): { url: string; json: string } {
	return { url: `https://github.com/${COMMUNITY_REPO}/new/main?filename=${encodeURIComponent(brickPath(brick))}`, json: `${JSON.stringify(publicBrick(brick), null, '\t')}\n` };
}

export function issuePage(brick: { id: string; version: string }, note: string): string {
	return `https://github.com/${COMMUNITY_REPO}/issues/new?${new URLSearchParams({ title: `积木没做成：${brick.id} ${brick.version}`, body: `${[...note].slice(0, 300).join('')}\n` })}`;
}
