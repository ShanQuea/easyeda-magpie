// 案例二：一句话做灯，板子没做先在电脑上跑起来。npx tsx examples/play.ts
import type { SimDevice } from '@jlc-magpie/sim';
import { builtinLibrary, giftDesign, giftProgram, planDesign } from '@jlc-magpie/bricks';
import { playTest } from '@jlc-magpie/sim/node';
import { changeGift, giftFrom, understand } from '../apps/desktop/src/server/understand';
import { expect } from './expect';

const library = builtinLibrary();
type Gift = ReturnType<typeof giftFrom>;

/** 拼电路、写程序，再让程序真的跑一遍：不碰、按键各来一次 */
async function run(gift: Gift, spoil = (code: string) => code) {
	const plan = planDesign(giftDesign(gift), id => library.get(id));
	const devices = plan.devices as SimDevice[];
	const firmware = spoil(giftProgram({ name: gift.text ?? '灯', effect: gift.effect, color: gift.color, devices, locale: 'zh' }));
	const played = await playTest({ firmware, buttons: devices.filter(d => d.model === 'button').map(d => ({ pin: d.pins.KEY!, name: '按键' })), knobs: [], i2c: [], lights: true, zh: true });
	return { errors: plan.problems.filter(p => p.level === 'error'), played };
}

console.log('说：给妈妈的爱心灯，写上「妈妈辛苦了」');
const heard = understand('给妈妈的爱心灯，写上「妈妈辛苦了」')!;
const heart = changeGift(giftFrom(heard.template!), heard.change);
expect('听出是爱心灯，字也对', heard.template === 'heart-lamp' && heart.text === '妈妈辛苦了', heart);
const first = await run(heart);
expect('电路没有错', first.errors.length === 0, first.errors);
expect('程序跑得起来，灯会亮，按键有反应', first.played?.ok === true, first.played);
first.played?.seen.forEach(s => console.log(`  ${s}`));

console.log('改主意：换成蓝色，一闪一闪');
const blue = changeGift(heart, understand('换成蓝色，一闪一闪')!.change);
expect('只改灯，字没动', blue.color[2] > blue.color[0] && blue.effect === 'twinkle' && blue.text === '妈妈辛苦了', blue);
expect('改完照样能跑', (await run(blue)).played?.ok === true);

console.log('说一句不相干的，再塞一段坏程序');
expect('听不懂就不动手', understand('今天天气怎么样') === undefined);
const broken = (await run(heart, code => `${code}\nraise ValueError('坏了')\n`.replace(/while True:/, 'while False:'))).played;
expect('程序出错会报出来，不当没事', broken?.ok === false && broken.problems.length > 0, broken);
broken?.problems.forEach(p => console.log(`  ${p}`));
