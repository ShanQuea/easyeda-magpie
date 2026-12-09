import type { Unit } from '@jlc-magpie/model';
import type { Tool } from './tools';
import { formatQuantity, parseQuantity } from '@jlc-magpie/model';

const E24 = [1.0, 1.1, 1.2, 1.3, 1.5, 1.6, 1.8, 2.0, 2.2, 2.4, 2.7, 3.0, 3.3, 3.6, 3.9, 4.3, 4.7, 5.1, 5.6, 6.2, 6.8, 7.5, 8.2, 9.1];
const E96 = [100, 102, 105, 107, 110, 113, 115, 118, 121, 124, 127, 130, 133, 137, 140, 143, 147, 150, 154, 158, 162, 165, 169, 174, 178, 182, 187, 191, 196, 200, 205, 210, 215, 221, 226, 232, 237, 243, 249, 255, 261, 267, 274, 280, 287, 294, 301, 309, 316, 324, 332, 340, 348, 357, 365, 374, 383, 392, 402, 412, 422, 432, 442, 453, 464, 475, 487, 499, 511, 523, 536, 549, 562, 576, 590, 604, 619, 634, 649, 665, 681, 698, 715, 732, 750, 768, 787, 806, 825, 845, 866, 887, 909, 931, 953, 976].map(v => v / 100);
export const E_SERIES = { E24, E96 };
export type ESeries = keyof typeof E_SERIES;

const OZ_MIL = 1.378;
const MIL_MM = 0.0254;
/** 铜电阻率，20 °C */
const RHO_CU = 1.72e-8;

const round = (v: number, digits = 4) => Number(v.toPrecision(digits));
const pct = (v: number) => round(v * 100, 3);
const fmt = (value: number, unit: Unit) => formatQuantity({ value, unit });

export function quantity(input: Record<string, unknown>, key: string, unit?: Unit): number | undefined {
	const raw = input[key];
	if (raw === undefined || raw === null || raw === '')
		return undefined;
	if (typeof raw === 'number')
		return Number.isFinite(raw) ? raw : undefined;
	const text = String(raw).trim();
	const parsed = unit ? parseQuantity(text, unit)?.value : undefined;
	const value = parsed ?? Number(text.replace(/[^\d.e+-]+$/i, ''));
	if (!Number.isFinite(value))
		throw new Error(`Cannot read ${key}: ${text}`);
	return value;
}

function need(input: Record<string, unknown>, key: string, unit?: Unit): number {
	const v = quantity(input, key, unit);
	if (v === undefined)
		throw new Error(`${key} is required`);
	return v;
}

function positive(name: string, ...values: Array<[string, number]>) {
	for (const [key, v] of values) {
		if (!(v > 0))
			throw new Error(`${name}: ${key} must be greater than 0`);
	}
}

function seriesBetween(series: ESeries, min: number, max: number): number[] {
	const out: number[] = [];
	for (let decade = Math.floor(Math.log10(min)) - 1; decade <= Math.ceil(Math.log10(max)); decade++) {
		for (const base of E_SERIES[series]) {
			const v = round(base * 10 ** decade, 6);
			if (v >= min && v <= max)
				out.push(v);
		}
	}
	return out;
}

function bracket(value: number, series: ESeries): number[] {
	const values = seriesBetween(series, value / 1.2, value * 1.2);
	const below = values.filter(v => v <= value).at(-1);
	const above = values.find(v => v >= value);
	return [...new Set([below, above].filter((v): v is number => v !== undefined))];
}

export function nearestValue(value: number, series: ESeries): number {
	return bracket(value, series).sort((a, b) => Math.abs(a - value) - Math.abs(b - value))[0]!;
}

export interface DividerPair { r1_ohm: number; r2_ohm: number; vout_v: number; error_pct: number; current_ua: number }

export function dividerPairs(vin: number, vout: number, series: ESeries, r2Hint = 10e3, count = 3): DividerPair[] {
	const pairs: DividerPair[] = [];
	for (const r2 of seriesBetween(series, r2Hint / Math.sqrt(10), r2Hint * Math.sqrt(10))) {
		for (const r1 of bracket(r2 * (vin - vout) / vout, series)) {
			const actual = vin * r2 / (r1 + r2);
			pairs.push({ r1_ohm: r1, r2_ohm: r2, vout_v: round(actual, 5), error_pct: pct((actual - vout) / vout), current_ua: round(vin / (r1 + r2) * 1e6, 3) });
		}
	}
	return pairs
		.sort((a, b) => Math.abs(a.error_pct) - Math.abs(b.error_pct) || Math.abs(Math.log(a.r2_ohm / r2Hint)) - Math.abs(Math.log(b.r2_ohm / r2Hint)))
		.slice(0, count);
}

export function voltageDivider(input: Record<string, unknown>) {
	const vin = need(input, 'vin_v', 'V');
	const vout = quantity(input, 'vout_v', 'V');
	const r1 = quantity(input, 'r1_ohm', 'Ω');
	const r2 = quantity(input, 'r2_ohm', 'Ω');
	const series = (input.series === 'E96' ? 'E96' : 'E24') satisfies ESeries;
	const formula = 'Vout = Vin × R2 / (R1 + R2)  (R1 top, R2 bottom)';
	const assumptions = ['Unloaded divider: the load on Vout draws much less than the divider current.', 'Resistor tolerance is not included in error_pct.'];
	if (vout === undefined) {
		if (r1 === undefined || r2 === undefined)
			throw new Error('Give vout_v to solve for resistors, or both r1_ohm and r2_ohm to get Vout');
		positive('voltage_divider', ['r1_ohm', r1], ['r2_ohm', r2]);
		const out = vin * r2 / (r1 + r2);
		const current = vin / (r1 + r2);
		return { inputs: { vin_v: vin, r1_ohm: r1, r2_ohm: r2 }, formula, result: { vout_v: round(out, 5), current_ua: round(current * 1e6), power_r1_mw: round(current ** 2 * r1 * 1e3), power_r2_mw: round(current ** 2 * r2 * 1e3) }, assumptions };
	}
	if (!(vout > 0 && vout < vin))
		throw new Error('vout_v must be between 0 and vin_v');
	const hint = r2 ?? (r1 !== undefined ? r1 * vout / (vin - vout) : 10e3);
	positive('voltage_divider', ['resistor', hint]);
	const ideal = r1 !== undefined
		? { r1_ohm: r1, r2_ohm: round(r1 * vout / (vin - vout), 6) }
		: { r1_ohm: round(hint * (vin - vout) / vout, 6), r2_ohm: hint };
	return {
		inputs: { vin_v: vin, vout_v: vout, ...r1 !== undefined && { r1_ohm: r1 }, ...r2 !== undefined && { r2_ohm: r2 }, series },
		formula: `${formula}; R1 = R2 × (Vin − Vout) / Vout`,
		result: { ideal: { ...ideal, r1: fmt(ideal.r1_ohm, 'Ω'), r2: fmt(ideal.r2_ohm, 'Ω') }, nearest: dividerPairs(vin, vout, series, ideal.r2_ohm) },
		assumptions,
	};
}

export function feedbackDivider(input: Record<string, unknown>) {
	const vout = need(input, 'vout_v', 'V');
	const vref = need(input, 'vref_v', 'V');
	const rBottom = quantity(input, 'r_bottom_ohm', 'Ω') ?? 10e3;
	const series = (input.series === 'E24' ? 'E24' : 'E96') satisfies ESeries;
	if (!(vref > 0 && vout > vref))
		throw new Error('vout_v must be greater than vref_v > 0');
	const rTop = rBottom * (vout / vref - 1);
	const pairs = dividerPairs(vout, vref, series, rBottom).map(p => ({ r_top_ohm: p.r1_ohm, r_bottom_ohm: p.r2_ohm, vout_v: round(vref * (1 + p.r1_ohm / p.r2_ohm), 5), error_pct: pct(vref * (1 + p.r1_ohm / p.r2_ohm) / vout - 1), divider_current_ua: round(vref / p.r2_ohm * 1e6) }));
	return {
		inputs: { vout_v: vout, vref_v: vref, r_bottom_ohm: rBottom, series },
		formula: 'Vout = Vref × (1 + Rtop / Rbottom); Rtop = Rbottom × (Vout / Vref − 1)',
		result: { ideal: { r_top_ohm: round(rTop, 6), r_top: fmt(rTop, 'Ω'), r_bottom_ohm: rBottom }, nearest: pairs },
		assumptions: [
			'Feedback pin bias current is neglected; keep Rbottom within the datasheet\'s recommended range.',
			'Vref tolerance and resistor tolerance add to error_pct; parts with an adjust-pin current (e.g. LM317 IADJ) need the datasheet formula instead.',
		],
	};
}

export function filterCutoff(input: Record<string, unknown>) {
	const type = input.type === 'lc' ? 'lc' : 'rc';
	const c = quantity(input, 'c_f', 'F');
	const f = quantity(input, 'f_hz', 'Hz');
	if (type === 'rc') {
		const r = quantity(input, 'r_ohm', 'Ω');
		const formula = 'fc = 1 / (2π R C)  (−3 dB of a first-order RC)';
		const assumptions = ['Source impedance is included in R; load impedance is much higher than R.'];
		if (r !== undefined && c !== undefined) {
			positive('filter', ['r_ohm', r], ['c_f', c]);
			const fc = 1 / (2 * Math.PI * r * c);
			return { inputs: { type, r_ohm: r, c_f: c }, formula, result: { f_hz: round(fc, 5), f: fmt(fc, 'Hz'), tau_s: round(r * c, 5) }, assumptions };
		}
		if (f !== undefined && (r !== undefined || c !== undefined)) {
			const other = 1 / (2 * Math.PI * f * (r ?? c)!);
			return { inputs: { type, f_hz: f, ...(r !== undefined ? { r_ohm: r } : { c_f: c }) }, formula, result: r !== undefined ? { c_f: round(other, 5), c: fmt(other, 'F'), nearest_e24: fmt(nearestValue(other * 1e12, 'E24') / 1e12, 'F') } : { r_ohm: round(other, 5), r: fmt(other, 'Ω'), nearest_e24: fmt(nearestValue(other, 'E24'), 'Ω') }, assumptions };
		}
		throw new Error('RC filter: give two of r_ohm, c_f, f_hz');
	}
	const l = quantity(input, 'l_h', 'H');
	const formula = 'f0 = 1 / (2π √(L C))  (LC resonance / second-order corner)';
	const assumptions = ['Ideal L and C; ESR, DCR and the source/load damping set the Q and are not included.'];
	if (l !== undefined && c !== undefined) {
		positive('filter', ['l_h', l], ['c_f', c]);
		const f0 = 1 / (2 * Math.PI * Math.sqrt(l * c));
		return { inputs: { type, l_h: l, c_f: c }, formula, result: { f_hz: round(f0, 5), f: fmt(f0, 'Hz'), characteristic_impedance_ohm: round(Math.sqrt(l / c)) }, assumptions };
	}
	if (f !== undefined && (l !== undefined || c !== undefined)) {
		const other = 1 / ((2 * Math.PI * f) ** 2 * (l ?? c)!);
		return { inputs: { type, f_hz: f, ...(l !== undefined ? { l_h: l } : { c_f: c }) }, formula, result: l !== undefined ? { c_f: round(other, 5), c: fmt(other, 'F') } : { l_h: round(other, 5), l: fmt(other, 'H') }, assumptions };
	}
	throw new Error('LC filter: give two of l_h, c_f, f_hz');
}

const RATINGS: Array<[number, string]> = [[0.0625, '1/16 W (0402)'], [0.1, '1/10 W (0603)'], [0.125, '1/8 W (0805)'], [0.25, '1/4 W (1206)'], [0.5, '1/2 W (2010)'], [1, '1 W (2512)']];

export function ledResistor(input: Record<string, unknown>) {
	const supply = need(input, 'supply_v', 'V');
	const vf = need(input, 'vf_v', 'V');
	const current = need(input, 'current_a', 'A');
	const count = Math.max(1, Math.round(quantity(input, 'count') ?? 1));
	const headroom = supply - vf * count;
	if (!(headroom > 0))
		throw new Error(`Supply ${supply} V does not exceed ${count} × Vf = ${round(vf * count)} V`);
	positive('led_resistor', ['current_a', current]);
	const ideal = headroom / current;
	const chosen = bracket(ideal, 'E24').find(v => v >= ideal * 0.999) ?? nearestValue(ideal, 'E24');
	const actual = headroom / chosen;
	const power = actual ** 2 * chosen;
	const rating = RATINGS.find(([w]) => w >= power * 2);
	return {
		inputs: { supply_v: supply, vf_v: vf, current_a: current, count },
		formula: 'R = (Vsupply − n × Vf) / I; P_R = I² × R',
		result: {
			ideal_ohm: round(ideal),
			chosen_e24_ohm: chosen,
			chosen: fmt(chosen, 'Ω'),
			actual_current_ma: round(actual * 1e3),
			resistor_power_mw: round(power * 1e3),
			recommended_rating: rating ? rating[1] : `> 1 W, ${round(power * 2)} W rating or split the resistor`,
			led_power_mw: round(vf * actual * count * 1e3),
		},
		assumptions: ['Vf is taken at the target current (datasheet typical); Vf spread and temperature change the actual current.', 'Rating keeps at least 2× margin over the dissipated power.'],
	};
}

const IPC2221_K = { external: 0.048, internal: 0.024 };

export function ipc2221Area(current: number, rise: number, layer: 'external' | 'internal'): number {
	return (current / (IPC2221_K[layer] * rise ** 0.44)) ** (1 / 0.725);
}
export function ipc2221Current(area: number, rise: number, layer: 'external' | 'internal'): number {
	return IPC2221_K[layer] * rise ** 0.44 * area ** 0.725;
}

function ipc2152Fit(rise: number) {
	return { k: 117.555 * rise ** -0.913 + 1.15, b: 0.84 * rise ** -0.108 + 1.159 };
}
export function ipc2152Area(current: number, rise: number): number {
	const { k, b } = ipc2152Fit(rise);
	return k * current ** b;
}
export function ipc2152Current(area: number, rise: number): number {
	const { k, b } = ipc2152Fit(rise);
	return (area / k) ** (1 / b);
}

export function traceCurrent(input: Record<string, unknown>) {
	const current = quantity(input, 'current_a', 'A');
	const widthMm = quantity(input, 'width_mm');
	const rise = quantity(input, 'temp_rise_c') ?? 10;
	const oz = quantity(input, 'copper_oz') ?? 1;
	const layer = input.layer === 'internal' ? 'internal' : 'external';
	positive('trace_current', ['temp_rise_c', rise], ['copper_oz', oz]);
	const thickness = oz * OZ_MIL;
	const assumptions = [
		'IPC-2152: power-law curve fit to the standard\'s universal chart (no modifiers for board thickness, nearby planes or laminate); a nearby copper plane usually lowers the real rise. Fit valid for ΔT 2–100 °C.',
		`IPC-2221 (legacy, Fig. 6-4) uses k = ${IPC2221_K[layer]} for ${layer} layers; shown for comparison. Use the IPC-2152 figure as the design value.`,
		`1 oz copper = 35 µm = ${OZ_MIL} mil; finished thickness may differ after plating/etching.`,
		'Steady DC or RMS current; trace runs well apart from other hot traces.',
	];
	const formula = 'IPC-2152 fit: A[mil²] = (117.555 ΔT^−0.913 + 1.15) × I^(0.84 ΔT^−0.108 + 1.159); IPC-2221: I = k ΔT^0.44 A^0.725; width = A / thickness';
	const inputs = { ...current !== undefined && { current_a: current }, ...widthMm !== undefined && { width_mm: widthMm }, temp_rise_c: rise, copper_oz: oz, layer };
	if (current !== undefined) {
		positive('trace_current', ['current_a', current]);
		const width = (area: number) => ({ area_mil2: round(area), width_mil: round(area / thickness), width_mm: round(area / thickness * MIL_MM) });
		return { inputs, formula, result: { ipc2152: width(ipc2152Area(current, rise)), ipc2221: width(ipc2221Area(current, rise, layer)) }, assumptions };
	}
	if (widthMm !== undefined) {
		positive('trace_current', ['width_mm', widthMm]);
		const area = widthMm / MIL_MM * thickness;
		return { inputs, formula, result: { area_mil2: round(area), ipc2152_current_a: round(ipc2152Current(area, rise)), ipc2221_current_a: round(ipc2221Current(area, rise, layer)) }, assumptions };
	}
	throw new Error('Give current_a to get a width, or width_mm to get a current');
}

export function viaCurrent(input: Record<string, unknown>) {
	const hole = need(input, 'hole_mm');
	const plating = quantity(input, 'plating_um') ?? 20;
	const rise = quantity(input, 'temp_rise_c') ?? 10;
	const length = quantity(input, 'length_mm') ?? 1.6;
	const current = quantity(input, 'current_a', 'A');
	positive('via_current', ['hole_mm', hole], ['plating_um', plating], ['temp_rise_c', rise], ['length_mm', length]);
	const t = plating / 1000;
	const areaMm2 = Math.PI * t * (hole + t);
	const areaMil2 = areaMm2 / MIL_MM ** 2;
	const i2152 = ipc2152Current(areaMil2, rise);
	const i2221 = ipc2221Current(areaMil2, rise, 'external');
	const resistance = RHO_CU * (length / 1000) / (areaMm2 * 1e-6);
	return {
		inputs: { hole_mm: hole, plating_um: plating, temp_rise_c: rise, length_mm: length, ...current !== undefined && { current_a: current } },
		formula: 'Barrel area A = π t (d + t) (d finished hole, t wall plating); current from the trace formulas applied to A; R = ρ L / A',
		result: {
			barrel_area_mil2: round(areaMil2),
			ipc2152_current_a: round(i2152),
			ipc2221_external_current_a: round(i2221),
			resistance_mohm: round(resistance * 1e3),
			...current !== undefined && { vias_needed_ipc2152: Math.ceil(current / i2152), voltage_drop_mv_per_via: round(current * resistance * 1e3) },
		},
		assumptions: [
			'Treats the barrel as a short trace of the same cross-section; vias are short and heat-sunk by their pads and planes, so real capacity is usually higher. Conservative estimate.',
			`Wall plating ${plating} µm (JLCPCB typical is about 18–25 µm; confirm for your order). ρ = 1.72e-8 Ω·m at 20 °C.`,
			'Use several vias in parallel for high current and thermal paths; spread them so they do not share one hot spot.',
		],
	};
}

export function crystalCaps(input: Record<string, unknown>) {
	const cl = need(input, 'cl_pf');
	const stray = quantity(input, 'cstray_pf') ?? 3;
	if (!(cl > stray))
		throw new Error('cl_pf must be greater than cstray_pf');
	const each = 2 * (cl - stray);
	const chosen = nearestValue(each, 'E24');
	return {
		inputs: { cl_pf: cl, cstray_pf: stray },
		formula: 'C1 = C2 = 2 (CL − Cstray); effective CL = C1 C2 / (C1 + C2) + Cstray',
		result: { c_each_pf: round(each), nearest_e24_pf: chosen, resulting_cl_pf: round(chosen / 2 + stray) },
		assumptions: [`Stray capacitance ${stray} pF (pins + traces, typically 2–5 pF); measure or use the MCU datasheet value if given.`, 'Use C0G/NP0 capacitors; check the MCU oscillator\'s maximum load (gm margin) in its datasheet.'],
	};
}

export function regulatorThermal(input: Record<string, unknown>) {
	const topology = input.topology === 'switching' ? 'switching' : 'linear';
	const vin = need(input, 'vin_v', 'V');
	const vout = need(input, 'vout_v', 'V');
	const iout = need(input, 'iout_a', 'A');
	const theta = need(input, 'theta_ja_c_per_w');
	const ambient = quantity(input, 'ambient_c') ?? 25;
	const tjMax = quantity(input, 'tj_max_c') ?? 125;
	let power: number;
	let formula: string;
	const assumptions = [`θJA ${theta} °C/W as given; datasheet θJA is for a JEDEC test board and the real value depends on copper area and airflow.`];
	if (topology === 'linear') {
		if (!(vin > vout))
			throw new Error('Linear regulator: vin_v must exceed vout_v');
		const iq = (quantity(input, 'iq_ma') ?? 0) / 1000;
		power = (vin - vout) * iout + vin * iq;
		formula = 'P = (Vin − Vout) × Iout + Vin × Iq; Tj = Ta + P × θJA';
		assumptions.push('Iq (ground current) adds Vin × Iq; check dropout separately.');
	}
	else {
		const efficiency = need(input, 'efficiency_pct') / 100;
		if (!(efficiency > 0 && efficiency < 1))
			throw new Error('efficiency_pct must be between 0 and 100');
		power = vout * iout * (1 / efficiency - 1);
		formula = 'P_loss = Pout × (1/η − 1); Tj = Ta + P × θJA';
		assumptions.push('All converter loss is counted in the IC; part of it is really in the inductor and diode, so Tj is an upper estimate. Use the efficiency at this Vin, Vout and load.');
	}
	const tj = ambient + power * theta;
	return {
		inputs: { topology, vin_v: vin, vout_v: vout, iout_a: iout, theta_ja_c_per_w: theta, ambient_c: ambient, tj_max_c: tjMax },
		formula,
		result: { power_w: round(power), tj_c: round(tj), margin_c: round(tjMax - tj), max_ambient_c: round(tjMax - power * theta), ok: tj <= tjMax },
		assumptions,
	};
}

export function microstripZ0(w: number, h: number, t: number, er: number): number {
	return 87 / Math.sqrt(er + 1.41) * Math.log(5.98 * h / (0.8 * w + t));
}
export function microstripDiff(w: number, s: number, h: number, t: number, er: number): number {
	return 2 * microstripZ0(w, h, t, er) * (1 - 0.48 * Math.exp(-0.96 * s / h));
}

export function microstripImpedance(input: Record<string, unknown>) {
	const h = need(input, 'height_mm');
	const er = quantity(input, 'er') ?? 4.4;
	const t = quantity(input, 'thickness_mm') ?? 0.035;
	const spacing = quantity(input, 'spacing_mm');
	const width = quantity(input, 'width_mm');
	const target = quantity(input, 'target_ohm');
	positive('microstrip', ['height_mm', h], ['er', er], ['thickness_mm', t]);
	const z = (w: number) => spacing !== undefined ? microstripDiff(w, spacing, h, t, er) : microstripZ0(w, h, t, er);
	let w = width;
	if (w === undefined) {
		if (target === undefined)
			throw new Error('Give width_mm to get the impedance, or target_ohm to get a width');
		// Z 随 w 单调下降，二分
		let lo = 0.001;
		let hi = 5.98 * h / 0.8;
		for (let i = 0; i < 100; i++) {
			const mid = (lo + hi) / 2;
			if (z(mid) > target)
				lo = mid;
			else hi = mid;
		}
		w = (lo + hi) / 2;
	}
	positive('microstrip', ['width_mm', w]);
	const ratio = w / h;
	const warnings = [
		...(ratio < 0.1 || ratio > 2 ? [`w/h = ${round(ratio, 3)} is outside the 0.1–2.0 range where the IPC-2141 formula holds`] : []),
		...(er < 1 || er > 15 ? ['εr outside 1–15'] : []),
	];
	return {
		inputs: { height_mm: h, er, thickness_mm: t, ...width !== undefined && { width_mm: width }, ...target !== undefined && { target_ohm: target }, ...spacing !== undefined && { spacing_mm: spacing } },
		formula: spacing !== undefined
			? 'IPC-2141 edge-coupled microstrip: Zdiff = 2 Z0 (1 − 0.48 e^(−0.96 s/h)), Z0 = 87/√(εr+1.41) ln(5.98h/(0.8w+t))'
			: 'IPC-2141 surface microstrip: Z0 = 87/√(εr+1.41) ln(5.98h/(0.8w+t))',
		result: { width_mm: round(w), ...spacing !== undefined ? { zdiff_ohm: round(z(w)), z0_single_ohm: round(microstripZ0(w, h, t, er)) } : { z0_ohm: round(z(w)) }, ...warnings.length && { warnings } },
		assumptions: [
			'Approximate (typically within about ±5–10% in its valid range); ignores solder mask and frequency dependence of εr.',
			`εr ${er}${input.er === undefined ? ' (assumed FR-4)' : ''}; h is the dielectric thickness from this layer to its reference plane, not the board thickness on multilayer boards.`,
			'JLCPCB\'s impedance calculator with the actual stackup of your order is the authority; use it (and order impedance control) for USB, Ethernet, RF and other controlled-impedance nets.',
		],
	};
}

const num = (description: string) => ({ type: 'number', description });
const val = (description: string) => ({ type: 'string', description: `${description}; a number or text with SI prefix, e.g. "10k"` });

export const calcTools: Tool[] = [
	{
		name: 'calc_voltage_divider',
		description: 'Voltage divider (R1 top, R2 bottom). With vout_v: ideal resistor and the nearest E24/E96 pairs with their resulting Vout error. With r1_ohm and r2_ohm: Vout, current and power.',
		input: { type: 'object', properties: { vin_v: val('Input voltage, V'), vout_v: val('Target output, V'), r1_ohm: val('Top resistor, Ω'), r2_ohm: val('Bottom resistor, Ω (default 10k when solving)'), series: { type: 'string', enum: ['E24', 'E96'] } }, required: ['vin_v'] },
		async run(_ctx, input) { return voltageDivider(input); },
	},
	{
		name: 'calc_feedback_divider',
		description: 'Feedback resistors of an adjustable LDO/buck/boost from its Vref: Vout = Vref × (1 + Rtop/Rbottom). Ideal Rtop and nearest E96/E24 pairs with Vout error.',
		input: { type: 'object', properties: { vout_v: val('Target output, V'), vref_v: val('Feedback reference from the datasheet, V'), r_bottom_ohm: val('Bottom resistor, Ω (default 10k)'), series: { type: 'string', enum: ['E96', 'E24'] } }, required: ['vout_v', 'vref_v'] },
		async run(_ctx, input) { return feedbackDivider(input); },
	},
	{
		name: 'calc_filter',
		description: 'RC low/high-pass corner (fc = 1/2πRC) or LC resonance (f0 = 1/2π√LC). Give two of the three values to get the third.',
		input: { type: 'object', properties: { type: { type: 'string', enum: ['rc', 'lc'] }, r_ohm: val('Resistance, Ω'), l_h: val('Inductance, H, e.g. "10uH"'), c_f: val('Capacitance, F, e.g. "100nF"'), f_hz: val('Frequency, Hz') }, required: ['type'] },
		async run(_ctx, input) { return filterCutoff(input); },
	},
	{
		name: 'calc_led_resistor',
		description: 'LED series resistor: E24 value at or above the ideal, actual current, resistor power and the package rating to use.',
		input: { type: 'object', properties: { supply_v: val('Supply, V'), vf_v: val('LED forward voltage at the target current, V'), current_a: val('Target current, A, e.g. "10mA"'), count: num('LEDs in series (default 1)') }, required: ['supply_v', 'vf_v', 'current_a'] },
		async run(_ctx, input) { return ledResistor(input); },
	},
	{
		name: 'calc_trace_current',
		description: 'PCB trace width for a current, or current capacity of a width: IPC-2152 (design value, curve fit to the universal chart) and IPC-2221 (legacy, for comparison).',
		input: { type: 'object', properties: { current_a: val('Current (DC/RMS), A'), width_mm: num('Trace width, mm'), temp_rise_c: num('Allowed temperature rise, °C (default 10)'), copper_oz: num('Copper weight, oz (default 1)'), layer: { type: 'string', enum: ['external', 'internal'] } } },
		async run(_ctx, input) { return traceCurrent(input); },
	},
	{
		name: 'calc_via_current',
		description: 'Current capacity and resistance of one plated via from hole size and plating, and how many vias a current needs.',
		input: { type: 'object', properties: { hole_mm: num('Finished hole diameter, mm'), plating_um: num('Barrel plating, µm (default 20)'), length_mm: num('Via length = board thickness, mm (default 1.6)'), temp_rise_c: num('Allowed rise, °C (default 10)'), current_a: val('Current to carry, A') }, required: ['hole_mm'] },
		async run(_ctx, input) { return viaCurrent(input); },
	},
	{
		name: 'calc_crystal_caps',
		description: 'Crystal load capacitors: C = 2 (CL − Cstray), nearest E24 value and the resulting load.',
		input: { type: 'object', properties: { cl_pf: num('Crystal load capacitance from its datasheet, pF'), cstray_pf: num('Stray capacitance, pF (default 3)') }, required: ['cl_pf'] },
		async run(_ctx, input) { return crystalCaps(input); },
	},
	{
		name: 'calc_regulator_thermal',
		description: 'Regulator power dissipation and junction temperature from θJA: linear (dropout × current + Iq) or switching (from efficiency). Returns Tj, margin and max ambient.',
		input: { type: 'object', properties: { topology: { type: 'string', enum: ['linear', 'switching'] }, vin_v: val('Input, V'), vout_v: val('Output, V'), iout_a: val('Load current, A'), iq_ma: num('Linear: ground current, mA'), efficiency_pct: num('Switching: efficiency at this load, %'), theta_ja_c_per_w: num('θJA, °C/W'), ambient_c: num('Ambient, °C (default 25)'), tj_max_c: num('Max junction, °C (default 125)') }, required: ['topology', 'vin_v', 'vout_v', 'iout_a', 'theta_ja_c_per_w'] },
		async run(_ctx, input) { return regulatorThermal(input); },
	},
	{
		name: 'calc_microstrip',
		description: 'Approximate surface microstrip impedance (IPC-2141), single-ended or edge-coupled differential (give spacing_mm): impedance of a width, or the width for a target. JLCPCB\'s impedance calculator with the real stackup is the authority.',
		input: { type: 'object', properties: { height_mm: num('Dielectric thickness to the reference plane, mm'), er: num('Dielectric constant (default 4.4)'), thickness_mm: num('Copper thickness, mm (default 0.035)'), width_mm: num('Trace width, mm'), spacing_mm: num('Differential: edge-to-edge gap, mm'), target_ohm: num('Target impedance (Z0, or Zdiff with spacing_mm), Ω') }, required: ['height_mm'] },
		async run(_ctx, input) { return microstripImpedance(input); },
	},
];
