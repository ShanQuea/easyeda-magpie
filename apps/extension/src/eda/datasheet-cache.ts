import type { GuidanceRecord, GuidanceSummary } from '@jlc-magpie/agent';
import { freshGuidance, GUIDANCE_CACHE_DAY_OPTIONS, GUIDANCE_CACHE_DAYS, guidanceEvictions, guidanceMemoryMarkdown, guidanceRecord, validGuidanceRecord } from '@jlc-magpie/agent';
import { PDF_CACHE_MAX_BYTES, PDF_CACHE_MAX_DOCUMENTS, PDF_CHUNK_SIZE, streamPdfChunks } from './datasheet-core';
import { log } from './log';

export { PDF_CHUNK_SIZE } from './datasheet-core';

type PdfJsApi = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
type PdfDataRangeTransport = import('pdfjs-dist/legacy/build/pdf.mjs').PDFDataRangeTransport;

const DB_NAME = 'jlc-magpie-datasheets';
const DB_VERSION = 3;
const DEFAULT_CACHE_DAYS = GUIDANCE_CACHE_DAYS;
const CACHE_DAY_OPTIONS = GUIDANCE_CACHE_DAY_OPTIONS;
const SETTINGS_KEY = 'cacheDays';

export interface CachedPdf {
	urlKey: string;
	cacheId: string;
	savedAt: number;
	size: number;
	chunkCount: number;
	contentHash: string;
	finalUrl: string;
}

interface PdfChunk {
	id: string;
	cacheId: string;
	index: number;
	data: Blob;
}

interface PdfMeta extends CachedPdf {
}

type GuidanceMemory = GuidanceRecord;

interface CacheSetting {
	key: string;
	value: number;
}

export interface StoredPdf {
	meta: CachedPdf;
	transport: PdfDataRangeTransport;
	pdfjs: PdfJsApi;
}

type SaveChunk = (index: number, data: Blob) => Promise<void>;

let database: Promise<IDBDatabase> | undefined;

export async function readDatasheetCacheDays(): Promise<number> {
	try {
		const db = await openDatabase();
		const setting = await request<CacheSetting | undefined>(db.transaction('settings').objectStore('settings').get(SETTINGS_KEY));
		return CACHE_DAY_OPTIONS.includes(setting?.value ?? Number.NaN) ? setting!.value : DEFAULT_CACHE_DAYS;
	}
	catch {
		return DEFAULT_CACHE_DAYS;
	}
}

export async function writeDatasheetCacheDays(days: number): Promise<void> {
	if (!CACHE_DAY_OPTIONS.includes(days))
		throw new Error(`Cache retention must be one of ${CACHE_DAY_OPTIONS.join(', ')} days`);
	const db = await openDatabase();
	const tx = db.transaction('settings', 'readwrite');
	tx.objectStore('settings').put({ key: SETTINGS_KEY, value: days } satisfies CacheSetting);
	await transactionDone(tx);
}

export async function findCachedGuidance(key: string): Promise<GuidanceSummary | undefined> {
	return (await readGuidanceRecord(key))?.summary;
}

export async function cacheGuidance(key: string, summary: GuidanceSummary): Promise<void> {
	const record = guidanceRecord(key, summary);
	if (record)
		await putGuidanceRecord(record);
}

export async function readGuidanceRecord(key: string): Promise<GuidanceRecord | undefined> {
	const db = await openDatabase();
	const record = await request<GuidanceMemory | undefined>(db.transaction('guidance').objectStore('guidance').get(key));
	if (!record)
		return undefined;
	if (!freshGuidance(record, await cacheTtl())) {
		await deleteGuidanceMemory(db, key);
		return undefined;
	}
	return record;
}

export async function putGuidanceRecord(record: GuidanceRecord): Promise<boolean> {
	if (!validGuidanceRecord(record))
		return false;
	const db = await openDatabase();
	const existing = await request<GuidanceMemory | undefined>(db.transaction('guidance').objectStore('guidance').get(record.key));
	if (existing && existing.savedAt > record.savedAt)
		return false;
	const tx = db.transaction('guidance', 'readwrite');
	tx.objectStore('guidance').put(record satisfies GuidanceMemory);
	await transactionDone(tx);
	await evictGuidance(db, record.key);
	return true;
}

export async function listGuidanceRecords(since = 0): Promise<GuidanceRecord[]> {
	const db = await openDatabase();
	const records = await request<GuidanceMemory[]>(db.transaction('guidance').objectStore('guidance').getAll());
	const ttl = await cacheTtl();
	return records.filter(record => record.savedAt > since && freshGuidance(record, ttl));
}

export async function checkDatasheetStorage(): Promise<void> {
	await openDatabase();
}

export async function readGuidanceMemoryMarkdown(): Promise<string> {
	const db = await openDatabase();
	const records = await request<GuidanceMemory[]>(db.transaction('guidance').objectStore('guidance').getAll());
	return guidanceMemoryMarkdown(records, await cacheTtl());
}

export async function findCachedPdf(urlKey: string): Promise<CachedPdf | undefined> {
	const db = await openDatabase();
	const meta = await request<PdfMeta | undefined>(db.transaction('meta').objectStore('meta').get(urlKey));
	if (!meta)
		return undefined;
	if (Date.now() - meta.savedAt > await cacheTtl()) {
		await deleteCachedPdf(meta);
		return undefined;
	}
	return meta;
}

export async function cachePdfResponse(response: Response, urlKey: string, finalUrl: string, maxBytes: number): Promise<CachedPdf> {
	const db = await openDatabase();
	const cacheId = `${urlKey}.${Date.now()}.${crypto.randomUUID()}`;
	const stageMeta: CachedPdf = {
		urlKey,
		cacheId,
		savedAt: Date.now(),
		size: 0,
		chunkCount: 0,
		contentHash: '',
		finalUrl,
	};
	let committed = false;
	const contentLength = Number(response.headers.get('content-length'));
	if (Number.isFinite(contentLength) && contentLength > maxBytes)
		throw new Error(`Datasheet exceeds the ${maxBytes / 1024 / 1024}MB emergency disk limit`);
	if (!response.body)
		throw new Error('The download host did not provide a readable stream; refusing to buffer the full PDF in memory');

	const saveChunk: SaveChunk = async (index, data) => {
		const tx = db.transaction('chunks', 'readwrite');
		tx.objectStore('chunks').put({ id: `${cacheId}:${index}`, cacheId, index, data } satisfies PdfChunk);
		await transactionDone(tx);
		stageMeta.chunkCount = index + 1;
	};
	let result: Awaited<ReturnType<typeof streamPdfToChunks>>;
	try {
		result = await streamPdfToChunks(response, saveChunk, maxBytes);
		const previous = await request<PdfMeta | undefined>(db.transaction('meta').objectStore('meta').get(urlKey));
		stageMeta.size = result.size;
		stageMeta.chunkCount = result.chunkCount;
		stageMeta.contentHash = result.contentHash;
		await putMeta(db, stageMeta);
		committed = true;
		if (previous)
			await deleteChunkRecords(db, previous.cacheId, previous.chunkCount);
		await evictOldPdfs(db, cacheId).catch(error => log(`PDF cache cleanup skipped: ${String(error)}`));
		return stageMeta;
	}
	catch (error) {
		if (!committed)
			await deleteChunkRecords(db, cacheId, stageMeta.chunkCount).catch(() => {});
		throw error;
	}
}

export async function openCachedPdf(meta: CachedPdf): Promise<StoredPdf> {
	const [db, pdfjs] = await Promise.all([
		openDatabase(),
		import('pdfjs-dist/legacy/build/pdf.mjs'),
	]);
	class LocalPdfRangeTransport extends pdfjs.PDFDataRangeTransport {
		private aborted = false;

		constructor() {
			super(meta.size, null, true);
		}

		override requestDataRange(begin: number, end: number): void {
			void readPdfRange(begin, end, PDF_CHUNK_SIZE, index => getPdfChunk(db, meta.cacheId, index))
				.then((bytes) => {
					if (!this.aborted)
						this.onDataRange(begin, bytes);
				})
				.catch((error) => {
					log(`local datasheet range failed: ${error instanceof Error ? error.message : String(error)}`);
					if (!this.aborted)
						this.onDataRange(begin, new Uint8Array());
				});
		}

		override abort(): void {
			this.aborted = true;
		}
	}
	return { meta, transport: new LocalPdfRangeTransport(), pdfjs };
}

export async function deleteCachedPdf(meta: CachedPdf): Promise<void> {
	const db = await openDatabase();
	await deleteChunkRecords(db, meta.cacheId, meta.chunkCount);
	const tx = db.transaction('meta', 'readwrite');
	tx.objectStore('meta').delete(meta.urlKey);
	await transactionDone(tx);
}

export async function streamPdfToChunks(
	response: Response,
	saveChunk: SaveChunk,
	maxBytes: number,
	chunkSize = PDF_CHUNK_SIZE,
): Promise<{ size: number; chunkCount: number; contentHash: string }> {
	return streamPdfChunks(response, (index, bytes) => saveChunk(index, new Blob([bytes])), maxBytes, chunkSize);
}

export async function readPdfRange(
	begin: number,
	end: number,
	chunkSize: number,
	getChunk: (index: number) => Promise<Blob | undefined>,
): Promise<Uint8Array> {
	const output = new Uint8Array(end - begin);
	let written = 0;
	for (let index = Math.floor(begin / chunkSize); index <= Math.floor((end - 1) / chunkSize); index++) {
		const blob = await getChunk(index);
		if (!blob)
			throw new Error(`Cached PDF chunk ${index} is missing`);
		const chunkStart = index * chunkSize;
		const from = Math.max(0, begin - chunkStart);
		const to = Math.min(blob.size, end - chunkStart);
		const bytes = new Uint8Array(await blob.slice(from, to).arrayBuffer());
		output.set(bytes, written);
		written += bytes.length;
	}
	if (written !== output.length)
		throw new Error('Cached PDF range is incomplete');
	return output;
}

async function openDatabase(): Promise<IDBDatabase> {
	if (typeof indexedDB === 'undefined')
		throw new Error('Persistent local PDF storage is unavailable in this EDA host');
	database ??= new Promise((resolve, reject) => {
		const opening = indexedDB.open(DB_NAME, DB_VERSION);
		opening.onupgradeneeded = () => {
			const db = opening.result;
			if (!db.objectStoreNames.contains('meta'))
				db.createObjectStore('meta', { keyPath: 'urlKey' });
			if (!db.objectStoreNames.contains('chunks'))
				db.createObjectStore('chunks', { keyPath: 'id' });
			if (!db.objectStoreNames.contains('guidance'))
				db.createObjectStore('guidance', { keyPath: 'key' });
			if (!db.objectStoreNames.contains('settings'))
				db.createObjectStore('settings', { keyPath: 'key' });
		};
		opening.onsuccess = () => resolve(opening.result);
		opening.onerror = () => reject(opening.error ?? new Error('Unable to open local PDF storage'));
	});
	return database;
}

async function cacheTtl(): Promise<number> {
	return (await readDatasheetCacheDays()) * 24 * 60 * 60 * 1000;
}

async function evictGuidance(db: IDBDatabase, keepKey: string): Promise<void> {
	const records = await request<GuidanceMemory[]>(db.transaction('guidance').objectStore('guidance').getAll());
	for (const key of guidanceEvictions(records, keepKey, await cacheTtl()))
		await deleteGuidanceMemory(db, key);
}

async function deleteGuidanceMemory(db: IDBDatabase, key: string): Promise<void> {
	const tx = db.transaction('guidance', 'readwrite');
	tx.objectStore('guidance').delete(key);
	await transactionDone(tx);
}

async function getPdfChunk(db: IDBDatabase, cacheId: string, index: number): Promise<Blob | undefined> {
	const record = await request<PdfChunk | undefined>(db.transaction('chunks').objectStore('chunks').get(`${cacheId}:${index}`));
	return record?.data;
}

async function putMeta(db: IDBDatabase, meta: CachedPdf): Promise<void> {
	const tx = db.transaction('meta', 'readwrite');
	tx.objectStore('meta').put(meta satisfies PdfMeta);
	await transactionDone(tx);
}

async function evictOldPdfs(db: IDBDatabase, keepCacheId: string): Promise<void> {
	const metas = await request<PdfMeta[]>(db.transaction('meta').objectStore('meta').getAll());
	const ttl = await cacheTtl();
	const ordered = metas.sort((a, b) => b.savedAt - a.savedAt);
	let bytes = 0;
	let count = 0;
	for (const meta of ordered) {
		if (meta.cacheId === keepCacheId) {
			bytes += meta.size;
			count++;
			continue;
		}
		if (Date.now() - meta.savedAt <= ttl && count < PDF_CACHE_MAX_DOCUMENTS && bytes + meta.size <= PDF_CACHE_MAX_BYTES) {
			bytes += meta.size;
			count++;
		}
		else {
			await deleteCachedPdf(meta);
		}
	}
}

async function deleteChunkRecords(db: IDBDatabase, cacheId: string, count: number): Promise<void> {
	if (!count)
		return;
	const tx = db.transaction('chunks', 'readwrite');
	const store = tx.objectStore('chunks');
	for (let index = 0; index < count; index++)
		store.delete(`${cacheId}:${index}`);
	await transactionDone(tx);
}

function request<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
	});
}

function transactionDone(tx: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
		tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
	});
}
