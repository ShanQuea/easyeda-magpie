import { describe, expect, it } from 'vitest';
import { tools } from '../src/tools';
import { Workspace } from '../src/workspace';
import { FakeHost } from './fake-host';

const tool = (name: string) => tools.find(t => t.name === name)!;
const design = { instances: [{ id: 'usb', brick: 'power.usb-c-5v' }, { id: 'ldo', brick: 'power.ldo-3v3' }, { id: 'mcu', brick: 'mcu.stm32f103' }, { id: 'led', brick: 'light.led' }], links: [], firmware: 'void setup() { pinMode(PA0, OUTPUT); }\nvoid loop() { digitalWrite(PA0, HIGH); }', title: '小灯' };

describe('烧进真板子', () => {
	function start() {
		const host = new FakeHost(undefined as never) as any;
		const jobs: any[] = [];
		const chips: any[] = [];
		host.simRuntime = undefined;
		host.showSimulation = async () => ({ shown: true });
		host.compileProgram = async (_: string, chip: any) => {
			chips.push(chip);
			return { hex: 'AA==' };
		};
		host.burn = async (job: any) => {
			jobs.push(job);
			return { said: 'hello', notes: [] };
		};
		host.burners = async () => ({ found: [], hint: '插上 USB' });
		return { host, jobs, chips, ctx: { workspace: new Workspace(host), locale: 'zh' as const } };
	}

	it('没试玩过、没插板子、用户不点头，都不写', async () => {
		const { host, jobs, chips, ctx } = start();
		await expect(tool('flash_board').run(ctx, {})).rejects.toThrow('simulate_board');
		await tool('simulate_board').run(ctx, design);
		// 积木里写着 8M 晶振，编译要用
		expect(chips[0]).toMatchObject({ model: 'stm32f103', clock: 8e6 });
		expect(await tool('flash_board').run(ctx, {})).toMatchObject({ flashed: false, tell: expect.stringContaining('插上 USB') });
		host.burners = async () => ({ found: [{ way: 'stm32-serial', label: 'COM5（CH340）', port: 'COM5' }], hint: '' });
		host.confirm = async (lines: string[]) => {
			host.confirmed.push(lines);
			return false;
		};
		expect(await tool('flash_board').run(ctx, {})).toMatchObject({ flashed: false });
		expect(host.confirmed.at(-1).join()).toMatch(/COM5[\s\S]*盖掉[\s\S]*BOOT/);
		expect(jobs).toHaveLength(0);
	});

	it('插着好几个先问烧哪个，点了头才写，把板子说的话带回来', async () => {
		const { host, jobs, ctx } = start();
		await tool('simulate_board').run(ctx, design);
		host.burners = async () => ({ found: [{ way: 'stlink', label: 'ST-Link' }, { way: 'stm32-serial', label: 'COM5（CH340）', port: 'COM5' }], hint: '' });
		host.ask = async (_: string, options: any[]) => options[1].label;
		host.confirm = async () => true;
		expect(await tool('flash_board').run(ctx, {})).toMatchObject({ flashed: true, to: 'COM5（CH340）', printed: 'hello' });
		expect(jobs[0]).toMatchObject({ chip: { model: 'stm32f103' }, firmware: design.firmware, hex: 'AA==', burner: { port: 'COM5' } });
		await tool('flash_board').run(ctx, { port: 'st-link' });
		expect(jobs[1].burner.way).toBe('stlink');
	});
});
