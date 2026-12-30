type SimEvent = import('./engine').SimEvent;

export interface ScreenWiring {
	id: string;
	/** 驱动芯片；不知道就不写 */
	model?: string;
	width?: number;
	height?: number;
	dx?: number;
	dy?: number;
	dc: number;
	sck?: number;
	mosi?: number;
	cs?: number;
	rst?: number;
	/** 背光 */
	bl?: number;
}

export interface Tft {
	reset: () => void;
	/** data：DC 脚是不是高 */
	write: (byte: number, data: boolean) => void;
	/** 画面变了才发 */
	flush: () => void;
}

export function createTft(screen: ScreenWiring, emit: (event: SimEvent) => void): Tft {
	const model = (screen.model ?? '').toLowerCase();
	const [W, H] = model === 'st7735' ? [132, 162] : model === 'gc9a01' ? [240, 240] : [240, 320];
	const ram = new Uint16Array(W * H);
	let command = 0;
	let args: number[] = [];
	let madctl = 0;
	let wide = true;
	let awake = false;
	let shown = false;
	let [x0, x1, y0, y1] = [0, W - 1, 0, H - 1];
	let [x, y] = [0, 0];
	let pixel: number[] = [];
	/** 程序画过的范围（没写明屏多大时用） */
	let used: [number, number, number, number] | undefined;
	let fresh = true;
	let dirty = false;
	const at = (col: number, row: number) => {
		const [c, r] = madctl & 0x20 ? [row, col] : [col, row];
		if (c >= W || r >= H)
			return -1;
		return (madctl & 0x80 ? H - 1 - r : r) * W + (madctl & 0x40 ? W - 1 - c : c);
	};
	const reset = () => {
		command = 0;
		args = [];
		madctl = 0;
		wide = true;
		awake = false;
		shown = false;
		[x0, x1, y0, y1] = [0, W - 1, 0, H - 1];
		used = undefined;
		dirty = true;
	};
	const store = () => {
		const color = wide ? ((pixel[0]! >> 3) << 11) | ((pixel[1]! >> 2) << 5) | (pixel[2]! >> 3) : (pixel[0]! << 8) | pixel[1]!;
		pixel = [];
		if (fresh) {
			fresh = false;
			used = used ? [Math.min(used[0], x0), Math.min(used[1], y0), Math.max(used[2], x1), Math.max(used[3], y1)] : [x0, y0, x1, y1];
		}
		const i = at(x, y);
		if (i >= 0)
			ram[i] = color;
		if (x++ >= x1) {
			x = x0;
			if (y++ >= y1)
				y = y0;
		}
		dirty = true;
	};
	return {
		reset,
		write: (byte, data) => {
			if (!data) {
				command = byte;
				args = [];
				pixel = [];
				if (byte === 0x01) {
					reset();
				}
				else if (byte === 0x10 || byte === 0x11) {
					awake = byte === 0x11;
					dirty = true;
				}
				else if (byte === 0x28 || byte === 0x29) {
					shown = byte === 0x29;
					dirty = true;
				}
				else if (byte === 0x2C) {
					x = x0;
					y = y0;
					fresh = true;
				}
				return;
			}
			if (command === 0x2C || command === 0x3C) {
				pixel.push(byte);
				if (pixel.length === (wide ? 3 : 2))
					store();
				return;
			}
			args.push(byte);
			if (command === 0x2A && args.length === 4) {
				x0 = (args[0]! << 8) | args[1]!;
				x1 = Math.max(x0, (args[2]! << 8) | args[3]!);
			}
			else if (command === 0x2B && args.length === 4) {
				y0 = (args[0]! << 8) | args[1]!;
				y1 = Math.max(y0, (args[2]! << 8) | args[3]!);
			}
			else if (command === 0x36 && args.length === 1) {
				if ((madctl ^ byte) & 0xE0)
					used = undefined;
				madctl = byte;
				dirty = true;
			}
			else if (command === 0x3A && args.length === 1) {
				wide = (byte & 7) !== 5;
			}
		},
		flush: () => {
			if (!dirty)
				return;
			dirty = false;
			const turned = !!(madctl & 0x20);
			const [mx, my] = [!!(madctl & 0x40), !!(madctl & 0x80)];
			let [left, top, w, h] = [0, 0, 0, 0];
			const size = screen.width && screen.height ? [screen.width, screen.height] as const : undefined;
			if (size && screen.dx !== undefined) {
				const [dx, dy] = [screen.dx, screen.dy ?? 0];
				const [c, r] = [mx ? W - dx - size[0] : dx, my ? H - dy - size[1] : dy];
				[left, top, w, h] = turned ? [r, c, size[1], size[0]] : [c, r, size[0], size[1]];
			}
			else if (used) {
				const [mw, mh] = turned ? [H, W] : [W, H];
				[left, top, w, h] = [used[0], used[1], Math.min(mw - 1, used[2]) - used[0] + 1, Math.min(mh - 1, used[3]) - used[1] + 1];
				if (size) {
					[w, h] = turned ? [size[1], size[0]] : size;
					left = used[2] < w ? 0 : Math.min(used[0], mw - w);
					top = used[3] < h ? 0 : Math.min(used[1], mh - h);
				}
			}
			else if (size) {
				[w, h] = turned ? [size[1], size[0]] : size;
			}
			if (w <= 0 || h <= 0)
				[w, h] = [240, 240];
			// 方向位翻错了，真屏上字是反的
			const flips = [0x20, 0x40, 0x80].filter(b => madctl & b).length % 2 === 1;
			const mirrored = model === 'st7735' || model === 'st7789' ? flips : model === 'ili9341' || model === 'gc9a01' ? !flips : false;
			const pixels = new Uint16Array(w * h);
			for (let row = 0; row < h; row++) {
				for (let col = 0; col < w; col++) {
					const i = at(left + col, top + row);
					pixels[row * w + (mirrored ? w - 1 - col : col)] = i >= 0 ? ram[i]! : 0;
				}
			}
			emit({ type: 'tft', id: screen.id, width: w, height: h, pixels, on: awake && shown, ...model === 'gc9a01' && { round: true } });
		},
	};
}
