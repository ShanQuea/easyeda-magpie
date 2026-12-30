import type { DesignHost, ProgramChip } from '@jlc-magpie/agent';
import type { SimBoard } from '@jlc-magpie/sim';
import type { Core } from '@jlc-magpie/sim/node';
import type { BuildTools, BurnLook, BurnState } from '../shared/types';
import { burnLines, NEEDS_BUILD } from '@jlc-magpie/agent';
import { buildSimPage, PIN_LIMITS, readSimBoard } from '@jlc-magpie/sim';
import { CORES, hasBuildTools, hasCore, removeTools, targetOf } from '@jlc-magpie/sim/node';

const NAMES: Record<string, string> = { atmega328p: 'Arduino（ATmega328P）', stm32f103: 'STM32F103', stm32f103xb: 'STM32F103', stm32g030: 'STM32G030', stm32g030x8: 'STM32G030', ch32v003: 'CH32V003', ch32v203: 'CH32V203', ch32v203x6: 'CH32V203' };

const chipOf = (sim: SimBoard): ProgramChip => ({ model: sim.chip!, ...sim.part && { part: sim.part }, ...sim.clock && { clock: sim.clock } });

export function needsBuild(html: string): Core | undefined {
	const sim = readSimBoard(html);
	return sim?.chip && NEEDS_BUILD.test(sim.chip) && !sim.compiled ? targetOf(chipOf(sim))?.core : undefined;
}

export class ToolShed {
	private installing?: BuildTools['installing'];
	private failed?: string;

	constructor(private host: () => DesignHost, private remove = removeTools) {}

	async view(): Promise<BuildTools> {
		const soon = (core: Core) => Promise.race([hasBuildTools(core), new Promise<boolean>(resolve => setTimeout(resolve, 3000, false))]);
		const list = await Promise.all(Object.entries(CORES).map(async ([core, { label, download, disk }]) => ({ core, label, download, disk, ready: await soon(core as Core), own: hasCore(core as Core) })));
		return { list, ...this.installing && { installing: this.installing }, ...this.failed && { failed: this.failed } };
	}

	private async work(core: string, what: string, run: () => Promise<void>): Promise<boolean> {
		if (this.installing)
			throw new Error('正在装或卸另一个扩展，等它完');
		if (!Object.hasOwn(CORES, core))
			throw new Error('没有这个扩展');
		this.failed = undefined;
		this.installing = { core, what };
		try {
			await run();
			return true;
		}
		catch (error) {
			this.failed = error instanceof Error ? error.message : String(error);
			return false;
		}
		finally {
			this.installing = undefined;
		}
	}

	install(core: string): Promise<boolean> {
		return this.work(core, '准备下载', () => this.host().installBuildTools!(core, what => (this.installing = { core, what })));
	}

	uninstall(core: string): Promise<boolean> {
		return this.work(core, '正在卸载', () => this.remove(core as Core));
	}

	async build(html: string): Promise<{ html: string } | { error: string }> {
		const sim = readSimBoard(html);
		const core = needsBuild(html);
		if (!sim || !core)
			throw new Error('这一页的程序不用编译');
		if (!await hasBuildTools(core) && !await this.install(core))
			throw new Error(`扩展没装上：${this.failed}`);
		const host = this.host();
		const built = await host.compileProgram!(sim.firmware, chipOf(sim));
		if ('missing' in built)
			throw new Error('扩展没装好，再试一次');
		if ('error' in built)
			return { error: built.error };
		return { html: buildSimPage({ ...sim, compiled: { name: core === 'avr' ? 'sketch.ino.hex' : 'program.hex', data: built.hex } }, await host.simRuntime?.().catch(() => undefined)) };
	}
}

export class Burning {
	state?: BurnState;

	constructor(private host: () => DesignHost, private page: () => string | undefined, private changed: () => void) {}

	private program(): { sim: SimBoard; chip: ProgramChip } {
		const html = this.page();
		const sim = html ? readSimBoard(html) : undefined;
		if (!sim?.chip)
			throw new Error('还没有能烧的程序，先让灵鹊把试玩做出来');
		return { sim, chip: chipOf(sim) };
	}

	/** 插着什么、要不要先装扩展 */
	async look(): Promise<BurnLook> {
		const { sim, chip } = this.program();
		const { burners } = this.host();
		if (!burners)
			throw new Error('这台电脑上还不能烧录');
		const core = NEEDS_BUILD.test(chip.model) && !sim.compiled ? targetOf(chip)?.core : undefined;
		const [{ found, hint }, ready] = await Promise.all([burners(chip), core ? hasBuildTools(core) : true]);
		return {
			chip: NAMES[chip.model] ?? PIN_LIMITS[chip.model]?.name ?? chip.model,
			found: found.map(f => ({ label: f.label, lines: burnLines(f, true).slice(1) })),
			hint,
			...core && !ready && { install: { label: CORES[core].label, download: CORES[core].download, disk: CORES[core].disk } },
		};
	}

	async start(label: string): Promise<void> {
		if (this.state && !this.state.done && !this.state.failed)
			throw new Error('正在烧，等它完');
		const { sim, chip } = this.program();
		const host = this.host();
		const say = (what: string, part?: number) => {
			this.state = { what, ...part !== undefined && { part } };
			this.changed();
		};
		say('准备');
		try {
			const burner = (await host.burners!(chip)).found.find(f => f.label === label);
			if (!burner)
				throw new Error('刚才那块板子不见了，重新插一下');
			let hex = sim.compiled?.data;
			if (!hex && NEEDS_BUILD.test(chip.model)) {
				say('编译程序');
				let built = await host.compileProgram!(sim.firmware, chip, say);
				if ('missing' in built) {
					await host.installBuildTools!(built.missing, say);
					say('编译程序');
					built = await host.compileProgram!(sim.firmware, chip, say);
				}
				if ('error' in built)
					throw new Error(`程序没编过：${built.error}`);
				if (!('hex' in built))
					throw new Error('扩展没装好，再试一次');
				hex = built.hex;
			}
			const { said, notes } = await host.burn!({ chip, firmware: sim.firmware, ...hex && { hex }, burner }, say);
			this.state = { what: '烧好了', part: 1, done: { said, notes } };
		}
		catch (error) {
			this.state = { what: '没烧进去', failed: error instanceof Error ? error.message : String(error) };
		}
		this.changed();
	}

	clear(): void {
		if (this.state?.done || this.state?.failed)
			this.state = undefined;
		this.changed();
	}
}
