// 案例五：真的让 AI 从一句话画完一块板。先在灵鹊里接好 AI、装好嘉立创EDA 专业版，再 npx tsx examples/board.ts [存到哪个文件夹]
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { readUserConfig } from '@jlc-magpie/cli/src/user-config';
import { edaOpener, lcedaPath } from '../apps/desktop/src/server/hosts';
import { Studio } from '../apps/desktop/src/server/studio';
import { WorkShelf } from '../apps/desktop/src/server/works';
import { expect } from './expect';

const WORDS = '做一个放书桌上的小气象站兼闹钟：屏幕显示时间、温度和湿度，拔了电时间也不能乱（板子上装一颗纽扣电池）；用旋钮调闹钟，再要两个按键；板子上一排 8 颗彩灯，天黑了自动调暗；闹钟响的时候蜂鸣器唱歌、灯一起闪。Type-C 供电，板子上印「桌面小站」。';
const LIMIT = 45 * 60_000;

const config = readUserConfig();
if (!await lcedaPath(config)) {
	console.error('没找到嘉立创EDA 专业版，装好以后再跑一遍。');
	process.exit(1);
}
const home = process.argv[2] ? resolve(process.argv[2]) : mkdtempSync(join(tmpdir(), 'magpie-board-'));
const studio = new Studio({ shelf: new WorkShelf(home), onChange: () => {}, open: edaOpener(() => lcedaPath(config)) });
studio.setEnv({ eda: 'ok' });
studio.refreshAi();
if (!studio.state().env.ai) {
	console.error('还没接 AI。打开灵鹊，点左下角「AI」接上一家，再跑一遍。');
	process.exit(1);
}

const start = Date.now();
const spent = () => Math.round((Date.now() - start) / 1000);
let shown = 0;
/** 等这一轮做完。它要是问，就说你来定 */
async function finish(): Promise<void> {
	// 话刚递过去，等它动起来
	await new Promise(r => setTimeout(r, 1000));
	while (studio.brain.busy && Date.now() - start < LIMIT) {
		await new Promise(r => setTimeout(r, 500));
		const { items, prompt } = studio.state().chat;
		for (; shown < items.length - 1; shown++) {
			const item = items[shown]!;
			if (item.kind !== 'user')
				console.log(`${String(spent()).padStart(5)} 秒  ${item.text.replace(/\s+/g, ' ').slice(0, 110)}`);
		}
		if (prompt)
			studio.brain.answer(prompt.id, prompt.kind === 'choose' ? prompt.options[0]?.value : prompt.kind === 'confirm' ? 'yes' : '你来定');
	}
}

console.log(`模型：${config.roles?.designer?.model ?? '默认'}`);
console.log(`说：${WORDS}`);
await studio.startFromWords(WORDS);
studio.brain.auto = true;
await finish();
let pushed = 0;
if (!studio.state().work?.board?.tracks.length && spent() * 1000 < LIMIT) {
	pushed = 1;
	console.log('还没画完，催一句：你来定，把板子画完');
	void studio.say('你来定，把板子画完');
	await finish();
}
const seconds = spent();
console.log(`用了 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒，催了 ${pushed} 次`);

await studio.check();
const work = studio.state().work!;
const passed = (name: string) => work.check?.items.find(i => i.name === name)?.ok ?? false;
const must = work.check?.problems.filter(p => p.level === 'stop' && !p.stock).map(p => p.title);
expect('原理图和板子都画出来了', !!work.sheets?.length && (work.board?.parts.length ?? 0) > 20 && !!work.board?.tracks.length, work.board?.parts.length ?? 0);
expect('线都接通、没有碰到一起', passed('线都接通、没有碰到一起'), must);
expect('供电够用', passed('供电够用'), must);
expect('零件之间接得对', passed('零件之间接得对'), must);
console.log(`零件 ${work.board?.parts.length ?? 0} 个，板子 ${work.board?.size.map(n => Math.round(n * 10) / 10).join(' × ') ?? '没有'} mm，过孔 ${work.board?.vias.length ?? 0} 个`);
console.log(`工程：${work.project ?? '没有'}`);
await studio.shutdown();
process.exit();
