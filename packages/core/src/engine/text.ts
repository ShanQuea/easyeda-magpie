import type { Locale, Localized } from '@jlc-magpie/model';
import type { TextParam } from './types';

export function fill(template: Localized, params: Record<string, TextParam> = {}): Localized {
	const apply = (s: string, locale: Locale) => s.replace(/\{(\w+)\}/g, (m, key: string) => {
		const v = params[key];
		if (v === undefined)
			return m;
		return typeof v === 'object' ? v[locale] : String(v);
	});
	return { zh: apply(template.zh, 'zh'), en: apply(template.en, 'en') };
}

export function hash(text: string): string {
	let h = 0x811C9DC5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return (h >>> 0).toString(16).padStart(8, '0');
}
