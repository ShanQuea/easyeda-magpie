import type { Component, Pin, Quantity, Severity } from '@jlc-magpie/model';
import { parseQuantity } from '@jlc-magpie/model';

export interface RuleConfig {
	severity?: Severity;
	options?: Record<string, unknown>;
}

export type PinRole = 'supply' | 'power-out' | 'ground' | 'internal-bypass' | 'feedback' | 'switch' | 'enable' | 'analog' | 'clock' | 'nc';

export interface RegulatorFactConfig {
	topology?: 'linear' | 'switching';
	inputNet?: string;
	outputNet?: string;
	feedbackNet?: string;
	vref?: string | number;
	vout?: string | number;
}

export interface ComponentFactConfig {
	regulator?: false | RegulatorFactConfig;
	pinRoles?: Record<string, PinRole>;
}

export interface MagpieConfig {
	rails?: Record<string, string | number>;
	/** 额外的地网络名 */
	groundNets?: string[];
	loads?: Record<string, string | number | { typ: string | number; peak?: string | number }>;
	currents?: Record<string, string | number>;
	components?: Record<string, ComponentFactConfig>;
	rules?: Record<string, false | RuleConfig>;
	/** 要忽略的 finding 指纹 */
	ignore?: string[];
}

export interface ResolvedRegulatorFact {
	topology?: 'linear' | 'switching';
	inputNet?: string;
	outputNet?: string;
	feedbackNet?: string;
	vref?: Quantity;
	vout?: Quantity;
}

export interface ResolvedComponentFact {
	regulator?: false | ResolvedRegulatorFact;
	pinRoles: Map<string, PinRole>;
}

export interface ResolvedConfig {
	rails: Map<string, Quantity>;
	groundNets: Set<string>;
	loads: Map<string, { typ: number; peak: number }>;
	currents: Map<string, number>;
	components: Map<string, ResolvedComponentFact>;
	rules: Record<string, false | RuleConfig>;
	ignore: Set<string>;
}

const PIN_ROLES = new Set<PinRole>(['supply', 'power-out', 'ground', 'internal-bypass', 'feedback', 'switch', 'enable', 'analog', 'clock', 'nc']);

export class ConfigError extends Error {
	override name = 'ConfigError';
}

export function resolveConfig(config: MagpieConfig = {}): ResolvedConfig {
	const rails = new Map<string, Quantity>();
	for (const [net, v] of Object.entries(config.rails ?? {})) {
		const q = typeof v === 'number' ? { value: v, unit: 'V' as const } : parseQuantity(v, 'V');
		if (!q)
			throw new ConfigError(`rails.${net} 不是合法电压：${String(v)}`);
		rails.set(net, q);
	}
	const loads = new Map<string, { typ: number; peak: number }>();
	for (const [key, v] of Object.entries(config.loads ?? {})) {
		const pair = typeof v === 'object' ? v : { typ: v };
		const typ = current(pair.typ);
		const peak = pair.peak === undefined ? typ : current(pair.peak);
		if (typ === undefined || peak === undefined)
			throw new ConfigError(`loads.${key} 不是合法电流：${JSON.stringify(v)}`);
		loads.set(key, { typ, peak });
	}
	const currents = new Map<string, number>();
	for (const [net, v] of Object.entries(config.currents ?? {})) {
		const amps = current(v);
		if (amps === undefined)
			throw new ConfigError(`currents.${net} 不是合法电流：${JSON.stringify(v)}`);
		currents.set(net, amps);
	}
	const components = new Map<string, ResolvedComponentFact>();
	for (const [key, raw] of Object.entries(config.components ?? {})) {
		if (!raw || typeof raw !== 'object')
			throw new ConfigError(`components.${key} 必须是对象`);
		let regulator: ResolvedComponentFact['regulator'];
		if (raw.regulator === false) {
			regulator = false;
		}
		else if (raw.regulator !== undefined) {
			if (!raw.regulator || typeof raw.regulator !== 'object')
				throw new ConfigError(`components.${key}.regulator 必须是 false 或对象`);
			const r = raw.regulator;
			if (r.topology !== undefined && r.topology !== 'linear' && r.topology !== 'switching')
				throw new ConfigError(`components.${key}.regulator.topology 必须是 linear 或 switching`);
			const vref = r.vref === undefined ? undefined : voltage(r.vref, `components.${key}.regulator.vref`);
			const vout = r.vout === undefined ? undefined : voltage(r.vout, `components.${key}.regulator.vout`);
			regulator = {
				...r.topology && { topology: r.topology },
				...r.inputNet && { inputNet: String(r.inputNet).trim() },
				...r.outputNet && { outputNet: String(r.outputNet).trim() },
				...r.feedbackNet && { feedbackNet: String(r.feedbackNet).trim() },
				...vref && { vref },
				...vout && { vout },
			};
		}
		const pinRoles = new Map<string, PinRole>();
		for (const [pin, role] of Object.entries(raw.pinRoles ?? {})) {
			if (!PIN_ROLES.has(role))
				throw new ConfigError(`components.${key}.pinRoles.${pin} 不是合法引脚角色：${String(role)}`);
			pinRoles.set(pin.trim(), role);
		}
		components.set(key.trim(), { ...regulator !== undefined && { regulator }, pinRoles });
	}
	return {
		rails,
		loads,
		currents,
		groundNets: new Set(config.groundNets ?? []),
		components,
		rules: config.rules ?? {},
		ignore: new Set(config.ignore ?? []),
	};
}

export function componentFact(config: ResolvedConfig, component: Pick<Component, 'ref' | 'lcsc' | 'mpn'>): ResolvedComponentFact | undefined {
	if (!config.components.size)
		return undefined;
	const keys = [component.ref, component.lcsc?.toUpperCase(), component.mpn?.toUpperCase()].filter((k): k is string => !!k);
	const matched: ResolvedComponentFact[] = [];
	for (const [rawKey, fact] of config.components) {
		const upper = rawKey.toUpperCase();
		if (rawKey === component.ref || (component.lcsc && upper === component.lcsc.toUpperCase()) || (component.mpn && upper === component.mpn.toUpperCase()))
			matched.push(fact);
	}
	if (!matched.length && !keys.some(k => config.components.has(k)))
		return undefined;
	const ordered = [
		...[...config.components].filter(([k]) => component.mpn && k.toUpperCase() === component.mpn.toUpperCase()).map(([, v]) => v),
		...[...config.components].filter(([k]) => component.lcsc && k.toUpperCase() === component.lcsc.toUpperCase()).map(([, v]) => v),
		...config.components.has(component.ref) ? [config.components.get(component.ref)!] : [],
	];
	if (!ordered.length)
		return undefined;
	let regulator: ResolvedComponentFact['regulator'];
	const pinRoles = new Map<string, PinRole>();
	for (const item of ordered) {
		if (item.regulator !== undefined)
			regulator = item.regulator === false || !regulator ? item.regulator : { ...regulator, ...item.regulator };
		for (const [pin, role] of item.pinRoles)
			pinRoles.set(pin, role);
	}
	return { ...regulator !== undefined && { regulator }, pinRoles };
}

export function pinRoleOf(config: ResolvedConfig, component: Pick<Component, 'ref' | 'lcsc' | 'mpn'>, pin: Pick<Pin, 'number' | 'name'>): PinRole | undefined {
	const fact = componentFact(config, component);
	if (!fact?.pinRoles.size)
		return undefined;
	if (fact.pinRoles.has(pin.number))
		return fact.pinRoles.get(pin.number);
	if (fact.pinRoles.has(pin.name))
		return fact.pinRoles.get(pin.name);
	for (const [key, role] of fact.pinRoles) {
		if (key.toUpperCase() === pin.name.toUpperCase())
			return role;
	}
	return undefined;
}

function voltage(v: string | number, label: string): Quantity {
	const q = typeof v === 'number' ? { value: v, unit: 'V' as const } : parseQuantity(v, 'V');
	if (!q)
		throw new ConfigError(`${label} 不是合法电压：${String(v)}`);
	return q;
}

function current(v: string | number): number | undefined {
	return typeof v === 'number' ? v : parseQuantity(v, 'A')?.value;
}
