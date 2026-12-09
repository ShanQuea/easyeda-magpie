import { afterEach, describe, expect, it, vi } from 'vitest';

function fakeEda(ids: Record<string, string[]>) {
	const deleted: Record<string, string[]> = {};
	const kind = (name: string) => ({
		getAllPrimitiveId: async () => [...ids[name]!],
		delete: async (list: string[]) => {
			deleted[name] = list;
			ids[name] = ids[name]!.filter(id => !list.includes(id));
			return true;
		},
	});
	vi.stubGlobal('eda', { sch_PrimitiveComponent: kind('parts'), sch_PrimitiveWire: kind('wires'), sch_PrimitivePolygon: kind('polygons'), sch_PrimitiveText: kind('texts') });
	return deleted;
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe('新建原理图页', () => {
	it('等页面元数据就绪，重试被拒绝的改名并回读确认后才打开', async () => {
		vi.useFakeTimers();
		const page = { uuid: 'page-1', name: 'P1', parentSchematicUuid: 'sch-1' };
		let renameCalls = 0;
		let active = 'old-page';
		const openDocument = vi.fn(async (id: string) => {
			active = id;
		});
		vi.stubGlobal('eda', {
			dmt_Schematic: {
				getCurrentSchematicInfo: async () => ({ uuid: 'sch-1' }),
				createSchematicPage: async () => page.uuid,
				getSchematicPageInfo: async () => page,
				modifySchematicPageName: async (_id: string, name: string) => {
					renameCalls++;
					if (renameCalls === 1)
						return false;
					page.name = name;
					return true;
				},
				getCurrentSchematicPageInfo: async () => ({ uuid: active }),
				deleteSchematicPage: vi.fn(),
			},
			dmt_EditorControl: { openDocument },
		});
		const { newPage } = await import('./draw');
		const result = newPage('电源与保护');
		await vi.runAllTimersAsync();
		await expect(result).resolves.toBe(page.uuid);
		expect(renameCalls).toBe(2);
		expect(page.name).toBe('电源与保护');
		expect(openDocument).toHaveBeenCalledWith(page.uuid);
	}, 15_000);

	it('改名回读失败时不继续绘制，并清理刚创建的空白页', async () => {
		vi.useFakeTimers();
		const deleteSchematicPage = vi.fn(async () => true);
		vi.stubGlobal('eda', {
			dmt_Schematic: {
				getCurrentSchematicInfo: async () => ({ uuid: 'sch-1' }),
				createSchematicPage: async () => 'page-1',
				getSchematicPageInfo: async () => ({ uuid: 'page-1', name: 'P1', parentSchematicUuid: 'sch-1' }),
				modifySchematicPageName: async () => true,
				deleteSchematicPage,
			},
			dmt_EditorControl: { openDocument: vi.fn() },
		});
		const { newPage } = await import('./draw');
		const result = newPage('电源与保护');
		const rejected = expect(result).rejects.toThrow('回读仍不是');
		await vi.runAllTimersAsync();
		await rejected;
		expect(deleteSchematicPage).toHaveBeenCalledWith('page-1');
		expect(eda.dmt_EditorControl.openDocument).not.toHaveBeenCalled();
	});
});

describe('画功能块失败回滚', () => {
	it('只删这次新加的器件、导线、框和文字，原来的不动', async () => {
		const ids = { parts: ['U1'], wires: ['w1'], polygons: [], texts: ['t1'] };
		const deleted = fakeEda(ids);
		const { pageIds, rollback } = await import('./draw');
		const before = await pageIds();
		ids.parts.push('U12', 'U13');
		ids.wires.push('w2');
		expect(await rollback(before)).toBe(3);
		expect(deleted).toEqual({ parts: ['U12', 'U13'], wires: ['w2'] });
		expect(ids.parts).toEqual(['U1']);
	});
});
