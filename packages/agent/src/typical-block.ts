import type { Locale, Unit } from '@jlc-magpie/model';
import type { ApplicationPart, GuidanceSummary, TypicalApplication } from './documents';
import type { BlockDraft, DesignHost, PartCandidate } from './host';
import { formatQuantity, near, parseQuantity, samePackage } from '@jlc-magpie/model';
import { basicResistorMpn } from './basic-parts';
import { nearestValue } from './calc-tools';
import { comparePartCandidates, partLifecycle } from './selection';

export interface TypicalBlockRequest {
	vin?: number;
	vout?: number;
	iout?: number;
	nets?: Record<string, string>;
	prefix?: string;
	title?: string;
}

export interface TypicalBlockRow {
	ref: string;
	role: string;
	value?: string;
	why: string;
	page?: number;
	lcsc?: string;
	mpn?: string;
	package?: string;
	partClass?: string;
	lifecycle?: string;
}

export interface TypicalBlockPlan {
	status: 'proposal' | 'incomplete';
	applicability: GuidanceSummary['applicability'];
	source: { documentUrl: string; pages: number[]; title?: string };
	draft: BlockDraft & { interfaces: string[] };
	table: TypicalBlockRow[];
	formulas: TypicalApplication['formulas'];
	layoutNotes: TypicalApplication['layout'];
	unresolvedPins: string[];
	warnings: string[];
}

type Host = Pick<DesignHost, 'searchParts' | 'partPins'>;

const GROUND = new Set(['GND', 'AGND', 'PGND', 'SGND', 'VSS', 'EP', 'EPAD', 'GROUND', 'PAD']);
const INPUT = new Set(['VIN', 'IN', 'PVIN', 'VBAT', 'VI']);
const OUTPUT = new Set(['VOUT', 'OUT', 'VO']);

const round = (v: number) => Math.round(v * 10) / 10;
const norm = (name: string) => name.toUpperCase().replace(/[^A-Z0-9]/g, '');
const aliases = (name: string) => [...new Set([norm(name), ...name.split(/[/,|]/).map(norm)])].filter(Boolean);

export function railName(volts: number): string {
	const [whole, frac] = String(Math.round(volts * 100) / 100).split('.');
	return frac ? `${whole}V${frac}` : `${whole}V`;
}

export async function planTypicalBlock(args: {
	host: Host;
	locale: Locale;
	chip: { lcsc: string; partNumber: string };
	guidance: Pick<GuidanceSummary, 'applicability' | 'documentUrl'> & { application: TypicalApplication; claims?: GuidanceSummary['claims'] };
	request: TypicalBlockRequest;
}): Promise<TypicalBlockPlan> {
	const { host, chip, guidance, request, locale } = args;
	const app = guidance.application;
	const zh = locale === 'zh';
	const warnings: string[] = [];
	if (!host.partPins)
		throw new Error('This host cannot read symbol pins (get_part_pins)');
	const [chipPins, chipPart] = await Promise.all([
		host.partPins(chip.lcsc),
		host.searchParts({ lcsc: chip.lcsc, limit: 1 }).then(found => found[0]),
	]);
	const chipLifecycle = chipPart && partLifecycle(chipPart).status;
	if (chipLifecycle === 'nrnd' || chipLifecycle === 'obsolete')
		warnings.push(zh ? `${chip.partNumber} 器件库标记为 ${chipLifecycle}，新设计先问用户` : `${chip.partNumber} is ${chipLifecycle} in the library; ask the user before a new design`);
	for (const claim of guidance.claims ?? []) {
		if (claim.topic === 'lifecycle')
			warnings.push(`p.${claim.page}: ${claim.requirement}`);
	}
	const pinNames = new Set(chipPins.flatMap(pin => aliases(pin.name)));
	const prefix = (request.prefix ?? chip.partNumber.split(/[-_\s]/)[0] ?? 'U').replace(/\W/g, '').toUpperCase() || 'U';
	const overrides = new Map(Object.entries(request.nets ?? {}).map(([node, net]) => [norm(node), net.trim()]));
	const vin = request.vin ?? parseQuantity(app.conditions?.vin, 'V')?.value;
	const vout = request.vout ?? parseQuantity(app.conditions?.vout, 'V')?.value;

	/** 资料里的节点 → 网络名 */
	const netOf = (node: string): string => {
		const key = norm(node);
		const override = overrides.get(key);
		if (override)
			return override;
		if (GROUND.has(key))
			return 'GND';
		if (INPUT.has(key))
			return vin !== undefined ? railName(vin) : 'VIN';
		if (OUTPUT.has(key))
			return vout !== undefined ? railName(vout) : 'VOUT';
		return `${prefix}_${key}`;
	};
	const voltsOf = (node: string): number | undefined => {
		const key = norm(node);
		if (GROUND.has(key))
			return 0;
		if (INPUT.has(key))
			return vin;
		if (OUTPUT.has(key))
			return vout;
		return undefined;
	};

	for (const part of app.parts) {
		for (const node of part.nets) {
			const key = norm(node);
			if (!GROUND.has(key) && !INPUT.has(key) && !OUTPUT.has(key) && !overrides.has(key) && !pinNames.has(key) && !app.parts.some(other => other !== part && other.nets.some(n => norm(n) === key)))
				warnings.push(zh ? `${part.ref} 的节点 ${node} 在芯片符号里没有同名引脚，也没有别的件接它，请核对` : `${part.ref}: node ${node} matches no chip pin and no other part; check it`);
		}
	}

	const values = new Map(app.parts.map(part => [part.ref, part.value]));
	const why = new Map<string, string>();
	const divider = app.formulas.find(f => f.kind === 'feedback-divider' && f.top && f.bottom);
	if (divider && request.vout !== undefined) {
		const vref = parseQuantity(divider.vref, 'V')?.value ?? Number(/(\d+(?:\.\d+)?)\s*V\b/.exec(divider.expression)?.[1]);
		const bottom = app.parts.find(part => part.ref === divider.bottom);
		const top = app.parts.find(part => part.ref === divider.top);
		if (top && bottom && Number.isFinite(vref) && vref > 0 && request.vout > vref) {
			const pair = dividerFor(request.vout, vref, parseQuantity(top.value, 'Ω')?.value, parseQuantity(bottom.value, 'Ω')?.value);
			values.set(top.ref, formatQuantity({ value: pair.top, unit: 'Ω' }));
			values.set(bottom.ref, formatQuantity({ value: pair.bottom, unit: 'Ω' }));
			const reason = `${divider.expression}, Vref ${vref} V, Vout ${request.vout} V → ${pair.vout} V (${pair.errorPct}%), kept ${pair.kept === 'top' ? top.ref : bottom.ref} at the datasheet value, E96 1%`;
			why.set(top.ref, reason);
			why.set(bottom.ref, reason);
		}
		else {
			warnings.push(zh ? '反馈分压公式缺基准电压或上下电阻位号，没有重算' : 'The feedback formula lacks Vref or the divider designators; values were not recomputed');
		}
	}
	else if (request.vout !== undefined && app.conditions?.vout && !near({ value: request.vout, unit: 'V' }, parseQuantity(app.conditions.vout, 'V') ?? { value: Number.NaN, unit: 'V' }, 0.01)) {
		warnings.push(zh ? `资料电路是 ${app.conditions.vout} 输出，没有可用的分压公式，按要求的 ${request.vout} V 请手动核对取值` : `The datasheet circuit is for ${app.conditions.vout} and gives no usable divider formula; check values for ${request.vout} V by hand`);
	}

	const draftParts: BlockDraft['parts'] = [];
	const table: TypicalBlockRow[] = [];
	const chipNets: Record<string, string> = {};
	const tied = new Map(app.ties.map(tie => [norm(tie.pin), tie.node]));
	const usedNodes = new Set(app.parts.flatMap(part => part.nets.map(norm)));
	const unresolvedPins: string[] = [];
	for (const pin of chipPins) {
		const keys = aliases(pin.name);
		const tie = [...keys, norm(pin.number)].map(key => tied.get(key)).find(Boolean);
		const node = keys.find(key => GROUND.has(key) || INPUT.has(key) || OUTPUT.has(key) || usedNodes.has(key) || overrides.has(key));
		if (tie)
			chipNets[pin.number] = netOf(tie);
		else if (node)
			chipNets[pin.number] = netOf(node);
		else
			unresolvedPins.push(`${pin.number} ${pin.name}`);
	}
	draftParts.push({ lcsc: chip.lcsc, nets: chipNets });
	table.push({ ref: 'U', role: zh ? '主芯片' : 'main chip', why: guidance.applicability.status, lcsc: chip.lcsc, mpn: chip.partNumber });

	for (const part of app.parts) {
		const value = values.get(part.ref);
		const row: TypicalBlockRow = { ref: part.ref, role: part.role, value, page: part.page, why: why.get(part.ref) ?? (zh ? `资料第 ${part.page} 页` : `datasheet p.${part.page}`) };
		table.push(row);
		const nodeVolts = Math.max(...part.nets.map(voltsOf).map(v => v ?? 0));
		const picked = await choosePart(host, part, value, { volts: nodeVolts > 0 ? nodeVolts : undefined, feedback: why.has(part.ref), iout: request.iout });
		warnings.push(...picked.warnings.map(w => `${part.ref}: ${w}`));
		if (!picked.part) {
			row.why += zh ? '；没选到料' : '; no part selected';
			continue;
		}
		Object.assign(row, { lcsc: picked.part.lcsc, mpn: picked.part.mpn, package: picked.part.footprint, partClass: picked.part.partClass, lifecycle: partLifecycle(picked.part).status });
		if (picked.note)
			row.why += `; ${picked.note}`;
		const pins = await host.partPins(picked.part.lcsc);
		const mapped = mapTwoPins(pins, part, netOf);
		if (!mapped.nets) {
			warnings.push(`${part.ref}: ${mapped.warning}`);
			continue;
		}
		if (mapped.warning)
			warnings.push(`${part.ref}: ${mapped.warning}`);
		draftParts.push({ lcsc: picked.part.lcsc, nets: mapped.nets });
	}
	if (unresolvedPins.length)
		warnings.push(zh ? `芯片这些脚资料电路里没接，先确认再画（不接的放进 noConnect）：${unresolvedPins.join('、')}` : `Chip pins not covered by the datasheet circuit; decide before drawing (list unused ones in noConnect): ${unresolvedPins.join(', ')}`);
	if (guidance.applicability.status === 'mismatch' || guidance.applicability.status === 'unclear')
		warnings.push(zh ? `资料是否适用于 ${chip.partNumber}：${guidance.applicability.status}，先核对型号` : `Datasheet applicability to ${chip.partNumber} is ${guidance.applicability.status}; verify the variant first`);

	// 三端稳压这类：输入、芯片、输出一条线
	const layout = chipPins.length <= 4 ? 'horizontal' : 'auto';
	const missing = table.length - draftParts.length;
	return {
		status: missing ? 'incomplete' : 'proposal',
		applicability: guidance.applicability,
		source: { documentUrl: guidance.documentUrl, pages: app.pages, ...app.title && { title: app.title } },
		draft: {
			title: request.title ?? (zh ? `${chip.partNumber} 典型应用` : `${chip.partNumber} typical application`),
			layout,
			parts: draftParts,
			interfaces: [],
		},
		table,
		formulas: app.formulas,
		layoutNotes: app.layout,
		unresolvedPins,
		warnings: [...new Set(warnings)],
	};
}

export function mapTwoPins(pins: Array<{ number: string; name: string }>, part: ApplicationPart, netOf: (node: string) => string): { nets?: Record<string, string>; warning?: string } {
	if (pins.length !== 2)
		return { warning: `symbol has ${pins.length} pins; map it by hand` };
	const positive = pins.find(pin => /^(?:[A+P]|ANODE|POS)$/i.test(pin.name.trim()));
	const negative = pins.find(pin => /^(?:[KC\-N]|CATHODE|NEG)$/i.test(pin.name.trim()));
	const [a, b] = part.nets.map(netOf) as [string, string];
	if (positive && negative && positive !== negative)
		return { nets: { [positive.number]: a, [negative.number]: b } };
	const polarized = part.kind === 'diode' || part.kind === 'led';
	return {
		nets: { [pins[0]!.number]: a, [pins[1]!.number]: b },
		...polarized && { warning: 'polarity pins not named A/K; check orientation' },
	};
}

const PACKAGES: Partial<Record<ApplicationPart['kind'], (value: number) => string[]>> = {
	resistor: () => ['0603'],
	capacitor: farads => farads >= 10e-6 ? ['0805', '1206'] : farads >= 1e-6 ? ['0603', '0805'] : ['0603'],
};

const UNIT: Partial<Record<ApplicationPart['kind'], Unit>> = { resistor: 'Ω', capacitor: 'F', inductor: 'H' };

async function choosePart(host: Host, part: ApplicationPart, value: string | undefined, need: { volts?: number; feedback: boolean; iout?: number }): Promise<{ part?: PartCandidate; note?: string; warnings: string[] }> {
	const warnings: string[] = [];
	const unit = UNIT[part.kind];
	const quantity = unit ? parseQuantity(value, unit) : undefined;
	const usable = (p: PartCandidate) => !['nrnd', 'obsolete'].includes(partLifecycle(p).status);
	if (!quantity) {
		if (unit || !value) {
			warnings.push(value ? `cannot read value ${value}` : 'the datasheet gives no value');
			return { warnings };
		}
		const found = (await host.searchParts({ keyword: value, limit: 20 })).filter(usable).sort(comparePartCandidates);
		if (!found[0])
			warnings.push(`no library match for ${value}`);
		else
			warnings.push(`picked ${found[0].mpn ?? found[0].lcsc} by keyword; check ratings`);
		return { part: found[0], warnings };
	}

	const statedVolts = parseQuantity(part.voltage, 'V')?.value;
	const needVolts = Math.max(statedVolts ?? 0, need.volts !== undefined ? need.volts * 1.5 : 0) || undefined;
	const maxTol = percent(part.tolerance) ?? (need.feedback ? 1 : undefined);
	const ratingOf = (p: PartCandidate) => parseQuantity(p.specs?.['Voltage Rating'], 'V')?.value;
	const fits = (p: PartCandidate) => {
		const v = p.value && parseQuantity(p.value, quantity.unit);
		if (!usable(p) || !v || !near(v, quantity, 1e-3))
			return false;
		if (maxTol !== undefined && (percent(p.tolerance) ?? Infinity) > maxTol)
			return false;
		if (part.kind === 'capacitor' && needVolts !== undefined && (ratingOf(p) ?? 0) < needVolts)
			return false;
		if (part.dielectric && !`${p.description ?? ''} ${Object.values(p.specs ?? {}).join(' ')}`.toUpperCase().includes(part.dielectric.toUpperCase()))
			return false;
		return true;
	};
	const text = formatQuantity(quantity);
	const packages = part.package ? [part.package] : PACKAGES[part.kind]?.(quantity.value) ?? [undefined];
	for (const footprint of packages) {
		const mpn = part.kind === 'resistor' ? basicResistorMpn(quantity.value, footprint) : undefined;
		const found = [
			...mpn ? await host.searchParts({ mpn, limit: 1 }) : [],
			...(await Promise.all(valueSpellings(text).map(value => host.searchParts({ value, ...footprint && { footprint }, limit: 50 })))).flat(),
		].filter(p => fits(p) && (!footprint || samePackage(p.footprint, footprint)));
		const sorted = found.sort(comparePartCandidates);
		const best = sorted.filter(p => partLifecycle(p).status === partLifecycle(sorted[0]!).status && p.partClass === sorted[0]!.partClass)
			.sort((a, b) => (percent(b.tolerance) ?? 0) - (percent(a.tolerance) ?? 0))[0];
		if (best) {
			const notes = [
				needVolts !== undefined && part.kind === 'capacitor' && `rated ${best.specs?.['Voltage Rating']} ≥ ${round(needVolts)} V`,
				maxTol !== undefined && `tolerance ${best.tolerance}`,
			].filter(Boolean);
			if (part.kind === 'inductor')
				warnings.push(`check saturation and RMS current${need.iout ? ` ≥ ${need.iout} A` : ''} against the datasheet`);
			return { part: best, note: notes.join(', ') || undefined, warnings };
		}
	}
	const standard = part.kind === 'inductor' ? nearestE12(quantity.value) : undefined;
	if (standard !== undefined && !near({ value: standard, unit: 'H' }, quantity, 1e-3)) {
		const nearest = formatQuantity({ value: standard, unit: 'H' });
		const retry = await choosePart(host, part, nearest, need);
		return { ...retry, note: [`nearest standard value ${nearest} for ${text}`, retry.note].filter(Boolean).join(', ') };
	}
	warnings.push(`no active ${text}${part.package ? ` ${part.package}` : ''}${part.kind === 'capacitor' && needVolts ? ` ≥${round(needVolts)} V` : ''}${maxTol ? ` ≤${maxTol}%` : ''} part in the library`);
	return { warnings };
}

const E12 = [1.0, 1.2, 1.5, 1.8, 2.2, 2.7, 3.3, 3.9, 4.7, 5.6, 6.8, 8.2, 10];

function nearestE12(value: number): number {
	const decade = 10 ** Math.floor(Math.log10(value));
	const best = E12.map(v => v * decade).sort((a, b) => Math.abs(Math.log(a / value)) - Math.abs(Math.log(b / value)))[0]!;
	return Number(best.toPrecision(3));
}

export function dividerFor(vout: number, vref: number, top: number | undefined, bottom: number | undefined): { top: number; bottom: number; vout: number; errorPct: number; kept: 'top' | 'bottom' } {
	const ratio = vout / vref - 1;
	const options: Array<{ top: number; bottom: number; kept: 'top' | 'bottom' }> = [];
	if (top)
		options.push({ top, bottom: nearestValue(top / ratio, 'E96'), kept: 'top' });
	if (bottom || !top)
		options.push({ top: nearestValue((bottom ?? 10e3) * ratio, 'E96'), bottom: bottom ?? 10e3, kept: 'bottom' });
	const scored = options
		.map(o => ({ ...o, vout: Number((vref * (1 + o.top / o.bottom)).toPrecision(4)), errorPct: Number(((vref * (1 + o.top / o.bottom) / vout - 1) * 100).toPrecision(3)) }))
		.sort((a, b) => Math.abs(a.errorPct) - Math.abs(b.errorPct));
	return scored.find(o => o.kept === 'top' && Math.abs(o.errorPct) <= 1) ?? scored[0]!;
}

function valueSpellings(text: string): string[] {
	return [...new Set([text, text.replace(/[µμ]/g, 'u')])];
}

function percent(text: string | undefined): number | undefined {
	const m = text?.match(/(\d+(?:\.\d+)?)\s*%/);
	return m ? Number(m[1]) : undefined;
}
