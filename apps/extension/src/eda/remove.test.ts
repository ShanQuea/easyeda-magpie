import { afterEach, describe, expect, it, vi } from 'vitest';
import { removeConfirmed } from './remove';

afterEach(() => {
	vi.useRealTimers();
});

describe('批量删除回读确认', () => {
	it('删了说成功但还在的再删；整批删不动就一个一个删；真删不掉的交回去', async () => {
		vi.useFakeTimers();
		const ids = new Set(['a', 'b', 'c', 'stuck']);
		let calls = 0;
		const api = {
			delete: vi.fn(async (list: string[]) => {
				calls++;
				if (calls === 1 || (list.length > 1 && list.includes('stuck')))
					return calls === 1;
				for (const id of list.filter(id => id !== 'stuck'))
					ids.delete(id);
				return !list.includes('stuck');
			}),
		};
		const left = removeConfirmed(api, ['a', 'b', 'c', 'stuck'], async () => [...ids]);
		await vi.runAllTimersAsync();
		expect(await left).toEqual(['stuck']);
		expect([...ids]).toEqual(['stuck']);
		expect(api.delete).toHaveBeenCalledWith(['stuck']);
	});

	it('读不回来时信 delete 的返回值', async () => {
		const api = { delete: vi.fn(async () => true) };
		expect(await removeConfirmed(api, ['a'], async () => {
			throw new Error('no list');
		})).toEqual([]);
		expect(api.delete).toHaveBeenCalledTimes(1);
	});
});
