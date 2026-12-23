import type { DesignHost } from '@jlc-magpie/agent';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

type Pins = Awaited<ReturnType<NonNullable<DesignHost['partPins']>>>;
const KEEP = 30 * 86_400_000;

export function cachePins(read: (lcsc: string) => Promise<Pins>, file = join(homedir(), '.magpie', 'cache', 'pins.json'), now = Date.now): (lcsc: string) => Promise<Pins> {
	let known: Record<string, { at: number; pins: Pins }>;
	const load = () => {
		try {
			known ??= JSON.parse(readFileSync(file, 'utf8'));
		}
		catch {
			known ??= {};
		}
		return known;
	};
	return async (lcsc) => {
		const hit = Object.hasOwn(load(), lcsc) ? load()[lcsc] : undefined;
		if (hit?.pins?.length && now() - hit.at < KEEP)
			return hit.pins;
		const pins = await read(lcsc);
		if (pins.length) {
			load()[lcsc] = { at: now(), pins };
			try {
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(`${file}.tmp`, JSON.stringify(known));
				renameSync(`${file}.tmp`, file);
			}
			catch {
				// 记不下来只是下次慢一点
			}
		}
		return pins;
	};
}
