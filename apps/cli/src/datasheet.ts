import type { DatasheetDocument, DatasheetExtractOptions, DatasheetPage } from '@jlc-magpie/agent';
import type { FileHandle } from 'node:fs/promises';
import type { DatasheetCacheEntry, PdfDocument, RenderPage } from '../../extension/src/eda/datasheet-core';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { GUIDANCE_CACHE_DAYS } from '@jlc-magpie/agent';
import { cachedDatasheet, compactDatasheetCache, fetchPdfWith, MAX_PDF_BYTES, pagesFromText, parseDatasheet, PDF_CACHE_MAX_BYTES, PDF_CACHE_MAX_DOCUMENTS, PDF_LOAD_OPTIONS, safeHttpsUrl, sha256Hex, streamPdfChunks } from '../../extension/src/eda/datasheet-core';
import { GuidanceStore } from './guidance-store';
import { routedFetch } from './proxy';

export type DatasheetFetch = (url: string, init: { signal?: AbortSignal; redirect?: 'follow' }) => Promise<Response>;
export type DatasheetReader = (url: string, refresh?: boolean, options?: DatasheetExtractOptions) => Promise<DatasheetDocument>;

export interface DatasheetReaderOptions {
	fetch: DatasheetFetch;
	dir?: string;
	connectTimeout?: number;
	idleTimeout?: number;
	/** 保留天数，和指南缓存一样 */
	cacheDays?: () => number;
	render?: RenderPage | null;
	log?: (line: string) => void;
}

interface PdfMeta {
	urlKey: string;
	savedAt: number;
	size: number;
	contentHash: string;
	finalUrl: string;
}

const DAY = 24 * 60 * 60 * 1000;
const TEXT_VERSION = 1;

export function datasheetDir(): string {
	return join(homedir(), '.magpie', 'datasheets');
}

/** 资料下载一律直连，不走代理 */
export function directFetch(fetchFor: typeof routedFetch = routedFetch): DatasheetFetch {
	return async (url, init) => await fetchFor({ kind: 'direct', reason: 'none' })(url, init) as unknown as Response;
}

export function datasheetOptions(): { datasheets: DatasheetReader; guidance: GuidanceStore } {
	const guidance = new GuidanceStore();
	return { guidance, datasheets: createDatasheetReader({ fetch: directFetch(), cacheDays: () => guidance.cacheDays }) };
}

const NULL_BODY = new Set([101, 103, 204, 205, 304]);

export async function watchedFetch(fetch: DatasheetFetch, url: string, connect: number, idle: number): Promise<{ response: Response; url: string }> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const arm = (ms: number, why: string) => {
		clearTimeout(timer);
		timer = setTimeout(() => controller.abort(new Error(why)), ms);
		timer.unref?.();
	};
	arm(connect, `No response from ${new URL(url).host} within ${connect / 1000}s`);
	let response: Response;
	try {
		response = await fetch(url, { redirect: 'follow', signal: controller.signal });
	}
	catch (error) {
		clearTimeout(timer);
		throw controller.signal.aborted && controller.signal.reason instanceof Error ? controller.signal.reason : error;
	}
	const finalUrl = response.url || url;
	if (!response.body || NULL_BODY.has(response.status)) {
		clearTimeout(timer);
		return { response, url: finalUrl };
	}
	const stalled = `Download from ${new URL(finalUrl).host} stalled: no data for ${idle / 1000}s`;
	arm(idle, stalled);
	const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, out) {
			arm(idle, stalled);
			out.enqueue(chunk);
		},
		flush() {
			clearTimeout(timer);
		},
	}));
	return { response: new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers }), url: finalUrl };
}

export function createDatasheetReader(options: DatasheetReaderOptions): DatasheetReader {
	const dir = options.dir ?? datasheetDir();
	const ttl = () => (options.cacheDays?.() ?? GUIDANCE_CACHE_DAYS) * DAY;
	const render = options.render === undefined ? canvasRenderer(options.log) : options.render ?? undefined;
	const flights = new Map<string, Promise<PdfMeta>>();
	const documentsFile = join(dir, 'documents.json');

	const readDocuments = (): Record<string, DatasheetCacheEntry> => {
		try {
			const value = JSON.parse(readFileSync(documentsFile, 'utf8')) as unknown;
			if (value && typeof value === 'object' && !Array.isArray(value))
				return value as Record<string, DatasheetCacheEntry>;
		}
		catch {}
		return {};
	};

	const metaFile = (urlKey: string) => join(dir, `${urlKey}.json`);
	const pdfFile = (urlKey: string) => join(dir, `${urlKey}.pdf`);
	const textFile = (urlKey: string) => join(dir, `${urlKey}.text.json`);

	const readText = (urlKey: string, contentHash: string): DatasheetPage[] | undefined => {
		try {
			const value = JSON.parse(readFileSync(textFile(urlKey), 'utf8')) as { version: number; contentHash: string; pages: DatasheetPage[] };
			return value.version === TEXT_VERSION && value.contentHash === contentHash && Array.isArray(value.pages) ? value.pages : undefined;
		}
		catch {
			return undefined;
		}
	};

	const readMeta = (urlKey: string): PdfMeta | undefined => {
		try {
			const meta = JSON.parse(readFileSync(metaFile(urlKey), 'utf8')) as PdfMeta;
			return meta.urlKey === urlKey && statSync(pdfFile(urlKey)).size === meta.size ? meta : undefined;
		}
		catch {
			return undefined;
		}
	};

	const dropPdf = (urlKey: string) => {
		rmSync(metaFile(urlKey), { force: true });
		rmSync(pdfFile(urlKey), { force: true });
		rmSync(textFile(urlKey), { force: true });
	};

	const evict = (keep: string) => {
		const metas = readdirSync(dir)
			.filter(name => /^[\da-f]{64}\.json$/.test(name))
			.flatMap((name) => {
				const meta = readMeta(name.slice(0, 64));
				if (!meta)
					dropPdf(name.slice(0, 64));
				return meta ? [meta] : [];
			})
			.sort((a, b) => b.savedAt - a.savedAt);
		let bytes = 0;
		let count = 0;
		for (const meta of metas) {
			if (meta.urlKey === keep || (Date.now() - meta.savedAt <= ttl() && count < PDF_CACHE_MAX_DOCUMENTS && bytes + meta.size <= PDF_CACHE_MAX_BYTES)) {
				bytes += meta.size;
				count++;
			}
			else {
				dropPdf(meta.urlKey);
			}
		}
	};

	const download = async (source: string, urlKey: string): Promise<PdfMeta> => {
		const { response, url: responseUrl } = await fetchPdfWith(source, [
			async target => ({ ...await watchedFetch(options.fetch, target, options.connectTimeout ?? 30_000, options.idleTimeout ?? 30_000) }),
		]);
		if (!response.ok)
			throw new Error(`Datasheet request failed with HTTP ${response.status}`);
		const contentLength = Number(response.headers.get('content-length'));
		if (Number.isFinite(contentLength) && contentLength > MAX_PDF_BYTES)
			throw new Error(`Datasheet exceeds the ${MAX_PDF_BYTES / 1024 / 1024}MB emergency disk limit`);
		mkdirSync(dir, { recursive: true });
		const temp = join(dir, `${urlKey}.${process.pid}.${randomUUID()}.tmp`);
		const handle = await open(temp, 'w');
		let result: Awaited<ReturnType<typeof streamPdfChunks>>;
		try {
			result = await streamPdfChunks(response, async (_, bytes) => {
				await handle.write(bytes);
			}, MAX_PDF_BYTES);
			await handle.close();
			renameSync(temp, pdfFile(urlKey));
		}
		catch (error) {
			await handle.close().catch(() => {});
			rmSync(temp, { force: true });
			throw error;
		}
		const meta: PdfMeta = { urlKey, savedAt: Date.now(), size: result.size, contentHash: result.contentHash, finalUrl: safeHttpsUrl(responseUrl) };
		writeAtomic(metaFile(urlKey), JSON.stringify(meta));
		try {
			evict(urlKey);
		}
		catch (error) {
			options.log?.(`PDF cache cleanup skipped: ${String(error)}`);
		}
		return meta;
	};

	const storedPdf = async (source: string, urlKey: string, refresh: boolean): Promise<{ meta: PdfMeta; cached: boolean }> => {
		const existing = refresh ? undefined : readMeta(urlKey);
		if (existing && Date.now() - existing.savedAt <= ttl())
			return { meta: existing, cached: true };
		let flight = flights.get(urlKey);
		if (!flight) {
			flight = download(source, urlKey);
			flights.set(urlKey, flight);
			void flight.finally(() => flights.delete(urlKey)).catch(() => {});
		}
		return { meta: await flight, cached: false };
	};

	return async (url, refresh = false, extract = {}) => {
		const source = safeHttpsUrl(url);
		const urlKey = await sha256Hex(new TextEncoder().encode(source));
		const documents = readDocuments();
		const { hit, document: cachedDocument } = cachedDatasheet(documents[urlKey], refresh, ttl(), extract);
		const texts = cachedDocument && (extract.fullText || extract.pages) ? readText(urlKey, cachedDocument.contentHash) : undefined;
		if (hit && !extract.fullText)
			return hit;
		if (hit && texts)
			return { ...hit, fullText: texts };
		if (cachedDocument && texts && extract.pages && !extract.figurePages?.length)
			return pagesFromText(cachedDocument, texts, extract.pages);

		const stored = await storedPdf(source, urlKey, refresh);
		const pdfjs = await loadPdfjs();
		const handle = await open(pdfFile(urlKey), 'r');
		try {
			const transport = fileTransport(pdfjs, handle, stored.meta.size);
			const document = await parseDatasheet(() => pdfjs.getDocument({ ...PDF_LOAD_OPTIONS, ...pdfjsAssets(), range: transport, length: stored.meta.size }), { requestedUrl: source, finalUrl: stored.meta.finalUrl, contentHash: stored.meta.contentHash, sourceCached: stored.cached }, cachedDocument, { ...extract, fullText: extract.fullText || !cachedDocument?.pageIndex }, render);
			const { fullText, ...rest } = document;
			mkdirSync(dir, { recursive: true });
			if (fullText)
				writeAtomic(textFile(urlKey), JSON.stringify({ version: TEXT_VERSION, contentHash: document.contentHash, pages: fullText }));
			if (!extract.pages)
				writeAtomic(documentsFile, JSON.stringify(compactDatasheetCache(readDocuments(), urlKey, rest)));
			options.log?.(`datasheet parsed ${new URL(source).hostname}: ${document.pagesAnalyzed}/${document.pageCount} pages indexed, ${document.pages.length} text pages, ${document.figures.length} figures`);
			return { ...rest, ...extract.fullText && fullText && { fullText }, cached: false };
		}
		finally {
			await handle.close().catch(() => {});
		}
	};
}

type PdfJs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');

let pdfjsLoading: Promise<PdfJs> | undefined;

function loadPdfjs(): Promise<PdfJs> {
	pdfjsLoading ??= import('pdfjs-dist/legacy/build/pdf.mjs').then((pdfjs) => {
		try {
			pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(createRequire(import.meta.url).resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')).href;
		}
		catch {}
		return pdfjs;
	});
	return pdfjsLoading;
}

function pdfjsAssets(): { cMapUrl?: string; cMapPacked?: boolean; standardFontDataUrl?: string } {
	try {
		const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
		return { cMapUrl: `${join(root, 'cmaps')}/`, cMapPacked: true, standardFontDataUrl: `${join(root, 'standard_fonts')}/` };
	}
	catch {
		return {};
	}
}

function fileTransport(pdfjs: PdfJs, handle: FileHandle, size: number): InstanceType<PdfJs['PDFDataRangeTransport']> {
	class FileRangeTransport extends pdfjs.PDFDataRangeTransport {
		private aborted = false;

		constructor() {
			super(size, null, true);
		}

		override requestDataRange(begin: number, end: number): void {
			const bytes = new Uint8Array(end - begin);
			void handle.read(bytes, 0, bytes.length, begin)
				.then(({ bytesRead }) => {
					if (!this.aborted)
						this.onDataRange(begin, bytes.subarray(0, bytesRead));
				})
				.catch(() => {
					if (!this.aborted)
						this.onDataRange(begin, new Uint8Array());
				});
		}

		override abort(): void {
			this.aborted = true;
		}
	}
	return new FileRangeTransport();
}

interface NodeCanvas {
	getContext: (kind: '2d') => unknown;
	toBuffer: (mime: 'image/png') => Uint8Array;
}

export function canvasRenderer(log?: (line: string) => void): RenderPage | undefined {
	let createCanvas: (width: number, height: number) => NodeCanvas;
	try {
		({ createCanvas } = createRequire(import.meta.url)('@napi-rs/canvas') as { createCanvas: typeof createCanvas });
	}
	catch {
		log?.('@napi-rs/canvas is not installed; datasheet reference figures are unavailable, text only');
		return undefined;
	}
	return async (pdf: PdfDocument, pageNumber: number) => {
		const page = await pdf.getPage(pageNumber);
		try {
			const base = page.getViewport({ scale: 1 });
			const scale = Math.min(1, 1200 / base.width, 1200 / base.height);
			const viewport = page.getViewport({ scale });
			const width = Math.ceil(viewport.width);
			const height = Math.ceil(viewport.height);
			const canvas = createCanvas(width, height);
			await page.render({ canvas: canvas as never, canvasContext: canvas.getContext('2d') as never, viewport, background: 'white' }).promise;
			const data = Buffer.from(canvas.toBuffer('image/png')).toString('base64');
			return data ? { page: pageNumber, data, width, height } : undefined;
		}
		catch (error) {
			log?.(`datasheet page ${pageNumber} render failed: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}
		finally {
			page.cleanup();
		}
	};
}

function writeAtomic(file: string, text: string): void {
	const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
	writeFileSync(temp, text);
	try {
		renameSync(temp, file);
	}
	catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}
