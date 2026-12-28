import type { DatasheetDocument } from '../src/documents';
import { describe, expect, it, vi } from 'vitest';
import { applicabilityOf, pagesFor, searchDatasheet } from '../src/datasheet-search';
import { componentGuidance } from '../src/document-tools';

const PAGES = [
	{ page: 1, text: '某某微电子 | TP4056X\n目录\n引脚功能 ........ 6\n典型应用 ........ 15\n封装尺寸 ........ 16' },
	{ page: 4, text: '电特性\n符号 | 参数 | 条件 | 最小值 | 典型值 | 最大值 | 单位\nVCC | 输入电源电压 | 4.0 | 5 | 8.0 | V\nVTRIKL | 涓流充电门限电压 | 2.8 | 2.9 | 3.0 | V' },
	{ page: 6, text: 'TEMP（引脚 1）：电池温度检测输入端。\n如果TEMP 直接接GND，电池温度检测功能取消，其他充电功能正常。\nPROG（引脚 2）：恒流充电电流设置。\n从PROG管脚连接一个外部电阻到地端可以对充电电流进行编程。\nIBAT = 1100 / RPROG' },
	{ page: 9, text: '输入电源电压波动时芯片会自动降低充电电流，防止适配器掉电。' },
	{ page: 16, text: 'BAT 引脚的 10uF 电容要靠近芯片放置。\n散热片必须焊在 PCB 上，焊盘区域多打过孔。' },
];

describe('手册全文检索', () => {
	it('英文提问也能找到中文手册里的原文，问几件事每件都有着落', () => {
		const r = searchDatasheet(PAGES, 'How must TEMP be connected when no NTC is used? PROG resistor formula for the charge current?', { partNumber: 'TP4056X' });
		const text = r.passages.map(p => p.text).join('\n');
		expect(text).toContain('TEMP 直接接GND');
		expect(text).toContain('1100 / RPROG');
		expect(r.passages.every(p => PAGES.find(x => x.page === p.page)!.text.includes(p.text))).toBe(true);
	});

	it('问参数时，参数表里那一行排在顺带提到的句子前面；目录不算答案', () => {
		expect(searchDatasheet(PAGES, '输入电源电压范围', { maxPassages: 1 }).ranked).toEqual([4]);
		expect(searchDatasheet([...PAGES, { page: 15, text: '典型应用电路\nVCC 串 0.4 欧电阻，BAT 接 10uF。' }], 'typical application', { maxPassages: 1 }).ranked).toEqual([15]);
	});

	it('aI 自己给的词优先；全文没有的词说出来', () => {
		expect(searchDatasheet(PAGES, '', { find: ['过孔'] }).ranked[0]).toBe(16);
		expect(searchDatasheet(PAGES, 'I2C slave address').notFound).toContain('address');
	});

	it('细读前先按对得上的程度挑页', () => {
		expect(pagesFor(PAGES, 'PROG 充电电流怎么设，散热怎么做', 2)).toEqual([6, 16]);
	});

	it('料号对得上才说适用，数字中间不能断开', () => {
		expect(applicabilityOf({ fullText: PAGES }, 'TP4056X').status).toBe('exact');
		expect(applicabilityOf({ fullText: PAGES }, 'TP4056X-42-ESOP8').status).toBe('shared-family');
		expect(applicabilityOf({ fullText: [{ page: 1, text: '功能上可与NE556互换' }] }, 'NE555').status).toBe('unclear');
	});
});

function context(document: Partial<DatasheetDocument> = {}) {
	const extractDatasheet = vi.fn(async () => ({ requestedUrl: 'https://x.com/a.pdf', finalUrl: 'https://x.com/a.pdf', pageCount: 17, pagesAnalyzed: 17, contentHash: 'h', cached: true, textTruncated: false, pages: [], figures: [], pageIndex: PAGES.map(p => ({ page: p.page, score: 1, figureScore: 0, snippet: p.text.slice(0, 80) })), fullText: PAGES, ...document }));
	const analyzeDatasheet = vi.fn(async () => ({ partNumber: 'TP4056X', documentUrl: '', pageCount: 17, contentHash: 'h', textTruncated: false, status: 'extracted', applicability: { status: 'exact', explanation: '' }, claims: [], unknowns: [] }));
	const workspace = { host: { searchParts: async () => [{ lcsc: 'C1', mpn: 'TP4056X', datasheet: 'https://x.com/a.pdf', stock: 9999 }], extractDatasheet, supports: () => true }, documentGuidance: new Map() };
	return { ctx: { workspace, locale: 'zh', analyzeDatasheet } as any, analyzeDatasheet, workspace };
}

describe('get_component_guidance', () => {
	it('默认不问模型，直接给原文、页码；布局类原文留给布线用', async () => {
		const { ctx, analyzeDatasheet, workspace } = context();
		const r = await componentGuidance(ctx, { lcsc: 'C1', question: '散热和电容怎么放' }) as any;
		expect(analyzeDatasheet).not.toHaveBeenCalled();
		expect(r).toMatchObject({ status: 'evidence', partNumber: 'TP4056X', applicability: { status: 'exact' } });
		expect(r.passages.some((p: any) => p.page === 16 && p.text.includes('散热片必须焊'))).toBe(true);
		expect([...workspace.documentGuidance.values()][0].claims[0]).toMatchObject({ page: 16, topic: 'thermal' });
	});

	it('aI 可以直接翻整页，没字的页说清楚；没说找什么就给每页的开头', async () => {
		const { ctx } = context();
		const pages = await componentGuidance(ctx, { lcsc: 'C1', pages: [4, 7] }) as any;
		expect(pages.passages).toEqual([{ page: 4, text: PAGES[1]!.text }]);
		expect(pages.note).toContain('7');
		expect((await componentGuidance(ctx, { lcsc: 'C1' }) as any).outline).toHaveLength(5);
	});

	it('点名细读、典型应用电路、扫描件才叫资料员模型', async () => {
		for (const [input, document] of [[{ deep: true }, {}], [{ topic: 'typical-application' }, {}], [{}, { fullText: [] }]] as const) {
			const { ctx, analyzeDatasheet } = context(document as any);
			await componentGuidance(ctx, { lcsc: 'C1', question: 'q', ...input });
			expect(analyzeDatasheet).toHaveBeenCalledOnce();
		}
	});
});
