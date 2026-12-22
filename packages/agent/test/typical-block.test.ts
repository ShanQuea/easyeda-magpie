import type { DatasheetDocument, DesignHost, GuidanceSubagentRequest, GuidanceSummary, PartCandidate } from '../src';
import type { ToolContext } from '../src/tools';
import { describe, expect, it } from 'vitest';
import { guidanceRecord, tools, Workspace } from '../src';
import { analystSystem, mergeApplication, validateApplication, validateGuidanceSummary } from '../src/documents';
import { guidanceMarkdown } from '../src/guidance-cache';
import { mapTwoPins, railName } from '../src/typical-block';
import { MP2315_ANALYST, MP2315_PAGES, MP2315_PINS } from './fixtures/mp2315-application';

const CHIP = 'C45889';
const URL_PDF = 'https://example.com/mp2315.pdf';

function mp2315Document(figures = [16]): DatasheetDocument {
	return {
		requestedUrl: URL_PDF,
		finalUrl: URL_PDF,
		pageCount: 18,
		pagesAnalyzed: 18,
		contentHash: 'mp2315hash',
		cached: false,
		textTruncated: false,
		pageIndex: Object.entries(MP2315_PAGES).map(([page, text]) => ({ page: Number(page), score: 5, figureScore: 8, snippet: text.slice(0, 100) })),
		pages: Object.entries(MP2315_PAGES).map(([page, text]) => ({ page: Number(page), text })),
		figures: figures.map(page => ({ page, data: 'iVBORw0KGgo=', width: 600, height: 800 })),
	};
}

const request = (document = mp2315Document()): GuidanceSubagentRequest => ({ partNumber: 'MP2315GJ-Z', topic: 'typical-application', document });

function library(): PartCandidate[] {
	const r = (lcsc: string, value: string, extra: Partial<PartCandidate> = {}): PartCandidate => ({ lcsc, value, footprint: '0603', tolerance: '±1%', partClass: 'basic', lifecycle: 'active', stock: 1000, ...extra });
	const c = (lcsc: string, value: string, footprint: string, rating: string, extra: Partial<PartCandidate> = {}): PartCandidate => ({ lcsc, value, footprint, partClass: 'basic', lifecycle: 'active', stock: 1000, description: `${rating} ${value} X5R`, specs: { 'Voltage Rating': rating }, ...extra });
	return [
		r('C23046', '40.2kΩ'),
		r('C22775', '39.2kΩ', { mpn: '0603WAF3922T5E' }),
		r('C23234', '7.5kΩ'),
		r('C22797', '13kΩ'),
		r('C4182', '20kΩ'),
		r('C99999', '7.5kΩ', { tolerance: '±5%', partClass: 'basic' }),
		c('C1', '22µF', '0805', '10V'),
		c('C2', '22uF', '1206', '25V'),
		c('C3', '22µF', '1206', '25V', { lifecycle: 'obsolete', stock: 99999 }),
		c('C14663', '100nF', '0603', '50V'),
		{ lcsc: 'C408412', value: '5.6uH', footprint: 'SMD,4x4mm', partClass: 'extended', lifecycle: 'active', stock: 100 },
	];
}

function fakeHost(guidance = new Map<string, GuidanceSummary>()): DesignHost & { searches: unknown[] } {
	const parts = library();
	const searches: unknown[] = [];
	return {
		searches,
		readNetlist: async () => ({ text: '{}', board: 'B1' }),
		locate: async () => true,
		replacePart: async () => {},
		renameNet: async () => {},
		connectPin: async () => {},
		placePart: async () => 'X1',
		confirm: async () => true,
		searchParts: async (query) => {
			searches.push(query);
			if (query.lcsc === CHIP)
				return [{ lcsc: CHIP, mpn: 'MP2315GJ-Z', partClass: 'extended', datasheet: URL_PDF, lifecycle: 'nrnd', lifecycleEvidence: 'status: NRND' }];
			if (query.mpn)
				return parts.filter(p => p.mpn === query.mpn);
			return parts.filter(p => (!query.value || p.value === query.value) && (!query.footprint || p.footprint === query.footprint));
		},
		partPins: async lcsc => lcsc === CHIP ? MP2315_PINS : [{ number: '1', name: '1' }, { number: '2', name: '2' }],
		extractDatasheet: async () => mp2315Document(),
		readGuidanceMemory: async key => guidance.get(key),
		writeGuidanceMemory: async (key, summary) => {
			guidance.set(key, summary);
		},
	};
}

const analyst: NonNullable<ToolContext['analyzeDatasheet']> = async (req, _progress, _transcript, loadPages) => {
	const document = loadPages ? await loadPages([10, 12, 13, 14], [16]) : req.document;
	return validateGuidanceSummary(JSON.stringify(MP2315_ANALYST), { ...req, document });
};

describe('typical application extraction', () => {
	it('keeps only cited application items and adds the format to the analyst prompt', () => {
		expect(analystSystem({ topic: 'typical-application' })).toContain('"application"');
		expect(analystSystem({})).not.toContain('"application"');
		const app = validateApplication({
			...MP2315_ANALYST.application,
			parts: [
				...MP2315_ANALYST.application.parts,
				{ ref: 'C9', kind: 'capacitor', role: 'made up', value: '1µF', pins: [], nets: ['IN', 'GND'], page: 13, basis: 'text', quote: 'this sentence is not in the datasheet' },
				{ ref: 'C10', kind: 'capacitor', role: 'figure without image', value: '1µF', pins: [], nets: ['IN', 'GND'], page: 12, basis: 'figure' },
				{ ref: 'C11', kind: 'capacitor', role: 'one node', value: '1µF', pins: [], nets: ['IN'], page: 13, basis: 'text', quote: 'For most applications' },
			],
		}, request())!;
		expect(app.parts.map(p => p.ref)).toEqual(MP2315_ANALYST.application.parts.map(p => p.ref));
		expect(app.parts.find(p => p.ref === 'C2')).toMatchObject({ basis: 'figure', page: 16 });
		expect(app.formulas[0]).toMatchObject({ kind: 'feedback-divider', vref: '0.8V', top: 'R1', bottom: 'R2' });
		expect(app.pages).toEqual([10, 12, 13, 14, 16]);
		expect(validateApplication(MP2315_ANALYST.application, request(mp2315Document([])))!.parts.map(p => p.ref)).not.toContain('C2');
	});

	it('marks a summary with only application parts as extracted and merges batches', () => {
		const summary = validateGuidanceSummary(JSON.stringify({ ...MP2315_ANALYST, claims: [] }), request());
		expect(summary.status).toBe('extracted');
		expect(summary.topic).toBe('typical-application');
		const a = validateApplication(MP2315_ANALYST.application, request())!;
		const merged = mergeApplication({ ...a, parts: a.parts.slice(0, 3) }, { ...a, parts: a.parts.slice(2), title: 'other' })!;
		expect(merged.parts.map(p => p.ref)).toEqual(a.parts.map(p => p.ref));
		expect(merged.title).toBe(a.title);
		expect(guidanceMarkdown(summary)).toContain('### Typical application — Figure 9: Vo=5V, Io=3A');
		expect(guidanceRecord('k', summary)?.summary.application?.parts).toHaveLength(11);
	});

	it('get_component_guidance caches the application under its own key', async () => {
		const memory = new Map<string, GuidanceSummary>();
		const host = fakeHost(memory);
		const guidanceTool = tools.find(t => t.name === 'get_component_guidance')!;
		const result = await guidanceTool.run({ workspace: new Workspace(host), locale: 'en', analyzeDatasheet: analyst }, { lcsc: CHIP, topic: 'typical-application' }) as GuidanceSummary;
		const value = 'result' in result ? (result as unknown as { result: GuidanceSummary }).result : result;
		expect(value.application?.parts).toHaveLength(11);
		const [key] = [...memory.keys()];
		expect(key).toMatch(/^guidance-v2\|MP2315GJ-Z\|https:\/\/example.com\/mp2315.pdf\|mp2315hash\|q:typical%20application.*\|t:typical-application$/);
	});
});

describe('plan_typical_block', () => {
	const plan = tools.find(t => t.name === 'plan_typical_block')!;
	const run = async (input: Record<string, unknown>, host = fakeHost()) => {
		const ctx: ToolContext = { workspace: new Workspace(host), locale: 'en', analyzeDatasheet: analyst };
		return await plan.run(ctx, { lcsc: CHIP, ...input }) as any;
	};

	it('is a datasheet-group read tool', () => {
		expect(plan.group).toBe('datasheet');
		expect(plan.write).toBeFalsy();
	});

	it('turns the datasheet circuit into a draw_block draft with recomputed divider and chosen parts', async () => {
		const out = await run({ vin: 12, vout: 3.3, iout: 3 });
		expect(out.status).toBe('incomplete');
		expect(out.applicability.status).toBe('shared-family');
		expect(out.draft.title).toBe('MP2315GJ-Z typical application');
		expect(out.draft.layout).toBe('auto');

		expect(out.draft.parts[0]).toEqual({ lcsc: CHIP, nets: { 1: 'MP2315GJ_AAM', 2: '12V', 3: 'MP2315GJ_SW', 4: 'GND', 5: 'MP2315GJ_BST', 6: 'MP2315GJ_EN', 7: 'MP2315GJ_VCC', 8: 'MP2315GJ_FB' } });
		expect(out.unresolvedPins).toEqual([]);

		const row = (ref: string) => out.table.find((r: any) => r.ref === ref);
		expect(row('R1').value).toBe('40.2kΩ');
		expect(row('R2').value).toBe('13kΩ');
		expect(row('R2').lcsc).toBe('C22797');
		expect(row('R1').why).toContain('Vref 0.8 V, Vout 3.3 V → 3.274 V (-0.793%), kept R1');
		expect(row('C1')).toMatchObject({ lcsc: 'C2', package: '1206', page: 13 });
		expect(row('C1').why).toContain('rated 25V ≥ 18 V');
		expect(row('L1').lcsc).toBe('C408412');
		expect(row('L1').why).toContain('nearest standard value 5.6µH');
		expect(out.warnings.some((w: string) => w.startsWith('L1: check saturation and RMS current ≥ 3 A'))).toBe(true);
		// 没值的 R3、R4 不进草稿，标出来
		expect(row('R3').lcsc).toBeUndefined();
		expect(out.warnings).toEqual(expect.arrayContaining([expect.stringContaining('R3: the datasheet gives no value'), expect.stringContaining('R4: the datasheet gives no value')]));
		expect(out.warnings).toEqual(expect.arrayContaining([expect.stringContaining('nrnd in the library'), expect.stringContaining('p.1: MPS marks the MP2315 not recommended')]));

		const nets = out.draft.parts.slice(1).map((p: any) => Object.values(p.nets));
		expect(nets).toEqual(expect.arrayContaining([['3V3', 'MP2315GJ_FBT'], ['MP2315GJ_FBT', 'GND'], ['MP2315GJ_FB', 'MP2315GJ_FBT'], ['MP2315GJ_BST', 'MP2315GJ_SW'], ['MP2315GJ_SW', '3V3'], ['12V', 'GND']]));
		expect(out.draft.parts).toHaveLength(1 + 9);
		expect(out.layoutNotes).toHaveLength(3);
	});

	it('uses datasheet values when no vout is given and honours net renames', async () => {
		const out = await run({ nets: { VOUT: '5V_SYS', IN: 'VBUS' }, prefix: 'U1' });
		const row = (ref: string) => out.table.find((r: any) => r.ref === ref);
		expect(row('R1').value).toBe('40.2kΩ');
		expect(out.draft.parts[0].nets).toMatchObject({ 2: 'VBUS', 3: 'U1_SW' });
		expect(out.draft.parts.some((p: any) => Object.values(p.nets).includes('5V_SYS'))).toBe(true);
	});

	it('reports when the datasheet gives no application circuit', async () => {
		const host = fakeHost();
		const ctx: ToolContext = { workspace: new Workspace(host), locale: 'en', analyzeDatasheet: async req => validateGuidanceSummary(JSON.stringify({ ...MP2315_ANALYST, application: undefined }), req) };
		await expect(plan.run(ctx, { lcsc: CHIP })).resolves.toMatchObject({ status: 'no-application' });
	});

	it('names rails and maps polarized two-pin parts by pin name', () => {
		expect([railName(3.3), railName(5), railName(1.8), railName(12)]).toEqual(['3V3', '5V', '1V8', '12V']);
		const diode = { ref: 'D1', kind: 'diode' as const, role: 'bootstrap diode', pins: [], nets: ['VCC', 'BST'] as [string, string], page: 14, basis: 'text' as const };
		expect(mapTwoPins([{ number: '1', name: 'K' }, { number: '2', name: 'A' }], diode, n => n)).toEqual({ nets: { 2: 'VCC', 1: 'BST' } });
		expect(mapTwoPins([{ number: '1', name: '1' }, { number: '2', name: '2' }], diode, n => n).warning).toContain('polarity');
		expect(mapTwoPins([{ number: '1', name: '1' }], diode, n => n).nets).toBeUndefined();
	});
});
