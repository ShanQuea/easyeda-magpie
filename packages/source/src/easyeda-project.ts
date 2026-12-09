import type { LogDoc } from './easyeda-log';

function meta(doc: LogDoc): Record<string, any> | undefined {
	return doc.records.find(r => r.type === 'META')?.data;
}

export function mainBoard(docs: LogDoc[]): string | undefined {
	const boards = docs.filter(d => d.head.docType === 'BOARD');
	if (boards.length < 2)
		return undefined;
	const count = new Map<string, number>();
	const schOf = new Map(docs.filter(d => d.head.docType === 'SCH').map(d => [d.head.uuid, meta(d)?.board as string | undefined]));
	for (const page of docs.filter(d => d.head.docType === 'SCH_PAGE')) {
		const board = schOf.get(meta(page)?.schematic);
		if (board)
			count.set(board, (count.get(board) ?? 0) + page.records.filter(r => r.type === 'COMPONENT').length);
	}
	const best = boards.reduce((a, b) => (count.get(b.head.uuid!) ?? 0) > (count.get(a.head.uuid!) ?? 0) ? b : a);
	return meta(best)?.title;
}
