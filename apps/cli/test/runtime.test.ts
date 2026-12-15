import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { buildRuntime, INVOKE_LIMIT } from '../src/eda/runtime';

describe('命令行运行时', () => {
	it('打出来的脚本装得进 lceda-pro invoke（留 64 KB 余量），不带试玩页代码', async () => {
		const { code } = await buildRuntime();
		expect(Buffer.byteLength(code)).toBeLessThan(INVOKE_LIMIT - 64 * 1024);
		expect(code).not.toContain('createRp2040');
	}, 60_000);
});
