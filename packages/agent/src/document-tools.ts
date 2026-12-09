import type { DatasheetDocument, GuidanceSummary, GuidanceTopic } from './documents';
import type { Tool, ToolContext } from './tools';
import type { TypicalBlockRequest } from './typical-block';
import { WithImages } from './llm';
import { planTypicalBlock } from './typical-block';

const str = (description: string) => ({ type: 'string', description });

export const documentTools: Tool[] = [
	{
		name: 'get_component_guidance',
		description: 'Use engineering judgment before reading: identify a concrete unresolved PCB/design decision, check whether schematic topology, review findings, library data or cached guidance already answer it, and call only if exact vendor evidence could materially change the decision. At PCB kickoff, use targeted preflight for critical parts before placement: inspect exact-package, layout, thermal, RF, timing and assembly evidence only where relevant. Pass the specific design question so page location and extraction prioritize evidence for that decision. Do not read every IC or dismiss a passive whose missing critical rating matters. Never run a blanket datasheet/lifecycle audit or fetch PDFs merely to fill a parallel batch. The tool caches the PDF locally, uses an isolated read-only locator/analyst, and returns a compact page-cited summary including applicability to the exact model or a documented shared family. A suffix difference alone is not a mismatch; do not assume variant-specific ratings are shared without evidence. Raw PDF pages never enter the main conversation. Batch independent reads only when each separately passes the materiality test.',
		input: {
			type: 'object',
			properties: {
				ref: str('Designator already in the schematic'),
				lcsc: str('Exact LCSC part number for a candidate not yet placed'),
				question: str('Specific unresolved design decision the vendor evidence should answer; keeps page retrieval, summary and cache scoped to this question'),
				refresh: { type: 'boolean', description: 'Bypass the local parsed-document cache and download the current source again' },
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
			analyzeDatasheet ? { indexOnly: true } : undefined,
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
	const questionKey = question ? `|q:${encodeURIComponent(question.toLowerCase())}` : '';
	const key = `guidance-v1|${partNumber}|${document.finalUrl}|${document.contentHash}${questionKey}${topic ? `|t:${topic}` : ''}`;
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
