export type Rect = [number, number, number, number];

/** ISO 216 长边，毫米；从小到大 */
export const SHEET_SIZES = ['A4', 'A3', 'A2', 'A1', 'A0'] as const;
const SHEET_MM: Record<string, number> = { A4: 297, A3: 420, A2: 594, A1: 841, A0: 1189 };
/** 原理图坐标单位是 10mil */
const MM = 1 / 0.254;
export const TITLE_BLOCK = [0.6, 0.25] as const;
/** 内容离图纸边框留的距离 */
export const SHEET_MARGIN = 40;

/** 当前图纸是哪一档（按长边对标准尺寸） */
export function sizeOf(box: Rect): string | undefined {
	const long = Math.max(box[2] - box[0], box[3] - box[1]);
	return SHEET_SIZES.find(s => Math.abs(long - SHEET_MM[s]! * MM) <= SHEET_MM[s]! * MM * 0.03);
}

/** 某一档图纸的宽高，横竖跟着现在这张走 */
export function dimensions(size: string, like: Rect): [number, number] {
	const long = SHEET_MM[size]! * MM;
	const short = long / Math.SQRT2;
	return like[2] - like[0] >= like[3] - like[1] ? [long, short] : [short, long];
}

export function usable(box: Rect): { area: Rect; titleBlock: Rect } {
	const w = box[2] - box[0];
	const h = box[3] - box[1];
	return {
		area: [box[0] + SHEET_MARGIN, box[1] + SHEET_MARGIN, box[2] - SHEET_MARGIN, box[3] - SHEET_MARGIN],
		titleBlock: [box[2] - w * TITLE_BLOCK[0], box[1], box[2], box[1] + h * TITLE_BLOCK[1]],
	};
}

export function overlaps(a: Rect, b: Rect): boolean {
	return a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
}

export function inside(rects: Rect[], box: Rect): boolean {
	const { area, titleBlock } = usable(box);
	return rects.every(r => r[0] >= area[0] && r[1] >= area[1] && r[2] <= area[2] && r[3] <= area[3] && !overlaps(r, titleBlock));
}

export function insideFrame(rects: Rect[], box: Rect): boolean {
	const tolerance = 0.001;
	return rects.every(rect => rect[0] >= box[0] - tolerance && rect[1] >= box[1] - tolerance
		&& rect[2] <= box[2] + tolerance && rect[3] <= box[3] + tolerance);
}

export function pinnedFit(rects: Rect[], like: Rect): string | undefined {
	return SHEET_SIZES.find((size) => {
		if (sizeOf(like) === size && insideFrame(rects, like) && rects.every(r => !overlaps(r, usable(like).titleBlock)))
			return true;
		const [w, h] = dimensions(size, like);
		return inside(rects, [like[0], like[1], like[0] + w, like[1] + h]);
	});
}

export function planFit(rects: Rect[], like: Rect): { size: string; box: Rect } | undefined {
	if (!rects.length)
		return { size: SHEET_SIZES[0], box: like };
	const left = Math.min(...rects.map(r => r[0]));
	const top = Math.max(...rects.map(r => r[3]));
	for (const size of SHEET_SIZES) {
		if (sizeOf(like) === size && insideFrame(rects, like) && rects.every(rect => !overlaps(rect, usable(like).titleBlock)))
			return { size, box: like };
		const [w, h] = dimensions(size, like);
		const box: Rect = [left - SHEET_MARGIN, top + SHEET_MARGIN - h, left - SHEET_MARGIN + w, top + SHEET_MARGIN];
		if (inside(rects, box))
			return { size, box };
	}
	return undefined;
}
