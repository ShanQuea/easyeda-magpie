import process from 'node:process';
import { Community } from '@jlc-magpie/bricks/community';
import { openShelf } from '@jlc-magpie/bricks/github';
import { nodeDeps } from './detect';
import { loadNetwork, routedFetch } from './proxy';
import { readUserConfig } from './user-config';

function proxied(): typeof fetch {
	let net: ReturnType<typeof loadNetwork> | undefined;
	return (async (url: string, init?: object) => {
		net ??= loadNetwork(readUserConfig().proxy, undefined, nodeDeps().run);
		return routedFetch((await net).route(url))(url, init);
	}) as unknown as typeof fetch;
}

/** 设置里自己填的社区 */
export function openCommunity(): Community | undefined {
	const url = process.env.MAGPIE_COMMUNITY || readUserConfig().community;
	return url ? new Community(url, undefined, proxied()) : undefined;
}

export const repoShelf = () => openShelf(proxied());

export async function anyCommunity(): Promise<Community | undefined> {
	return openCommunity() ?? (await repoShelf())?.community;
}
