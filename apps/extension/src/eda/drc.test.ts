import { afterEach, describe, expect, it, vi } from 'vitest';
import { runDrc, summarizeDrc } from './drc';
import { drawRouting, moveLabels, patchTrack, setCopperLayerCount, updatePcb } from './pcb-edit';

afterEach(() => vi.unstubAllGlobals());

describe('写回 PCB 和运行 DRC', () => {
	it('changes copper layers only when EasyEDA confirms and readback matches', async () => {
		let layers = 2;
		let source = 'before';
		const set = vi.fn(async (next: number) => {
			layers = next;
			source = 'after';
			return true;
		});
		vi.stubGlobal('eda', {
			dmt_Pcb: { getCurrentPcbInfo: async () => ({ uuid: 'pcb' }) },
			dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: 'pcb' }) },
			pcb_Layer: {
				getTheNumberOfCopperLayers: async () => layers,
				getAllLayers: async () => Array.from({ length: layers }, (_, i) => ({ id: i === 0 ? 1 : i === layers - 1 ? 2 : 14 + i, name: `Layer${i}`, type: i === 1 ? 'PLANE' : 'SIGNAL', layerStatus: 1 })),
				setTheNumberOfCopperLayers: set,
			},
			pcb_Document: {},
			sys_FileManager: { getDocumentSource: async () => source },
		});
		await expect(setCopperLayerCount(4)).resolves.toEqual({ before: 2, after: 4 });
		expect(set).toHaveBeenCalledExactlyOnceWith(4);
	});

	it('does not report success when the requested copper layer count did not read back', async () => {
		vi.stubGlobal('eda', {
			dmt_Pcb: { getCurrentPcbInfo: async () => ({ uuid: 'pcb' }) },
			dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: 'pcb' }) },
			pcb_Layer: {
				getTheNumberOfCopperLayers: async () => 2,
				getAllLayers: async () => Array.from({ length: 2 }, (_, i) => ({ id: i + 1, name: `Layer${i}`, type: 'SIGNAL', layerStatus: 1 })),
				setTheNumberOfCopperLayers: async () => false,
			},
			pcb_Document: {},
			sys_FileManager: { getDocumentSource: async () => 'same' },
		});
		await expect(setCopperLayerCount(4)).rejects.toThrow('did not apply');
	}, 10_000);

	it('puts the original line back if creating a replacement segment fails', async () => {
		const def = { net: 'VBUS', layer: 1, x1: 0, y1: 0, x2: 80, y2: 0, width: 8 };
		const remove = vi.fn(async (_ids: string | string[]) => true);
		const create = vi.fn().mockResolvedValueOnce({ getState_PrimitiveId: () => 'new-1' }).mockResolvedValueOnce(undefined).mockResolvedValueOnce({ getState_PrimitiveId: () => 'restored' });
		vi.stubGlobal('eda', {
			dmt_Pcb: { getCurrentPcbInfo: async () => ({ uuid: 'pcb' }) },
			dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: 'pcb' }) },
			sys_FileManager: { getDocumentSource: async () => `source-${create.mock.calls.length}` },
			pcb_PrimitiveLine: {
				create,
				delete: remove,
				get: async () => ({
					getState_PrimitiveLock: () => false,
					getState_Net: () => def.net,
					getState_Layer: () => def.layer,
					getState_LineWidth: () => def.width,
					getState_StartX: () => def.x1,
					getState_StartY: () => def.y1,
					getState_EndX: () => def.x2,
					getState_EndY: () => def.y2,
				}),
			},
		});
		await expect(patchTrack('e829', def, [[10, -10], [70, -10]])).rejects.toThrow('did not create');
		expect(remove.mock.calls).toEqual([['e829'], [['new-1']]]);
		expect(create).toHaveBeenLastCalledWith('VBUS', 1, 0, 0, 80, 0, 8, false);
	});

	it('moves only the matching visible silkscreen attribute and reports an unchanged position', async () => {
		const attr = (id: string, parent: string, layer: number) => ({
			getState_PrimitiveId: () => id,
			getState_ParentPrimitiveId: () => parent,
			getState_Key: () => 'Designator',
			getState_Value: () => 'R1',
			getState_ValueVisible: () => true,
			getState_Layer: () => layer,
			getState_X: () => 0,
			getState_Y: () => 0,
			getState_Rotation: () => 0,
			getState_AlignMode: () => 5,
		});
		const intended = attr('bottom-label', 'part', 4);
		let source = 'before';
		const modify = vi.fn(async () => {
			source = 'after';
			return intended;
		});
		vi.stubGlobal('eda', {
			dmt_Pcb: { getCurrentPcbInfo: async () => ({ uuid: 'pcb' }) },
			dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: 'pcb' }) },
			pcb_PrimitiveComponent: { getAll: async () => [{ getState_Designator: () => 'R1', getState_PrimitiveId: () => 'part', getState_Layer: () => 2 }] },
			pcb_PrimitiveAttribute: {
				getAll: async () => [attr('unrelated', 'other', 4), attr('top-label', 'part', 3), intended],
				modify,
				get: async () => intended,
			},
			sys_FileManager: { getDocumentSource: async () => source },
		});
		await expect(moveLabels([{ ref: 'R1', x: 100, y: 200, rotation: 0 }])).resolves.toEqual({ missing: ['R1'] });
		expect(modify).toHaveBeenCalledExactlyOnceWith('bottom-label', { x: 100, y: 200, rotation: 0, alignMode: 5 });
	});

	it.each([true, false])('刷新后再跑原生 DRC，以第二次结果为准（已恢复：%s）', async (recovered) => {
		const issue = [{ name: '连接性错误', list: [{ net: 'CC2' }] }];
		const refresh = vi.fn(async () => true);
		const stop = vi.fn(async () => true);
		const start = vi.fn(async () => true);
		const check = vi.fn().mockResolvedValueOnce(issue).mockResolvedValueOnce(recovered ? [] : issue);
		vi.stubGlobal('eda', {
			dmt_Pcb: { getCurrentPcbInfo: async () => ({ uuid: 'pcb' }) },
			dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: 'pcb' }) },
			pcb_Document: {
				getCalculatingRatlineStatus: async () => 'active',
				startCalculatingRatline: start,
				stopCalculatingRatline: stop,
				triggerCanvasUpdateCalculation: refresh,
			},
			pcb_Drc: { check },
		});
		await expect(runDrc()).resolves.toMatchObject({ passed: recovered, total: recovered ? 0 : 1 });
		expect(refresh).toHaveBeenCalledTimes(2);
		expect(check).toHaveBeenCalledTimes(2);
		expect(check).toHaveBeenLastCalledWith(true, true, true);
		expect(stop).toHaveBeenCalledExactlyOnceWith();
		expect(start).toHaveBeenCalledExactlyOnceWith();
		expect(check.mock.invocationCallOrder[0]).toBeLessThan(stop.mock.invocationCallOrder[0]!);
		expect(stop.mock.invocationCallOrder[0]).toBeLessThan(start.mock.invocationCallOrder[0]!);
		expect(start.mock.invocationCallOrder[0]).toBeLessThan(check.mock.invocationCallOrder[1]!);
	});

	it('兼容没有飞线重算接口的编辑器，并保留原生报错', async () => {
		const issue = [{ name: '连接线错误', list: [{ net: 'GND' }] }];
		const check = vi.fn(async () => issue);
		vi.stubGlobal('eda', {
			dmt_Pcb: { getCurrentPcbInfo: async () => ({ uuid: 'pcb' }) },
			dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: 'pcb' }) },
			pcb_Document: {},
			pcb_Drc: { check },
		});
		await expect(runDrc()).resolves.toMatchObject({ passed: false, total: 1 });
		expect(check).toHaveBeenCalledTimes(2);
	});

	it('rechecks native DRC on the same PCB after reactivating its tab', async () => {
		const issue = [{ name: 'Connection Error', list: [{ net: 'CAN_TXD' }] }];
		const clearance = [{ name: 'Clearance Error', list: ['5.9mil'] }];
		let active = 'pcb';
		const openDocument = vi.fn(async (uuid: string) => {
			active = uuid;
		});
		const check = vi.fn(async () => {
			expect(active).toBe('pcb');
			return openDocument.mock.calls.length ? clearance : [...issue, ...clearance];
		});
		vi.stubGlobal('eda', {
			dmt_Pcb: { getCurrentPcbInfo: async () => ({ uuid: 'pcb', parentBoardName: 'board' }) },
			dmt_Board: { getAllBoardsInfo: async () => [{ name: 'board', schematic: { page: [{ uuid: 'sch-page' }] } }] },
			dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: active }) },
			dmt_EditorControl: { openDocument },
			pcb_Document: {},
			pcb_Drc: { check },
		});
		await expect(runDrc()).resolves.toMatchObject({ passed: false, total: 1, categories: [{ name: 'Clearance Error' }] });
		expect(openDocument.mock.calls).toEqual([['sch-page'], ['pcb']]);
		expect(check).toHaveBeenCalledTimes(3);
	});

	it.each([true, false])('only closes the PCB after a confirmed save (%s)', async (saved) => {
		const connection = { name: 'Connection Error', list: [{ net: 'ISO_PWR_EN' }] };
		const clearance = { name: 'Clearance Error', list: ['5.9mil'] };
		let tabId: string | undefined = 'old-tab';
		const save = vi.fn(async () => saved);
		const closeDocument = vi.fn(async () => {
			tabId = undefined;
			return true;
		});
		const openDocument = vi.fn(async () => {
			tabId = 'new-tab';
			return tabId;
		});
		const check = vi.fn(async () => tabId === 'new-tab' ? [clearance] : [connection, clearance]);
		vi.stubGlobal('eda', {
			dmt_Pcb: { getCurrentPcbInfo: async () => ({ uuid: 'pcb' }) },
			dmt_SelectControl: { getCurrentDocumentInfo: async () => tabId ? { uuid: 'pcb', tabId, parentProjectUuid: 'project' } : undefined },
			dmt_EditorControl: { openDocument, closeDocument },
			pcb_Document: { save },
			pcb_Drc: { check },
		});
		await expect(runDrc(true)).resolves.toMatchObject({
			passed: false,
			total: saved ? 1 : 2,
			reload: { status: saved ? 'completed' : 'failed', before: 2 },
		});
		expect(save).toHaveBeenCalledTimes(1);
		expect(check).toHaveBeenCalledTimes(saved ? 3 : 2);
		if (saved) {
			expect(closeDocument).toHaveBeenCalledExactlyOnceWith('old-tab');
			expect(openDocument).toHaveBeenCalledExactlyOnceWith('pcb');
			expect(save.mock.invocationCallOrder[0]).toBeLessThan(closeDocument.mock.invocationCallOrder[0]!);
			expect(closeDocument.mock.invocationCallOrder[0]).toBeLessThan(openDocument.mock.invocationCallOrder[0]!);
		}
		else {
			expect(closeDocument).not.toHaveBeenCalled();
			expect(openDocument).not.toHaveBeenCalled();
		}
	});

	it.each([true, false])('verifies a changed pad net even when the PCB part count is unchanged (%s)', async (updated) => {
		vi.useFakeTimers();
		try {
			let active = 'sch-page';
			let reads = 0;
			const importChanges = vi.fn(async () => true);
			const schematic = { uuid: 'sch', parentBoardName: 'board' };
			vi.stubGlobal('eda', {
				dmt_Pcb: { getCurrentPcbInfo: async () => active === 'pcb' ? { uuid: 'pcb' } : undefined },
				dmt_Schematic: { getCurrentSchematicInfo: async () => schematic, getCurrentSchematicPageInfo: async () => ({ uuid: active }) },
				dmt_Board: { getAllBoardsInfo: async () => [{ name: 'board', pcb: { uuid: 'pcb' } }] },
				dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: active }) },
				dmt_EditorControl: { openDocument: async (uuid: string) => { active = uuid; } },
				sch_Netlist: { getNetlist: async () => JSON.stringify({ components: { u: { props: { 'Designator': 'U1', 'Convert to PCB': 'yes', ...updated && { Footprint: 'fp' } }, pinInfoMap: { 7: { net: 'CAN_TXD' } } } } }) },
				sys_FileManager: { getDocumentSource: async () => String(reads) },
				pcb_Document: { importChanges },
				pcb_PrimitiveComponent: { getAll: async () => {
					const net = ++reads > 1 && updated ? 'CAN_TXD' : 'OLD';
					return [{ getState_Designator: () => 'U1', getState_Footprint: () => ({ uuid: 'fp' }), getState_Pads: () => [{ padNumber: '7', net }] }];
				} },
			});
			const result = updatePcb();
			const checked = updated ? expect(result).resolves.toEqual({ parts: 1 }) : expect(result).rejects.toThrow('U1.7: OLD → CAN_TXD');
			await vi.runAllTimersAsync();
			await checked;
			expect(importChanges).toHaveBeenCalledExactlyOnceWith('sch', true);
			expect(reads).toBeGreaterThan(1);
		}
		finally {
			vi.useRealTimers();
		}
	});

	it('零件都到齐了、嘉立创却一直不回话：不干等；还有该删的旧件就接着等', async () => {
		vi.useFakeTimers();
		try {
			let active = 'sch-page';
			let old = true;
			const part = (ref: string) => ({ getState_Designator: () => ref, getState_Footprint: () => ({ uuid: 'fp' }), getState_Pads: () => [{ padNumber: '1', net: 'GND' }] });
			vi.stubGlobal('eda', {
				dmt_Pcb: { getCurrentPcbInfo: async () => active === 'pcb' ? { uuid: 'pcb' } : undefined },
				dmt_Schematic: { getCurrentSchematicInfo: async () => ({ uuid: 'sch', parentBoardName: 'board' }), getCurrentSchematicPageInfo: async () => ({ uuid: active }) },
				dmt_Board: { getAllBoardsInfo: async () => [{ name: 'board', pcb: { uuid: 'pcb' } }] },
				dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: active }) },
				dmt_EditorControl: { openDocument: async (uuid: string) => { active = uuid; } },
				sch_Netlist: { getNetlist: async () => JSON.stringify({ components: { u: { props: { 'Designator': 'U1', 'Convert to PCB': 'yes', 'Footprint': 'fp' }, pinInfoMap: { 1: { net: 'GND' } } } } }) },
				sys_FileManager: { getDocumentSource: async () => 'same' },
				pcb_Document: { importChanges: () => new Promise(() => {}) },
				pcb_PrimitiveComponent: { getAll: async () => [part('U1'), ...old ? [part('R9')] : []] },
			});
			let done = false;
			const result = updatePcb().then((r) => {
				done = true;
				return r;
			});
			await vi.advanceTimersByTimeAsync(30_000);
			expect(done).toBe(false);
			old = false;
			await vi.advanceTimersByTimeAsync(20_000);
			expect(done).toBe(true);
			await expect(result).resolves.toEqual({ parts: 1 });
		}
		finally {
			vi.useRealTimers();
		}
	});

	it('恢复旧的飞线开关，在线写铜和重铺，检查前刷新', async () => {
		const calls: string[] = [];
		let ratlines = 'inactive';
		let source = 'before';
		const stop = vi.fn();
		vi.stubGlobal('eda', {
			dmt_Pcb: { getCurrentPcbInfo: async () => ({ uuid: 'pcb' }) },
			dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: 'pcb' }) },
			pcb_Document: {
				getCalculatingRatlineStatus: async () => ratlines,
				startCalculatingRatline: async () => {
					calls.push('start ratlines');
					ratlines = 'active';
					return true;
				},
				stopCalculatingRatline: stop,
				triggerCanvasUpdateCalculation: async () => {
					calls.push('refresh');
					return true;
				},
			},
			pcb_PrimitiveLine: {
				create: async () => {
					expect(ratlines).toBe('active');
					calls.push('track');
					source = 'after';
					return {};
				},
			},
			pcb_PrimitivePour: {
				getAll: async () => [{
					getState_PrimitiveId: () => 'pour',
					rebuildCopperRegion: async () => {
						calls.push('rebuild');
						return {};
					},
				}],
				rebuildCopperRegions: async () => [],
			},
			pcb_Drc: {
				check: async () => {
					calls.push('drc');
					return [];
				},
			},
			sys_FileManager: { getDocumentSource: async () => source },
		});
		const result = await drawRouting({ remove: [], vias: [], tracks: [{ net: 'VCC', layer: 1, x1: 0, y1: 0, x2: 20, y2: 0, width: 6 }] });
		expect(result).toEqual({ tracks: 1, vias: 0, pours: 1 });
		await expect(runDrc()).resolves.toMatchObject({ passed: true });
		expect(calls).toEqual(['start ratlines', 'track', 'rebuild', 'refresh', 'refresh', 'drc']);
		expect(stop).not.toHaveBeenCalled();
	});
});

describe('dRC 汇总', () => {
	it('分组树按类别数错误，每类带几条原样样例和各网络的个数', () => {
		const tree = [
			{ name: '安全间距', children: [{ name: '导线-焊盘', children: [{ x: 1, y: 2, net: 'A' }, { x: 3, y: 4, net: 'B' }] }] },
			{ title: '板框', list: ['U4.1 离板框 0.2mm'] },
		];
		expect(summarizeDrc(tree)).toEqual({
			passed: false,
			total: 3,
			categories: [
				{ name: '安全间距', count: 2, samples: ['{"x":1,"y":2,"net":"A"}', '{"x":3,"y":4,"net":"B"}'], nets: { A: 1, B: 1 } },
				{ name: '板框', count: 1, samples: ['U4.1 离板框 0.2mm'] },
			],
		});
	});

	it('嘉立创的错误条目写成一行：两个对象、实测和要求、层、位置', () => {
		const leaf = { errorObjType: 'SMD Pad to Track', obj1: { typeName: 'Track', suffix: '(USB_DN): e1838' }, obj2: { typeName: 'SMD Pad', suffix: ': U2_31' }, layer: 'Top Layer', explanation: { param: { minDistance: '4.2mil', shouldBe: '>= 6mil' } }, pos: { x: 209.85, y: -93.71 } };
		const r = summarizeDrc([{ name: 'Clearance Error', list: [{ name: 'SMD Pad to Track', list: [leaf] }] }]);
		expect(r.categories[0]!.samples).toEqual(['SMD Pad to Track: Track(USB_DN): e1838 - SMD Pad: U2_31 4.2mil, should be >= 6mil on Top Layer at (209.8, -93.7)']);
		const [spot] = r.categories[0]!.spots!;
		expect(spot!.x).toBeCloseTo(53.3);
		expect(spot!.y).toBeCloseTo(-23.8);
	});

	it('空数组就是通过', () => {
		expect(summarizeDrc([])).toEqual({ passed: true, total: 0, categories: [] });
	});

	it('保留嵌套的连接线错误，并从图元提取网络名', () => {
		const result = summarizeDrc([{ name: 'PCB DRC', children: [{
			name: '连接线错误',
			list: [{ obj1: { typeName: 'Track', suffix: '(+3V3): e1838' }, obj2: { netName: '+3V3' }, objs: ['5cff0992d618e231'] }],
		}] }]);
		expect(result).toMatchObject({
			passed: false,
			total: 1,
			categories: [{ name: '连接线错误', nets: { '+3V3': 1 }, objectIds: ['5cff0992d618e231'] }],
		});
	});
});
