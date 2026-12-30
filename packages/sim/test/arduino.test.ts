import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fqbn, printsDecimals, targetOf } from '../src/arduino';
import { hasCore, removeTools } from '../src/build-tools';

describe('编译 Arduino 程序', () => {
	it('看得出程序有没有印小数', () => {
		expect(printsDecimals('snprintf(b, 8, "%.1f C", t);')).toBe(true);
		expect(printsDecimals('snprintf(b, 8, "%5.2f", t);')).toBe(true);
		expect(printsDecimals('snprintf(b, 8, "%.*f", 1, t);')).toBe(true);
		expect(printsDecimals('snprintf(b, 8, "%d.%d%%", a / 10, a % 10);')).toBe(false);
		expect(printsDecimals('tft.print("50% full"); int r = a % foo;')).toBe(false);
	});

	it('按器件的完整型号选板', () => {
		expect(fqbn(targetOf({ model: 'ch32v203', part: 'CH32V203C8T6' })!)).toBe('WCH:ch32v:CH32V20x_EVT:pnum=CH32V203C8,clock=72MHz_HSI');
		expect(fqbn(targetOf({ model: 'stm32f103', part: 'STM32F103C8T6', clock: 8e6 })!)).toContain('pnum=BLUEPILL_F103C8');
	});
});

it('卸载一家扩展只删那一家；全卸完才清缓存', async () => {
	const home = mkdtempSync(join(tmpdir(), 'magpie-tools-'));
	const put = (...path: string[]) => {
		mkdirSync(join(home, ...path.slice(0, -1)), { recursive: true });
		writeFileSync(join(home, ...path), 'x');
	};
	put(process.platform === 'win32' ? 'arduino-cli.exe' : 'arduino-cli');
	put('stm32.ok');
	put('ch32.ok');
	put('data', 'packages', 'STMicroelectronics', 'hardware', 'stm32', 'a');
	put('data', 'packages', 'WCH', 'hardware', 'ch32v', 'a');
	put('cache', 'a');
	expect([hasCore('stm32', home), hasCore('ch32', home)]).toEqual([true, true]);
	await removeTools('stm32', home);
	expect([hasCore('stm32', home), hasCore('ch32', home), existsSync(join(home, 'cache', 'a'))]).toEqual([false, true, true]);
	expect(existsSync(join(home, 'data', 'packages', 'STMicroelectronics'))).toBe(false);
	await removeTools('ch32', home);
	expect([hasCore('ch32', home), existsSync(join(home, 'cache')), existsSync(join(home, 'data', 'packages', 'WCH'))]).toEqual([false, false, false]);
});
