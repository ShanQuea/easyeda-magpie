import type { Component, ComponentKind, PartClass, Pin, Quantity, Snapshot, Unit } from '@jlc-magpie/model';
import { parseQuantity, SNAPSHOT_SCHEMA_VERSION } from '@jlc-magpie/model';

export interface JlcNetlist {
	version: string;
	projectId?: string;
	components: Record<string, JlcNetlistComponent>;
}

export interface JlcNetlistComponent {
	props: Record<string, string | undefined>;
	pinInfoMap?: Record<string, { name: string; number: string; net: string }>;
}

export class SourceError extends Error {
	override name = 'SourceError';
}

// 工具内部字段，对审查没有意义
const META_KEYS = new Set([
	'Add into BOM',
	'Convert to PCB',
	'Device',
	'Footprint',
	'Symbol',
	'PCB Layer',
	'Unique ID',
	'Reuse Block',
	'Group ID',
	'Channel ID',
	'3D Model',
	'3D Model Title',
	'3D Model Transform',
	'DeviceName',
	'FootprintName',
	'Name',
	'Designator',
	'Manufacturer',
	'Manufacturer Part',
	'Supplier',
	'Supplier Part',
	'Supplier Footprint',
	'JLCPCB Part Class',
	'Datasheet',
	'Description',
	'LCSC Part Name',
]);

const PREFIX_KIND: Array<[RegExp, ComponentKind]> = [
	[/^LED$/, 'led'],
	[/^FB$/, 'ferrite'],
	[/^(SW|K|S|KEY|BTN)$/, 'switch'],
	[/^([JPH]|CN|JP|USB|CON|XS)$/, 'connector'],
	[/^(U|IC|N)$/, 'ic'],
	[/^R$/, 'resistor'],
	[/^C$/, 'capacitor'],
	[/^L$/, 'inductor'],
	[/^D$/, 'diode'],
	[/^Q$/, 'transistor'],
	[/^F$/, 'fuse'],
	[/^(X|Y)$/, 'crystal'],
];

const VALUE_UNIT: Partial<Record<ComponentKind, Unit>> = {
	resistor: 'Ω',
	capacitor: 'F',
	inductor: 'H',
	ferrite: 'Ω',
	crystal: 'Hz',
};

export function parseJlcNetlist(input: string | unknown, boardName?: string): Snapshot {
	const raw = typeof input === 'string' ? parseJson(input) : input;
	if (!isNetlist(raw))
		throw new SourceError('不是嘉立创EDA专业版网表（缺少 components）');

	const components = Object.values(raw.components)
		.map(toComponent)
		.sort((a, b) => compareRef(a.ref, b.ref));

	return {
		schemaVersion: SNAPSHOT_SCHEMA_VERSION,
		source: {
			tool: 'jlceda',
			format: `jlceda-netlist@${raw.version}`,
			projectId: raw.projectId,
			boardName,
		},
		components,
	};
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text.replace(/^\uFEFF/, ''));
	}
	catch (e) {
		throw new SourceError(`网表不是合法 JSON：${(e as Error).message}`);
	}
}

function isNetlist(v: unknown): v is JlcNetlist {
	return typeof v === 'object' && v !== null && typeof (v as JlcNetlist).components === 'object';
}

function toComponent(raw: JlcNetlistComponent): Component {
	const p = raw.props;
	const ref = p.Designator ?? p['Unique ID'] ?? '?';
	const params: Record<string, string> = {};
	for (const [k, v] of Object.entries(p)) {
		if (v !== undefined && v !== '' && v !== '-' && !META_KEYS.has(k))
			params[k] = v;
	}

	const kind = detectKind(ref, params, p);
	return {
		ref,
		kind: kind === 'inductor' && looksLikeFerrite(params) ? 'ferrite' : kind,
		value: parseValue(kind, valueText(p)),
		mpn: p['Manufacturer Part'] || undefined,
		manufacturer: p.Manufacturer || undefined,
		lcsc: p['Supplier Part'] || undefined,
		partClass: toPartClass(p['JLCPCB Part Class']),
		footprint: p['Supplier Footprint'] || p.FootprintName || undefined,
		datasheet: p.Datasheet || undefined,
		description: p['LCSC Part Name'] || p.Description || undefined,
		inBom: p['Add into BOM'] !== 'no',
		inPcb: p['Convert to PCB'] !== 'no',
		...'Footprint' in p && { hasFootprint: !!p.Footprint },
		params,
		pins: Object.values(raw.pinInfoMap ?? {}).map(toPin),
	};
}

function toPin(raw: { name: string; number: string; net: string }): Pin {
	return { number: raw.number, name: raw.name, net: raw.net || undefined };
}

const CONNECTOR_FOOTPRINT = /^(?:HDR|CONN|USB|TYPE-?C|MICRO-?USB|JST|XH|PH|ZH|SH|PZ|FPC|FFC|IDC|RJ\d*|DC|SIM|TF|SD|KF\d*|WAFER|XT\d+|AUDIO|BOX)[-_]/i;

function detectKind(ref: string, params: Record<string, string>, props: Record<string, string | undefined>): ComponentKind {
	const prefix = /^[A-Z]+/i.exec(ref)?.[0].toUpperCase() ?? '';
	const hit = PREFIX_KIND.find(([re]) => re.test(prefix));
	const footprint = props.FootprintName ?? '';
	if (hit?.[1] !== 'connector' && (params['Connector Type'] || params['Number of Contacts']
		|| (!hit && CONNECTOR_FOOTPRINT.test(footprint)) || (hit?.[1] === 'ic' && /^HDR[-_]/i.test(footprint)))) {
		return 'connector';
	}
	if (hit)
		return hit[1];
	return params['Voltage Rating'] && params.Value?.endsWith('F') ? 'capacitor' : 'other';
}

function looksLikeFerrite(params: Record<string, string>): boolean {
	return /Ω/.test(params.Value ?? '') || /磁珠|ferrite/i.test(params.Type ?? '');
}

function parseValue(kind: ComponentKind, text: string | undefined): Quantity | undefined {
	const unit = VALUE_UNIT[kind];
	return unit ? parseQuantity(text, unit) : undefined;
}

const DESCRIPTION_VALUE = /(?:阻值|容值|电感值|感值|Resistance|Capacitance|Inductance)\s*[:：]\s*([^;；]+)/i;

function valueText(p: Record<string, string | undefined>): string | undefined {
	if (p.Value)
		return p.Value;
	if (p.Name && !p.Name.startsWith('='))
		return p.Name;
	return DESCRIPTION_VALUE.exec(p.Description ?? p['LCSC Part Name'] ?? '')?.[1]?.trim();
}

function toPartClass(raw: string | undefined): PartClass {
	if (!raw)
		return 'unknown';
	const s = raw.toLowerCase();
	if (s.includes('preferred') || s.includes('优选'))
		return 'preferred';
	if (s.includes('basic') || s.includes('基础'))
		return 'basic';
	if (s.includes('extend') || s.includes('扩展'))
		return 'extended';
	return 'unknown';
}

/** R2 < R10，按前缀再按数字排 */
export function compareRef(a: string, b: string): number {
	return a.localeCompare(b, 'en', { numeric: true });
}
