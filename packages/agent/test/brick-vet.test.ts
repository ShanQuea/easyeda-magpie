import type { Brick, BrickSource } from '@jlc-magpie/bricks';
import type { ToolContext } from '../src/tools';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { builtinLibrary, planDesign } from '@jlc-magpie/bricks';
import { readProofs, readUserBricks, saveProof, saveUserBrick } from '@jlc-magpie/bricks/node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tools, Workspace } from '../src';
import { blockersOf, raceTrials, wiresAround } from '../src/board-trial';
import { insideFootprints, openPads, rehearseSizes } from '../src/brick-build';
import { libraryOf } from '../src/brick-library';
import { numbersMissing, wiringGaps } from '../src/brick-vet';
import { normalizeQuote, pageCells, quoteInCells } from '../src/documents';
import { FakeHost } from './fake-host';

const pins: Record<string, Array<{ number: string; name: string }>> = {
	C7440: ['OSCI', 'OSCO', 'INT#', 'VSS', 'SDA', 'SCL', 'CLKOUT', 'VDD'].map((name, i) => ({ number: String(i + 1), name })),
	C32346: [{ number: '1', name: 'OSC1' }, { number: '2', name: 'OSC2' }],
	C1525: [{ number: '1', name: '1' }, { number: '2', name: '2' }],
};
const manual = [
	{ page: 1, text: 'PCF8563 Real-time clock\n400 kHz two-wire I2C-bus interface (at VDD = 1.8 V to 5.5 V)\nIntegrated oscillator capacitor\nI2C-bus slave address: read A3h and write A2h' },
	{ page: 2, text: 'Supply current | IDD | 0.25 uA' },
];
const sources: BrickSource[] = [
	{ part: 'U1', port: 'VDD', page: 1, quote: '(at VDD = 1.8 V to 5.5 V)' },
	{ part: 'U1', port: 'I2C', page: 2, quote: 'slave address: read A3h and write A2h' },
	{ part: 'U1', port: 'XTAL', page: 1, quote: 'Integrated oscillator capacitor' },
];
const role = { zh: '零件', en: 'part' };
function ports() {
	return {
		VDD: { kind: 'power-in' as const, net: 'VDD', voltage: [1.8, 5.5] as [number, number], current: 0.001 },
		GND: { kind: 'ground' as const, net: 'GND' },
		I2C: { kind: 'signal' as const, protocol: 'i2c' as const, direction: 'bidir' as const, nets: { SDA: 'SDA', SCL: 'SCL' }, supply: 'VDD', address: [0x51] },
	};
}
function clock(patch: Partial<Brick> = {}) {
	return {
		id: 'sensor.pcf8563',
		category: 'sensor' as const,
		name: { zh: '时钟', en: 'Clock' },
		summary: { zh: '断电也走时', en: 'Keeps time' },
		parts: [
			{ key: 'U1', lcsc: 'C7440', role, pins: { 1: 'XI', 2: 'XO', 4: 'GND', 5: 'SDA', 6: 'SCL', 8: 'VDD' }, noConnect: ['3', '7'] },
			{ key: 'X1', lcsc: 'C32346', role, pins: { 1: 'XI', 2: 'XO' } },
			{ key: 'C1', lcsc: 'C1525', role, pins: { 1: 'VDD', 2: 'GND' } },
		],
		ports: ports(),
		sources,
		...patch,
	};
}

let folder: string;
let ctx: ToolContext;
beforeEach(async () => {
	folder = await mkdtemp(join(tmpdir(), 'magpie-vet-'));
	const host = new FakeHost({} as never);
	Object.assign(host, {
		confirm: async () => true,
		searchParts: async ({ lcsc }: { lcsc?: string }) => (lcsc && pins[lcsc] ? [{ lcsc, mpn: lcsc, stock: 100, datasheet: `https://example.com/${lcsc}.pdf` }] : []),
		partPins: async (lcsc: string) => pins[lcsc] ?? [],
		extractDatasheet: async () => ({ pageCount: 2, pages: [], figures: [], fullText: manual }),
		userBricks: () => readUserBricks(folder),
		saveBrick: (id: string, json: string) => saveUserBrick(id, json, folder),
		brickProofs: (id: string) => readProofs(id, folder),
		saveProof: (id: string, proof: never) => saveProof(id, proof, folder),
	});
	ctx = { workspace: new Workspace(host as never), locale: 'zh' };
});
afterEach(() => rm(folder, { recursive: true, force: true }));
const make = (patch: Partial<Brick> = {}, more = {}) => tools.find(t => t.name === 'new_brick')!.run(ctx, { ...clock(patch), ...more }) as Promise<any>;

describe('照手册拼新积木', () => {
	it('都对得上就存下来，马上能拼；页码抄错了自动改对', async () => {
		const out = await make();
		expect(out).toMatchObject({ saved: true, level: 'draft', toNextLevel: ['自动画一块测试板并通过检查'] });
		const library = await libraryOf(ctx);
		expect(library.get('sensor.pcf8563')!.sources![1]!.page).toBe(1);
		const plan = planDesign({ instances: [{ id: 'usb', brick: 'power.usb-c-5v' }, { id: 'ldo', brick: 'power.ldo-3v3' }, { id: 'mcu', brick: 'mcu.esp32-c3-mini' }, { id: 'rtc', brick: 'sensor.pcf8563' }] }, id => library.get(id));
		expect(plan.ok).toBe(true);
	});

	it('编的原文、对不上的数字、漏掉的出处都拦下', async () => {
		expect((await make({ sources: [{ ...sources[0]!, quote: 'VDD = 1.0 V to 9 V' }, ...sources.slice(1)] })).problems.join()).toContain('not in the manual');
		const wide = ports();
		expect((await make({ ports: { ...wide, VDD: { ...wide.VDD, voltage: [1.8, 6.5] } } })).problems.join()).toContain('6.5 V');
		expect((await make({ sources: [] })).problems.join()).toContain('VDD: no source');
		expect((await make({ ports: { ...wide, I2C: { ...wide.I2C, address: [0x68] } } })).problems.join()).toContain('0x68');
		expect(await readUserBricks(folder)).toEqual([]);
	});

	it('从图上存的积木没有手册原文：查的时候补上，编的不收', async () => {
		const { sources: _none, ...bare } = clock();
		await saveUserBrick('sensor.pcf8563', JSON.stringify({ ...bare, version: '0.1.0', status: 'draft' }), folder);
		const check = (more = {}) => tools.find(t => t.name === 'check_brick')!.run(ctx, { id: 'sensor.pcf8563', ...more }) as Promise<any>;
		const kept = async () => ((await readUserBricks(folder))[0]!.brick as Brick).sources;
		expect((await check()).problems.join()).toContain('VDD: no source');
		expect((await check({ sources: [{ ...sources[0]!, quote: 'VDD = 1.0 V to 9 V' }, ...sources.slice(1)] })).problems.join()).toContain('not in the manual');
		expect(await kept()).toBeUndefined();
		expect(await check({ sources })).toMatchObject({ toNextLevel: ['自动画一块测试板并通过检查'] });
		expect(await kept()).toHaveLength(3);
		expect((await check()).problems).toBeUndefined();
	});

	it('漏了去耦电容、晶振电容要说；手册说芯片里自带的放行', async () => {
		const parts = clock().parts;
		expect((await make({ parts: parts.slice(0, 2) as never })).problems.join()).toContain('no capacitor to ground');
		expect((await make({ sources: sources.slice(0, 2) })).problems.join()).toContain('load capacitors');
	});

	it('手册用弯引号、行尾断词，照常人的写法抄也认；I2C 芯片不写地址不给过', async () => {
		const extra = 'The device’s slave address is D0h and cannot be modi-\nfied by the user. two-wire';
		expect(normalizeQuote(extra)).toContain(normalizeQuote('The device\'s slave address is D0h and cannot be modified by the user'));
		expect(normalizeQuote(extra)).toContain(normalizeQuote('two-wire'));
		const { address: _address, ...bare } = ports().I2C;
		expect((await make({ ports: { ...ports(), I2C: bare } })).problems.join()).toContain('7-bit I2C address');
	});

	it('表格里折成几行的一格照整句抄也认；拿零碎拼的、隔太远的不认', () => {
		const cells = pageCells('Bypass to GND with 2.2-μF, 6.3-V\nVINT | 12 | 14 | — | Internal supply bypass\ncapacitor.\nConnect to motor supply. A 10-μF\nVM | 10 | 12 | — | Device power supply | (minimum) ceramic bypass capacitor to\nGND is recommended.');
		const has = (quote: string) => quoteInCells(cells, normalizeQuote(quote));
		expect(has('Connect to motor supply. A 10-µF (minimum) ceramic bypass capacitor to GND is recommended.')).toBe(true);
		expect(has('Bypass to GND with 2.2-μF, 6.3-V capacitor.')).toBe(true);
		expect(has('Connect to motor supply. A 47-μF (minimum) ceramic bypass capacitor')).toBe(false);
		expect(has('Bypass to GND with 2.2-μF, 6.3-V ceramic capacitor.')).toBe(false);
		expect(has('Internal supply bypass 10 12')).toBe(false);
		expect(has('Bypass to GND with 2.2-μF, 6.3-V GND is recommended.')).toBe(false);
	});

	it('脚写错了告诉它符号上真正的脚名', async () => {
		const parts = structuredClone(clock().parts);
		parts[0]!.pins = { 1: 'XI', 2: 'XO', VEE: 'GND', 5: 'SDA', 6: 'SCL', 8: 'VDD' } as never;
		const out = await make({ parts: parts as never });
		expect(out.saved).toBe(false);
		expect(JSON.stringify(out)).toContain('4(VSS)');
	});

	it('内置积木自己也过得了去耦和晶振这一关', () => {
		const gaps = builtinLibrary().all().flatMap(b => wiringGaps(b, new Map()).map(g => `${b.id} ${g}`));
		expect(gaps).toEqual([]);
	});

	it('地址写成 8 位、二进制都认得', () => {
		const port = ports().I2C;
		expect(numbersMissing(port, ['write A2h'])).toEqual([]);
		expect(numbersMissing(port, ['1 0 1 0 0 0 1 R/W'])).toEqual([]);
		expect(numbersMissing(port, ['7-bit address 0x51'])).toEqual([]);
		expect(numbersMissing(port, ['address 0x68'])).toEqual(['address 0x51']);
	});
});

describe('接地靠铺铜，只修够不着的脚', () => {
	const pad = (number: string, x: number, y: number, net: string) => ({ number, x, y, width: 0.5, height: 0.5, net, layer: 'top' });
	const board = {
		components: [{ ref: 'C15', x: 0, y: 0, angle: 0, side: 'top', pads: [pad('1', -0.5, 0, '3V3'), pad('2', 0.5, 0, 'GND')] }],
		tracks: [
			{ net: 'SDA', layer: 'top', x1: -5, y1: 1, x2: 5, y2: 1, width: 0.2 },
			{ net: 'FAR', layer: 'top', x1: -5, y1: 9, x2: 5, y2: 9, width: 0.2 },
			{ net: 'GND', layer: 'top', x1: 0.5, y1: 0, x2: 0.5, y2: 1, width: 0.2 },
		],
	};
	const connection = (samples: string[], count = samples.length) => ({ passed: false, total: count, categories: [{ name: 'Connection Error', count, samples }] });

	it('只差几个脚没连上时认得出是哪几个，别的毛病不插手', () => {
		const stuck = 'SMD Pad: SMD Pad(GND): C15_2 at (30.95, 54.5) mm, ids: 9c5b';
		expect(openPads(connection([stuck]))).toEqual([{ pad: 'C15.2', net: 'GND' }]);
		expect(openPads(connection(['SMD Pad: SMD Pad(SW_BUCK): U3_3 at (1, 2) mm']))).toEqual([{ pad: 'U3.3', net: 'SW_BUCK' }]);
		expect(openPads(connection([stuck, 'Via: Via(GND): e490 at (100.5, -44.2) mm']))).toEqual([{ pad: 'C15.2', net: 'GND' }]);
		expect(openPads(connection([stuck, 'Track: Track(GND): e10959 at (374.6, -253.5)']))).toEqual([{ pad: 'C15.2', net: 'GND' }]);
		expect(openPads(connection([stuck], 9))).toEqual([]);
		// 好几根线都没通，不是小修小补的事
		expect(openPads(connection(['A', 'B', 'C', 'D'].map((net, i) => `SMD Pad: SMD Pad(${net}): U4_${i} at (1, 2) mm`)))).toEqual([]);
		const library = connection([stuck]);
		library.categories.push({ name: 'Clearance Error in the same footprint', count: 2, samples: ['x'] });
		expect(openPads(library)).toEqual([{ pad: 'C15.2', net: 'GND' }]);
		const mixed = connection([stuck]);
		mixed.categories.push({ name: 'Clearance Error', count: 1, samples: ['x'] });
		expect(openPads(mixed)).toEqual([]);
		expect(openPads({ passed: true, total: 0, categories: [] })).toEqual([]);
	});

	it('只剩库里封装自带的毛病：说得出是哪个件，混了别的就不放过', () => {
		const own = { name: 'Clearance Error in the same footprint', count: 2, samples: ['SMD Pad to Slot Region: SMD Pad(GND): USB1_B1A12 - Slot Region: e100e55 4.9mil, should be >= 6mil on Top Layer at (37.93, 6.8) mm'] };
		expect(insideFootprints({ passed: false, total: 2, categories: [own] })).toEqual(['USB1']);
		expect(insideFootprints({ passed: false, total: 3, categories: [own, { name: 'Clearance Error', count: 1, samples: ['x'] }] })).toEqual([]);
		expect(insideFootprints({ passed: true, total: 0, categories: [] })).toEqual([]);
	});

	it('先在内存里试布：不通就放大，通了连线一起带走；尺寸定死的不放大', async () => {
		const tried: number[] = [];
		const tryOut = async (size: number) => {
			tried.push(size);
			return { score: { open: size < 64 ? ['VM'] : [], tooClose: 0 }, nets: [String(size)] } as never;
		};
		const grown = await rehearseSizes<number>(56, tryOut, async size => size + 4);
		expect(grown.done).toBe(64);
		expect(grown.trial!.nets).toEqual(['64']);
		expect(tried).toEqual([56, 60, 64]);
		expect(await rehearseSizes<number>(56, tryOut)).toEqual({ done: 56 });
		// 没有布线器的宿主：照原样往下走
		expect(await rehearseSizes<number>(56, async () => undefined, async size => size + 4)).toEqual({ done: 56 });
	});

	it('几种摆法一起试：谁先全通用谁，别的停掉；都不通用毛病最少的', async () => {
		const stopped: string[] = [];
		const trial = (open: string[]) => ({ score: { open, tooClose: 0 }, nets: [] }) as never;
		const run = (left: Record<string, [number, string[]]>) => (at: string, { signal }: { signal: AbortSignal }) => new Promise<never>((resolve, reject) => {
			const [ms, open] = left[at]!;
			let done = false;
			const timer = setTimeout(() => {
				done = true;
				resolve(trial(open));
			}, ms);
			signal.addEventListener('abort', () => {
				if (done)
					return;
				clearTimeout(timer);
				stopped.push(at);
				reject(new Error('stopped'));
			});
		});
		const won = await raceTrials(['慢的', '快的', '没轮到'], 2, run({ 慢的: [500, []], 快的: [5, []], 没轮到: [5, []] }));
		expect(won.at).toBe('快的');
		expect(stopped).toEqual(['慢的']);
		const least = await raceTrials(['差三根', '差一根'], 1, run({ 差三根: [1, ['A', 'B', 'C']], 差一根: [1, ['A']] }));
		expect([least.at, least.trial!.score.open]).toEqual(['差一根', ['A']]);
		expect(await raceTrials(['没有布线器'], 3, async () => undefined)).toEqual({ at: '没有布线器' });
		const heldBack = async (left: Record<string, number>, fixed: string[]) => {
			const repaired: string[] = [];
			const best = await raceTrials(Object.keys(left), 1, async (at, { hold }) => {
				await hold(left[at]!);
				repaired.push(at);
				return trial(left[at] && !fixed.includes(at) ? ['A'] : []);
			});
			return [best.at, repaired];
		};
		expect(await heldBack({ 差两根: 2, 全通: 0, 没轮到: 0 }, [])).toEqual(['全通', ['全通']]);
		expect(await heldBack({ 差两根: 2, 差一根: 1, 差三根: 3 }, ['差一根'])).toEqual(['差一根', ['差一根']]);
	});

	it('只挪围着它的线', () => {
		expect(wiresAround(board as never, ['C15.2'])).toEqual(['SDA']);
		expect(wiresAround(board as never, ['C99.1'])).toEqual([]);
		expect(blockersOf(board as never, ['3V3'], 1.6)).toEqual(['SDA']);
		const many = { ...board, components: Array.from({ length: 6 }, (_, i) => ({ ...board.components[0]!, ref: `C${i}` })) };
		expect(blockersOf(many as never, ['3V3'], 1.6)).toEqual([]);
	});
});
