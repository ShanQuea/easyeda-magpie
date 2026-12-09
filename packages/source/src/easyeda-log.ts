export interface LogRecord {
	type: string;
	id: string;
	ticket: number;
	data: Record<string, any>;
}

export interface LogDoc {
	head: { docType?: string; uuid?: string; [key: string]: unknown };
	records: LogRecord[];
}

const DELETED = Object.freeze({ __deleted: true }) as Record<string, any>;

export function readLog(text: string): LogDoc[] {
	const docs: LogDoc[] = [];
	let latest: Map<string, LogRecord> | undefined;
	const finish = () => {
		if (latest)
			docs[docs.length - 1]!.records = [...latest.values()].filter(r => r.data !== DELETED);
	};
	for (const raw of text.split('\n')) {
		const line = raw.trimEnd().replace(/\|$/, '');
		const sep = line.indexOf('||');
		if (sep < 0)
			continue;
		let outer: any;
		let data: any;
		try {
			outer = JSON.parse(line.slice(0, sep));
			const body = line.slice(sep + 2);
			data = body === '' || body === '""' ? DELETED : JSON.parse(body);
		}
		catch {
			continue;
		}
		if (outer.type === 'DOCHEAD') {
			finish();
			docs.push({ head: data === DELETED ? {} : data, records: [] });
			latest = new Map();
			continue;
		}
		if (!latest || typeof outer.type !== 'string')
			continue;
		const key = `${outer.type}\0${outer.id}`;
		const prev = latest.get(key);
		const ticket = Number(outer.ticket) || 0;
		if (prev && prev.ticket > ticket)
			continue;
		if (prev)
			latest.delete(key);
		latest.set(key, { type: outer.type, id: String(outer.id), ticket, data: data === DELETED ? DELETED : (data ?? {}) });
	}
	finish();
	return docs;
}

export function keyedId(id: string): string[] {
	try {
		const parsed = JSON.parse(id);
		return Array.isArray(parsed) ? parsed.map(String) : [id];
	}
	catch {
		return [id];
	}
}
