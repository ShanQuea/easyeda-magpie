export interface PdfTextItem {
	str: string;
	transform: number[];
	width: number;
	height: number;
}

interface Piece { text: string; x: number; y: number; w: number; h: number }

const CJK = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;

export function pdfLines(items: readonly unknown[], pageWidth: number): string[] {
	const pieces: Piece[] = [];
	const turned: string[] = [];
	for (const item of items as PdfTextItem[]) {
		if (typeof item?.str !== 'string' || !item.str.trim() || !Array.isArray(item.transform))
			continue;
		const [a = 0, b = 0, , , x = 0, y = 0] = item.transform;
		// 竖着印的（图的坐标轴名）不参与排行
		if (Math.abs(b) > Math.abs(a)) {
			turned.push(item.str.trim());
			continue;
		}
		pieces.push({ text: item.str, x, y, w: item.width, h: item.height || Math.hypot(a, b) || 8 });
	}
	const lines = columns(pieces, pageWidth).flatMap(group => rowsOf(group).map(joined).filter(Boolean));
	return turned.length ? [...lines, turned.join(' ')] : lines;
}

function columns(pieces: Piece[], width: number): Piece[][] {
	const middle = width / 2;
	let left = 0;
	let right = 0;
	let across = 0;
	for (const row of rowsOf(pieces)) {
		let from = row[0]!.x;
		let to = from;
		const close = () => {
			const long = to - from > width * 0.25 && to - from < width * 0.52;
			if (from < middle - 6 && to > middle + 6)
				across++;
			else if (long && to <= middle + 6)
				left++;
			else if (long)
				right++;
		};
		for (const p of row) {
			if (p.x - to > p.h && to > from) {
				close();
				from = p.x;
			}
			to = Math.max(to, p.x + p.w);
		}
		close();
	}
	if (left < 8 || right < 8 || across > (left + right) * 0.25)
		return [pieces];
	const side = (p: Piece) => p.x < middle - 6 && p.x + p.w > middle + 6 ? 0 : p.x + p.w / 2 < middle ? 1 : 2;
	return [0, 1, 2].map(n => pieces.filter(p => side(p) === n));
}

function rowsOf(pieces: Piece[]): Piece[][] {
	const out: Piece[][] = [];
	let base: Piece | undefined;
	for (const p of [...pieces].sort((a, b) => b.y - a.y)) {
		if (!base || Math.abs(base.y - p.y) > 0.45 * Math.max(base.h, p.h)) {
			out.push([]);
			base = undefined;
		}
		out.at(-1)!.push(p);
		if (!base || p.h > base.h)
			base = p;
	}
	return out.map(row => row.sort((a, b) => a.x - b.x));
}

function repeated(last: Piece, next: Piece): number {
	if (last.x + last.w - next.x < 0.2 * next.h)
		return 0;
	for (let n = Math.min(last.text.length, next.text.length - 1); n > 0; n--) {
		if (last.text.endsWith(next.text.slice(0, n)))
			return n;
	}
	return 0;
}

function joined(row: Piece[]): string {
	let text = '';
	const kept: Piece[] = [];
	for (const p of row) {
		// 同一个字错开一点再印一遍，是加粗
		if (kept.slice(-3).some(k => k.text === p.text && Math.abs(p.x - k.x) < 0.3 * k.h))
			continue;
		const last = kept.at(-1);
		if (last) {
			const gap = p.x - (last.x + last.w);
			const h = Math.max(last.h, p.h);
			const tight = CJK.test(last.text.at(-1)!) || CJK.test(p.text[0]!) ? 0.35 : 0.15;
			// 表格里挤在一起的两个数，不能连成一个
			const numbers = last.text.length > 2 && p.text.length > 2 && /\d$/.test(last.text) && /^[-±]?\d/.test(p.text);
			text += gap > 1.6 * h ? ' | ' : gap > tight * h || numbers ? ' ' : '';
		}
		text += last ? p.text.slice(repeated(last, p)) : p.text;
		kept.push(p);
	}
	return text.replace(/\s+/g, ' ').replace(/(?: \| ?)+$/, '').trim();
}
