import { describe, expect, it } from 'vitest';
import { pdfLines } from './pdf-lines';

const at = (str: string, x: number, y: number, width = str.length * 5, h = 10) => ({ str, transform: [h, 0, 0, h, x, y], width, height: h });

describe('pdf 按位置还原成行', () => {
	it('同一行的表格格子排在一起，下标不另起一行，中文字间不多空格', () => {
		expect(pdfLines([
			at('8.0', 300, 100),
			at('V', 50, 100, 6),
			at('CC', 56, 98, 8, 6),
			at('输入电', 120, 100, 30),
			at('源电压', 151, 100, 30),
			at('4.0', 250, 100),
			at('下一行', 50, 80, 30),
		], 600)).toEqual(['VCC | 输入电源电压 | 4.0 | 8.0', '下一行']);
	});

	it('加粗印两遍的字只留一个', () => {
		expect(pdfLines([at('A', 50, 100, 7), at('A', 50.6, 99.6, 7), at('p', 57, 100, 6), at('p', 57.6, 99.6, 6)], 600)).toEqual(['Ap']);
		expect(pdfLines([at('Ab', 50, 100, 13), at('bs', 57, 100, 11), at('so', 63, 100, 11)], 600)).toEqual(['Abso']);
	});

	it('两栏正文一栏一栏读，表格不拆', () => {
		const rows = Array.from({ length: 10 }, (_, i) => [at(`左边第${i}行的一段正文`, 50, 500 - i * 15, 220), at(`右边第${i}行的一段正文`, 320, 500 - i * 15, 220)]).flat();
		const lines = pdfLines(rows, 600);
		expect(lines).toHaveLength(20);
		expect(lines[1]).toBe('左边第1行的一段正文');
		expect(lines[10]).toBe('右边第0行的一段正文');
	});
});
