import type { MagpieConfig } from '@jlc-magpie/core';

export interface Store {
	read: (key: string) => unknown;
	write: (key: string, value: unknown) => Promise<void>;
}

/** 扩展的用户配置，跟着嘉立创账号走 */
export const edaStore: Store = {
	read(key) {
		try {
			return eda.sys_Storage.getExtensionUserConfig(key);
		}
		catch {
			return undefined;
		}
	},
	async write(key, value) {
		await eda.sys_Storage.setExtensionUserConfig(key, value);
	},
};

export function readConfig(store: Store, projectKey: string): MagpieConfig {
	const raw = store.read(`config:${projectKey}`);
	return raw && typeof raw === 'object' ? raw as MagpieConfig : {};
}
