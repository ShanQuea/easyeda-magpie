// 案例四：真的让 AI 改一次。先在灵鹊里接好 AI，再 npx tsx examples/ask.ts
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { readUserConfig } from '@jlc-magpie/cli/src/user-config';
import { Studio } from '../apps/desktop/src/server/studio';
import { WorkShelf } from '../apps/desktop/src/server/works';
import { expect } from './expect';

const home = mkdtempSync(join(tmpdir(), 'magpie-example-'));
const studio = new Studio({ shelf: new WorkShelf(home), onChange: () => {}, open: () => Promise.reject(new Error('这个案例不用嘉立创EDA')) });
studio.refreshAi();
if (!studio.state().env.ai) {
	console.error('还没接 AI。打开灵鹊，点左下角「AI」接上一家，再跑一遍。');
	process.exit(1);
}
console.log(`模型：${readUserConfig().roles?.designer?.model ?? '默认'}`);
await studio.startGift('cat-lamp');
const was = studio.state().work!.gift!;
console.log('说：灯换成暖色，字改成「晚安」');
const start = Date.now();
await studio.say('灯换成暖色，字改成「晚安」');
while (studio.brain.busy && Date.now() - start < 300_000)
	await new Promise(r => setTimeout(r, 300));
const now = studio.state().work!.gift!;
studio.state().chat.items.filter(i => i.kind === 'error').forEach(i => console.log(`  出错：${i.text}`));
console.log(`用了 ${Math.round((Date.now() - start) / 1000)} 秒`);
expect('字改成了「晚安」', now.text === '晚安', now.text);
expect('灯是暖色', now.color[0] > now.color[2] && now.effect !== 'rainbow', now);
expect('没让改的没动', now.template === was.template && now.leds === was.leds && now.width === was.width, now);
await studio.undo();
const back = studio.state().work!.gift!;
expect('撤销就回到原样', back.text === was.text && back.effect === was.effect, back);
await studio.shutdown();
process.exit();
