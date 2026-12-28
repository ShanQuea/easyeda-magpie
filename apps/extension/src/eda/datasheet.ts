import type { DatasheetDocument, DatasheetExtractOptions, DatasheetPage } from '@jlc-magpie/agent';
import type { DatasheetCacheEntry, PdfAttempt, PdfDocument } from './datasheet-core';
import { cachePdfResponse, findCachedPdf, openCachedPdf, readDatasheetCacheDays } from './datasheet-cache';
import { cachedDatasheet, compactDatasheetCache, fetchPdfWith, MAX_PDF_BYTES, pagesFromText, parseDatasheet, PDF_LOAD_OPTIONS, safeHttpsUrl, sha256Hex } from './datasheet-core';
import { log } from './log';

export { extractPdfUrlCandidates, figureRelevance, inspectPdfResponse, pageSnippet, prioritizePdfUrlCandidates, readResponseText, relevance } from './datasheet-core';

type PdfJsApi = typeof import('pdfjs-dist/legacy/build/pdf.mjs');

declare const __PDFJS_WORKER_GZIP__: string;

const CACHE_KEY = 'jlc-magpie.datasheet-cache.v5';
const RELAY = 'http://127.0.0.1:47821';

let pdfWorker: Worker | undefined;
const texts = new Map<string, DatasheetPage[]>();
const MAX_TEXTS = 8;
const sourceFlights = new Map<string, Promise<Awaited<ReturnType<typeof findCachedPdf>>>>();

export async function extractDatasheet(url: string, refresh = false, options: DatasheetExtractOptions = {}): Promise<DatasheetDocument> {
	const source = safeHttpsUrl(url);
	const key = await sha256Hex(new TextEncoder().encode(source));
	const cacheTtl = await readDatasheetCacheDays() * 24 * 60 * 60 * 1000;
	const cache = readCache();
	const { hit, document: cachedDocument } = cachedDatasheet(cache[key], refresh, cacheTtl, options);
	const known = cachedDocument && texts.get(cachedDocument.contentHash);
	if (hit && !options.fullText)
		return hit;
	if (hit && known)
		return { ...hit, fullText: known };
	if (cachedDocument && known && options.pages && !options.figurePages?.length)
		return pagesFromText(cachedDocument, known, options.pages);

	const stored = await getStoredPdf(source, key, refresh);
	const { transport, meta, pdfjs } = await openCachedPdf(stored.pdf);
	await ensureWorker(pdfjs);
	const document = await parseDatasheet(() => pdfjs.getDocument({ ...PDF_LOAD_OPTIONS, range: transport, length: meta.size }), { requestedUrl: source, finalUrl: meta.finalUrl, contentHash: meta.contentHash, sourceCached: stored.cached }, cachedDocument, options, renderPage);
	const { fullText, ...rest } = document;
	if (fullText) {
		texts.delete(document.contentHash);
		texts.set(document.contentHash, fullText);
		while (texts.size > MAX_TEXTS)
			texts.delete(texts.keys().next().value!);
	}
	if (!options.pages)
		writeCache(readCache(), key, rest);
	log(`datasheet parsed ${new URL(source).hostname}: ${document.pagesAnalyzed}/${document.pageCount} pages indexed, ${document.pages.length} text pages, ${document.figures.length} figures`);
	return { ...rest, ...options.fullText && fullText && { fullText }, cached: false };
}

async function getStoredPdf(source: string, key: string, refresh: boolean): Promise<{ pdf: NonNullable<Awaited<ReturnType<typeof findCachedPdf>>>; cached: boolean }> {
	const existing = !refresh ? await findCachedPdf(key) : undefined;
	if (existing)
		return { pdf: existing, cached: true };
	const flightKey = `${key}:${refresh ? 'refresh' : 'normal'}`;
	let flight = sourceFlights.get(flightKey);
	if (!flight) {
		flight = (async () => {
			const { response, url: responseUrl } = await fetchPdf(source);
			if (!response.ok)
				throw new Error(`Datasheet request failed with HTTP ${response.status}`);
			return cachePdfResponse(response, key, safeHttpsUrl(responseUrl), MAX_PDF_BYTES);
		})();
		sourceFlights.set(flightKey, flight);
		void flight.finally(() => sourceFlights.delete(flightKey)).catch(() => {});
	}
	return { pdf: (await flight)!, cached: false };
}

async function renderPage(pdf: PdfDocument, pageNumber: number): Promise<DatasheetDocument['figures'][number] | undefined> {
	const page = await pdf.getPage(pageNumber);
	const base = page.getViewport({ scale: 1 });
	const scale = Math.min(1, 1200 / base.width, 1200 / base.height);
	const viewport = page.getViewport({ scale });
	const canvas = document.createElement('canvas');
	canvas.width = Math.ceil(viewport.width);
	canvas.height = Math.ceil(viewport.height);
	const context = canvas.getContext('2d');
	if (!context)
		return undefined;
	await page.render({ canvas, canvasContext: context, viewport, background: 'white' }).promise;
	const encoded = canvas.toDataURL('image/png').split(',')[1];
	canvas.width = 0;
	canvas.height = 0;
	page.cleanup();
	if (!encoded)
		return undefined;
	return { page: pageNumber, data: encoded, width: Math.ceil(viewport.width), height: Math.ceil(viewport.height) };
}

export async function fetchPdf(url: string): Promise<{ response: Response; url: string }> {
	const attempts: PdfAttempt[] = [
		async (target) => {
			const response = await fetch(target, {
				method: 'GET',
				credentials: 'omit',
				redirect: 'follow',
				signal: AbortSignal.timeout(30_000),
			});
			return { response, url: response.url || target };
		},
		async (target) => {
			if (typeof eda === 'undefined')
				throw new Error('EDA relay unavailable');
			const response = await fetch(RELAY, {
				method: 'GET',
				headers: { 'x-magpie-target': target },
				signal: AbortSignal.timeout(30_000),
			});
			return { response, url: target };
		},
		async (target) => {
			if (typeof eda === 'undefined')
				throw new Error('EDA client URL unavailable');
			const response = await eda.sys_ClientUrl.request(target, 'GET');
			return { response, url: response.url || target };
		},
	];
	return fetchPdfWith(url, attempts);
}

let workerLoading: Promise<Worker> | undefined;

async function ensureWorker(pdfjs: PdfJsApi): Promise<void> {
	if (pdfWorker)
		return;
	if (typeof Worker === 'undefined')
		throw new Error('PDF worker is unavailable in this host');
	workerLoading ??= (async () => {
		if (typeof DecompressionStream === 'undefined')
			throw new Error('PDF worker decompression is unavailable in this host');
		const binary = atob(__PDFJS_WORKER_GZIP__);
		const compressed = Uint8Array.from(binary, char => char.charCodeAt(0));
		const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
		const source = await new Response(stream).text();
		const blob = new Blob([source], { type: 'text/javascript' });
		return new Worker(URL.createObjectURL(blob), { type: 'module', name: 'magpie-datasheet-pdf' });
	})();
	try {
		pdfWorker = await workerLoading;
		pdfjs.GlobalWorkerOptions.workerPort = pdfWorker;
	}
	catch (error) {
		workerLoading = undefined;
		throw error;
	}
}

function readCache(): Record<string, DatasheetCacheEntry> {
	try {
		const value = JSON.parse(localStorage.getItem(CACHE_KEY) ?? '{}') as unknown;
		if (value && typeof value === 'object' && !Array.isArray(value))
			return value as Record<string, DatasheetCacheEntry>;
	}
	catch {}
	return {};
}

function writeCache(cache: Record<string, DatasheetCacheEntry>, key: string, document: Omit<DatasheetDocument, 'cached'>): void {
	try {
		localStorage.setItem(CACHE_KEY, JSON.stringify(compactDatasheetCache(cache, key, document)));
	}
	catch {}
}
