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
	vi.stubGlobal('eda', { sch_PrimitiveComponent: { ...kind('parts'), getAll: async () => ids.parts }, sch_PrimitiveWire: kind('wires'), sch_PrimitivePolygon: kind('polygons'), sch_PrimitiveText: kind('texts') });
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

	it('整页撤空了：碰一下让网表重算，别留着已经不在的零件', async () => {
		const ids: Record<string, string[]> = { parts: [], wires: [], polygons: [], texts: [] };
		fakeEda(ids);
		let stale = true;
		Object.assign(eda.sch_PrimitiveComponent, { getAll: async () => ids.parts });
		Object.assign(eda.sch_PrimitiveWire, { create: async () => {
			ids.wires!.push('touch');
			stale = false;
			return { getState_PrimitiveId: () => 'touch' };
		} });
		const { pageIds, rollback } = await import('./draw');
		const before = await pageIds();
		ids.parts!.push('U12');
		expect(await rollback(before)).toBe(1);
		expect(stale).toBe(false);
		expect(ids.wires).toEqual([]);
	});
});

describe('更新 PCB 前读网表', () => {
	it('有几页还是没编号的样子：逐页碰一下，编号齐了再用', async () => {
		vi.useFakeTimers();
		const touched: string[] = [];
		let active = 'p1';
		vi.stubGlobal('eda', {
			dmt_EditorControl: { openDocument: async (id: string) => {
				active = id;
			} },
			dmt_Schematic: { getCurrentSchematicInfo: async () => ({ uuid: 's' }), getCurrentSchematicPageInfo: async () => ({ uuid: active }), getCurrentSchematicAllSchematicPagesInfo: async () => [{ uuid: 'p1' }, { uuid: 'p2' }] },
			sch_PrimitiveWire: {
				create: async () => {
					touched.push(active);
					return { getState_PrimitiveId: () => 'w' };
				},
				delete: async () => true,
			},
			sch_Netlist: { getNetlist: async () => JSON.stringify({ components: { a: { props: { Designator: touched.includes('p2') ? 'U1' : 'U?' } } } }) },
		});
		const { numberedNetlist } = await import('./netlist');
		const result = numberedNetlist();
		await vi.runAllTimersAsync();
		expect(await result).toContain('U1');
		expect(touched).toEqual(['p1', 'p2']);
		expect(active).toBe('p1');
	});
});

describe('改完接线的回读', () => {
	const netlist = (pins: Record<string, Record<string, string>>) => ({
		components: Object.fromEntries(Object.entries(pins).map(([ref, nets]) => [ref, {
			props: { Designator: ref },
			pinInfoMap: Object.fromEntries(Object.entries(nets).map(([n, net]) => [n, { net }])),
		}])),
	});
	const before = [
		{ ref: 'R1', number: '1', net: '$1N5' },
		{ ref: 'USB1', number: 'A5', net: '$1N5' },
		{ ref: 'R2', number: '1', net: '$1N6' },
		{ ref: 'USB1', number: 'B5', net: '$1N6' },
		{ ref: 'USB1', number: 'A1B12', net: '' },
		{ ref: 'C1', number: '1', net: 'VBUS' },
	];

	it('没起名的网络重新编号不算改动', async () => {
		const { wiringKept } = await import('./draw');
		const after = netlist({ R1: { 1: '$1N7' }, R2: { 1: '$1N8' }, USB1: { A5: '$1N7', B5: '$1N8', A1B12: 'GND' }, C1: { 1: 'VBUS' } });
		expect(wiringKept(after as any, before, p => p.number === 'A1B12')).toBe(true);
	});

	it('两组并到一起、组被拆开、命名网络变了都算改坏', async () => {
		const { wiringKept } = await import('./draw');
		const skip = (p: { number: string }) => p.number === 'A1B12';
		expect(wiringKept(netlist({ R1: { 1: '$1N7' }, R2: { 1: '$1N7' }, USB1: { A5: '$1N7', B5: '$1N7' }, C1: { 1: 'VBUS' } }) as any, before, skip)).toBe(false);
		expect(wiringKept(netlist({ R1: { 1: '$1N7' }, R2: { 1: '$1N8' }, USB1: { A5: '$1N9', B5: '$1N8' }, C1: { 1: 'VBUS' } }) as any, before, skip)).toBe(false);
		expect(wiringKept(netlist({ R1: { 1: '$1N7' }, R2: { 1: '$1N8' }, USB1: { A5: '$1N7', B5: '$1N8' }, C1: { 1: 'GND' } }) as any, before, skip)).toBe(false);
	});
});

describe('单独接一只脚的引出线', () => {
	const wire = (line: number[]) => ({ getState_Line: () => line }) as any;

	it('往下拐的地线会压到下面几只脚的线头：不算干净；直着引出才行', async () => {
		const { pathClear } = await import('./draw');
		const taken: Array<[number, number]> = [[0, -10], [-20, -10], [0, -20], [-20, -20]];
		expect(pathClear([[0, 0], [-20, 0], [-20, -20]], true, taken, [])).toBe(false);
		expect(pathClear([[0, 0], [-20, 0]], false, taken, [])).toBe(true);
	});

	it('线头落在别的线上、或者别的线头落在这条线上，都算会接上', async () => {
		const { pathClear } = await import('./draw');
		expect(pathClear([[0, 0], [-20, 0]], false, [], [wire([-20, 10, -20, -10])])).toBe(false);
		expect(pathClear([[0, 0], [-40, 0]], false, [], [wire([-20, 0, -20, -30])])).toBe(false);
		// 从中间横穿过去、不落线头：嘉立创不连
		expect(pathClear([[0, 0], [-40, 0]], false, [], [wire([-20, 10, -20, -10])])).toBe(true);
	});
});

it('位号以图上真实的为准：嘉立创补空缺改了号，不当成没画上', async () => {
	const part = (id: string, ref: string) => ({ getState_PrimitiveId: () => id, getState_Designator: () => ref });
	vi.stubGlobal('eda', { sch_PrimitiveComponent: { getAll: async () => [part('b', 'SW1'), part('a', 'U1')] } });
	const { designatorsOf } = await import('./draw');
	expect(await designatorsOf(['a', 'b', 'c'])).toEqual(['U1', 'SW1', undefined]);
});

describe('画完核对没过的说明', () => {
	it('说出哪只脚不对、哪两个网络被连在一起', async () => {
		const { netMismatches } = await import('./draw');
		const part = (ref: string, lcsc: string, pins: Record<string, string>) => ({ props: { 'Designator': ref, 'Supplier Part': lcsc }, pinInfoMap: Object.fromEntries(Object.entries(pins).map(([k, net]) => [k, { net }])) });
		const netlist = { components: { a: part('U1', 'C1', { 1: 'BAT-', 2: '$1N3' }), b: part('Q1', 'C2', { 1: 'BAT-' }) } };
		const problems = netMismatches(netlist, [
			{ ref: 'U1', lcsc: 'C1', nets: { 1: 'BAT-', 2: 'OD' } },
			{ ref: 'Q1', lcsc: 'C2', nets: { 1: 'GND' } },
			{ ref: 'R1', lcsc: 'C3', nets: { 1: 'GND' } },
		]);
		expect(problems).toContain('U1 的 2 脚要接 OD，实际是 $1N3');
		expect(problems).toContain('R1（C3）不在网表里');
		expect(problems.some(p => p.startsWith('BAT- 和 GND 被连成了同一个网络') && p.includes('Q1.1'))).toBe(true);
	}, 30000);
});

describe('换料时脚长不同', () => {
	it('新电容脚更长：居中放，两头各补一根直线', async () => {
		const { bridgePins } = await import('./parts');
		const old = new Map<string, [number, number]>([['1', [100, 100]], ['2', [100, 120]]]);
		const longer = new Map<string, [number, number]>([['1', [100, 95]], ['2', [100, 125]]]);
		const plan = bridgePins(old, longer)!;
		expect(plan.shift).toEqual([0, 0]);
		expect(plan.wires).toEqual([[{ number: '1', at: [100, 100] }, [100, 95]], [{ number: '2', at: [100, 120] }, [100, 125]]]);
		expect(bridgePins(old, new Map([['1', [100, 100]], ['3', [100, 120]]]))).toBeUndefined();
		expect(bridgePins(old, new Map([['1', [90, 100]], ['2', [110, 130]]]))).toBeUndefined();
	}, 30000);

	it('核对接线：命名网络要一致，自动名只看分没分开', async () => {
		const { sameWiring } = await import('./parts');
		const n = (o: Record<string, string>) => Object.fromEntries(Object.entries(o).map(([k, net]) => [k, { net }]));
		expect(sameWiring({ 1: 'VBUS', 2: '$1N5' }, n({ 1: 'VBUS', 2: '$1N9' }))).toBe(true);
		expect(sameWiring({ 1: 'VBUS', 2: '$1N5' }, n({ 1: 'VBUS', 2: 'VBUS' }))).toBe(false);
		expect(sameWiring({ 1: '$1N1', 2: '$1N5' }, n({ 1: '$1N3', 2: '$1N3' }))).toBe(false);
		expect(sameWiring({ 1: 'GND' }, n({ 1: '' }))).toBe(false);
	});
});

describe('库符号原点没画在格点上', () => {
	it('每只脚偏同样一点才整个挪；在格点上或各偏各的不动', async () => {
		const { commonDrift } = await import('./draw');
		expect(commonDrift([[1, 15], [-19, -5], [21, -15]])).toEqual([1, 0]);
		expect(commonDrift([[0, 15], [-20, -5]])).toBeUndefined();
		expect(commonDrift([[1, 15], [-20, -5]])).toBeUndefined();
	});
});

describe('块名宽度', () => {
	it('长标题算得比排版窄的块宽，框才包得住', async () => {
		const { titleWidth } = await import('./draw');
		expect(titleWidth('6. 0.96 寸 OLED 屏接口', 25)).toBeGreaterThan(220);
		expect(titleWidth('4. 旋钮', 25)).toBeLessThan(120);
	});
});

describe('原位换料', () => {
	function sheet(reject: number[]) {
		interface Part { id: string; lcsc: string; ref: string }
		const page: Part[] = [{ id: 'old', lcsc: 'C1', ref: 'R1' }];
		let count = 0;
		const view = (p: Part) => ({ getState_PrimitiveId: () => p.id, getState_Designator: () => p.ref, getState_X: () => 0, getState_Y: () => 0, getState_Rotation: () => 0, getState_Mirror: () => false, getState_AddIntoBom: () => true, getState_AddIntoPcb: () => true, getState_UniqueId: () => 'uid' });
		const pin = (n: string, x: number) => ({ getState_PinNumber: () => n, getState_X: () => x, getState_Y: () => 0 });
		vi.stubGlobal('eda', {
			dmt_Pcb: { getCurrentPcbInfo: async () => undefined },
			dmt_EditorControl: { zoomToSelectedPrimitives: async () => true },
			sch_SelectControl: { clearSelected: async () => true, doSelectPrimitives: async () => true },
			lib_LibrariesList: { getSystemLibraryUuid: async () => 'sys' },
			lib_Device: { search: async (lcsc: string) => [{ uuid: lcsc, libraryUuid: 'sys', footprintUuid: 'f', otherProperty: { 'Supplier Part': lcsc } }], getByLcscIds: async () => undefined },
			sch_Netlist: { getNetlist: async () => JSON.stringify({ components: Object.fromEntries(page.map(p => [p.id, { props: { 'Designator': p.ref, 'Supplier Part': p.lcsc }, pinInfoMap: { 1: { net: 'VCC' }, 2: { net: 'OUT' } } }])) }) },
			sch_PrimitiveWire: { delete: async () => true },
			sch_PrimitiveComponent: {
				getAll: async () => page.map(view),
				getAllPinsByPrimitiveId: async () => [pin('1', 0), pin('2', 10)],
				create: async (d: { uuid: string }) => {
					const part = { id: `new${++count}`, lcsc: d.uuid, ref: 'R?' };
					if (!reject.includes(count))
						page.push(part);
					return view(part);
				},
				delete: async (p: { getState_PrimitiveId: () => string }) => {
					const at = page.findIndex(x => x.id === p.getState_PrimitiveId());
					if (at >= 0)
						page.splice(at, 1);
					return true;
				},
				modify: async (p: { getState_PrimitiveId: () => string }, props: { designator: string }) => {
					const part = page.find(x => x.id === p.getState_PrimitiveId());
					if (part)
						part.ref = props.designator;
					return part && view(part);
				},
			},
		});
		return page;
	}

	it('换成了：位号不变，图上只有新的那颗', async () => {
		const page = sheet([]);
		const { replacePart } = await import('./parts');
		await replacePart('R1', 'C2');
		expect(page).toEqual([{ id: 'new2', lcsc: 'C2', ref: 'R1' }]);
	}, 20_000);

	it('嘉立创嘴上放好了图上没有：旧件放回去，位号还在', async () => {
		const page = sheet([2]);
		const { replacePart } = await import('./parts');
		await expect(replacePart('R1', 'C2')).rejects.toThrow('已经放回原来那颗');
		expect(page).toEqual([{ id: 'new3', lcsc: 'C1', ref: 'R1' }]);
	}, 20_000);
});
