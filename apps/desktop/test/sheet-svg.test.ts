import { describe, expect, it } from 'vitest';
import { blockAt, cleanSheet, cutBlocks, tightSheet } from '../src/server/sheet-svg';

const text = (x: number, y: number, words: string, more = '') => `<text id="t" style="font-family:'Arial';font-size:10px;${more}" x="${x}" y="${y}" text-anchor="end" transform="rotate(0, ${x}, ${y})"><tspan x="${x}">${words}</tspan></text>`;
const frame = (x0: number, y0: number, x1: number, y1: number) => `<g><polyline style="stroke-width:1;stroke:#000000;fill:none;" points="${x0} ${y0} ${x1} ${y0} ${x1} ${y1} ${x0} ${y1} ${x0} ${y0}" /></g>`;
const line = (points: string) => `<g><polyline style="stroke:#008800;" points="${points}" /></g>`;
const sheet = `<svg><rect x="0" y="0" width="9" height="9" fill="url(#gridPattern)" stroke="none"/><g class="shapeBox">${frame(0, 0, 300, 200)}${text(120, 20, '1. 按键 &amp; 灯', 'font-weight:bold;')}${text(100, 100, 'LONG_NET_NAME')}${line('100 100 200 100')}${frame(400, 0, 700, 200)}${text(500, 20, '2. 旋钮', 'font-weight:bold;')}${line('450 80 600 80')}</g></svg>`;

describe('嘉立创原理图裁块', () => {
	it('一块一张，不带框和标题，别的块不混进来', () => {
		const blocks = cutBlocks(sheet);
		expect(blocks.map(b => b.title)).toEqual(['按键 & 灯', '旋钮']);
		expect(blocks[0]!.svg).toContain('LONG_NET_NAME');
		expect(blocks[0]!.svg).not.toContain('#000000');
		expect(blocks[1]!.svg).not.toContain('LONG_NET_NAME');
	});

	it('往左伸的网络名不会被切掉', () => {
		const [x, , w] = /viewBox="([^"]+)"/.exec(cutBlocks(sheet)[0]!.svg)![1]!.split(' ').map(Number) as [number, number, number];
		expect(x).toBeLessThan(100 - 'LONG_NET_NAME'.length * 6);
		expect(x + w).toBeGreaterThan(200);
	});

	it('整页显示时去掉网格', () => {
		expect(cleanSheet(sheet)).not.toContain('gridPattern');
	});

	it('按标题找到那一块在图上的位置，裁空白只动画幅', () => {
		const page = sheet.replace('<svg>', '<svg width="1000" height="400" viewBox="-100 -100 1000 400">');
		expect(blockAt(page, '2. 旋钮')).toEqual([0.5, 0.25, 0.3, 0.5]);
		expect(blockAt(page, '3. 没有的')).toBeUndefined();
		const tight = tightSheet(page);
		expect(tight).toContain('viewBox="-15 -15 730 230"');
		expect(tight.slice(tight.indexOf('>'))).toBe(page.slice(page.indexOf('>')));
	});
});
