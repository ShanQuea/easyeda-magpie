import { afterEach, describe, expect, it, vi } from 'vitest';
import { sheetReady } from './sheet';

/** 第 after 次问才有图纸框 */
function fakeSheet(after: number) {
	let asked = 0;
	vi.stubGlobal('eda', {
		sch_PrimitiveComponent: { getAll: async () => (++asked > after ? [{ getState_PrimitiveId: () => 'sheet' }] : []) },
		sch_Primitive: { getPrimitivesBBox: async () => ({ minX: 0, minY: 0, maxX: 1170, maxY: 825 }) },
	});
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe('刚打开的页', () => {
	it('图纸框晚一点出来，等它', async () => {
		vi.useFakeTimers();
		fakeSheet(3);
		const ready = sheetReady();
		await vi.runAllTimersAsync();
		await expect(ready).resolves.toBe(true);
	});

	it('这页本来就没有图纸，不会一直等', async () => {
		vi.useFakeTimers();
		fakeSheet(Infinity);
		const ready = sheetReady();
		await vi.runAllTimersAsync();
		await expect(ready).resolves.toBe(false);
	});
});
