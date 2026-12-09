import type { Board } from '@jlc-magpie/model';

export interface Stackup {
	/** 顶层走线到参考平面的介质厚度 */
	h: number;
	er: number;
	/** 顶层铜厚 */
	t: number;
	/** 哪些数是猜的，告诉用户 */
	assumed: string[];
}

export function stackupOf(board?: Board): Stackup {
	const assumed: string[] = [];
	let h = board?.dielectric?.height;
	if (h === undefined) {
		h = board?.thickness ?? 1.6;
		if ((board?.copperLayers.length ?? 2) > 2)
			assumed.push(`distance to the inner plane unknown, used board thickness ${Number(h.toFixed(2))}mm`);
		else if (board?.thickness === undefined)
			assumed.push('board 1.6mm');
	}
	let er = board?.dielectric?.permittivity;
	if (er === undefined) {
		er = 4.5;
		assumed.push('εr 4.5');
	}
	let t = board?.copperThickness.top;
	if (t === undefined) {
		t = 0.035;
		assumed.push('1oz outer copper');
	}
	return { h, er, t, assumed };
}

export function microstripCapacitancePerMm(s: Stackup, width: number): number {
	const ratio = (5.98 * s.h) / (0.8 * width + s.t);
	if (ratio <= 1)
		return 0;
	return (0.67 * (s.er + 1.41)) / Math.log(ratio) / 25.4 * 1e-12;
}

export function microstripZ0(s: Stackup, width: number): number {
	return (87 / Math.sqrt(s.er + 1.41)) * Math.log((5.98 * s.h) / (0.8 * width + s.t));
}

export function edgeCoupledZdiff(s: Stackup, width: number, gap: number): number {
	return 2 * microstripZ0(s, width) * (1 - 0.48 * Math.exp((-0.96 * gap) / s.h));
}

export function widthForZdiff(s: Stackup, target: number): number | undefined {
	let lo = 0.05;
	let hi = 5;
	const z = (w: number) => edgeCoupledZdiff(s, w, w);
	if (z(hi) > target || z(lo) < target)
		return undefined;
	for (let i = 0; i < 50; i++) {
		const mid = (lo + hi) / 2;
		if (z(mid) > target)
			lo = mid;
		else hi = mid;
	}
	return (lo + hi) / 2;
}

export function widthForCurrent(current: number, thickness: number, external: boolean, rise = 10): number {
	const area = (current / ((external ? 0.048 : 0.024) * rise ** 0.44)) ** (1 / 0.725);
	return (area / (thickness / 0.0254)) * 0.0254;
}
