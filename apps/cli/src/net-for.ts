import type { Net } from '@jlc-magpie/sim/node';
import { nodeDeps } from './detect';
import { concreteProxyUrl, loadNetwork, routedFetch } from './proxy';
import { readUserConfig } from './user-config';

export async function netFor(url: string): Promise<Net> {
	const route = (await loadNetwork(readUserConfig().proxy, undefined, nodeDeps().run)).route(url);
	return { fetch: routedFetch(route) as unknown as typeof fetch, ...route.kind === 'proxy' && { proxy: await concreteProxyUrl(route.url) } };
}
