import type { UserConfig } from '@jlc-magpie/cli/src/user-config';
import { describe, expect, it } from 'vitest';
import { channelViews, draftChannel, dropChannel, putChannel } from '../src/server/channels';

function base(): UserConfig {
	return { version: 1, channels: [
		{ id: 'ds', name: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-secret-key-123456', models: [{ id: 'flash', contextWindow: 9000 }], enabled: ['flash'], cacheKey: true, reasoning: 'low', proxy: 'off' },
	], roles: { designer: { channel: 'ds', model: 'flash' }, reviewer: { channel: 'ds', model: 'pro' } } };
}

describe('改模型渠道', () => {
	it('给界面的密钥是打码的，角色在用的模型也列出来', () => {
		const [v] = channelViews(base());
		expect(JSON.stringify(v)).not.toContain('sk-secret-key');
		expect(v).toMatchObject({ host: 'deepseek.com', enabled: ['flash', 'pro'], usedBy: [{ name: '主设计师' }, { name: '审查员' }] });
	});

	it('改名字和模型时密钥留空不变，没露出来的设置还在', () => {
		const c = putChannel(base(), { id: 'ds', name: '我的渠道', apiKey: '', enabled: ['flash', 'chat', 'chat'], models: ['flash', 'chat'] });
		expect(c.channels).toEqual([{ ...base().channels[0], name: '我的渠道', models: [{ id: 'flash', contextWindow: 9000 }, { id: 'chat' }], enabled: ['flash', 'chat'] }]);
		expect(c.roles).toEqual(base().roles);
		expect(putChannel(base(), { id: 'ds', apiKey: ' new ', proxy: '', enabled: ['a'] }).channels[0]).toMatchObject({ apiKey: 'new' });
		expect(putChannel(base(), { id: 'ds', proxy: '', enabled: ['a'] }).channels[0]).not.toHaveProperty('proxy');
	});

	it('第一家接上就让它当主设计师；同一家能接两份', () => {
		const one = putChannel({ version: 1, channels: [], roles: {} }, { preset: 'deepseek', apiKey: 'k', enabled: ['m'] });
		expect(one).toMatchObject({ channels: [{ id: 'desktop-deepseek', name: 'DeepSeek' }], roles: { designer: { model: 'm' } } });
		const two = putChannel(one, { preset: 'deepseek', name: '另一份', apiKey: 'k2', enabled: ['x'] });
		expect(two.channels.map(x => x.id)).toEqual(['desktop-deepseek', 'desktop-deepseek-2']);
		expect(two.roles.designer!.model).toBe('m');
	});

	it('填错了说清楚；本机模型不要密钥', () => {
		expect(() => putChannel(base(), { id: 'ds', enabled: [] })).toThrow('至少勾一个');
		expect(() => draftChannel(base(), { id: 'gone' })).toThrow('不在了');
		expect(() => draftChannel(base(), { name: 'x', baseUrl: 'ftp://a' })).toThrow('http');
		expect(() => draftChannel(base(), { name: 'x', baseUrl: 'https://a.cn/v1' })).toThrow('密钥');
		expect(draftChannel(base(), { name: 'x', baseUrl: 'http://127.0.0.1:11434/v1' })).toMatchObject({ apiKey: '' });
	});

	it('删掉一家，用着它的角色空出来', () => {
		expect(dropChannel(base(), 'ds')).toMatchObject({ channels: [], roles: {} });
		expect(dropChannel(base(), 'ds').roles).toEqual({});
	});
});
