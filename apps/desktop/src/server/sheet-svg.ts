type Box = [x0: number, y0: number, x1: number, y1: number];

const plain = (piece: string) => piece.replace(/<[^>]+>/g, '').replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>').trim();

function pieces(svg: string): string[] {
	const start = svg.indexOf('>', svg.indexOf('class="shapeBox"')) + 1;
	const out: string[] = [];
	let depth = 0;
	let from = start;
	for (const m of svg.slice(start).matchAll(/<(\/?)[a-z][^>]*>/gi)) {
		const end = start + m.index + m[0].length;
		if (m[1]) {
			if (--depth < 0)
				break;
		}
		else if (!m[0].endsWith('/>')) {
			depth++;
		}
		if (depth === 0) {
			out.push(svg.slice(from, end));
			from = end;
		}
	}
	return out;
}

/** 元素在哪：拿它写着的第一个坐标 */
function spot(piece: string): [number, number] | undefined {
	const n = String.raw`(-?[\d.]+)`;
	const at = [
		new RegExp(String.raw`<(?:rect|text|image)\b[^>]*?\sx="${n}"[^>]*?\sy="${n}"`),
		new RegExp(String.raw`<circle\b[^>]*?\scx="${n}"[^>]*?\scy="${n}"`),
		new RegExp(String.raw`\spoints="${n}[ ,]+${n}`),
		new RegExp(String.raw`\sd="\s*M\s*${n}[ ,]+${n}`),
	].map(re => re.exec(piece)).filter(m => m !== null).sort((a, b) => a.index - b.index)[0];
	return at && [Number(at[1]), Number(at[2])];
}

function extent(piece: string): Box[] {
	const boxes: Box[] = [];
	for (const m of piece.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)) {
		const get = (name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(m[1]!)?.[1];
		const [x, y, size] = [Number(get('x')), Number(get('y')), Number(/font-size:([\d.]+)/.exec(m[1]!)?.[1] ?? 10)];
		if (!Number.isFinite(x) || !Number.isFinite(y))
			continue;
		const wide = [...plain(m[2]!)].reduce((n, c) => n + (c > '\u2E80' ? 1 : 0.68), 0) * size;
		const anchor = get('text-anchor');
		const left = anchor === 'end' ? wide : anchor === 'middle' ? wide / 2 : 0;
		// 转过的字算成竖的
		const turned = /rotate\(\s*(-?[\d.]+)/.exec(m[1]!)?.[1];
		boxes.push(turned && Math.abs(Number(turned)) % 180 === 90 ? [x - size, y - wide, x + size, y + wide] : [x - left, y - size, x - left + wide, y + size * 0.4]);
	}
	for (const m of piece.matchAll(/\spoints="([^"]+)"/g)) {
		const v = m[1]!.trim().split(/[ ,]+/).map(Number);
		for (let i = 0; i + 1 < v.length; i += 2)
			boxes.push([v[i]!, v[i + 1]!, v[i]!, v[i + 1]!]);
	}
	const at = !boxes.length && spot(piece);
	return at ? [[at[0], at[1], at[0], at[1]]] : boxes;
}

/** 功能块的黑色外框 */
function frameOf(piece: string): Box | undefined {
	const points = /<polyline style="[^"]*stroke:#000000[^"]*" points="([^"]+)"/.exec(piece)?.[1]?.trim().split(/[ ,]+/).map(Number);
	if (points?.length !== 10 || points[0] !== points[8] || points[1] !== points[9])
		return undefined;
	const xs = points.filter((_, i) => i % 2 === 0);
	const ys = points.filter((_, i) => i % 2 === 1);
	const box: Box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
	return box[2] - box[0] > 60 && box[3] - box[1] > 60 ? box : undefined;
}

const wrap = ([x0, y0, x1, y1]: Box, body: string[]) => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="${x0} ${y0} ${x1 - x0} ${y1 - y0}" width="${x1 - x0}" height="${y1 - y0}"><style>*{stroke-linejoin:round;stroke-linecap:round}</style>${body.join('')}</svg>`;

export function cutBlocks(svg: string): Array<{ title: string; svg: string }> {
	const all = pieces(svg).filter(p => !p.startsWith('<g c_partid="sheet"')).map(p => ({ p, at: spot(p), frame: frameOf(p) }));
	return all.flatMap(({ frame }) => {
		if (!frame)
			return [];
		const [x0, y0, x1, y1] = frame;
		const inside = all.filter(e => !e.frame && e.at && e.at[0] >= x0 && e.at[0] <= x1 && e.at[1] >= y0 && e.at[1] <= y1);
		const title = inside.find(e => /^<text[^>]*font-weight:bold/.test(e.p) && /^\d+\.\s/.test(plain(e.p)));
		if (!title)
			return [];
		const body = inside.filter(e => e !== title);
		const boxes = body.flatMap(e => extent(e.p));
		const side = (k: number, pick: (...n: number[]) => number) => pick(...boxes.map(b => b[k]!));
		const edge = 12;
		const tight: Box = [side(0, Math.min) - edge, side(1, Math.min) - edge, side(2, Math.max) + edge, side(3, Math.max) + edge];
		return [{ title: plain(title.p).replace(/^\d+\.\s*/, ''), svg: wrap(tight, body.map(e => e.p)) }];
	});
}

export function blockAt(svg: string, title: string): [x: number, y: number, w: number, h: number] | undefined {
	const [vx, vy, vw, vh] = /\sviewBox="([^"]+)"/.exec(svg)?.[1]?.split(/[ ,]+/).map(Number) ?? [];
	if (!vw || !vh)
		return undefined;
	const all = pieces(svg);
	const name = all.find(p => /^<text[^>]*font-weight:bold/.test(p) && plain(p) === title);
	const at = name ? spot(name) : undefined;
	const box = at && all.map(frameOf).find(f => f && at[0] >= f[0] && at[0] <= f[2] && at[1] >= f[1] && at[1] <= f[3]);
	return box && [(box[0] - vx!) / vw, (box[1] - vy!) / vh, (box[2] - box[0]) / vw, (box[3] - box[1]) / vh];
}

export function tightSheet(svg: string): string {
	const frames = pieces(svg).map(frameOf).filter(f => !!f);
	if (!frames.length)
		return svg;
	const side = (k: number, pick: (...n: number[]) => number) => pick(...frames.map(f => f[k]!));
	const [x, y, r, b] = [side(0, Math.min) - 15, side(1, Math.min) - 15, side(2, Math.max) + 15, side(3, Math.max) + 15];
	return svg.replace(/<svg\b[^>]*>/, tag => tag.replace(/\sviewBox="[^"]*"/, ` viewBox="${x} ${y} ${r - x} ${b - y}"`).replace(/\swidth="[^"]*"/, ` width="${r - x}"`).replace(/\sheight="[^"]*"/, ` height="${b - y}"`));
}

export function cleanSheet(svg: string): string {
	return svg.replace(/<rect [^>]*fill="url\(#gridPattern\)"[^>]*\/>/, '');
}
