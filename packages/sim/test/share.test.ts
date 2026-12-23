import { describe, expect, it } from 'vitest';
import { lanAddress, qrPage, qrSvg, sharePage } from '../src/node';

const v4 = (address: string, internal = false) => ({ address, internal, family: 'IPv4' as const, netmask: '', mac: '', cidr: null });

describe('手机扫码试玩', () => {
	it('挑真网卡的地址，虚拟网卡排后面', () => {
		expect(lanAddress({ 'lo': [v4('127.0.0.1', true)], 'vEthernet (WSL)': [v4('172.20.0.1')], '以太网': [v4('10.0.0.5')], 'WLAN': [v4('192.168.1.8')] })).toBe('192.168.1.8');
		expect(lanAddress({ 'VMware Network Adapter VMnet8': [v4('192.168.80.1')], '以太网': [v4('10.1.2.3')] })).toBe('10.1.2.3');
		expect(lanAddress({ 以太网: [v4('169.254.3.4')] })).toBeUndefined();
	});

	it('只有带随机串的地址打得开；再分享一次，上一个就关了', async () => {
		const first = await sharePage('<h1>板子</h1>', { address: '127.0.0.1' });
		expect(await (await fetch(first.url)).text()).toBe('<h1>板子</h1>');
		const root = new URL(first.url).origin;
		expect((await fetch(root)).status).toBe(404);
		expect((await fetch(`${root}/abc`)).status).toBe(404);
		expect((await fetch(first.url, { method: 'POST' })).status).toBe(404);
		const second = await sharePage('two', { address: '127.0.0.1' });
		await expect(fetch(first.url)).rejects.toThrow();
		expect(await (await fetch(second.url)).text()).toBe('two');
		second.close();
		await expect(fetch(second.url)).rejects.toThrow();
	});

	it('二维码页写着地址，标题转义', () => {
		expect(qrSvg('http://192.168.1.8:1234/abc')).toMatch(/^<svg .*<path d="M4 4h1/);
		const page = qrPage('http://x/y', '<b>灯', 120);
		expect(page).toContain('http://x/y');
		expect(page).not.toContain('<b>灯');
	});
});
