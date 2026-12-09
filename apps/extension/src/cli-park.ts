export const MAX_PARKED = 16;

export class Parking {
	private seq = 0;
	readonly parked = new Map<string, string>();

	/** 停一段文字，返回取它用的键 */
	park(caller: string, method: string, text: string): string {
		const prefix = `${caller || 'cli'}:`;
		for (const key of [...this.parked.keys()]) {
			if (key.startsWith(prefix))
				this.parked.delete(key);
		}
		while (this.parked.size >= MAX_PARKED)
			this.parked.delete(this.parked.keys().next().value!);
		const key = `${prefix}${method}-${++this.seq}`;
		this.parked.set(key, text);
		return key;
	}

	take(key: string, index: number, size: number): string {
		const text = this.parked.get(key);
		if (text === undefined)
			throw new Error(`Chunked result ${key} is gone`);
		if ((index + 1) * size >= text.length)
			this.parked.delete(key);
		return text.slice(index * size, (index + 1) * size);
	}
}
