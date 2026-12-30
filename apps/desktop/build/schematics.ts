import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { tools, Workspace } from '@jlc-magpie/agent';
import { builtinLibrary } from '@jlc-magpie/bricks';
import { CliHost } from '@jlc-magpie/cli/src/eda/cli-host';
import { createProject } from '@jlc-magpie/cli/src/eda/new-project';
import { buildRuntime } from '@jlc-magpie/cli/src/eda/runtime';
import { readUserConfig } from '@jlc-magpie/cli/src/user-config';
import { lcedaPath } from '../src/server/hosts';
import { cutBlocks } from '../src/server/sheet-svg';

const out = join(import.meta.dirname, '../schematics');
const wanted = process.argv.slice(2);
const all = builtinLibrary().all();
const idOf = (brick: string) => (brick.startsWith('mcu.') ? 'mcu' : brick.replace(/[^a-z0-9]+/g, '_'));
const base = ['power.usb-c-5v', 'power.ldo-3v3'];
// 外设多，用脚多的 S3 带着画
const main = 'mcu.esp32-s3';
const mcus = all.filter(b => b.category === 'mcu' && b.id !== main).map(b => b.id);
const heavy = ['sound.buzzer', 'motor.vibration', 'display.tft-spi-header'];
const rest = all.map(b => b.id).filter(id => !mcus.includes(id) && !heavy.includes(id));
const instance = (brick: string) => ({ id: idOf(brick), brick, ...builtinLibrary().get(brick)!.count && { count: 3 } });
const designs = [
	{ instances: rest.map(instance), links: [{ from: `${idOf('interface.level-shift-5v')}.OUT`, to: `${idOf('light.ws2812-2020')}.DIN` }], draw: rest },
	...heavy.map(id => ({ instances: [...base, main, id].map(instance), links: [], draw: [id] })),
	...mcus.map(mcu => ({ instances: [...base, mcu].map(instance), links: mcu === 'mcu.ch32v003' ? [{ from: `${idOf('power.ldo-3v3')}.VOUT`, to: `${idOf(mcu)}.VDD` }] : [], draw: [mcu] })),
];

async function drawAll(): Promise<void> {
	const executable = await lcedaPath(readUserConfig());
	if (!executable)
		throw new Error('找不到嘉立创EDA');
	mkdirSync(out, { recursive: true });
	const project = createProject(mkdtempSync(join(tmpdir(), 'magpie-sch-')), 'bricks');
	const host = await CliHost.open(project, { runtime: await buildRuntime(), confirm: async () => true, executable });
	try {
		const board = await host.createBoard();
		await host.openBoard(board.pcb);
		const workspace = new Workspace(host);
		const draw = tools.find(t => t.name === 'draw_bricks')!;
		for (const { draw: ids, ...design } of designs) {
			// 一块块画：有一块画不出来不耽误别的
			for (const id of ids.filter(i => !wanted.length || wanted.includes(i))) {
				const started = Date.now();
				const result = await draw.run({ workspace, locale: 'zh' }, { ...design, only: [idOf(id)] }).catch(e => ({ error: String(e) })) as Record<string, unknown>;
				console.log(id, `${Math.round((Date.now() - started) / 1000)}s`, result.applied && !result.failed ? `ok ${JSON.stringify((result.drawn as Array<{ page?: string }>).map(d => d.page ?? '当前页'))}` : JSON.stringify(result.failed ?? result).slice(0, 900));
			}
		}
		const count = async () => (await workspace.current()).snapshot.components.length;
		console.log('parts before save', await count());
		await host.save();
		console.log('parts after save', await count());
		const sheets = await host.sheets();
		const names = new Map(all.map(b => [b.name.zh, b.id]));
		for (const [i, sheet] of sheets.entries()) {
			writeFileSync(join(tmpdir(), `magpie-sheet-${i}.svg`), sheet.svg);
			for (const block of cutBlocks(sheet.svg)) {
				const id = names.get(block.title);
				console.log(id ? 'saved' : 'unknown', block.title, block.svg.length);
				if (id)
					writeFileSync(join(out, `${id}.svg`), block.svg);
			}
		}
	}
	finally {
		await host.close();
	}
}

drawAll().then(() => process.exit(0), (error) => {
	console.error(error);
	process.exit(1);
});
