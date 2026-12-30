import type { DesignHost } from '@jlc-magpie/agent';
import { buildSimPage, layoutSimBoard, readSimBoard } from '@jlc-magpie/sim';
import { expect, it, vi } from 'vitest';
import { Brain, chatState } from '../src/server/brain';
import { Burning, needsBuild, ToolShed } from '../src/server/burn';

const device = (instance: string, model: string, pins: Record<string, number> = {}) => ({ instance, brick: '', name: { zh: instance, en: instance }, count: 1, model, pins }) as never;
const page = (chip: string, firmware: string, more = {}) => buildSimPage(layoutSimBoard([device('mcu', chip)], { title: 't', firmware, locale: 'zh', ...more }));

function start(html: string | undefined, host: Partial<DesignHost>) {
	const seen: string[] = [];
	const burning: Burning = new Burning(() => host as DesignHost, () => html, () => burning.state && seen.push(`${burning.state.what}${burning.state.part === undefined ? '' : ` ${burning.state.part}`}`));
	return { burning, seen };
}

it('烧的就是试玩页里那份程序；编译好的不再编一遍', async () => {
	const jobs: any[] = [];
	const burner = { way: 'stm32-serial', label: 'COM5（CH340）', port: 'COM5' };
	const { burning, seen } = start(page('stm32f103', 'void setup() {}', { part: 'STM32F103C8T6', compiled: { name: 'program.hex', data: 'AAAA' } }), {
		burners: async () => ({ found: [burner], hint: '' }),
		compileProgram: vi.fn(),
		burn: async (job, say) => {
			say?.('写进板子', 0.5);
			jobs.push(job);
			return { said: 'hi', notes: [] };
		},
	});
	const look = await burning.look();
	expect(look).toMatchObject({ chip: 'STM32F103', found: [{ label: burner.label }] });
	expect(look.found[0]!.lines.join()).toMatch(/盖掉[\s\S]*BOOT/);
	expect(look.install).toBeUndefined();
	await burning.start(burner.label);
	expect(jobs).toEqual([{ chip: { model: 'stm32f103', part: 'STM32F103C8T6' }, firmware: 'void setup() {}', hex: 'AAAA', burner }]);
	expect(seen).toEqual(['准备', '写进板子 0.5', '烧好了 1']);
	expect(burning.state?.done?.said).toBe('hi');
	burning.clear();
	expect(burning.state).toBeUndefined();
});

it('没编译过的先装工具再编；出了岔子说得出原因，板子拔了不乱写', async () => {
	let installed = false;
	const burn = vi.fn(async () => ({ said: '', notes: [] }));
	const { burning, seen } = start(page('ch32v203', 'void setup() {}'), {
		burners: async () => ({ found: [{ way: 'wchlink', label: 'WCH-LinkE' }], hint: '' }),
		compileProgram: async () => (installed ? { hex: 'BBBB' } : { missing: 'ch32', label: 'CH32', download: 240, disk: 820 }),
		installBuildTools: async () => void (installed = true),
		burn,
	});
	await burning.start('WCH-LinkE');
	expect(burn).toHaveBeenCalledWith(expect.objectContaining({ hex: 'BBBB' }), expect.anything());
	expect(seen[1]).toBe('编译程序');
	await burning.start('COM9');
	expect(burning.state?.failed).toContain('不见了');
	expect(burn).toHaveBeenCalledTimes(1);
	await expect(start(undefined, {}).burning.look()).rejects.toThrow('还没有能烧的程序');
});

it('开着自动，改板子不用问；装扩展、烧录、公开这些照样要点头', async () => {
	const brain = new Brain();
	expect(brain.auto).toBe(true);
	expect(await brain.confirm(['挪一下 U1'])).toBe(true);
	expect(await brain.confirm(['改设计规则'], { sensitive: true })).toBe(true);
	for (const value of ['yes', undefined]) {
		const answer = brain.confirm(['下载 390 MB'], { sensitive: true, always: true, title: '先装扩展', yes: '装上', no: '先不装' });
		const prompt = chatState(brain.store.get(), true).prompt!;
		expect(prompt).toMatchObject({ kind: 'confirm', title: '先装扩展', yes: '装上', no: '先不装' });
		brain.answer(prompt.id, value);
		expect(await answer).toBe(value === 'yes');
	}
});

it('试玩页上缺扩展：装好、编好、换成能跑的那一页；编不过说得出原因', async () => {
	const html = page('ch32v203', 'void setup() {}', { part: 'CH32V203C8T6' });
	expect(needsBuild(html)).toBe('ch32');
	expect(needsBuild(page('ch32v203', 'void setup() {}', { compiled: { name: 'p.hex', data: 'AAAA' } }))).toBeUndefined();
	expect(needsBuild(page('esp32-c3', 'print(1)'))).toBeUndefined();
	let error: string | undefined;
	const install = vi.fn(async () => {});
	const shed = new ToolShed(() => ({ installBuildTools: install, compileProgram: async () => (error ? { error } : { hex: 'QkJC' }) }) as unknown as DesignHost, vi.fn());
	const out = await shed.build(html) as { html: string };
	expect(readSimBoard(out.html)).toMatchObject({ chip: 'ch32v203', firmware: 'void setup() {}', compiled: { data: 'QkJC' } });
	expect(needsBuild(out.html)).toBeUndefined();
	error = 'x was not declared';
	expect(await shed.build(html)).toEqual({ error });
});

it('扩展同时只动一家；装不上记着原因', async () => {
	let finish = () => {};
	const remove = vi.fn(async () => {});
	const shed = new ToolShed(() => ({ installBuildTools: (_: string, say: (w: string) => void) => {
		say('下载 STM32 的编译器 40%');
		return new Promise<void>(resolve => (finish = resolve));
	} }) as unknown as DesignHost, remove);
	const first = shed.install('stm32');
	expect((await shed.view()).installing).toEqual({ core: 'stm32', what: '下载 STM32 的编译器 40%' });
	await expect(shed.uninstall('ch32')).rejects.toThrow('等它完');
	finish();
	expect(await first).toBe(true);
	expect(await shed.uninstall('ch32')).toBe(true);
	expect(remove).toHaveBeenCalledExactlyOnceWith('ch32');
	await expect(shed.uninstall('../x')).rejects.toThrow('没有这个扩展');
	const broken = new ToolShed(() => ({ installBuildTools: async () => {
		throw new Error('网络断了');
	} }) as unknown as DesignHost);
	expect(await broken.install('avr')).toBe(false);
	expect((await broken.view()).failed).toBe('网络断了');
});
