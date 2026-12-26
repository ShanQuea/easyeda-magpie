import process from 'node:process';
import { Community } from '@jlc-magpie/bricks/community';
import { readUserConfig } from './user-config';

/** 设置里填了网址才有社区 */
export function openCommunity(): Community | undefined {
	const url = process.env.MAGPIE_COMMUNITY || readUserConfig().community;
	return url ? new Community(url) : undefined;
}
