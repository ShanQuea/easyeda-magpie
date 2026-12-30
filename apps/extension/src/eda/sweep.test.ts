import { afterEach, describe, expect, it, vi } from 'vitest';

type Box = [number, number, number, number];

function fakePage(page: {
	parts: Record<string, { box: Box; pins: Array<[number, number]> }>;
	wires: Record<string, number[]>;
	flags: Record<string, [number, number]>;
	frames: Record<string, Box>;
	texts: Record<string, Box>;
}) {
	const deleted: string[] = [];
	const drop = (bag: Record<string, unknown>) => async (ids: string[]) => {
		for (const id of ids) {
			delete bag[id];
			deleted.push(id);
		}
		return true;
	};
	const component = (id: string, at?: [number, number]) => ({
		getState_PrimitiveId: () => id,
		getState_Designator: () => id,
		getState_X: () => at?.[0],
		getState_Y: () => at?.[1],
	});
	vi.stubGlobal('eda', {
		sch_PrimitiveComponent: {
			getAll: async (type: string) => type === 'netflag'
				? Object.entries(page.flags).map(([id, at]) => component(id, at))
				: Object.keys(page.parts).map(id => component(id)),
			getAllPinsByPrimitiveId: async (id: string) => page.parts[id]?.pins.map(([x, y], i) => ({ getState_X: () => x, getState_Y: () => y, getState_PinNumber: () => String(i + 1) })),
			getAllPrimitiveId: async () => [...Object.keys(page.parts), ...Object.keys(page.flags)],
			delete: async (ids: string[]) => {
				await drop(page.flags)(ids.filter(id => id in page.flags));
				await drop(page.parts)(ids.filter(id => id in page.parts));
				return true;
			},
		},
		sch_PrimitiveWire: {
			getAll: async () => Object.entries(page.wires).map(([id, line]) => ({ getState_PrimitiveId: () => id, getState_Line: () => line })),
			getAllPrimitiveId: async () => Object.keys(page.wires),
			delete: drop(page.wires),
		},
		sch_PrimitivePolygon: { getAllPrimitiveId: async () => Object.keys(page.frames), delete: drop(page.frames) },
		sch_PrimitiveRectangle: { getAllPrimitiveId: async () => [], delete: async () => true },
		sch_PrimitiveText: { getAllPrimitiveId: async () => Object.keys(page.texts), delete: drop(page.texts) },
		sch_Primitive: {
			getPrimitivesBBox: async ([id]: string[]) => {
				const b = page.parts[id!]?.box ?? page.frames[id!] ?? page.texts[id!];
				return b && { minX: b[0], minY: b[1], maxX: b[2], maxY: b[3] };
			},
		},
	});
	return deleted;
}

afterEach(() => vi.unstubAllGlobals());

describe('删器件后清扫', { timeout: 30_000 }, () => {
	it('清掉只连着删掉器件的线和地符号、删空了的块框和块名；还接着剩下器件的线、别的块不动', async () => {
		const deleted = fakePage({
			parts: { R1: { box: [300, -20, 320, 0], pins: [[300, -10], [320, -10]] } },
			wires: {
				stub1: [100, 0, 120, 0],
				stub2: [100, -10, 120, -10, 120, -30],
				live: [320, -10, 340, -10],
				orphanInFrame: [60, -60, 80, -60],
			},
			flags: { gnd: [120, -30], vcc: [340, -10] },
			frames: { frame1: [50, -100, 200, 50], frame2: [250, -100, 400, 50] },
			texts: { title1: [55, 40, 120, 48], title2: [255, 40, 320, 48] },
		});
		const { sweep } = await import('./sheet-edit');
		await sweep({ pins: [[100, 0], [100, -10]], boxes: [[90, -15, 100, 5]] });
		expect(deleted.sort()).toEqual(['frame1', 'gnd', 'orphanInFrame', 'stub1', 'stub2', 'title1']);
	});

	it('框里还有别的器件就不删框', async () => {
		const deleted = fakePage({
			parts: { C1: { box: [150, -20, 160, 0], pins: [[155, 0], [155, -20]] } },
			wires: { stub: [100, 0, 120, 0] },
			flags: {},
			frames: { frame1: [50, -100, 200, 50] },
			texts: { title1: [55, 40, 120, 48] },
		});
		const { sweep } = await import('./sheet-edit');
		await sweep({ pins: [[100, 0]], boxes: [[90, -5, 100, 5]] });
		expect(deleted).toEqual(['stub']);
	});
});

describe('整块删掉', { timeout: 30_000 }, () => {
	it('只在件之间走的线跟着一起清，不一只脚一只脚断；和留下的件共用的线才单独断', async () => {
		const page = {
			parts: {
				U1: { box: [0, 0, 20, 20] as Box, pins: [[20, 10], [20, 0]] as Array<[number, number]> },
				C1: { box: [60, 0, 80, 20] as Box, pins: [[60, 10], [80, 10]] as Array<[number, number]> },
				R1: { box: [60, -40, 80, -20] as Box, pins: [[60, -30], [80, -30]] as Array<[number, number]> },
			},
			wires: { inner: [20, 10, 60, 10], outer: [20, 0, 40, 0, 40, -30, 60, -30] },
			flags: { gnd: [80, 10] as [number, number] },
			frames: {},
			texts: {},
		};
		const deleted = fakePage(page);
		let exports = 0;
		const now = { uuid: 'p1', name: 'P1' };
		Object.assign(eda, {
			dmt_Schematic: { getCurrentSchematicPageInfo: async () => now, getCurrentSchematicAllSchematicPagesInfo: async () => [now], getCurrentSchematicInfo: async () => ({ uuid: 's', page: [now] }) },
			dmt_EditorControl: { openDocument: async () => 't' },
			sch_Netlist: { getNetlist: async () => {
				exports++;
				return JSON.stringify({ components: Object.fromEntries(Object.keys(page.parts).map(ref => [ref, { props: { Designator: ref }, pinInfoMap: {} }])) });
			} },
		});
		const { deleteParts } = await import('./sheet-edit');
		expect(await deleteParts(['U1', 'C1'])).toEqual({ deleted: ['U1', 'C1'], missing: [] });
		expect(Object.keys(page.parts)).toEqual(['R1']);
		expect(deleted).toContain('inner');
		expect(deleted).toContain('gnd');
		// 共用的那只脚断一次、最后核对一次
		expect(exports).toBeLessThanOrEqual(3);
	});
});
