import type { DesignHost, ProgramChip } from './host';
import type { Tool, ToolContext } from './tools';
import type { Workspace } from './workspace';

import { lang } from './brick-tools';
import { buildProgram, programs } from './sim-tools';

export type Burner = Awaited<ReturnType<NonNullable<DesignHost['burners']>>>['found'][number];

/** 要先编译才能烧的主控 */
export const NEEDS_BUILD = /^(?:atmega|stm32|ch32)/;

export function burnLines(burner: Burner, zh: boolean): string[] {
	const boot = burner.way.endsWith('-serial');
	return zh
		? [`把程序烧进 ${burner.label} 上的板子`, '板子里原来的程序会被盖掉', ...burner.way === 'python' || burner.way === 'uf2' ? ['第一次烧会先装上 MicroPython，板子里的文件也会清空'] : [], ...boot ? ['点了同意以后按住板上的 BOOT 键，进度条动了再松手'] : []]
		: [`Write the program to the board on ${burner.label}`, 'The program that is on it now will be replaced', ...burner.way === 'python' || burner.way === 'uf2' ? ['The first time, MicroPython is installed and the files on the board are erased'] : [], ...boot ? ['After agreeing, hold the BOOT button on the board until the progress bar moves'] : []];
}

/** 编好、写进去。调用前用户已经点过头 */
export async function burnProgram(ctx: ToolContext, { firmware, chip }: { firmware: string; chip: ProgramChip }, burner: Burner): Promise<{ said: string; notes: string[] }> {
	const { host } = ctx.workspace as Workspace;
	const zh = lang(ctx) === 'zh';
	const compiled = NEEDS_BUILD.test(chip.model);
	const built = compiled ? await buildProgram(ctx, firmware, chip) : undefined;
	if (compiled && !built)
		throw new Error(zh ? '没有编译工具，烧不了' : 'No build tools, so the program cannot be written');
	if (built && 'error' in built)
		throw new Error(`${zh ? '程序没编过' : 'The program does not compile'}: ${built.error}`);
	return host.burn!({ chip, firmware, ...built && { hex: built.hex }, burner }, (what, part) => ctx.onProgress?.(part === undefined ? what : `${what} ${Math.round(part * 100)}%`));
}

export const flashTools: Tool[] = [
	{
		name: 'flash_board',
		group: 'bricks',
		description: 'Write the program last shown by simulate_board into the real board plugged into this computer: MicroPython boards (ESP32 family, RP2040, RP2350) get MicroPython installed when it is missing and then main.py; Arduino Uno/Nano, STM32 and CH32 boards get the compiled program over USB serial, ST-Link, DAPLink or WCH-LinkE. Returns what the program printed in its first seconds. Only when the user has the soldered board in hand and asks for it. The user confirms before anything is written. When nothing is plugged in it says what to plug in: pass that on and wait for the user.',
		input: { type: 'object', properties: { port: { type: 'string', description: 'Which one to use when several are plugged in, e.g. COM5; leave out to let the user pick' } } },
		run: async (ctx, input) => {
			const { workspace } = ctx;
			const { host } = workspace;
			const zh = lang(ctx) === 'zh';
			if (!host.burn || !host.burners)
				throw new Error(zh ? '这里不能烧录，用灵鹊桌面端或者命令行' : 'Writing to a board is not possible here; use the Magpie desktop app or the command line');
			const program = programs.get(workspace);
			if (!program)
				throw new Error('Nothing to write yet: call simulate_board with the program first');
			const { found, hint } = await host.burners(program.chip);
			const wanted = typeof input.port === 'string' ? input.port.trim().toUpperCase() : '';
			const fits = wanted ? found.filter(f => f.port === wanted || f.label.toUpperCase().includes(wanted)) : found;
			if (!fits.length)
				return { flashed: false, reason: 'No board that can take this program is plugged in', plugged: found.map(f => f.label), tell: zh ? `告诉用户：${hint}，插好了说一声` : `Tell the user to plug the board in (${hint}) and say when it is ready` };
			let burner = fits[0]!;
			if (fits.length > 1) {
				const picked = await host.ask?.(zh ? '插着好几个，烧哪一个？' : 'Several are plugged in. Which one?', fits.map(f => ({ label: f.label })));
				const one = fits.find(f => f.label === picked);
				if (!one)
					return { flashed: false, reason: 'The user did not choose which one', plugged: fits.map(f => f.label) };
				burner = one;
			}
			if (!await host.confirm(burnLines(burner, zh), { sensitive: true, always: true, ...zh && { title: '往真板子里写程序', yes: '开始烧', no: '先不烧' } }))
				return { flashed: false, reason: 'The user declined' };
			const { said, notes } = await burnProgram(ctx, program, burner);
			return {
				flashed: true,
				to: burner.label,
				...notes.length && { notes },
				...said ? { printed: said } : {},
				tell: zh ? '告诉用户：烧好了，板子已经在跑。printed 是程序刚才说的话，里面有报错就照着改，改完再试玩、再烧' : 'Tell the user it is written and running. printed is what the program said; if it shows an error, fix the program, play it again and write it again',
			};
		},
	},
];
