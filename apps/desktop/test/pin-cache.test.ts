import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { cachePins } from '../src/server/pin-cache';

it('查到过的引脚下次直接用，查空的不记，过期重查，文件坏了照样能查', async () => {
	const file = join(mkdtempSync(join(tmpdir(), 'magpie-pins-')), 'cache/pins.json');
	let time = 1000;
	const read = vi.fn(async (lcsc: string) => (lcsc === 'C0' ? [] : [{ number: '1', name: 'VCC' }]));
	await cachePins(read, file, () => time)('C1');
	expect(await cachePins(read, file, () => time)('C1')).toEqual([{ number: '1', name: 'VCC' }]);
	expect(read).toHaveBeenCalledTimes(1);
	await cachePins(read, file, () => time)('C0');
	await cachePins(read, file, () => time)('C0');
	expect(read).toHaveBeenCalledTimes(3);
	time += 31 * 86_400_000;
	await cachePins(read, file, () => time)('C1');
	expect(read).toHaveBeenCalledTimes(4);
	writeFileSync(file, '{');
	expect(await cachePins(read, file, () => time)('C1')).toHaveLength(1);
});
