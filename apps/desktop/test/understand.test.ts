import { describe, expect, it } from 'vitest';
import { changeGift, giftFrom, shortName, understand } from '../src/server/understand';

describe('没有 AI 也听得懂的话', () => {
	it('认样子、颜色、灯光和要写的字', () => {
		expect(understand('给妈妈的爱心灯，写上「妈妈辛苦了」')).toEqual({ template: 'heart-lamp', change: { text: '妈妈辛苦了' } });
		expect(understand('粉色的猫猫灯，一闪一闪')).toMatchObject({ template: 'cat-lamp', change: { effect: 'twinkle' } });
		expect(understand('再大一点')).toEqual({ change: { width: -1 } });
		expect(understand('今天天气怎么样')).toBeUndefined();
	});

	it('引号里的字只当字，不拿来换样子和颜色', () => {
		expect(understand('写上「小红生日快乐」')).toEqual({ change: { text: '小红生日快乐' } });
	});

	it('给彩虹、烛光指定颜色时换成看得出颜色的灯光', () => {
		const card = giftFrom('birthday-card');
		expect(card.effect).toBe('candle');
		expect(changeGift(card, { color: [0, 0, 255] })).toMatchObject({ effect: 'breathe', color: [0, 0, 255] });
		expect(changeGift(card, { color: [0, 0, 255], effect: 'rainbow' }).effect).toBe('rainbow');
	});

	it('出格的值收回来', () => {
		expect(changeGift(giftFrom('heart-lamp'), { width: 999, leds: 1, text: '一'.repeat(40) })).toMatchObject({ width: 120, leds: 4, text: '一'.repeat(16) });
	});
});

describe('作品先叫什么', () => {
	it('说了印什么字就用那个；没说就取头一句里的东西', () => {
		expect(shortName('做一块力反馈智能旋钮的主板，四层板，圆形。板子上印「灵鹊旋钮」。')).toBe('灵鹊旋钮');
		expect(shortName('帮我做一个桌面温湿度计，要能看时间')).toBe('桌面温湿度计');
		expect(shortName('用 STM32F103 做个桌面番茄钟：小屏幕显示倒计时')).toBe('桌面番茄钟');
		expect(shortName('小夜灯')).toBe('小夜灯');
		expect(shortName('做一个')).toBe('做一个');
	});
});
