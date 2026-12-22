import type { DatasheetDocument, GuidanceSubagentRequest } from '../src';
import { describe, expect, it } from 'vitest';
import { analystInput, DATASHEET_LOCATOR_SYSTEM, pageLocatorInput, selectIndexedPages, validateGuidanceSummary, validatePageSelection } from '../src/documents';

const request: GuidanceSubagentRequest = {
	partNumber: 'EXACT-MPN-123',
	document: {
		requestedUrl: 'https://vendor.example/device.pdf',
		finalUrl: 'https://vendor.example/device-rev-b.pdf',
		title: 'EXACT-MPN-123 Device data sheet',
		version: 'Rev B',
		pageCount: 42,
		contentHash: 'sha256-test',
		cached: false,
		textTruncated: false,
		pageIndex: [
			{ page: 17, score: 2, figureScore: 0, snippet: 'Pin Configuration and Functions' },
			{ page: 22, score: 14, figureScore: 14, snippet: 'Recommended PCB layout' },
		],
		pages: [{ page: 17, text: 'Recommended layout: place the input bypass capacitor close to VIN and GND. Keep the ground return short and avoid extra vias when possible.' }],
		figures: [{ page: 17, data: 'cG5n', width: 100, height: 80 }],
	} satisfies DatasheetDocument,
};

describe('datasheet evidence summary', () => {
	it('uses contents page references matched against actual page headings without a locator model', () => {
		const document = {
			pageCount: 49,
			pageIndex: [
				{ page: 2, score: 14, figureScore: 0, snippet: '目录 10.1 布局指南 ................ 36 10.2 布局示例 ................ 37' },
				{ page: 36, score: 14, figureScore: 0, snippet: '10 布局 10.1 布局指南 备注 对于刚性 PCB' },
				{ page: 37, score: 14, figureScore: 14, snippet: '10.2 布局示例 5 k 5 k GND SCL ALERT' },
				{ page: 12, score: 5, figureScore: 0, snippet: 'Electrical characteristics voltage ratings' },
			],
		} as DatasheetDocument;

		expect(selectIndexedPages(document)).toEqual({
			textPages: [36, 37],
			figurePages: [37],
			reason: 'contents',
		});
	});

	it('falls back to AI location when the PDF has no parseable contents entries', () => {
		const document = {
			pageCount: 3,
			pageIndex: [
				{ page: 1, score: 1, figureScore: 0, snippet: 'cover page' },
				{ page: 2, score: 14, figureScore: 14, snippet: 'Recommended PCB layout and land pattern' },
			],
		} as DatasheetDocument;

		expect(selectIndexedPages(document)).toBeUndefined();
	});

	it('validates AI page picks against the extracted text index and gives the locator only page snippets', () => {
		const locatorInput = pageLocatorInput(request);
		expect(locatorInput).toContain('"page":22');
		expect(locatorInput).toContain('Recommended PCB layout');
		const selection = validatePageSelection(JSON.stringify({
			textPages: [{ page: 22, reason: 'PCB layout' }, { page: 999, reason: 'invented page' }],
			figurePages: [{ page: 22 }, { page: 17 }],
		}), request.document);

		expect(selection).toEqual({ textPages: [22], figurePages: [22] });

		const scopedSelection = validatePageSelection(JSON.stringify({
			textPages: [{ page: 17, reason: 'Pinout diagram for question' }],
			figurePages: [{ page: 17 }],
		}), request.document, { allowAnyIndexedFigure: true });
		expect(scopedSelection).toEqual({ textPages: [17], figurePages: [17] });
	});

	it('treats exact applicability with a verified base-family title as shared-family rather than dropping the citation', () => {
		const suffixRequest: GuidanceSubagentRequest = {
			partNumber: 'TPS54302DDCR',
			document: {
				...request.document,
				title: 'TPS54302 4.5-V to 28-V Synchronous Buck Converter',
				pages: [{ page: 1, text: 'TPS54302 4.5-V to 28-V Synchronous Buck Converter' }],
			},
		};
		const summary = validateGuidanceSummary(JSON.stringify({
			applicability: {
				status: 'exact',
				explanation: 'Matches the TPS54302 family.',
				evidence: { source: 'title', quote: 'TPS54302 4.5-V to 28-V Synchronous Buck Converter' },
			},
			claims: [],
		}), suffixRequest);
		expect(summary.applicability.status).toBe('shared-family');
		expect(summary.applicability.evidence?.quote).toContain('TPS54302');
	});

	it('passes the concrete design question to both page location and evidence analysis', () => {
		const scopedRequest = { ...request, question: 'Does each exposed ground pad require its own via?' };
		expect(pageLocatorInput(scopedRequest)).toContain(scopedRequest.question);
		expect(analystInput(scopedRequest)).toContain(scopedRequest.question);
		expect(DATASHEET_LOCATOR_SYSTEM).toContain('at most 16 text pages and at most 8 figure pages');
	});

	it('accepts Chinese quotes although the extracted page text has stray spaces, and still rejects invented ones', () => {
		const page = '如果 TEMP 直接接 GND ， 电池温 度检测功能取消，其他充电功能正常。';
		const claim = (quote: string) => ({ topic: 'pinout', requirement: quote, page: 6, basis: 'text', quote, confidence: 'high' });
		const summary = validateGuidanceSummary(JSON.stringify({
			claims: [claim('如果 TEMP 直接接 GND，电池温度检测功能取消'), claim('如果 TEMP 悬空，电池温度检测功能取消')],
			unknowns: [],
		}), { ...request, document: { ...request.document, pages: [{ page: 6, text: page }] } });
		expect(summary.claims.map(c => c.quote)).toEqual(['如果 TEMP 直接接 GND，电池温度检测功能取消']);
	});

	it('keeps only claims whose short quote is present on the cited page', () => {
		const summary = validateGuidanceSummary(JSON.stringify({
			partNumber: 'EXACT-MPN-123',
			applicability: {
				status: 'exact',
				explanation: 'The supplied title identifies the requested part.',
				evidence: { source: 'title', quote: 'EXACT-MPN-123 Device data sheet' },
			},
			claims: [
				{ topic: 'layout', requirement: 'Keep the input bypass short.', page: 17, quote: 'place the input bypass capacitor close to VIN and GND', confidence: 'high' },
				{ topic: 'layout', requirement: 'Keep the input bypass short.', page: 17, quote: 'Recommended layout: place the input bypass capacitor close to VIN and GND. Keep the ground return short and avoid extra vias when possible.', confidence: 'high' },
				{ topic: 'rf', requirement: 'Antenna end is drawn at the board edge.', page: 17, basis: 'figure', visualDescription: 'The module antenna edge extends past the host PCB outline.', confidence: 'medium' },
				{ topic: 'rf', requirement: 'Maintain a 15mm antenna keepout.', page: 17, basis: 'figure', visualDescription: 'No scale or clearance dimension is shown.', confidence: 'high' },
				{ topic: 'layout', requirement: 'Cite a page that was not extracted.', page: 18, quote: 'VIN and GND', confidence: 'high' },
			],
			unknowns: ['Antenna layout is not specified in the extracted page.'],
		}), request);
		expect(summary).toMatchObject({
			partNumber: 'EXACT-MPN-123',
			applicability: { status: 'exact' },
			status: 'extracted',
			claims: [{ page: 17, topic: 'layout' }, { page: 17, topic: 'rf', basis: 'figure' }],
			unknowns: ['Antenna layout is not specified in the extracted page.'],
		});
		expect(summary.claims).toHaveLength(2);
		expect(summary.claims[0]!.basis).toBe('text');
		expect(summary.claims[1]!.basis).toBe('figure');
	});

	it('accepts source-backed shared-family applicability when suffixes differ', () => {
		const partRequest: GuidanceSubagentRequest = {
			partNumber: 'ESP32-S3-WROOM-1U-N8',
			document: {
				...request.document,
				title: 'ESP32-S3-WROOM-1U-N8R8 Datasheet',
				pages: [{
					page: 1,
					text: 'This datasheet applies to ESP32-S3-WROOM-1U-N8 and ESP32-S3-WROOM-1U-N8R8.',
				}],
			},
		};
		const summary = validateGuidanceSummary(JSON.stringify({
			applicability: {
				status: 'shared-family',
				explanation: 'The source explicitly covers both variants; check suffix-specific memory and package details separately.',
				evidence: {
					source: 'page',
					page: 1,
					quote: 'This datasheet applies to ESP32-S3-WROOM-1U-N8 and ESP32-S3-WROOM-1U-N8R8.',
				},
			},
			claims: [],
		}), partRequest);

		expect(summary.applicability).toMatchObject({
			status: 'shared-family',
			evidence: { source: 'page', page: 1 },
		});
	});

	it('downgrades an applicability claim that has no verifiable citation', () => {
		const summary = validateGuidanceSummary(JSON.stringify({
			applicability: {
				status: 'mismatch',
				explanation: 'Different suffix.',
				evidence: { source: 'title', quote: 'not in the title' },
			},
			claims: [],
		}), request);

		expect(summary.applicability.status).toBe('unclear');
		expect(summary.applicability.explanation).toContain('verifiable');
	});

	it('returns no supported claims rather than retaining invented guidance', () => {
		const summary = validateGuidanceSummary('{"claims":[{"topic":"power","requirement":"use 3.3V","page":2,"quote":"magic rating","confidence":"high"}]}', request);
		expect(summary.status).toBe('no-relevant-text');
		expect(summary.claims).toEqual([]);
	});
});
