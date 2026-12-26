import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const seen = new Map<string, object | undefined>();
export function giftSample(id: string): object | undefined {
	if (!seen.has(id)) {
		const file = [join(import.meta.dirname, 'gifts'), join(import.meta.dirname, '../../gifts')].map(d => join(d, `${id}.json`)).find(f => existsSync(f));
		seen.set(id, file ? { ...JSON.parse(readFileSync(file, 'utf8')) as object, notes: [], text: undefined } : undefined);
	}
	return seen.get(id);
}
