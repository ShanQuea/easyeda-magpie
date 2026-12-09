import type { BlockPart } from './block-layout';
import { describe, expect, it } from 'vitest';
import { directConnectionPath, labelLength, labelOrientation, ownersOf, runs, topNet, turnUp } from './block-layout';

const ground = (n: string) => n === 'GND';

it('网络标签朝引脚的引出方向旋转，并向引线外侧对齐', () => {
	expect([0, 90, 180, 270].map(labelOrientation)).toEqual([
		{ rotation: 0, alignMode: 3 },
		{ rotation: 90, alignMode: 3 },
		{ rotation: 0, alignMode: 9 },
		{ rotation: 270, alignMode: 9 },
	]);
});

describe('功能块排版', () => {
	const parts: BlockPart[] = [
		{ nets: { A4: 'VBUS', A1: 'GND', A5: 'CC1', B5: 'CC2' } },
		{ nets: { 1: 'GND', 2: '+3V3', 3: 'VBUS' } },
		{ nets: { 1: 'CC1', 2: 'GND' } },
		{ nets: { 1: 'CC2', 2: 'GND' } },
		{ nets: { 1: 'VBUS', 2: 'GND' } },
		{ nets: { 1: '+3V3', 2: 'GND' } },
		{ nets: { 1: 'X', 2: 'Y' } },
	];

	it('两脚件挂到共用网络最具体的那个大件下，地不算，谁都不连的单独放', () => {
		expect(ownersOf(parts, ground)).toEqual([0, 1, 0, 0, 0, 1, -1]);
	});

	it('朝上的是和大件共用的那个网络', () => {
		expect(topNet(parts[2]!, parts[0], ground)).toBe('CC1');
		expect(topNet({ nets: { 1: 'GND', 2: '+3V3' } }, parts[1], ground)).toBe('+3V3');
	});

	it('转到指定的脚朝上', () => {
		// 横放的电阻：1 脚在左、2 脚在右
		expect(turnUp({ number: '1', x: -10, y: 0, rotation: 180 }, { number: '2', x: 10, y: 0, rotation: 0 })).toBe(270);
		expect(turnUp({ number: '2', x: 10, y: 0, rotation: 0 }, { number: '1', x: -10, y: 0, rotation: 180 })).toBe(90);
		expect(turnUp({ number: '1', x: 0, y: 10, rotation: 90 }, { number: '2', x: 0, y: -10, rotation: 270 })).toBe(0);
	});

	it('引出线比网络名长，按两格取整；中文按两个字宽算', () => {
		expect(labelLength('CC1', 5, 6) % 10).toBe(0);
		expect(labelLength('USB_DN', 5, 6)).toBeGreaterThan(36);
		expect(labelLength('电源', 5, 6)).toBe(labelLength('ABCD', 5, 6));
	});

	it('块内连线从两个引脚朝外引出，再用直角短线连接', () => {
		const path = directConnectionPath(
			{ number: 'SW', x: 0, y: 0, rotation: 0 },
			{ number: '1', x: 50, y: 40, rotation: 90 },
			20,
		);
		expect(path[0]).toEqual([0, 0]);
		expect(path.at(-1)).toEqual([50, 40]);
		expect(path[1]).toEqual([20, 0]);
		expect(path.at(-2)).toEqual([50, 60]);
		for (let index = 1; index < path.length; index++)
			expect(path[index]![0] === path[index - 1]![0] || path[index]![1] === path[index - 1]![1]).toBe(true);
	});

	it('同一侧挨着的同网络脚连成一串，隔开的或换了网络的另起', () => {
		const pins = [
			{ number: '1', x: 0, y: 30, rotation: 180 },
			{ number: '2', x: 0, y: 20, rotation: 180 },
			{ number: '3', x: 0, y: 10, rotation: 180 },
			{ number: '4', x: 0, y: -20, rotation: 180 },
			{ number: '5', x: 50, y: 30, rotation: 0 },
			{ number: '6', x: 50, y: 20, rotation: 0 },
		];
		const nets: Record<string, string> = { 1: 'GND', 2: 'GND', 3: 'VBUS', 4: 'GND', 5: 'GND', 6: 'GND' };
		const groups = runs(pins, p => nets[p.number]).map(r => `${r.net}:${r.pins.map(p => p.number).sort().join('')}`);
		expect(groups.sort()).toEqual(['GND:12', 'GND:4', 'GND:56', 'VBUS:3']);
	});
});
