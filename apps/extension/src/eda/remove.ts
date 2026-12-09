import { log } from './log';

export interface Deletable {
	delete: (ids: string[]) => Promise<boolean>;
}

const WAITS = [0, 300, 800];

export async function removeConfirmed(api: Deletable, ids: string[], list: () => Promise<string[]>, what = '图元'): Promise<string[]> {
	let left = [...new Set(ids)];
	const stillThere = async (candidates: string[]): Promise<string[]> => {
		const now = await list().then(all => new Set(all)).catch(() => undefined);
		return now ? candidates.filter(id => now.has(id)) : candidates;
	};
	for (const [attempt, wait] of WAITS.entries()) {
		if (!left.length)
			return [];
		if (wait)
			await new Promise(resolve => setTimeout(resolve, wait));
		if (attempt < WAITS.length - 1) {
			const ok = await api.delete(left).catch(() => false);
			const after = await stillThere(left);
			left = ok && after === left ? [] : after;
		}
		else {
			const failed: string[] = [];
			for (const id of left) {
				if (!await api.delete([id]).catch(() => false))
					failed.push(id);
			}
			const after = await stillThere(left);
			left = after === left ? failed : after;
		}
		if (left.length)
			log(`delete ${what}: ${left.length} still there after attempt ${attempt + 1}`);
	}
	return left;
}
