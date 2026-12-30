import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let expectDrawn: typeof import('./netlist').expectDrawn;
let readNetlist: typeof import('./netlist').readNetlist;

function exporting(list: object[]): { reads: () => number } {
	let n = 0;
	vi.stubGlobal('eda', {
		dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: 'p' }) },
		dmt_Schematic: { getCurrentSchematicInfo: async () => ({ uuid: 's', name: 'S' }) },
		dmt_Pcb: { getCurrentPcbInfo: async () => undefined },
		sch_Netlist: { getNetlist: async () => JSON.stringify(list[Math.min(n++, list.length - 1)]) },
	});
	return { reads: () => n };
}
const chip = (ref: string, net: string) => ({ components: { a: { props: { Designator: ref }, pinInfoMap: { 9: { net } } } } });
const good = (n: { components?: Record<string, any> }) => n.components?.a.props.Designator === 'U4' && n.components.a.pinInfoMap[9].net === 'VBUS';

describe('读网表', () => {
	beforeEach(async () => {
		vi.resetModules();
		({ expectDrawn, readNetlist } = await import('./netlist'));
		vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 200 });
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it('刚画完一块，嘉立创还在编号：等它编完再读', async () => {
		exporting([chip('U?', ''), chip('U3', '$5N1'), chip('U4', 'VBUS')]);
		expectDrawn(good);
		expect(JSON.parse((await readNetlist()).text)).toEqual(chip('U4', 'VBUS'));
	});

	it('刚读到好的，紧接着又变回半成品：后面几次读也等', async () => {
		exporting([chip('U4', 'VBUS'), chip('U3', '$5N1'), chip('U?', ''), chip('U4', 'VBUS')]);
		expectDrawn(good);
		for (let i = 0; i < 2; i++)
			expect(JSON.parse((await readNetlist()).text)).toEqual(chip('U4', 'VBUS'));
	});

	it('没画东西就不等：用户自己图里本来就有没编号的件', async () => {
		const { reads } = exporting([chip('U?', 'X')]);
		expect(JSON.parse((await readNetlist()).text)).toEqual(chip('U?', 'X'));
		expect(reads()).toBe(1);
	});

	it('一直等不到也会照实交出去，而且只等这一回', async () => {
		const { reads } = exporting([chip('U3', '$5N1')]);
		expectDrawn(good);
		expect(JSON.parse((await readNetlist()).text)).toEqual(chip('U3', '$5N1'));
		const before = reads();
		await readNetlist();
		expect(reads()).toBe(before + 1);
	});
});
