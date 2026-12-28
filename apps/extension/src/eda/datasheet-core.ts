import type { DatasheetDocument, DatasheetExtractOptions, DatasheetIndexPage, DatasheetPage } from '@jlc-magpie/agent';
import { pdfLines } from './pdf-lines';

type PdfJsApi = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
export type PdfDocument = Awaited<ReturnType<PdfJsApi['getDocument']>['promise']>;
type PdfLoading = ReturnType<PdfJsApi['getDocument']>;

export const PDF_CHUNK_SIZE = 1024 * 1024;
export const DATASHEET_CACHE_MAX_CHARS = 1_400_000;
export const MAX_PDF_BYTES = 256 * 1024 * 1024;
/** 本机最多留这么多份原始 PDF */
export const PDF_CACHE_MAX_BYTES = 384 * 1024 * 1024;
export const PDF_CACHE_MAX_DOCUMENTS = 24;
const MAX_DISCOVERED_PDF_URLS = 12;
const MAX_PDF_PAGES = 10_000;
const MIN_EXTRACTED_CHARS = 200_000;
const MAX_EXTRACTED_CHARS = 900_000;
const MAX_PAGE_CHARS = 8_000;
/** 检索用的原文一页最多留这么多 */
const MAX_FULL_PAGE_CHARS = 20_000;
const MAX_INDEX_SNIPPET_CHARS = 420;
const MAX_REFERENCE_FIGURES = 12;
const MAX_FIGURE_CHARS = 900_000;
const MAX_EMBEDDED_IMAGE_PIXELS = 16_000_000;

export type RenderPage = (pdf: PdfDocument, pageNumber: number) => Promise<DatasheetDocument['figures'][number] | undefined>;
export type PdfAttempt = (target: string) => Promise<{ response: Response; url: string }>;

export interface DatasheetCacheEntry {
	savedAt: number;
	document: Omit<DatasheetDocument, 'cached'>;
}

/** 下好的 PDF 是哪来的 */
export interface PdfSource {
	requestedUrl: string;
	finalUrl: string;
	contentHash: string;
	sourceCached: boolean;
}

export const PDF_LOAD_OPTIONS = {
	rangeChunkSize: PDF_CHUNK_SIZE,
	disableStream: true,
	disableAutoFetch: true,
	isEvalSupported: false,
	useWasm: false,
	maxImageSize: MAX_EMBEDDED_IMAGE_PIXELS,
	stopAtErrors: false,
	verbosity: 0,
} as const;

export function pagesFromText(document: Omit<DatasheetDocument, 'cached'>, texts: DatasheetPage[], pages: number[]): DatasheetDocument {
	const wanted = new Set(uniquePages(pages, document.pagesAnalyzed ?? document.pageCount));
	return {
		...document,
		pages: texts.filter(p => wanted.has(p.page)).map(p => ({ page: p.page, text: p.text.slice(0, MAX_PAGE_CHARS) })),
		figures: [],
		textTruncated: texts.some(p => !wanted.has(p.page)),
		sourceCached: true,
		cached: true,
	};
}

export function cachedDatasheet(entry: DatasheetCacheEntry | undefined, refresh: boolean, ttl: number, options: DatasheetExtractOptions): { hit?: DatasheetDocument; document?: Omit<DatasheetDocument, 'cached'> } {
	const document = !refresh && entry && Date.now() - entry.savedAt < ttl ? entry.document : undefined;
	if (document && !options.pages && (options.indexOnly || document.pages.length > 0)) {
		return {
			document,
			hit: options.indexOnly
				? { ...document, pages: [], figures: [], cached: true }
				: { ...document, cached: true },
		};
	}
	return { document };
}

/** 前一份手册解析完（不管成没成） */
let parsing: Promise<unknown> = Promise.resolve();

export async function parseDatasheet(
	open: () => PdfLoading,
	...rest: ParseArguments
): Promise<Omit<DatasheetDocument, 'cached'>> {
	const mine = parsing.then(() => parseOpened(open(), ...rest));
	parsing = mine.catch(() => undefined);
	return mine;
}

type ParseArguments = Parameters<typeof parseOpened> extends [unknown, ...infer R] ? R : never;

async function parseOpened(
	loading: PdfLoading,
	source: PdfSource,
	cachedDocument: Omit<DatasheetDocument, 'cached'> | undefined,
	options: DatasheetExtractOptions,
	render: RenderPage | undefined,
): Promise<Omit<DatasheetDocument, 'cached'>> {
	let pdf: PdfDocument | undefined;
	let metadata: Awaited<ReturnType<NonNullable<PdfDocument>['getMetadata']>> | undefined;
	let index: { pageIndex: DatasheetIndexPage[]; textTruncated: boolean; fullText?: DatasheetPage[] };
	let extracted: Awaited<ReturnType<typeof extractSelectedContent>> | undefined;
	let pageCount: number;
	let pagesAnalyzed = 0;
	try {
		pdf = await loading.promise;
		pageCount = pdf.numPages;
		pagesAnalyzed = Math.min(pageCount, MAX_PDF_PAGES);
		metadata = cachedDocument
			? undefined
			: await pdf.getMetadata().catch(() => undefined);
		index = cachedDocument?.pageIndex && !options.fullText
			? { pageIndex: cachedDocument.pageIndex, textTruncated: cachedDocument.textTruncated }
			: await indexDocument(pdf, pagesAnalyzed);
		if (!options.indexOnly) {
			const requestedPages = options.pages
				? uniquePages(options.pages, pagesAnalyzed)
				: selectLocalPages(index.pageIndex, pagesAnalyzed);
			const requestedFigures = options.figurePages
				? uniquePages(options.figurePages, pagesAnalyzed)
				: undefined;
			extracted = await extractSelectedContent(pdf, render, requestedPages, index.pageIndex, pagesAnalyzed, requestedFigures);
		}
	}
	finally {
		if (pdf)
			await pdf.destroy();
		else
			await loading.destroy();
	}
	if (!options.indexOnly && !extracted?.pages.length && !extracted?.figures.length)
		throw new Error('No readable text or reference pages were extracted from the datasheet');

	const info = metadata?.info as Record<string, unknown> | undefined;
	const title = cachedDocument?.title ?? text(info?.Title);
	const version = cachedDocument?.version ?? findVersion([text(info?.Subject), text(info?.Keywords), title, index.pageIndex[0]?.snippet, extracted?.pages[0]?.text].filter(Boolean).join(' '));
	const modifiedAt = cachedDocument?.modifiedAt ?? pdfDate(text(info?.ModDate));
	return {
		requestedUrl: source.requestedUrl,
		finalUrl: source.finalUrl,
		...title && { title },
		...version && { version },
		...modifiedAt && { modifiedAt },
		pageCount,
		contentHash: source.contentHash,
		textTruncated: extracted?.textTruncated ?? pagesAnalyzed < pageCount,
		sourceCached: source.sourceCached,
		pagesAnalyzed,
		pageIndex: index.pageIndex,
		...pagesAnalyzed < pageCount && { indexTruncated: true },
		pages: extracted?.pages ?? [],
		figures: extracted?.figures ?? [],
		...options.fullText && index.fullText && { fullText: index.fullText },
	};
}

export function compactDatasheetCache(cache: Record<string, DatasheetCacheEntry>, key: string, document: Omit<DatasheetDocument, 'cached'>, maxChars = DATASHEET_CACHE_MAX_CHARS): Record<string, DatasheetCacheEntry> {
	cache[key] = { savedAt: Date.now(), document };
	const entries = Object.entries(cache).sort((a, b) => b[1].savedAt - a[1].savedAt);
	let chars = 0;
	const compact: Record<string, DatasheetCacheEntry> = {};
	for (const [entryKey, entry] of entries) {
		const size = JSON.stringify(entry).length;
		if (chars + size > maxChars)
			continue;
		compact[entryKey] = entry;
		chars += size;
	}
	return compact;
}

export async function streamPdfChunks(
	response: Response,
	saveChunk: (index: number, data: Uint8Array<ArrayBuffer>) => Promise<void>,
	maxBytes: number,
	chunkSize = PDF_CHUNK_SIZE,
): Promise<{ size: number; chunkCount: number; contentHash: string }> {
	const reader = response.body?.getReader();
	if (!reader)
		throw new Error('The response body is not streamable');

	const pending = new Uint8Array(chunkSize);
	const chunkHashes: string[] = [];
	let pendingBytes = 0;
	let size = 0;
	let chunkCount = 0;
	let firstBytes = new Uint8Array(0);
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done)
				break;
			size += value.byteLength;
			if (size > maxBytes) {
				await reader.cancel();
				throw new Error(`Datasheet exceeds the ${maxBytes / 1024 / 1024}MB emergency disk limit`);
			}
			if (firstBytes.length < 5) {
				const take = Math.min(5 - firstBytes.length, value.length);
				const next = new Uint8Array(firstBytes.length + take);
				next.set(firstBytes);
				next.set(value.subarray(0, take), firstBytes.length);
				firstBytes = next;
			}

			let offset = 0;
			while (offset < value.length) {
				const take = Math.min(chunkSize - pendingBytes, value.length - offset);
				pending.set(value.subarray(offset, offset + take), pendingBytes);
				pendingBytes += take;
				offset += take;
				if (pendingBytes === chunkSize) {
					const bytes = pending.slice(0, pendingBytes);
					await saveChunk(chunkCount, bytes);
					chunkHashes.push(await sha256Hex(bytes));
					chunkCount++;
					pendingBytes = 0;
				}
			}
		}
		if (!hasPdfHeader(firstBytes))
			throw new Error('The datasheet response is not a PDF');
		if (pendingBytes) {
			const bytes = pending.slice(0, pendingBytes);
			await saveChunk(chunkCount, bytes);
			chunkHashes.push(await sha256Hex(bytes));
			chunkCount++;
		}
	}
	finally {
		reader.releaseLock();
	}
	if (!size)
		throw new Error('The datasheet response is empty');
	return {
		size,
		chunkCount,
		contentHash: await sha256Hex(new TextEncoder().encode(chunkHashes.join(':'))),
	};
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', bytes.slice().buffer as ArrayBuffer);
	return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
}

export function hasPdfHeader(bytes: Uint8Array): boolean {
	return bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2D;
}

async function pageLines(page: Awaited<ReturnType<PdfDocument['getPage']>>): Promise<string[]> {
	const content = await page.getTextContent();
	return pdfLines(content.items, page.getViewport({ scale: 1 }).width);
}

async function indexDocument(pdf: PdfDocument, pagesToAnalyze: number): Promise<{ pageIndex: DatasheetIndexPage[]; textTruncated: boolean; fullText: DatasheetPage[] }> {
	const pageIndex: DatasheetIndexPage[] = [];
	const texts: DatasheetPage[] = [];
	for (let firstPage = 1; firstPage <= pagesToAnalyze; firstPage += 4) {
		const batch = await Promise.all(Array.from({ length: Math.min(4, pagesToAnalyze - firstPage + 1) }, async (_, offset) => {
			const pageNo = firstPage + offset;
			const page = await pdf.getPage(pageNo);
			try {
				const lines = await pageLines(page);
				const fullText = lines.join(' ');
				if (!fullText)
					return undefined;
				return {
					lines,
					page: pageNo,
					score: relevance(fullText),
					figureScore: figureRelevance(fullText),
					snippet: pageSnippet(fullText),
				};
			}
			finally {
				page.cleanup();
			}
		}));
		for (const page of batch) {
			if (!page)
				continue;
			const { lines, ...entry } = page;
			pageIndex.push(entry);
			texts.push({ page: page.page, text: lines.join('\n').slice(0, MAX_FULL_PAGE_CHARS) });
		}
	}
	return { pageIndex, textTruncated: false, fullText: texts };
}

async function extractSelectedContent(
	pdf: PdfDocument,
	render: RenderPage | undefined,
	selectedPages: number[],
	pageIndex: DatasheetIndexPage[],
	pagesToAnalyze: number,
	explicitFigurePages?: number[],
): Promise<{ pages: DatasheetPage[]; figures: DatasheetDocument['figures']; textTruncated: boolean }> {
	const pageNumbers = uniquePages(selectedPages, pagesToAnalyze);
	const pages: DatasheetPage[] = [];
	let remainingText = MAX_EXTRACTED_CHARS;
	for (let first = 0; first < pageNumbers.length; first += 4) {
		const batch = await Promise.all(pageNumbers.slice(first, first + 4).map(async (pageNumber) => {
			const page = await pdf.getPage(pageNumber);
			try {
				return { page: pageNumber, fullText: (await pageLines(page)).join('\n') };
			}
			finally {
				page.cleanup();
			}
		}));
		for (const result of batch) {
			if (!result.fullText)
				continue;
			const text = result.fullText.slice(0, Math.min(MAX_PAGE_CHARS, remainingText));
			remainingText -= text.length;
			if (text)
				pages.push({ page: result.page, text });
		}
	}

	const figureBudget = Math.min(MAX_REFERENCE_FIGURES, Math.max(4, Math.ceil(Math.sqrt(pagesToAnalyze))));
	let figurePages: number[];
	if (explicitFigurePages) {
		figurePages = uniquePages(explicitFigurePages, pagesToAnalyze).slice(0, figureBudget);
	}
	else if (!pageIndex.length) {
		figurePages = pageNumbers.slice(0, 4);
	}
	else {
		const selected = new Set(pageNumbers);
		figurePages = pageIndex
			.filter(page => page.figureScore > 0 && selected.has(page.page))
			.sort((a, b) => b.figureScore - a.figureScore || a.page - b.page)
			.slice(0, figureBudget)
			.map(page => page.page);
	}

	const figures: DatasheetDocument['figures'] = [];
	let figureChars = 0;
	for (const pageNumber of figurePages) {
		const figure = render && await render(pdf, pageNumber);
		if (!figure)
			continue;
		if (figureChars + figure.data.length > MAX_FIGURE_CHARS)
			break;
		figures.push(figure);
		figureChars += figure.data.length;
	}
	const hasUnselectedTextPages = pageIndex.some(page => !new Set(pageNumbers).has(page.page));
	return { pages, figures, textTruncated: hasUnselectedTextPages || remainingText <= 0 };
}

function selectLocalPages(pageIndex: DatasheetIndexPage[], pagesToAnalyze: number): number[] {
	if (!pageIndex.length)
		return Array.from({ length: Math.min(pagesToAnalyze, 4) }, (_, index) => index + 1);
	const budget = Math.min(MAX_EXTRACTED_CHARS, Math.max(MIN_EXTRACTED_CHARS, pagesToAnalyze * 2_500));
	const scores = new Map(pageIndex.filter(page => page.score > 0).map(page => [page.page, page.score]));
	for (const candidate of pageIndex.filter(page => page.score >= 8)) {
		for (const neighbor of [candidate.page - 1, candidate.page + 1]) {
			if (pageIndex.some(page => page.page === neighbor))
				scores.set(neighbor, Math.max(scores.get(neighbor) ?? 0, candidate.score - 1));
		}
	}
	if (!scores.size) {
		for (const page of pageIndex)
			scores.set(page.page, 0);
	}
	if (pageIndex[0])
		scores.set(pageIndex[0].page, Math.max(scores.get(pageIndex[0].page) ?? 0, 1));

	const selected: number[] = [];
	let used = 0;
	for (const [page] of [...scores].sort((a, b) => b[1] - a[1] || a[0] - b[0])) {
		const pageLength = Math.min(MAX_PAGE_CHARS, pageIndex.find(item => item.page === page)?.snippet.length ?? 0);
		if (selected.length && used + pageLength > budget)
			continue;
		selected.push(page);
		used += pageLength;
	}
	return selected.sort((a, b) => a - b);
}

function uniquePages(pages: number[], pageCount: number): number[] {
	return [...new Set(pages.filter(page => Number.isInteger(page) && page >= 1 && page <= pageCount))].slice(0, MAX_REFERENCE_FIGURES * 2).sort((a, b) => a - b);
}

export function pageSnippet(text: string): string {
	if (/\bcontents\b|\btable of contents\b|目录|内容/i.test(text)) {
		const entries = [...text.matchAll(/(?:\d+(?:\.\d+)*\s+)?(recommended\s+(?:(?:pcb|board)\s+)?layout|layout\s+(?:guidelines?|examples?|recommendations?)|land\s+pattern|package\s+drawing|thermal\s+(?:design|guidelines?)|antenna\s+(?:placement|layout|keep[- ]?out)|布局指南|布局示例|布局建议|布板指南|布板示例|焊盘图|封装尺寸|散热设计|天线布局)\s*[^.\n]{0,45}?(?:\.{2,}|…{2,}|·{2,})\s*\d{1,4}/gi)]
			.map(match => match[0].replace(/\s+/g, ' ').trim());
		if (entries.length) {
			const head = text.slice(0, 220);
			return [head, ...entries].join(' … ').slice(0, 2_400);
		}
	}
	const head = text.slice(0, 220);
	const matches = [...text.matchAll(/layout|antenna|keep[- ]?out|footprint|thermal|application|electrical characteristics|pin configuration|recommended|ordering|i2c|address|timing|feedback|reference voltage|vref|enable|布局|布板|天线|净空|封装|焊盘|散热|典型应用|电气特性|引脚|订货|地址|时序|反馈|基准电压|使能/gi)];
	const excerpts: string[] = [];
	for (const match of matches.slice(0, 4)) {
		const start = Math.max(0, match.index! - 60);
		const end = Math.min(text.length, match.index! + match[0].length + 100);
		const excerpt = text.slice(start, end);
		if (!head.includes(excerpt) && !excerpts.includes(excerpt))
			excerpts.push(excerpt);
	}
	return [head, ...excerpts].join(' … ').slice(0, MAX_INDEX_SNIPPET_CHARS);
}

export function relevance(text: string): number {
	const rules: Array<[RegExp, number]> = [
		[/recommended\s+(?:pcb\s+)?layout|layout\s+guidelines?|layout\s+recommendations?|推荐.{0,6}(?:布局|布板)|(?:布局|布板).{0,6}(?:建议|指南)|pcb\s*布局/i, 14],
		[/antenna|keep[- ]?out|radiation pattern|rf matching|天线|净空|禁布区|保留区/i, 12],
		[/land pattern|package drawing|recommended footprint|solder pad|推荐封装|焊盘图|封装尺寸|pcb封装/i, 11],
		[/thermal|heat dissipation|junction temperature|airflow|热设计|散热|热阻|热焊盘/i, 10],
		[/application circuit|reference design|typical application|参考电路|典型应用|应用示例/i, 8],
		[/power supply|supply voltage|absolute maximum|operating conditions|电源|供电范围|工作电压|绝对最大额定/i, 5],
		[/pin configuration|pin description|pin assignment|引脚配置|引脚功能|管脚说明|引脚定义/i, 2],
		[/ordering information|part number|device comparison|package option|订货信息|型号说明|命名规则|选型表/i, 4],
		[/\bi2c\b|slave address|register map|timing diagram|feedback voltage|\bvref\b|bootstrap|enable threshold|地址|寄存器|时序|反馈电压|基准电压|使能阈值/i, 4],
		[/nrnd|not recommended for new designs|end of life|obsolete|discontinued|不推荐用于新设计|停产|生命周期/i, 7],
	];
	return rules.reduce((sum, [pattern, weight]) => sum + (pattern.test(text) ? weight : 0), 0);
}

export function figureRelevance(text: string): number {
	const rules: Array<[RegExp, number]> = [
		[/recommended\s+(?:(?:pcb|board)\s+)?layout|(?:pcb|board)\s+layout|layout\s+examples?|推荐.{0,6}(?:布局|布板)|(?:布局|布板)\s*(?:示例|示意图|图)/i, 14],
		[/antenna\s+(?:placement|layout|clearance|keep[- ]?out)|keep[- ]?out\s+(?:area|zone|region)|rf matching\s+(?:circuit|network)|天线\s*(?:布局|位置|净空|禁布区)|(?:净空|禁布区)\s*(?:示例|示意图)/i, 12],
		[/land pattern|package drawing|recommended footprint|solder pad|推荐封装|焊盘图|封装尺寸|pcb封装/i, 11],
		[/thermal\s+(?:layout|vias?\s+(?:pattern|placement))|(?:heat dissipation|散热|热焊盘).{0,12}(?:layout|示意图|布局图)/i, 10],
		[/application circuit|reference design|typical application|参考电路|典型应用|应用示例/i, 8],
	];
	const content = text.replace(/[^.]{0,120}\.{5,}\s*\d+/g, ' ');
	return rules.reduce((best, [pattern, weight]) => pattern.test(content) ? Math.max(best, weight) : best, 0);
}

export async function fetchPdfWith(url: string, attempts: PdfAttempt[]): Promise<{ response: Response; url: string }> {
	const errors: string[] = [];
	const pending = [url];
	const visited = new Set<string>();
	while (pending.length) {
		const target = safeHttpsUrl(pending.shift()!);
		if (visited.has(target))
			continue;
		visited.add(target);
		let discovered = false;
		for (const makeAttempt of attempts) {
			try {
				const result = await makeAttempt(target);
				if (result.response.ok && result.response.body) {
					const checked = await inspectPdfResponse(result.response, result.url);
					if (checked.response && !checked.error)
						return { ...result, response: checked.response };
					if (checked.response && isHtmlResponse(result.response)) {
						const html = await readResponseText(checked.response);
						const candidates = extractPdfUrlCandidates(html, result.url)
							.filter(candidate => !visited.has(candidate) && !pending.includes(candidate));
						const remaining = Math.max(0, MAX_DISCOVERED_PDF_URLS - visited.size - pending.length);
						const fresh = prioritizePdfUrlCandidates(candidates, remaining);
						if (candidates.length > fresh.length)
							errors.push(`${candidates.length - fresh.length} additional PDF links were skipped after the ${MAX_DISCOVERED_PDF_URLS}-URL discovery limit`);
						if (fresh.length) {
							pending.push(...fresh);
							discovered = true;
							break;
						}
						errors.push(`${checked.error ?? 'HTML page did not contain a readable PDF'}; no new PDF links found`);
						continue;
					}
					await checked.response?.body?.cancel().catch(() => {});
					errors.push(checked.error ?? 'Response was not a readable PDF');
					continue;
				}
				errors.push(result.response.ok ? 'host did not expose a readable response stream' : `HTTP ${result.response.status}`);
			}
			catch (error) {
				errors.push(error instanceof Error ? error.message : String(error));
			}
		}
		if (discovered)
			continue;
	}
	throw new Error(`Unable to fetch a readable datasheet PDF (${[...new Set(errors)].join('; ')})`);
}

function isHtmlResponse(response: Response): boolean {
	return /\btext\/html\b/i.test(response.headers.get('content-type') ?? '');
}

export async function readResponseText(response: Response): Promise<string> {
	if (!response.body)
		return response.text();
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let text = '';
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done)
				return text + decoder.decode();
			if (value)
				text += decoder.decode(value, { stream: true });
		}
	}
	finally {
		reader.releaseLock();
	}
}

export function extractPdfUrlCandidates(html: string, pageUrl: string): string[] {
	const decoded = html
		.replace(/\\u0026/g, '&')
		.replace(/\\\//g, '/')
		.replace(/&amp;/g, '&')
		.replace(/&#0*38;/g, '&')
		.replace(/&quot;/g, '"')
		.replace(/&#0*39;|&apos;/g, '\'');
	const raw: string[] = [];
	for (const element of decoded.matchAll(/<iframe\b[^>]*>/gi)) {
		const src = /\bsrc\s*=\s*(["'])(.*?)\1/i.exec(element[0])?.[2];
		if (src && /\.pdf(?:[?#]|$)/i.test(src))
			raw.push(src);
	}
	const pdfPattern = /(?:https?:\/\/|\/\/)[^\s"'<>\\]+?\.pdf(?:[?#][^\s"'<>\\]*)?|(?:\/|\.{1,2}\/)[^\s"'<>\\]+?\.pdf(?:[?#][^\s"'<>\\]*)?/gi;
	for (const match of decoded.matchAll(pdfPattern))
		raw.push(match[0]);

	const candidates: string[] = [];
	for (const value of raw) {
		try {
			const resolved = new URL(value, pageUrl);
			if (!/\.pdf$/i.test(resolved.pathname))
				continue;
			const safe = safeHttpsUrl(resolved.href);
			if (!candidates.includes(safe))
				candidates.push(safe);
		}
		catch {
			// 不用处理
		}
	}
	return candidates;
}

export function prioritizePdfUrlCandidates(candidates: string[], limit = MAX_DISCOVERED_PDF_URLS): string[] {
	const ranked = candidates
		.map((url, index) => {
			let path = url.toLowerCase();
			try {
				path = decodeURIComponent(new URL(url).pathname).toLowerCase();
			}
			catch {}
			const score = [
				[/data[-_]?sheet/i, 12],
				[/technical[-_ ]?(?:data|reference)|specification|product[-_ ]?brief/i, 8],
				[/manual|document/i, 2],
			].reduce((total, [pattern, weight]) => total + ((pattern as RegExp).test(path) ? Number(weight) : 0), 0);
			return { url, index, score };
		})
		.sort((a, b) => b.score - a.score || a.index - b.index);
	const selected = ranked.slice(0, Math.max(0, limit)).map(item => item.url);
	const last = candidates.at(-1);
	if (ranked.length > limit && limit > 0 && last && !selected.includes(last))
		selected[limit - 1] = last;
	return selected;
}

export async function inspectPdfResponse(response: Response, responseUrl?: string): Promise<{ response?: Response; error?: string }> {
	if (!response.body)
		return { error: 'response body is not streamable' };
	const reader = response.body.getReader();
	let prefix = new Uint8Array(0);
	while (prefix.length < 5) {
		const { done, value } = await reader.read();
		if (done || !value?.length)
			break;
		const next = new Uint8Array(prefix.length + value.length);
		next.set(prefix);
		next.set(value, prefix.length);
		prefix = next;
	}
	const isPdf = prefix.length >= 5 && prefix[0] === 0x25 && prefix[1] === 0x50 && prefix[2] === 0x44 && prefix[3] === 0x46 && prefix[4] === 0x2D;
	let prefixPending = true;
	const restored = new ReadableStream<Uint8Array>({
		async pull(controller) {
			if (prefixPending) {
				prefixPending = false;
				controller.enqueue(prefix);
				return;
			}
			const { done, value } = await reader.read();
			if (done) {
				controller.close();
				reader.releaseLock();
			}
			else if (value) {
				controller.enqueue(value);
			}
		},
		cancel(reason) {
			return reader.cancel(reason);
		},
	});
	const readable = new Response(restored, { status: response.status, statusText: response.statusText, headers: response.headers });
	if (!isPdf) {
		const contentType = response.headers.get('content-type')?.split(';', 1)[0]?.trim() || 'unknown content type';
		const preview = [...new TextDecoder().decode(prefix.subarray(0, 120))]
			.map(char => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7F ? ' ' : char)
			.join('')
			.replace(/\s+/g, ' ')
			.trim();
		const url = safeUrlLabel(responseUrl || response.url) || 'requested URL';
		return {
			response: readable,
			error: `HTTP ${response.status} from ${url} returned ${contentType}, not PDF${preview ? ` (starts with "${preview}")` : ''}`,
		};
	}
	return {
		response: readable,
	};
}

function safeUrlLabel(raw: string): string {
	try {
		const url = new URL(raw);
		return `${url.origin}${url.pathname}`;
	}
	catch {
		return 'datasheet host';
	}
}

export function safeHttpsUrl(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw);
	}
	catch {
		throw new Error('Datasheet URL is invalid');
	}
	const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
	const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)?.slice(1).map(Number);
	const privateIpv4 = ipv4 && (
		ipv4[0] === 0 || ipv4[0] === 10 || ipv4[0] === 127
		|| (ipv4[0] === 169 && ipv4[1] === 254)
		|| (ipv4[0] === 172 && ipv4[1]! >= 16 && ipv4[1]! <= 31)
		|| (ipv4[0] === 192 && ipv4[1] === 168)
		|| (ipv4[0] === 100 && ipv4[1]! >= 64 && ipv4[1]! <= 127)
	);
	if (url.protocol !== 'https:' || url.username || url.password
		|| host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')
		|| !!privateIpv4 || /^[\da-f:]+$/i.test(host)) {
		throw new Error('Only public HTTPS datasheet URLs are allowed');
	}
	url.hash = '';
	return url.toString();
}

function text(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function findVersion(value: string): string | undefined {
	return /\b(?:version|rev(?:ision)?)[ \t]{0,8}[:#\-]?[ \t]{0,8}([A-Z]?\d+(?:\.\d+){0,3}[A-Z]?)\b/i.exec(value)?.[1];
}

function pdfDate(value: string | undefined): string | undefined {
	const match = value?.match(/^D:(\d{4})(\d{2})?(\d{2})?/);
	return match ? [match[1], match[2], match[3]].filter(Boolean).join('-') : undefined;
}
