import type { DatasheetDocument, GuidanceClaim, GuidanceSummary, GuidanceTopic } from './documents';
import type { Tool, ToolContext } from './tools';
import type { TypicalBlockRequest } from './typical-block';
import { applicabilityOf, searchDatasheet } from './datasheet-search';
import { WithImages } from './llm';
import { stockGate } from './stock';
import { planTypicalBlock } from './typical-block';

const str = (description: string) => ({ type: 'string', description });

export const documentTools: Tool[] = [
	{
		name: 'get_component_guidance',
		description: 'Search a part\'s datasheet on this machine and get the matching passages back word for word with page numbers, usually within a second once the PDF is downloaded. You do the reading: judge the evidence, and steer the search yourself with find (exact words as the manual writes them, in its own language, pin names, table titles) and pages (read whole pages, e.g. the page after a table that continues). notFound lists words of your question that appear nowhere in the document: try the manual\'s wording instead of repeating the question. Use engineering judgment before reading: name the concrete PCB/design decision first and call only if vendor evidence could change it; topology, library data and earlier results often settle it already. At PCB kickoff, check critical parts before placement: exact-package layout, land pattern, thermal, power, RF/antenna or keep-out, connector and high-current requirements, not every MCU. When several independent parts genuinely need reading, issue the calls together. A shared-family document may cover a suffix variant without proving every parameter identical. deep: true has a separate model read the pages and drawings and summarize; it takes 10-30 s, so use it only when the passages do not settle the question, for example the answer is only in a drawing.',
		input: {
			type: 'object',
			properties: {
				ref: str('Designator already in the schematic'),
				lcsc: str('Exact LCSC part number for a candidate not yet placed'),
				question: str('The unresolved design decision, in one or two sentences; several points may be asked at once'),
				find: { type: 'array', items: { type: 'string' }, description: 'Words to look for exactly as the manual writes them, e.g. ["PROG","充电电流"]' },
				pages: { type: 'array', items: { type: 'integer' }, description: 'Read these whole pages instead of searching (at most 4)' },
				deep: { type: 'boolean', description: 'Let the reader model study pages and drawings and summarize (slow)' },
				refresh: { type: 'boolean', description: 'Download the PDF again. Only when the vendor published a new revision: it does not give a better answer to the same question, and a failed call can be repeated without it' },
				topic: { type: 'string', enum: ['typical-application'], description: 'typical-application: return the datasheet\'s recommended application circuit as structured, cited parts (role, value, ratings, chip pins, nets), value formulas and layout notes. plan_typical_block turns it into a draw_block draft.' },
			},
		},
		run: componentGuidance,
	},
	{
		name: 'plan_typical_block',
		group: 'datasheet',
		description: 'Start a chip\'s block from its datasheet: reads the recommended typical application circuit (cached, same as get_component_guidance topic typical-application), recomputes the feedback divider for vout when the datasheet gives the formula, picks library parts (active lifecycle, basic library first, matching value, package, voltage rating and tolerance), maps every pin from the symbols, and returns a draw_block draft plus a table of each part (role, value, why, datasheet page, LCSC). Nothing is drawn: review the table, warnings and unresolved pins, adjust, number the title, then call draw_block with draft.',
		input: {
			type: 'object',
			properties: {
				ref: str('Designator of the chip already in the schematic'),
				lcsc: str('LCSC number of the chip to design in'),
				vin: { type: 'number', description: 'Input voltage in V (names the input rail and sizes capacitor voltage ratings)' },
				vout: { type: 'number', description: 'Wanted output voltage in V (recomputes the feedback divider, names the output rail)' },
				iout: { type: 'number', description: 'Load current in A' },
				nets: { type: 'object', description: 'Rename datasheet nodes, e.g. {"VIN":"12V","VOUT":"5V","EN":"PWR_EN"}' },
				prefix: str('Net-name prefix for the chip\'s own nodes (SW, BST, FB); defaults to the part number'),
				requirements: str('Other requirements for the circuit, passed to the datasheet reader'),
				refresh: { type: 'boolean', description: 'Re-read the datasheet instead of using cached guidance' },
			},
		},
		async run(ctx, input) {
			if (ctx.workspace.host.supports?.('partPins') === false || !ctx.workspace.host.partPins)
				throw new Error('This host cannot read symbol pins (get_part_pins)');
			const raw = await componentGuidance(ctx, { ref: input.ref, lcsc: input.lcsc, refresh: input.refresh, question: input.requirements, topic: 'typical-application' });
			const guidance = (raw instanceof WithImages ? raw.result : raw) as GuidanceSummary & { lcsc?: string; status: string };
			const lcsc = guidance.lcsc;
			if (!guidance.application?.parts.length || !lcsc) {
				return {
					status: 'no-application',
					reason: !lcsc ? 'The chip has no LCSC number.' : 'No cited typical application circuit was extracted from the datasheet.',
					guidance,
					next: 'Use get_component_guidance with a specific question, or design the block from read_guide and the datasheet by hand.',
				};
			}
			const nets = input.nets && typeof input.nets === 'object'
				? Object.fromEntries(Object.entries(input.nets as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
				: undefined;
			const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : undefined;
			const request: TypicalBlockRequest = {
				...num(input.vin) !== undefined && { vin: num(input.vin) },
				...num(input.vout) !== undefined && { vout: num(input.vout) },
				...num(input.iout) !== undefined && { iout: num(input.iout) },
				...nets && { nets },
				...typeof input.prefix === 'string' && input.prefix.trim() ? { prefix: input.prefix.trim() } : typeof input.ref === 'string' && input.ref.trim() ? { prefix: input.ref.trim() } : {},
			};
			const plan = await planTypicalBlock({
				host: ctx.workspace.host,
				locale: ctx.locale,
				chip: { lcsc, partNumber: guidance.partNumber },
				guidance: { applicability: guidance.applicability, documentUrl: guidance.documentUrl, application: guidance.application, claims: guidance.claims },
				request,
			});
			return {
				...plan,
				next: 'Proposal only. Check applicability, warnings and unresolved pins, change values or parts if needed, number the title, then call draw_block with draft.',
			};
		},
	},
];

export async function componentGuidance({ workspace, locale, analyzeDatasheet, onProgress, onSubagentMessage, onSubagentDelta }: ToolContext, input: Record<string, unknown>): Promise<unknown> {
	const zh = locale === 'zh';
	const report = (message: string) => onProgress?.(message);
	const ref = typeof input.ref === 'string' ? input.ref.trim() : '';
	const lcsc = typeof input.lcsc === 'string' ? input.lcsc.trim().toUpperCase() : '';
	const topic: GuidanceTopic | undefined = input.topic === 'typical-application' ? 'typical-application' : undefined;
	const asked = typeof input.question === 'string' ? input.question.trim().replace(/\s+/g, ' ').slice(0, 600) : '';
	const question = topic === 'typical-application' ? `Typical application circuit: recommended external components, values, connections, value formulas and layout notes${asked ? `; ${asked}` : ''}`.slice(0, 600) : asked;
	if (!!ref === !!lcsc)
		throw new Error('Provide exactly one of ref or lcsc');

	report(ref
		? (zh ? '正在读取工程并定位目标器件…' : 'Reading the design and locating the target part…')
		: (zh ? '正在按立创编号查询器件…' : 'Looking up the exact LCSC part…'));
	const component = ref ? (await workspace.current()).snapshot.components.find(part => part.ref === ref) : undefined;
	if (ref && !component)
		throw new Error(`No component ${ref}`);
	const part = component?.lcsc
		? (await workspace.host.searchParts({ lcsc: component.lcsc, limit: 1 }))[0]
		: lcsc ? (await workspace.host.searchParts({ lcsc, limit: 1 }))[0] : undefined;
	if (lcsc && !component) {
		const { blocked } = await stockGate({ workspace, locale } as ToolContext, [lcsc], 'read');
		if (blocked)
			return { lcsc, ...blocked };
	}
	const partNumber = component?.mpn || part?.mpn || lcsc || component?.lcsc || ref;
	const datasheet = component?.datasheet ?? part?.datasheet;
	report(zh ? '已定位器件，检查精确料号和资料链接。' : 'Part located; checking exact MPN and datasheet link.');
	if (!datasheet) {
		return {
			ref: ref || undefined,
			lcsc: (component?.lcsc ?? lcsc) || undefined,
			partNumber,
			...question && { question },
			status: 'no-datasheet',
			applicability: { status: 'unclear', explanation: 'No exact-part datasheet URL was available to check applicability.' },
			unknowns: ['The part library did not provide a datasheet URL for this exact component. No document applicability check was possible; verify which variant-specific properties the available family documentation covers before relying on them.'],
		};
	}
	if (!workspace.host.extractDatasheet || workspace.host.supports?.('extractDatasheet') === false) {
		return {
			ref: ref || undefined,
			partNumber,
			documentUrl: datasheet,
			...question && { question },
			status: 'download-unavailable',
			unknowns: ['This host cannot download and parse datasheets.'],
		};
	}

	report(zh ? '正在读取本机 PDF 缓存或下载并解析数据手册…' : 'Reading the local PDF cache or downloading and parsing the datasheet…');
	let document: DatasheetDocument;
	try {
		document = await workspace.host.extractDatasheet(
			datasheet,
			input.refresh === true,
			{ indexOnly: true, fullText: true },
		);
	}
	catch (error) {
		if (error instanceof Error && ['Datasheet URL is invalid', 'Only public HTTPS datasheet URLs are allowed'].includes(error.message)) {
			return {
				ref: ref || undefined,
				lcsc: (component?.lcsc ?? lcsc) || undefined,
				partNumber,
				manufacturer: part?.manufacturer ?? component?.manufacturer,
				...question && { question },
				status: 'unsupported-datasheet-url',
				reason: error.message,
				next: zh
					? '按制造商和精确料号查找官方数据手册，核对型号与页码后再引用。'
					: 'Find the official datasheet by manufacturer and exact MPN, then verify the variant and page before citing it.',
			};
		}
		const detail = error instanceof Error ? error.message : String(error);
		report(zh ? `PDF 下载、缓存或文本索引失败：${detail}` : `PDF fetch, cache or text indexing failed: ${detail}`);
		throw new Error(`${zh ? 'PDF 下载/缓存/索引阶段失败' : 'PDF fetch/cache/index stage failed'}: ${detail}`);
	}
	report(zh
		? `PDF 文本索引完成：${document.pagesAnalyzed ?? document.pageCount}/${document.pageCount} 页；正在定位关键章节。`
		: `PDF text index ready: ${document.pagesAnalyzed ?? document.pageCount}/${document.pageCount} pages; locating relevant sections.`);
	const texts = document.fullText ?? [];
	if (!topic && input.deep !== true && texts.length) {
		const found = localEvidence(document, partNumber, question, input);
		remember(workspace, partNumber, question, document, found);
		report(zh ? `在 ${document.pageCount} 页里找到 ${found.passages.length} 段原文。` : `Found ${found.passages.length} passages in ${document.pageCount} pages.`);
		return {
			ref: ref || undefined,
			lcsc: (component?.lcsc ?? lcsc) || undefined,
			partNumber,
			manufacturer: part?.manufacturer ?? component?.manufacturer,
			datasheetUrl: document.finalUrl,
			...document.title && { title: document.title },
			...document.version && { version: document.version },
			pageCount: document.pageCount,
			...question && { question },
			...found,
		};
	}
	const questionKey = question ? `|q:${encodeURIComponent(question.toLowerCase())}` : '';
	const key = `guidance-v2|${partNumber}|${document.finalUrl}|${document.contentHash}${questionKey}${topic ? `|t:${topic}` : ''}`;
	let summary = workspace.documentGuidance.get(key);
	let memoryCached = false;
	if (!summary && input.refresh !== true && workspace.host.readGuidanceMemory) {
		try {
			summary = await workspace.host.readGuidanceMemory(key);
			memoryCached = !!summary;
		}
		catch {}
	}
	if (!summary || input.refresh === true) {
		if (analyzeDatasheet) {
			summary = await analyzeDatasheet(
				{ partNumber, ...question && { question }, ...topic && { topic }, document },
				report,
				onSubagentMessage,
				async (textPages, figurePages) => {
					const pages = [...new Set([...textPages, ...figurePages])];
					try {
						document = await workspace.host.extractDatasheet!(datasheet, false, { pages, figurePages });
					}
					catch (error) {
						const detail = error instanceof Error ? error.message : String(error);
						report(zh ? `读取选中资料页失败：${detail}` : `Extracting selected evidence pages failed: ${detail}`);
						throw new Error(`${zh ? `选中页 ${pages.join(', ')} 提取失败` : `Failed to extract selected pages ${pages.join(', ')}`}: ${detail}`);
					}
					return document;
				},
				onSubagentDelta,
			);
		}
		else {
			summary = {
				partNumber,
				documentUrl: document.finalUrl,
				...question && { question },
				...document.title && { title: document.title },
				...document.version && { version: document.version },
				pageCount: document.pageCount,
				...document.pagesAnalyzed !== undefined && { pagesAnalyzed: document.pagesAnalyzed },
				textPagesProvided: document.pages.length,
				referencePagesProvided: document.figures.length,
				contentHash: document.contentHash,
				textTruncated: document.textTruncated,
				...topic && { topic },
				status: 'analyst-unavailable',
				applicability: { status: 'unclear', explanation: 'The document analyst was unavailable; part-variant applicability was not assessed.' },
				claims: [],
				unknowns: [
					'The isolated document-analysis model is unavailable. A small set of relevant, page-indexed excerpts is returned below for manual review.',
					...document.textTruncated ? ['Some source text was clipped or excluded by the adaptive analysis budget.'] : [],
					...document.pagesAnalyzed !== undefined && document.pagesAnalyzed < document.pageCount
						? [`Only pages 1-${document.pagesAnalyzed} of ${document.pageCount} were parsed due to the emergency page-safety limit.`]
						: [],
				],
			};
		}
		if (question && summary.question !== question)
			summary = { ...summary, question };
		workspace.documentGuidance.set(key, summary);
		if (summary.status !== 'analyst-unavailable' && workspace.host.writeGuidanceMemory) {
			try {
				await workspace.host.writeGuidanceMemory(key, summary);
			}
			catch {}
		}
		while (workspace.documentGuidance.size > 32)
			workspace.documentGuidance.delete(workspace.documentGuidance.keys().next().value!);
	}
	else if (!document.pages.length && summary.claims.length) {
		const textPages = [...new Set(summary.claims.map(claim => claim.page))];
		const figurePages = [...new Set(summary.claims.filter(claim => claim.basis === 'figure').map(claim => claim.page))];
		document = await workspace.host.extractDatasheet(datasheet, false, { pages: [...new Set([...textPages, ...figurePages])], figurePages });
	}
	report(zh ? `子代理已返回 ${summary.claims.length} 条有来源依据的结论。` : `Sub-agent returned ${summary.claims.length} source-backed claims.`);

	const result = {
		...summary,
		ref: ref || undefined,
		lcsc: (component?.lcsc ?? lcsc) || undefined,
		manufacturer: part?.manufacturer ?? component?.manufacturer,
		datasheetUrl: document.finalUrl,
		cache: memoryCached
			? 'validated local guidance memory hit'
			: document.cached
				? 'parsed evidence cache hit'
				: document.sourceCached ? 'local PDF cache hit; parsed locally' : 'downloaded to local cache; parsed locally',
		...summary.status === 'analyst-unavailable' && {
			extractedPages: document.pages.length,
			evidencePages: fallbackEvidence(document.pages),
			note: 'The isolated summarizer is unavailable; only a small, page-indexed excerpt set and selected reference figures are returned, never the full PDF.',
		},
	};
	const figurePages = summary.status === 'analyst-unavailable'
		? new Set(document.figures.map(figure => figure.page))
		: new Set([...summary.claims, ...summary.application?.parts ?? [], ...summary.application?.ties ?? []].filter(item => item.basis === 'figure').map(item => item.page));
	const images = document.figures
		.filter(figure => figurePages.has(figure.page))
		.map(figure => ({ mediaType: 'image/png' as const, data: figure.data }));
	return images.length
		? new WithImages(result, images)
		: result;
}

const WHOLE_PAGES = 4;

function localEvidence(document: DatasheetDocument, partNumber: string, question: string, input: Record<string, unknown>) {
	const texts = document.fullText!;
	const list = (value: unknown) => Array.isArray(value) ? value : [];
	const wanted = [...new Set(list(input.pages).map(Number).filter(Number.isInteger))].slice(0, WHOLE_PAGES);
	const find = list(input.find).filter((w): w is string => typeof w === 'string' && !!w.trim());
	const applicability = applicabilityOf(document, partNumber);
	const blank = Array.from({ length: document.pagesAnalyzed ?? document.pageCount }, (_, i) => i + 1).filter(n => !texts.some(p => p.page === n));
	const common = {
		status: 'evidence' as const,
		applicability,
		...blank.length && { pagesWithoutText: blank.slice(0, 30) },
	};
	if (wanted.length) {
		const passages = texts.filter(p => wanted.includes(p.page)).map(p => ({ page: p.page, text: p.text.slice(0, 6000) }));
		const missing = wanted.filter(n => !passages.some(p => p.page === n));
		return { ...common, passages, ...missing.length && { note: `Pages ${missing.join(', ')} have no text (drawings or scans); deep: true lets the reader model look at them.` } };
	}
	if (!question && !find.length) {
		const outline = texts.map(p => ({ page: p.page, starts: p.text.split('\n').filter(l => l.length > 3).slice(0, 4).join(' / ').slice(0, 160) }));
		return { ...common, passages: [], outline: outline.slice(0, 80), note: 'No question given: this is what each page starts with. Call again with question, find or pages.' };
	}
	const result = searchDatasheet(texts, question, { partNumber, find });
	const weak = !result.passages.length || result.coverage < 0.5;
	return {
		...common,
		passages: result.passages,
		...result.notFound.length && { notFound: result.notFound },
		...weak && { note: 'Weak match. Search again with find in the wording and language of the manual, or read pages directly; deep: true if the answer is in a drawing.' },
	};
}

function remember(workspace: ToolContext['workspace'], partNumber: string, question: string, document: DatasheetDocument, found: ReturnType<typeof localEvidence>): void {
	const topics: Array<[GuidanceClaim['topic'], RegExp]> = [
		['rf', /antenna|keep-?out|天线|净空/i],
		['thermal', /thermal|heat|散热|热焊盘|热阻/i],
		['land-pattern', /land pattern|footprint|焊盘|推荐封装/i],
		['layout', /layout|placement|布局|布板|走线|靠近/i],
	];
	const claims = found.passages.flatMap(({ page, text }): GuidanceClaim[] => {
		const topic = topics.find(([, pattern]) => pattern.test(text));
		if (!topic)
			return [];
		const lines = text.split('\n');
		const at = lines.findIndex(line => topic[1].test(line));
		return [{ topic: topic[0], requirement: lines.slice(at, at + 4).join(' ').slice(0, 200), page, basis: 'text', confidence: 'medium' }];
	});
	if (!claims.length)
		return;
	workspace.documentGuidance.set(`evidence|${partNumber}|${document.contentHash}|${question.toLowerCase()}`, {
		partNumber,
		...question && { question },
		applicability: found.applicability,
		documentUrl: document.finalUrl,
		...document.title && { title: document.title },
		...document.version && { version: document.version },
		pageCount: document.pageCount,
		contentHash: document.contentHash,
		textTruncated: false,
		status: 'extracted',
		claims,
		unknowns: [],
	});
	while (workspace.documentGuidance.size > 32)
		workspace.documentGuidance.delete(workspace.documentGuidance.keys().next().value!);
}

function fallbackEvidence(pages: Array<{ page: number; text: string }>) {
	const score = (text: string) => [
		[/recommended\s+(?:pcb\s+)?layout|layout\s+guidelines?|layout\s+recommendations?/i, 10],
		[/antenna|keep[- ]?out|radiation pattern|rf matching/i, 8],
		[/land pattern|package drawing|recommended footprint|solder pad/i, 7],
		[/thermal|heat dissipation|junction temperature|airflow/i, 6],
		[/application circuit|reference design|typical application/i, 5],
		[/power supply|supply voltage|absolute maximum|operating conditions/i, 4],
		[/pin configuration|pin description|pin assignment/i, 3],
	].reduce((sum, [pattern, weight]) => sum + ((pattern as RegExp).test(text) ? Number(weight) : 0), 0);
	return pages
		.map(page => ({ ...page, score: score(page.text) }))
		.sort((a, b) => b.score - a.score || a.page - b.page)
		.slice(0, 8)
		.sort((a, b) => a.page - b.page)
		.map(({ page, text }) => ({ page, text: text.slice(0, 1400) }));
}
