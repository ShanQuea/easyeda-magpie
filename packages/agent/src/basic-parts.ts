import { chipPackage } from '@jlc-magpie/model';

const SERIES: Record<string, [prefix: string, suffix: string]> = {
	'0402': ['0402WGF', 'TCE'],
	'0603': ['0603WAF', 'T5E'],
	'0805': ['0805W8F', 'T5E'],
	'1206': ['1206W4F', 'T5E'],
};

export function uniRoyalCode(ohms: number): string | undefined {
	if (ohms === 0)
		return '0000';
	if (ohms < 1 || ohms >= 1e10)
		return undefined;
	if (ohms < 100) {
		const digits = (Math.round(ohms * 100) / 100).toPrecision(3).replace('.', 'R');
		return digits.includes('R') ? digits.padEnd(4, '0') : `${digits}R`;
	}
	const exponent = Math.floor(Math.log10(ohms)) - 2;
	const significand = Math.round(ohms / 10 ** exponent);
	return significand >= 1000 ? `${significand / 10}${exponent + 1}` : `${significand}${exponent}`;
}

export function basicResistorMpn(ohms: number, footprint: string | undefined): string | undefined {
	const series = SERIES[chipPackage(footprint) ?? ''];
	const code = uniRoyalCode(ohms);
	return series && code ? `${series[0]}${code}${series[1]}` : undefined;
}
