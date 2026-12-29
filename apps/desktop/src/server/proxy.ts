import type { ProxySettings } from '@jlc-magpie/cli/src/proxy';
import type { ProxyView } from '../shared/types';
import { nodeDeps } from '@jlc-magpie/cli/src/detect';
import { detectProxy, displayProxy, normalizeProxyUrl } from '@jlc-magpie/cli/src/proxy';
import { readUserConfig, writeUserConfig } from '@jlc-magpie/cli/src/user-config';

const bare = (url: string) => displayProxy(url).replace(/^http:\/\//, '');

export async function proxyView(): Promise<ProxyView> {
	const { proxy } = readUserConfig();
	const found = await detectProxy(nodeDeps().run).catch(() => undefined);
	const system = found?.system ?? found?.env;
	const url = system?.https ?? system?.http;
	return { mode: proxy?.mode ?? 'system', url: proxy?.url ? bare(proxy.url) : '', ...url && { system: bare(url) }, open: (found?.suggestions ?? []).map(s => ({ url: bare(s.url), client: s.client })) };
}

/** 只写端口也认，就当是本机的 */
export function saveProxy(mode: unknown, url: unknown): ProxySettings {
	const config = readUserConfig();
	const typed = typeof url === 'string' ? url.trim() : '';
	const old = config.proxy?.url;
	const kept = old && (!typed || typed === bare(old)) ? old : undefined;
	if (mode !== 'system' && mode !== 'off' && mode !== 'manual')
		throw new Error('没有这种代理方式');
	const address = mode === 'manual' ? kept ?? normalizeProxyUrl(/^\d{1,5}$/.test(typed) ? `127.0.0.1:${typed}` : typed) : kept;
	const proxy: ProxySettings = { mode, ...address && { url: address } };
	writeUserConfig({ ...config, proxy });
	return proxy;
}
