export type Pt = [number, number];

export interface Mask {
	width: number;
	height: number;
	data: Uint8Array;
	res: number;
	origin: Pt;
}

export type PresetShape = 'heart' | 'circle' | 'ellipse' | 'star' | 'polygon' | 'rounded-rect' | 'cloud' | 'cat' | 'drop';

export const PRESET_SHAPES: PresetShape[] = ['heart', 'circle', 'ellipse', 'star', 'polygon', 'rounded-rect', 'cloud', 'cat', 'drop'];

export interface ShapeOptions {
	/** 外接宽度 mm */
	width: number;
	height?: number;
	points?: number;
	cornerRadius?: number;
}

const dist = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const round3 = (v: number) => Math.round(v * 1000) / 1000;

export function area(poly: Pt[]): number {
	let sum = 0;
	for (let i = 0; i < poly.length; i++) {
		const [x1, y1] = poly[i]!;
		const [x2, y2] = poly[(i + 1) % poly.length]!;
		sum += x1 * y2 - x2 * y1;
	}
	return sum / 2;
}

/** 多边形的面积重心 */
export function centroid(poly: Pt[]): Pt {
	let a = 0;
	let x = 0;
	let y = 0;
	for (let i = 0; i < poly.length; i++) {
		const [x1, y1] = poly[i]!;
		const [x2, y2] = poly[(i + 1) % poly.length]!;
		const cross = x1 * y2 - x2 * y1;
		a += cross;
		x += (x1 + x2) * cross;
		y += (y1 + y2) * cross;
	}
	if (Math.abs(a) < 1e-12)
		return [poly.reduce((s, p) => s + p[0], 0) / poly.length, poly.reduce((s, p) => s + p[1], 0) / poly.length];
	return [x / (3 * a), y / (3 * a)];
}

export function perimeter(poly: Pt[]): number {
	let sum = 0;
	for (let i = 0; i < poly.length; i++)
		sum += dist(poly[i]!, poly[(i + 1) % poly.length]!);
	return sum;
}

export function bbox(poly: Pt[]): [number, number, number, number] {
	const xs = poly.map(p => p[0]);
	const ys = poly.map(p => p[1]);
	return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

export function pointInPolygon([x, y]: Pt, poly: Pt[]): boolean {
	let inside = false;
	for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
		const [xi, yi] = poly[i]!;
		const [xj, yj] = poly[j]!;
		if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi)
			inside = !inside;
	}
	return inside;
}

export function normalize(poly: Pt[], width?: number, height?: number): Pt[] {
	const [x0, y0, x1, y1] = bbox(poly);
	const sx = width ? width / (x1 - x0) : 1;
	const sy = height ? height / (y1 - y0) : width ? sx : 1;
	return poly.map(([x, y]) => [round3((x - x0) * sx), round3((y - y0) * sy)]);
}

export function rasterize(polys: Pt[][], res: number, pad = 2): Mask {
	const all = polys.flat();
	const [x0, y0, x1, y1] = bbox(all);
	const origin: Pt = [x0 - pad * res, y0 - pad * res];
	const width = Math.ceil((x1 - x0) / res) + pad * 2 + 1;
	const height = Math.ceil((y1 - y0) / res) + pad * 2 + 1;
	const data = new Uint8Array(width * height);
	for (const poly of polys) {
		const fill = new Uint8Array(width * height);
		for (let row = 0; row < height; row++) {
			const y = origin[1] + (row + 0.5) * res;
			const xs: number[] = [];
			for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
				const [xi, yi] = poly[i]!;
				const [xj, yj] = poly[j]!;
				if ((yi > y) !== (yj > y))
					xs.push((xj - xi) * (y - yi) / (yj - yi) + xi);
			}
			xs.sort((a, b) => a - b);
			for (let k = 0; k + 1 < xs.length; k += 2) {
				const from = Math.max(0, Math.ceil((xs[k]! - origin[0]) / res - 0.5));
				const to = Math.min(width - 1, Math.floor((xs[k + 1]! - origin[0]) / res - 0.5));
				for (let col = from; col <= to; col++)
					fill[row * width + col] = 1;
			}
		}
		for (let i = 0; i < data.length; i++)
			data[i] = data[i]! | fill[i]!;
	}
	return { width, height, data, res, origin };
}

export function contours(mask: Mask): Pt[][] {
	const { width, height, data, res, origin } = mask;
	const at = (c: number, r: number) => (c >= 0 && r >= 0 && c < width && r < height ? data[r * width + c]! : 0);
	const next = new Map<string, string[]>();
	const link = (a: string, b: string) => {
		next.set(a, [...next.get(a) ?? [], b]);
		next.set(b, [...next.get(b) ?? [], a]);
	};
	for (let r = -1; r < height; r++) {
		for (let c = -1; c < width; c++) {
			const bl = at(c, r);
			const br = at(c + 1, r);
			const tr = at(c + 1, r + 1);
			const tl = at(c, r + 1);
			const code = tl * 8 + tr * 4 + br * 2 + bl;
			if (code === 0 || code === 15)
				continue;
			const cx = 2 * c + 1;
			const cy = 2 * r + 1;
			const bottom = `${cx + 1},${cy}`;
			const right = `${cx + 2},${cy + 1}`;
			const top = `${cx + 1},${cy + 2}`;
			const left = `${cx},${cy + 1}`;
			const segments: Record<number, Array<[string, string]>> = {
				1: [[left, bottom]],
				2: [[bottom, right]],
				3: [[left, right]],
				4: [[top, right]],
				5: [[left, bottom], [top, right]],
				6: [[bottom, top]],
				7: [[left, top]],
				8: [[left, top]],
				9: [[bottom, top]],
				10: [[left, top], [bottom, right]],
				11: [[top, right]],
				12: [[left, right]],
				13: [[bottom, right]],
				14: [[left, bottom]],
			};
			for (const [a, b] of segments[code]!)
				link(a, b);
		}
	}
	const seen = new Set<string>();
	const loops: Pt[][] = [];
	for (const start of next.keys()) {
		if (seen.has(start))
			continue;
		const loop: string[] = [];
		let prev = '';
		let cur = start;
		while (!seen.has(cur)) {
			seen.add(cur);
			loop.push(cur);
			const nbrs = next.get(cur) ?? [];
			const go = nbrs.find(n => n !== prev && !seen.has(n)) ?? nbrs.find(n => n !== prev);
			if (!go)
				break;
			prev = cur;
			cur = go;
		}
		if (loop.length >= 4) {
			loops.push(loop.map((k) => {
				const [x, y] = k.split(',').map(Number) as [number, number];
				return [origin[0] + x / 2 * res, origin[1] + y / 2 * res];
			}));
		}
	}
	return loops;
}

/** 面积最大的那圈（外轮廓），逆时针 */
export function largestContour(mask: Mask): Pt[] | undefined {
	const loops = contours(mask);
	if (!loops.length)
		return;
	const best = loops.reduce((a, b) => (Math.abs(area(b)) > Math.abs(area(a)) ? b : a));
	return area(best) < 0 ? best.reverse() : best;
}

export function smooth(poly: Pt[], k = 2, rounds = 2): Pt[] {
	let out = poly;
	for (let n = 0; n < rounds; n++) {
		out = out.map((_, i) => {
			let sx = 0;
			let sy = 0;
			for (let d = -k; d <= k; d++) {
				const p = out[(i + d + out.length) % out.length]!;
				sx += p[0];
				sy += p[1];
			}
			return [sx / (2 * k + 1), sy / (2 * k + 1)];
		});
	}
	return out;
}

export function simplify(poly: Pt[], tolerance: number): Pt[] {
	if (poly.length < 4)
		return poly;
	const dp = (pts: Pt[]): Pt[] => {
		if (pts.length < 3)
			return pts;
		const a = pts[0]!;
		const b = pts.at(-1)!;
		const len = dist(a, b) || 1e-9;
		let far = 0;
		let index = 0;
		for (let i = 1; i < pts.length - 1; i++) {
			const p = pts[i]!;
			const d = Math.abs((b[0] - a[0]) * (a[1] - p[1]) - (a[0] - p[0]) * (b[1] - a[1])) / len;
			if (d > far) {
				far = d;
				index = i;
			}
		}
		if (far <= tolerance)
			return [a, b];
		return [...dp(pts.slice(0, index + 1)).slice(0, -1), ...dp(pts.slice(index))];
	};
	let split = 0;
	let far = 0;
	poly.forEach((p, i) => {
		const d = dist(poly[0]!, p);
		if (d > far) {
			far = d;
			split = i;
		}
	});
	const first = dp(poly.slice(0, split + 1));
	const second = dp([...poly.slice(split), poly[0]!]);
	return [...first.slice(0, -1), ...second.slice(0, -1)];
}

export function insideDistance(mask: Mask): Float64Array {
	const { width, height, data, res } = mask;
	const INF = 1e20;
	const grid = new Float64Array(width * height);
	for (let i = 0; i < grid.length; i++)
		grid[i] = data[i] ? INF : 0;
	const line = (f: Float64Array): Float64Array => {
		const n = f.length;
		const d = new Float64Array(n);
		const v = new Int32Array(n);
		const z = new Float64Array(n + 1);
		let k = 0;
		v[0] = 0;
		z[0] = -INF;
		z[1] = INF;
		for (let q = 1; q < n; q++) {
			let s = ((f[q]! + q * q) - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
			while (s <= z[k]!) {
				k--;
				s = ((f[q]! + q * q) - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
			}
			k++;
			v[k] = q;
			z[k] = s;
			z[k + 1] = INF;
		}
		k = 0;
		for (let q = 0; q < n; q++) {
			while (z[k + 1]! < q) k++;
			d[q] = (q - v[k]!) ** 2 + f[v[k]!]!;
		}
		return d;
	};
	for (let c = 0; c < width; c++) {
		const col = new Float64Array(height);
		for (let r = 0; r < height; r++) col[r] = grid[r * width + c]!;
		const out = line(col);
		for (let r = 0; r < height; r++) grid[r * width + c] = out[r]!;
	}
	for (let r = 0; r < height; r++) {
		const out = line(grid.subarray(r * width, (r + 1) * width).slice());
		for (let c = 0; c < width; c++) grid[r * width + c] = out[c]!;
	}
	for (let i = 0; i < grid.length; i++)
		grid[i] = Math.sqrt(grid[i]!) * res;
	return grid;
}

function resolutionFor(poly: Pt[]): number {
	const [x0, y0, x1, y1] = bbox(poly);
	return Math.max(0.1, Math.max(x1 - x0, y1 - y0) / 400);
}

export function inset(poly: Pt[], margin: number): Pt[] | undefined {
	const res = resolutionFor(poly);
	const mask = rasterize([poly], res);
	const d = insideDistance(mask);
	const inner: Mask = { ...mask, data: Uint8Array.from(d, v => (v >= margin ? 1 : 0)) };
	const loop = largestContour(inner);
	if (!loop)
		return;
	const distanceAt = ([x, y]: Pt) => {
		const c = Math.min(mask.width - 1, Math.max(0, Math.floor((x - mask.origin[0]) / res)));
		const r = Math.min(mask.height - 1, Math.max(0, Math.floor((y - mask.origin[1]) / res)));
		return d[r * mask.width + c]!;
	};
	const smoothed = smooth(loop, 2, 2).map((p, i) => (distanceAt(p) >= margin - res * 0.5 ? p : loop[i]!));
	return simplify(smoothed, res * 0.3);
}

export function largestInnerCircle(poly: Pt[]): { x: number; y: number; diameter: number } {
	const res = resolutionFor(poly);
	const mask = rasterize([poly], res);
	const d = insideDistance(mask);
	let best = 0;
	for (let i = 1; i < d.length; i++) {
		if (d[i]! > d[best]!)
			best = i;
	}
	const c = best % mask.width;
	const r = Math.floor(best / mask.width);
	return { x: round3(mask.origin[0] + (c + 0.5) * res), y: round3(mask.origin[1] + (r + 0.5) * res), diameter: round3(2 * d[best]!) };
}

export function fitRect(poly: Pt[], w: number, h: number): Pt | undefined {
	const res = Math.min(resolutionFor(poly), Math.min(w, h) / 6);
	const mask = rasterize([poly], res);
	const d = insideDistance(mask);
	const order = Array.from(d.keys()).filter(i => d[i]! >= Math.min(w, h) / 2).sort((a, b) => d[b]! - d[a]!).slice(0, 400);
	for (const i of order) {
		const cx = mask.origin[0] + (i % mask.width + 0.5) * res;
		const cy = mask.origin[1] + (Math.floor(i / mask.width) + 0.5) * res;
		const samples: Pt[] = [];
		for (let k = 0; k <= 8; k++) {
			const t = k / 8;
			samples.push([cx - w / 2 + w * t, cy - h / 2], [cx - w / 2 + w * t, cy + h / 2], [cx - w / 2, cy - h / 2 + h * t], [cx + w / 2, cy - h / 2 + h * t]);
		}
		if (samples.every(p => pointInPolygon(p, poly)))
			return [round3(cx), round3(cy)];
	}
}

export function manufacturable(poly: Pt[], radius = 0.6): Pt[] {
	const res = Math.min(resolutionFor(poly), radius / 3);
	const mask = rasterize([poly], res, Math.ceil(radius / res) + 3);
	const outside = insideDistance({ ...mask, data: Uint8Array.from(mask.data, v => 1 - v) });
	const grown: Mask = { ...mask, data: Uint8Array.from(mask.data, (v, i) => (v || outside[i]! <= radius ? 1 : 0)) };
	const back = insideDistance(grown);
	const closed: Mask = { ...mask, data: Uint8Array.from(back, v => (v > radius ? 1 : 0)) };
	closed.data.forEach((v, i) => {
		closed.data[i] = v | mask.data[i]!;
	});
	const loop = largestContour(closed)!;
	return simplify(smooth(loop, 1, 1), res * 0.5);
}

/** 几块多边形并起来，描出外轮廓 */
export function union(polys: Pt[][], detail = 0.15): Pt[] {
	const res = resolutionFor(polys.flat());
	const loop = largestContour(rasterize(polys, res))!;
	return simplify(smooth(loop, 2, 2), res * detail * 3);
}

function circlePts(cx: number, cy: number, rx: number, ry: number, n = 72): Pt[] {
	return Array.from({ length: n }, (_, i) => {
		const t = (i / n) * Math.PI * 2;
		return [cx + rx * Math.cos(t), cy + ry * Math.sin(t)];
	});
}

function rawShape(name: PresetShape, o: ShapeOptions): Pt[] {
	switch (name) {
		case 'heart':
			return Array.from({ length: 160 }, (_, i) => {
				const t = (i / 160) * Math.PI * 2;
				return [16 * Math.sin(t) ** 3, 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t)];
			});
		case 'circle':
			return circlePts(0, 0, 1, 1, 96);
		case 'ellipse':
			return circlePts(0, 0, 1, 0.65, 96);
		case 'star': {
			const n = Math.max(3, Math.min(12, Math.round(o.points ?? 5)));
			return Array.from({ length: n * 2 }, (_, i) => {
				const r = i % 2 ? 0.5 : 1;
				const t = Math.PI / 2 + (i * Math.PI) / n;
				return [r * Math.cos(t), r * Math.sin(t)];
			});
		}
		case 'polygon': {
			const n = Math.max(3, Math.min(24, Math.round(o.points ?? 6)));
			return Array.from({ length: n }, (_, i) => {
				const t = Math.PI / 2 + (i * 2 * Math.PI) / n;
				return [Math.cos(t), Math.sin(t)];
			});
		}
		case 'rounded-rect': {
			const w = o.width;
			const h = o.height ?? o.width * 0.6;
			const r = Math.min(o.cornerRadius ?? Math.min(w, h) * 0.15, w / 2, h / 2);
			const corners: Array<[number, number, number]> = [[w - r, h - r, 0], [r, h - r, 90], [r, r, 180], [w - r, r, 270]];
			return corners.flatMap(([cx, cy, start]) => Array.from({ length: 10 }, (_, i) => {
				const t = ((start + (i * 90) / 9) * Math.PI) / 180;
				return [cx + r * Math.cos(t), cy + r * Math.sin(t)] as Pt;
			}));
		}
		case 'cloud':
			return union([
				circlePts(0, 0, 1, 1),
				circlePts(1.3, 0.5, 1.2, 1.2),
				circlePts(2.7, 0.2, 1, 1),
				circlePts(3.6, -0.3, 0.75, 0.75),
				circlePts(-0.9, -0.35, 0.7, 0.7),
				[[-0.9, -1.05], [3.6, -1.05], [3.6, -0.3], [-0.9, -0.3]],
			]);
		case 'cat':
			return union([
				circlePts(0, 0, 1, 0.88),
				[[-0.95, 0.2], [-0.8, 1.35], [-0.2, 0.75]],
				[[0.95, 0.2], [0.8, 1.35], [0.2, 0.75]],
			]);
		case 'drop':
			return union([
				circlePts(0, 0, 1, 1),
				[[-0.92, 0.38], [0, 2.1], [0.92, 0.38]],
			]);
	}
}

export function presetShape(name: PresetShape, options: ShapeOptions): Pt[] {
	if (!PRESET_SHAPES.includes(name))
		throw new Error(`Unknown shape ${name}; one of ${PRESET_SHAPES.join(', ')}`);
	if (!(options.width > 0))
		throw new Error('width must be positive mm');
	const raw = rawShape(name, options);
	const sized = name === 'rounded-rect' ? normalize(raw) : normalize(raw, options.width, options.height);
	if (!['heart', 'cloud', 'cat', 'drop'].includes(name))
		return sized;
	const [, , w, h] = bbox(sized);
	return normalize(manufacturable(sized), w, h);
}

export interface Bitmap {
	width: number;
	height: number;
	/** RGBA，每像素 4 字节 */
	data: Uint8Array | Uint8ClampedArray;
}

export interface TraceOptions {
	/** 目标宽度 mm */
	width: number;
	height?: number;
	threshold?: number;
	/** 反过来：亮的是形状 */
	invert?: boolean;
	/** 细节 0–1：越大保留越多小起伏 */
	detail?: number;
}

export interface Traced {
	outline: Pt[];
	/** 实际用的前景判定：透明度还是亮度 */
	mode: 'alpha' | 'dark' | 'light';
	threshold?: number;
}

function downscale(img: Bitmap, maxSide = 360): Bitmap {
	const scale = Math.max(img.width, img.height) / maxSide;
	if (scale <= 1)
		return img;
	const width = Math.max(1, Math.round(img.width / scale));
	const height = Math.max(1, Math.round(img.height / scale));
	const data = new Uint8ClampedArray(width * height * 4);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const sx0 = Math.floor(x * scale);
			const sy0 = Math.floor(y * scale);
			const sx1 = Math.min(img.width, Math.floor((x + 1) * scale));
			const sy1 = Math.min(img.height, Math.floor((y + 1) * scale));
			const sum = [0, 0, 0, 0];
			let n = 0;
			for (let yy = sy0; yy < Math.max(sy1, sy0 + 1); yy++) {
				for (let xx = sx0; xx < Math.max(sx1, sx0 + 1); xx++) {
					const i = (yy * img.width + xx) * 4;
					for (let ch = 0; ch < 4; ch++) sum[ch]! += img.data[i + ch]!;
					n++;
				}
			}
			for (let ch = 0; ch < 4; ch++) data[(y * width + x) * 4 + ch] = sum[ch]! / n;
		}
	}
	return { width, height, data };
}

function otsu(values: Uint8Array): number {
	const hist = Array.from({ length: 256 }, () => 0);
	values.forEach(v => hist[v]!++);
	const total = values.length;
	let sum = 0;
	for (let i = 0; i < 256; i++) sum += i * hist[i]!;
	let sumB = 0;
	let wB = 0;
	let best = 0;
	let threshold = 128;
	for (let t = 0; t < 256; t++) {
		wB += hist[t]!;
		if (!wB)
			continue;
		const wF = total - wB;
		if (!wF)
			break;
		sumB += t * hist[t]!;
		const mB = sumB / wB;
		const mF = (sum - sumB) / wF;
		const between = wB * wF * (mB - mF) ** 2;
		if (between > best) {
			best = between;
			threshold = t;
		}
	}
	return threshold;
}

export function traceImage(img: Bitmap, options: TraceOptions): Traced {
	const small = downscale(img);
	const { width, height, data } = small;
	const n = width * height;
	const alpha = new Uint8Array(n);
	const luma = new Uint8Array(n);
	let transparent = 0;
	for (let i = 0; i < n; i++) {
		const a = data[i * 4 + 3]!;
		alpha[i] = a;
		if (a < 128)
			transparent++;
		// 透明像素按白底算
		const k = a / 255;
		const mix = (v: number) => v * k + 255 * (1 - k);
		luma[i] = Math.round(0.299 * mix(data[i * 4]!) + 0.587 * mix(data[i * 4 + 1]!) + 0.114 * mix(data[i * 4 + 2]!));
	}
	let mode: Traced['mode'];
	let threshold: number | undefined;
	const fg = new Uint8Array(n);
	if (transparent > n * 0.02 && transparent < n * 0.98 && options.threshold === undefined) {
		mode = 'alpha';
		for (let i = 0; i < n; i++) fg[i] = alpha[i]! >= 128 ? 1 : 0;
	}
	else {
		threshold = options.threshold ?? otsu(luma);
		mode = 'dark';
		for (let i = 0; i < n; i++) fg[i] = luma[i]! <= threshold ? 1 : 0;
		let border = 0;
		let edge = 0;
		for (let x = 0; x < width; x++) {
			border += fg[x]! + fg[(height - 1) * width + x]!;
			edge += 2;
		}
		for (let y = 0; y < height; y++) {
			border += fg[y * width]! + fg[y * width + width - 1]!;
			edge += 2;
		}
		if (border > edge / 2) {
			mode = 'light';
			for (let i = 0; i < n; i++) fg[i] = 1 - fg[i]!;
		}
	}
	if (options.invert) {
		mode = mode === 'dark' ? 'light' : 'dark';
		for (let i = 0; i < n; i++) fg[i] = 1 - fg[i]!;
	}
	// 图片第 0 行在上面，翻成 y 向上
	const mask: Mask = { width, height, data: new Uint8Array(n), res: 1, origin: [0, 0] };
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++)
			mask.data[(height - 1 - y) * width + x] = fg[y * width + x]!;
	}
	const loop = largestContour(mask);
	if (!loop || Math.abs(area(loop)) < n * 0.01)
		throw new Error('No clear shape found in the picture: use a picture with one dark shape on a light (or transparent) background, or pass threshold/invert');
	const detail = Math.max(0, Math.min(1, options.detail ?? 0.5));
	const rounds = Math.round(3 - detail * 2);
	const sized = normalize(simplify(smooth(loop, 2, rounds), 0.3 + (1 - detail) * 1.2), options.width, options.height);
	const [, , w, h] = bbox(sized);
	const outline = normalize(manufacturable(sized), w, h);
	return { outline, mode, ...threshold !== undefined && { threshold } };
}

export interface Slot {
	x: number;
	y: number;
	/** 切线方向，度，逆时针 */
	angle: number;
	/** 指向形状里面的法线方向，度 */
	inward: number;
}

export function slotsAlong(path: Pt[], count: number, options: { startAngle?: number; clockwise?: boolean } = {}): Slot[] {
	if (count < 1 || path.length < 3)
		return [];
	let pts = area(path) < 0 ? [...path].reverse() : [...path];
	if (options.clockwise !== false)
		pts = pts.reverse();
	const [cx, cy] = centroid(pts);
	const want = ((options.startAngle ?? 90) * Math.PI) / 180;
	const [dx, dy] = [Math.cos(want), Math.sin(want)];
	const cum = [0];
	for (let i = 1; i <= pts.length; i++)
		cum.push(cum[i - 1]! + dist(pts[i - 1]!, pts[i % pts.length]!));
	let start = 0;
	let nearest = Infinity;
	for (let i = 0; i < pts.length; i++) {
		const [ax, ay] = pts[i]!;
		const [bx, by] = pts[(i + 1) % pts.length]!;
		const [ex, ey] = [bx - ax, by - ay];
		const det = ex * dy - ey * dx;
		if (Math.abs(det) < 1e-12)
			continue;
		const r = (ex * (ay - cy) - ey * (ax - cx)) / det;
		const u = (dx * (ay - cy) - dy * (ax - cx)) / det;
		if (r > 0 && u >= 0 && u <= 1 && r < nearest) {
			nearest = r;
			start = cum[i]! + u * (cum[i + 1]! - cum[i]!);
		}
	}
	const total = cum.at(-1)!;
	const ccw = area(pts) > 0;
	const pointAt = (s: number): Pt => {
		const d = (((s + start) % total) + total) % total;
		let i = 0;
		while (i < pts.length - 1 && cum[i + 1]! < d) i++;
		const a = pts[i]!;
		const b = pts[(i + 1) % pts.length]!;
		const seg = cum[i + 1]! - cum[i]! || 1e-9;
		const t = (d - cum[i]!) / seg;
		return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
	};
	const step = total / count;
	const h = Math.min(step / 2, total / 50);
	return Array.from({ length: count }, (_, i) => {
		const s = i * step;
		const [x, y] = pointAt(s);
		const [ax, ay] = pointAt(s - h);
		const [bx, by] = pointAt(s + h);
		const angle = (Math.atan2(by - ay, bx - ax) * 180) / Math.PI;
		// 逆时针走时左手边是里面
		const inward = angle + (ccw ? 90 : -90);
		const norm = (a: number) => round3(((a % 360) + 360) % 360);
		return { x: round3(x), y: round3(y), angle: norm(angle), inward: norm(inward) };
	});
}

export function capacity(path: Pt[], pitch: number): number {
	return Math.max(0, Math.floor(perimeter(path) / pitch));
}

export function shapeSvg(outline: Pt[], options: { inner?: Pt[]; slots?: Slot[]; size?: number } = {}): { svg: string; width: number; height: number } {
	const [, , w, h] = bbox(outline);
	const size = options.size ?? 512;
	const pad = 24;
	const scale = (size - pad * 2) / Math.max(w, h);
	const W = Math.round(w * scale + pad * 2);
	const H = Math.round(h * scale + pad * 2);
	const tx = ([x, y]: Pt) => `${(pad + x * scale).toFixed(1)},${(H - pad - y * scale).toFixed(1)}`;
	const path = (poly: Pt[]) => `M${poly.map(tx).join('L')}Z`;
	const leds = (options.slots ?? []).map((s, i) => {
		const [x, y] = tx([s.x, s.y]).split(',');
		const r = Math.max(3, 1.2 * scale);
		return `<circle cx="${x}" cy="${y}" r="${r}" fill="${i === 0 ? '#ffd23f' : '#ff4fa3'}" stroke="#fff" stroke-width="1"/>${i === 0 ? `<text x="${Number(x) + r + 3}" y="${Number(y) + 5}" font-size="16" font-weight="bold" fill="#ffd23f">1</text>` : ''}`;
	}).join('');
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><rect width="100%" height="100%" fill="#10141c"/><path d="${path(outline)}" fill="#1f6f43" stroke="#e9d985" stroke-width="2"/>${options.inner ? `<path d="${path(options.inner)}" fill="none" stroke="#7fb3ff" stroke-width="1" stroke-dasharray="4 3"/>` : ''}${leds}<text x="${pad}" y="${H - 6}" font-size="12" fill="#aaa">${w.toFixed(1)} × ${h.toFixed(1)} mm</text></svg>`;
	return { svg, width: W, height: H };
}
