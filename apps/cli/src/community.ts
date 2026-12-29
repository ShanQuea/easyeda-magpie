import process from 'node:process';
import { Community } from '@jlc-magpie/bricks/community';
import { openShelf } from '@jlc-magpie/bricks/github';
import { readUserConfig } from './user-config';

/** 设置里自己填的社区 */
export function openCommunity(): Community | undefined {
	const url = process.env.MAGPIE_COMMUNITY || readUserConfig().community;
	return url ? new Community(url) : undefined;
}

export async function anyCommunity(): Promise<Community | undefined> {
	return openCommunity() ?? (await openShelf())?.community;
}
