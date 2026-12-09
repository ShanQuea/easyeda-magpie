import type { GuidanceSummary } from '@jlc-magpie/agent';
import { describe, expect, it, vi } from 'vitest';
import { extractPdfUrlCandidates, fetchPdf, figureRelevance, inspectPdfResponse, pageSnippet, prioritizePdfUrlCandidates, readResponseText, relevance } from './datasheet';
import { cacheGuidance, cachePdfResponse, deleteCachedPdf, findCachedGuidance, findCachedPdf, openCachedPdf, PDF_CHUNK_SIZE, readDatasheetCacheDays, readGuidanceMemoryMarkdown, readPdfRange, streamPdfToChunks, writeDatasheetCacheDays } from './datasheet-cache';
import 'fake-indexeddb/auto';

describe('local datasheet cache', () => {
	it('reports the response type and a short body preview when the datasheet URL returns HTML', async () => {
		const html = '<!doctype html><title>Access denied</title><iframe src="https://docs.vendor.example/STM32G031_datasheet.pdf"></iframe>';
		const inspected = await inspectPdfResponse(new Response(html, {
			headers: { 'content-type': 'text/html; charset=utf-8' },
		}));

		expect(inspected.response).toBeDefined();
		expect(inspected.error).toContain('text/html');
		expect(inspected.error).toContain('<!doctype html>');
		expect(inspected.error).toContain('not PDF');
		const body = await readResponseText(inspected.response!);
		expect(body).toContain('Access denied');
		expect(extractPdfUrlCandidates(body, 'https://item.szlcsc.com/datasheet/STM32G031K8T6/428991.html')).toEqual([
			'https://docs.vendor.example/STM32G031_datasheet.pdf',
		]);
	});

	it('parses PDF links near the end of a large supplier page without a fixed HTML size cutoff', async () => {
		const html = `${'<div>product metadata and recommendations</div>'.repeat(80_000)}<iframe src="https://docs.vendor.example/late-model.pdf"></iframe>`;
		const source = new ReadableStream<Uint8Array>({
			start(controller) {
				const bytes = new TextEncoder().encode(html);
				for (let offset = 0; offset < bytes.length; offset += 64 * 1024)
					controller.enqueue(bytes.slice(offset, offset + 64 * 1024));
				controller.close();
			},
		});

		const page = await readResponseText(new Response(source));
		expect(new TextEncoder().encode(page).byteLength).toBeGreaterThan(2 * 1024 * 1024);
		expect(extractPdfUrlCandidates(page, 'https://item.vendor.example/model/123.html')).toContain('https://docs.vendor.example/late-model.pdf');
	});

	it('follows the relative fileUrl embedded in the LCSC STM32 HTML response and reaches the PDF', async () => {
		const itemUrl = 'https://item.szlcsc.com/datasheet/STM32G031K8T6/428991.html';
		const pdfUrl = 'https://atta.szlcsc.com/upload/public/pdf/source/20190927/C432211_623EEFA1D407096BEEBF7364175DF17E.pdf';
		const html = `<html><iframe id="myPdfIframe" src="${pdfUrl}#page=1&amp;view=fitH"></iframe><script id="__NEXT_DATA__">{"fileName":"STM32G031K8T6 datasheet","fileUrl":"${pdfUrl.replace('https://atta.szlcsc.com', '')}"}</script></html>`;
		const originalFetch = globalThis.fetch;
		const requests: string[] = [];
		vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
			const target = String(input);
			requests.push(target);
			return target === itemUrl
				? new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
				: target === pdfUrl
					? new Response('%PDF-1.7 stm32 datasheet', { headers: { 'content-type': 'application/pdf' } })
					: new Response('not found', { status: 404 });
		}));
		try {
			const result = await fetchPdf(itemUrl);
			expect(requests).toEqual([itemUrl, pdfUrl]);
			expect(await result.response.text()).toBe('%PDF-1.7 stm32 datasheet');
		}
		finally {
			vi.stubGlobal('fetch', originalFetch);
		}
	});

	it('reuses validated guidance by exact part and PDF fingerprint across workspaces', async () => {
		const key = 'ESP32-S3-WROOM-1U-N8|https://vendor.example/module.pdf|sha256-module';
		const summary: GuidanceSummary = {
			partNumber: 'ESP32-S3-WROOM-1U-N8',
			question: 'Which region needs an antenna keepout?',
			applicability: {
				status: 'shared-family',
				explanation: 'The source explicitly lists this module variant.',
				evidence: { source: 'page', page: 1, quote: 'Applies to ESP32-S3-WROOM-1U-N8.' },
			},
			documentUrl: 'https://vendor.example/module.pdf',
			version: 'Rev B',
			pageCount: 42,
			contentHash: 'sha256-module',
			textTruncated: false,
			status: 'extracted',
			claims: [{
				topic: 'rf',
				requirement: 'Keep the antenna end clear of copper.',
				page: 18,
				basis: 'text',
				quote: 'Keep the antenna area clear of copper.',
				confidence: 'high',
			}],
			unknowns: ['Variant-specific memory capacity was not verified.'],
		};

		await cacheGuidance(key, summary);

		expect(await findCachedGuidance(key)).toEqual(summary);
		const memory = await readGuidanceMemoryMarkdown();
		expect(memory).toContain('## ESP32-S3-WROOM-1U-N8');
		expect(memory).toContain('shared-family');
		expect(memory).toContain('Which region needs an antenna keepout?');
		expect(memory).toContain('Keep the antenna end clear of copper.');
		expect(memory).toContain('Variant-specific memory capacity was not verified.');
	});

	it('persists and validates the shared local datasheet cache retention setting', async () => {
		const original = await readDatasheetCacheDays();
		try {
			await writeDatasheetCacheDays(30);
			expect(await readDatasheetCacheDays()).toBe(30);
			await expect(writeDatasheetCacheDays(0)).rejects.toThrow('Cache retention');
		}
		finally {
			await writeDatasheetCacheDays(original);
		}
	});

	it('sniffs the PDF header and preserves the response stream for chunked persistence', async () => {
		const source = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('%PD'));
				controller.enqueue(new TextEncoder().encode('F-1.7 body'));
				controller.close();
			},
		});
		const inspected = await inspectPdfResponse(new Response(source, {
			headers: { 'content-type': 'application/pdf' },
		}));

		expect(inspected.error).toBeUndefined();
		expect(await inspected.response!.text()).toBe('%PDF-1.7 body');
	});

	it('finds an embedded LCSC PDF before unrelated document links and normalizes HTML URLs', () => {
		const html = '<iframe id="myPdfIframe" src="https://atta.szlcsc.com/upload/public/pdf/manual.pdf#page=1&amp;view=fitH"></iframe>'
			+ '<a href="/upload/public/pdf/other.pdf">Other document</a>'
			+ '<a href="http://127.0.0.1/private.pdf">unsafe</a>';

		expect(extractPdfUrlCandidates(html, 'https://item.szlcsc.com/datasheet/device/123.html')).toEqual([
			'https://atta.szlcsc.com/upload/public/pdf/manual.pdf',
			'https://item.szlcsc.com/upload/public/pdf/other.pdf',
		]);
	});

	it('extracts the embedded PDF from an LCSC connector datasheet page', () => {
		const html = '<iframe id="myPdfIframe" src="https://atta.szlcsc.com/upload/public/pdf/source/20250507/369DCF093621B2F9766280357DB6208B.pdf#page=1&amp;view=fitH"></iframe>';

		expect(extractPdfUrlCandidates(html, 'https://item.szlcsc.com/datasheet/DX07S016JA1R1500/3759646.html')).toEqual([
			'https://atta.szlcsc.com/upload/public/pdf/source/20250507/369DCF093621B2F9766280357DB6208B.pdf',
		]);
	});

	it('prioritizes likely datasheets and caps candidate attempts without dropping a late fallback', () => {
		const candidates = [
			...Array.from({ length: 18 }, (_, index) => `https://docs.vendor.example/files/attachment-${index}.pdf`),
			'https://docs.vendor.example/files/STM32G031K8T6_datasheet.pdf',
		];

		const selected = prioritizePdfUrlCandidates(candidates, 6);
		expect(selected).toHaveLength(6);
		expect(selected[0]).toBe('https://docs.vendor.example/files/STM32G031K8T6_datasheet.pdf');
		expect(selected).toContain(candidates.at(-1));
	});

	it('does not follow insecure or private PDF links found in a datasheet page', () => {
		const html = '<iframe src="http://vendor.example/manual.pdf"></iframe>'
			+ '<a href="https://127.0.0.1/private.pdf">unsafe</a>';

		expect(extractPdfUrlCandidates(html, 'https://vendor.example/datasheet')).toEqual([]);
	});

	it('keeps relevant contents entries and printed page numbers in the compact page index', () => {
		const toc = `目录 ${'前言 ........................................................................ 1 '.repeat(22)}10 布局 ................................................ 36 10.1 布局指南 ...................................... 36 10.2 布局示例 ...................................... 37`;

		expect(pageSnippet(toc)).toContain('10.1 布局指南');
		expect(pageSnippet(toc)).toContain('10.2 布局示例');
	});

	it('ranks pinout text for textual review but does not pick a pin-configuration page as a PCB reference figure', () => {
		const pinout = '5 Pin Configuration and Functions D+ D- GND N.C.';

		expect(relevance(pinout)).toBeGreaterThan(0);
		expect(figureRelevance(pinout)).toBe(0);
		expect(figureRelevance('Recommended PCB layout and land pattern')).toBeGreaterThan(figureRelevance(pinout));
		expect(figureRelevance('推荐的PCB布局及焊盘尺寸')).toBeGreaterThan(0);
	});

	it('keeps thermal ratings and table-of-contents entries out of PCB reference figures', () => {
		expect(figureRelevance('6 Specifications 6.4 Thermal Information Junction-to-ambient thermal resistance Exposed Thermal Pad')).toBe(0);
		expect(figureRelevance('10.1 布局指南 ............. 36 10.2 布局示例 ............. 37')).toBe(0);
		expect(figureRelevance('10.2 Layout Examples 1-mm GND D+ D-')).toBeGreaterThan(0);
		expect(figureRelevance('10.2 布局示例 Exposed Thermal Pad')).toBeGreaterThan(0);
		expect(figureRelevance('EXAMPLE BOARD LAYOUT DQA0010B LAND PATTERN EXAMPLE')).toBeGreaterThan(0);
	});

	it('streams PDF data into bounded chunks without joining the whole file in memory', async () => {
		const response = new Response(new TextEncoder().encode('%PDF-1.7abcdefgh'));
		const chunks: Blob[] = [];

		const result = await streamPdfToChunks(response, async (_index, chunk) => {
			chunks.push(chunk);
		}, 100, 8);

		expect(result).toMatchObject({ size: 16, chunkCount: 2 });
		expect(await chunks[0]!.text()).toBe('%PDF-1.7');
		expect(await chunks[1]!.text()).toBe('abcdefgh');
	});

	it('reads only the requested byte range from persisted chunks', async () => {
		const chunks = [new Blob(['abcde']), new Blob(['fghij'])];

		const bytes = await readPdfRange(3, 8, 5, async index => chunks[index]);

		expect(new TextDecoder().decode(bytes)).toBe('defgh');
	});

	it('aborts streamed persistence at the emergency disk ceiling', async () => {
		const source = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('%PDF-1.7'));
				controller.enqueue(new TextEncoder().encode('abcdefgh'));
				controller.close();
			},
		});
		const response = new Response(source);
		const save = vi.fn(async () => {});

		await expect(streamPdfToChunks(response, save, 10, 8)).rejects.toThrow('emergency disk limit');
		expect(save).toHaveBeenCalledTimes(1);
	});

	it('reuses the same local PDF and serves PDF.js byte ranges across stored chunks', async () => {
		const urlKey = `test-${crypto.randomUUID()}`;
		const source = new Uint8Array(PDF_CHUNK_SIZE + 32);
		source.set(new TextEncoder().encode('%PDF-1.7'));
		source.fill(65, 8);
		const meta = await cachePdfResponse(new Response(source), urlKey, 'https://vendor.example/device.pdf', source.length + 1);
		try {
			const hit = await findCachedPdf(urlKey);
			expect(hit).toMatchObject({ cacheId: meta.cacheId, size: source.length, chunkCount: 2 });
			const { transport } = await openCachedPdf(meta);
			const received = new Promise<Uint8Array>((resolve) => {
				transport.addRangeListener((_begin: number, bytes: Uint8Array | null) => {
					if (bytes)
						resolve(bytes);
				});
			});

			transport.requestDataRange(PDF_CHUNK_SIZE - 4, PDF_CHUNK_SIZE + 12);

			expect(await received).toEqual(source.slice(PDF_CHUNK_SIZE - 4, PDF_CHUNK_SIZE + 12));
		}
		finally {
			await deleteCachedPdf(meta);
		}
	}, 20_000);
});
