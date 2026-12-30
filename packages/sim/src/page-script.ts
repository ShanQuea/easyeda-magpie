/// <reference lib="dom" />
type Hardware = import('./engine').Hardware;
type RunResult = import('./engine').RunResult;
type SimEvent = import('./engine').SimEvent;
type SimBoard = import('./board').SimBoard;
type SimPart = import('./board').SimPart;
type OledEvent = Extract<SimEvent, { type: 'oled' }>;
type TftEvent = Extract<SimEvent, { type: 'tft' }>;
type Slider = import('./board').SimSlider;
type Chip = import('./chip').Chip;
type FirmwareImage = import('./chip').FirmwareImage;

export interface PageLib {
	prepareFirmware: (source: string) => { code: string; lineMap: number[] };
	mapTraceback: (text: string, lineMap: number[]) => string;
	createHardware: (config: Parameters<typeof import('./engine').createHardware>[0]) => Hardware;
	createI2cDevices: typeof import('./i2c-devices').createI2cDevices;
	createTft: typeof import('./tft').createTft;
	createPinDevices: typeof import('./pin-devices').createPinDevices;
	pinTrouble: typeof import('./chips').pinTrouble;
	runFirmware: (mp: any, hw: Hardware, source: string, shims: Record<string, string>, prepare: PageLib['prepareFirmware'], map: PageLib['mapTraceback']) => Promise<RunResult>;
	shims: Record<string, string>;
	/** 能跑编译固件的主控才有 */
	chip?: ChipLib;
}

export interface ChipLib {
	name: string;
	/** 页面没内联模拟器时从哪加载 */
	cdn: string;
	/** 能选的文件后缀 */
	accept: string;
	read: (bytes: Uint8Array, name: string, zh: boolean) => FirmwareImage | { error: string };
	create: (module: any, image: FirmwareImage, config: import('./chip').ChipConfig) => Chip;
}

export function simPage(board: SimBoard, runtime: { mjs?: string; wasm?: string; chip?: string } | null, lib: PageLib): void {
	const zh = board.locale === 'zh';
	const arduino = board.chip === 'atmega328p';
	const ported = /^(?:stm32|ch32)/.test(board.chip ?? '');
	const micropython = !arduino && !ported;
	const pinName = (pin: number) => (ported ? `P${'ABCDEF'[pin >> 4]}${pin & 15}` : !arduino ? `GPIO${pin}` : pin >= 14 && pin <= 19 ? `A${pin - 14}` : `D${pin}`);
	let mp: any;
	let current: { hw: Hardware; done: Promise<void> } | null = null;
	const t = (a: string, b: string) => (zh ? a : b);
	const doc = document;
	const el = <K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, text?: string): HTMLElementTagNameMap[K] => {
		const node = doc.createElement(tag);
		for (const [k, v] of Object.entries(attrs))
			node.setAttribute(k, v);
		if (text !== undefined)
			node.textContent = text;
		return node;
	};

	const paintOled = (event: OledEvent, canvas: HTMLCanvasElement) => {
		canvas.width = event.width;
		canvas.height = event.height;
		const ctx = canvas.getContext('2d')!;
		const img = ctx.createImageData(event.width, event.height);
		const bright = event.on ? 0.35 + 0.65 * (event.contrast / 255) : 0;
		for (let page = 0; page < event.height / 8; page++) {
			for (let x = 0; x < event.width; x++) {
				const at = (page * event.width + x) * 2;
				const byte = Number.parseInt(event.data.slice(at, at + 2), 16) || 0;
				for (let bit = 0; bit < 8; bit++) {
					const lit = (((byte >> bit) & 1) === 1) !== event.invert;
					const i = ((page * 8 + bit) * event.width + x) * 4;
					img.data[i] = lit ? 150 * bright : 4;
					img.data[i + 1] = lit ? 225 * bright : 6;
					img.data[i + 2] = lit ? 255 * bright : 10;
					img.data[i + 3] = 255;
				}
			}
		}
		ctx.putImageData(img, 0, 0);
	};
	const paintTft = (event: TftEvent, canvas: HTMLCanvasElement, light: number) => {
		const { width: w, height: h, pixels } = event;
		canvas.width = w;
		canvas.height = h;
		const ctx = canvas.getContext('2d')!;
		const img = ctx.createImageData(w, h);
		const k = event.on ? light : 0;
		for (let i = 0; i < w * h; i++) {
			const c = pixels[i]!;
			const inside = !event.round || Math.hypot(i % w - w / 2 + 0.5, Math.floor(i / w) - h / 2 + 0.5) <= w / 2;
			const at = i * 4;
			img.data[at] = inside ? 8 + ((c >> 11) * 255 / 31 - 8) * k : 0;
			img.data[at + 1] = inside ? 9 + (((c >> 5) & 63) * 255 / 63 - 9) * k : 0;
			img.data[at + 2] = inside ? 12 + ((c & 31) * 255 / 31 - 12) * k : 0;
			img.data[at + 3] = 255;
		}
		ctx.putImageData(img, 0, 0);
	};
	const lightOf = (c: number[]): { rgb: [number, number, number]; glow: number } => {
		const [r = 0, g = 0, b = 0] = c;
		const max = Math.max(r, g, b);
		if (max <= 0)
			return { rgb: [0, 0, 0], glow: 0 };
		const lift = (v: number) => Math.min(1, (v / max) * 0.85 + 0.12);
		return { rgb: [lift(r), lift(g), lift(b)], glow: Math.min(1, 0.3 + (max / 255) ** 0.5) };
	};
	const hexRgb = (hex: string): [number, number, number] => {
		const n = Number.parseInt(hex.replace('#', ''), 16) || 0xFF3030;
		return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
	};
	const inPolygon = (x: number, y: number, poly: Array<[number, number]>) => {
		let inside = false;
		for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
			const [xi, yi] = poly[i]!;
			const [xj, yj] = poly[j]!;
			if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi)
				inside = !inside;
		}
		return inside;
	};

	const root = doc.getElementById('app')!;
	const header = el('header');
	const titleBox = el('div', { class: 'title' });
	titleBox.append(el('span', { class: 'logo' }, '灵鹊'), el('span', { class: 'name' }, `${t('试玩', 'Play')} · ${board.title}`));
	const status = el('span', { class: 'status idle' }, t('准备中…', 'Loading…'));
	const runButton = el('button', { class: 'primary' }, t('▶ 运行', '▶ Run'));
	const stopButton = el('button', {}, t('■ 停止', '■ Stop'));
	const actions = el('div', { class: 'actions' });
	actions.append(status, runButton, stopButton);
	header.append(titleBox, actions);
	const main = el('main');
	const stage = el('section', { class: 'stage' });
	const side = el('aside');
	main.append(stage, side);
	root.append(header, main);
	const embed = location.hash.includes('embed') && window.parent !== window;
	const daylight = embed && !location.hash.includes('dark');
	if (embed)
		doc.body.classList.add('embed');
	if (daylight)
		doc.body.classList.add('daylight');
	const tell = (message: Record<string, unknown>) => {
		if (embed)
			window.parent.postMessage({ magpie: true, ...message }, '*');
	};

	const buttonPins = board.parts.flatMap(p => (p.kind === 'button' ? [p.pin] : []));
	const plainKeys = board.parts.filter(p => p.kind === 'button' && !p.title).length;
	const nameOf = (part: SimPart): string => {
		if (part.kind === 'button')
			return part.title ?? (plainKeys > 1 ? `${t('按键', 'Button')} ${buttonPins.indexOf(part.pin) + 1}` : t('按键', 'Button'));
		const base = (p: SimPart) => (p.kind === 'knob'
			? p.light ? t('光线', 'Light') : p.title || t('旋钮', 'Knob')
			: 'title' in p && p.title ? p.title : ({ ws2812: t('彩灯', 'Lights'), led: t('指示灯', 'LED'), buzzer: t('蜂鸣器', 'Buzzer'), motor: t('震动', 'Vibration'), oled: t('屏幕', 'Display'), tft: t('彩屏', 'Colour display'), pir: t('人体感应', 'Motion'), servo: t('舵机', 'Servo'), relay: t('继电器', 'Relay'), sensor: t('温湿度', 'Climate'), clock: t('时钟', 'Clock'), mcu: t('主控', 'MCU') } as Record<string, string>)[p.kind] ?? p.label);
		const same = board.parts.filter(p => p.kind !== 'button' && base(p) === base(part));
		return same.length > 1 ? `${base(part)} ${same.indexOf(part) + 1}` : base(part);
	};
	const pinOf = (part: SimPart) => ('pin' in part ? pinName(part.pin) : '');
	const detail = (part: SimPart) => [part.refs?.join('、') ?? part.label, pinOf(part)].filter(Boolean).join(' · ');
	const slidersOf = (part: SimPart): Slider[] => (part.kind !== 'sensor'
		? []
		: part.sliders ?? [
			{ key: 'temperature', name: t('温度', 'Temperature'), min: -10, max: 50, step: 0.5, value: 25, unit: '°C' },
			{ key: 'humidity', name: t('湿度', 'Humidity'), min: 0, max: 100, value: 50, unit: '%' },
		]);
	const sensorValues = new Map<number, Record<string, number>>();
	const said = new Map<string, string>();
	const clockShift = new Map<number, number>();
	const localNow = () => Date.now() - new Date().getTimezoneOffset() * 60000;
	const clockStart = () => [...clockShift.values()].map(shift => ({ at: localNow() + shift }))[0];
	const readingText = (address: number | string) => {
		if (typeof address === 'string')
			return said.get(address) ?? '';
		const shift = clockShift.get(address);
		if (shift !== undefined)
			return new Date(localNow() + shift).toISOString().slice(11, 16);
		const v = sensorValues.get(address);
		const part = board.parts.find(p => p.kind === 'sensor' && p.address === address);
		if (!v || !part)
			return '';
		return slidersOf(part).map(k => `${k.step === 0.5 ? v[k.key]!.toFixed(1) : k.dial ? Math.round((v[k.key]! % 360 + 360) % 360) : v[k.key]}${k.unit}`).join(' ');
	};
	const views: { current?: View } = {};
	let chipRun: { chip: Chip; stopped: boolean } | null = null;
	function press(pin: number, down: boolean) {
		current?.hw.press(pin, down);
		chipRun?.chip.press(pin, down);
		views.current?.press(pin, down);
	}

	/** 板子视图：3D 或示意图，对外一样 */
	interface View {
		strip: (pin: number, colors: number[][]) => void;
		level: (pin: number, value: number) => void;
		oled: (event: OledEvent) => void;
		tft: (event: TftEvent, light: number) => void;
		/** 传感器按地址，舵机、继电器按编号 */
		reading: (key: number | string) => void;
		press: (pin: number, down: boolean) => void;
		point: (part?: SimPart) => void;
		clear: () => void;
		look: (command: string, value: unknown) => void;
		/** 拍一张：图片地址 */
		photo: () => string;
	}

	const MASKS: Record<string, [string, string, number[], number[]]> = {
		green: ['#1c6b45', '#0b3d27', [26, 102, 54], [240, 240, 232]],
		red: ['#c4242a', '#7d1015', [168, 22, 24], [244, 240, 232]],
		blue: ['#1f58b8', '#0f2f6d', [18, 62, 142], [240, 240, 236]],
		black: ['#2f3034', '#131416', [24, 25, 27], [236, 236, 230]],
		white: ['#f3f3ef', '#cfcfca', [226, 226, 220], [34, 34, 36]],
		yellow: ['#e6b325', '#a87908', [214, 158, 20], [250, 248, 240]],
		purple: ['#5b2a86', '#331250', [78, 30, 118], [240, 236, 242]],
	};
	const paint = MASKS[board.mask ?? 'green'] ?? MASKS.green!;

	const sketchView = (): View => {
		const SVG = 'http://www.w3.org/2000/svg';
		const svgEl = (tag: string, attrs: Record<string, string | number> = {}, parent?: Element): SVGElement => {
			const node = doc.createElementNS(SVG, tag) as SVGElement;
			for (const [k, v] of Object.entries(attrs))
				node.setAttribute(k, String(v));
			parent?.appendChild(node);
			return node;
		};
		stage.append(el('div', { class: 'banner' }, t('示意图：还没有 PCB，元件位置是自动排的。更新到 PCB 并摆好后，这里会显示嘉立创导出的真实 3D 板子', 'Sketch: there is no PCB yet, so parts are laid out automatically. Once the PCB is placed, the real 3D board from EasyEDA shows here')));
		const xs = board.outline.map(p => p[0]);
		const ys = board.outline.map(p => p[1]);
		const pad = 8;
		const minX = Math.min(...xs) - pad;
		const maxX = Math.max(...xs) + pad;
		const minY = Math.min(...ys) - pad;
		const maxY = Math.max(...ys) + pad;
		const Y = (y: number) => maxY - y + minY;
		const svg = svgEl('svg', { viewBox: `${minX} ${minY} ${maxX - minX} ${maxY - minY}`, class: 'board' });
		stage.append(svg as unknown as Node);
		const defs = svgEl('defs', {}, svg);
		const grad = svgEl('linearGradient', { id: 'pcb', x1: 0, y1: 0, x2: 1, y2: 1 }, defs);
		svgEl('stop', { 'offset': 0, 'stop-color': paint[0] }, grad);
		svgEl('stop', { 'offset': 1, 'stop-color': paint[1] }, grad);
		const blur = svgEl('filter', { id: 'glow', x: '-200%', y: '-200%', width: '500%', height: '500%' }, defs);
		svgEl('feGaussianBlur', { stdDeviation: 1.6 }, blur);
		const path = `M${board.outline.map(([x, y]) => `${x.toFixed(2)},${Y(y).toFixed(2)}`).join('L')}Z`;
		svgEl('path', { d: path, fill: 'rgba(0,0,0,.45)', transform: 'translate(0.8,1.2)' }, svg);
		svgEl('path', { 'd': path, 'fill': 'url(#pcb)', 'stroke': 'rgba(255,255,255,.28)', 'stroke-width': 0.3, 'stroke-linejoin': 'round' }, svg);
		const glowLayer = svgEl('g', { 'pointer-events': 'none' }, svg);
		const partsLayer = svgEl('g', { class: 'parts' }, svg);
		// 灯单独一层：关灯时板子暗下去，灯不暗
		const lightLayer = svgEl('g', { class: 'lights' }, svg);
		const labelOf = (x: number, y: number, text: string, cls = 'label') => {
			const node = svgEl('text', { x, y, 'text-anchor': 'middle', 'class': cls }, partsLayer);
			node.textContent = text;
			return node;
		};
		if (board.text)
			svgEl('text', { 'x': board.text.at[0], 'y': Y(board.text.at[1]) + board.text.height * 0.36, 'text-anchor': 'middle', 'style': `font-size: ${board.text.height}px; font-weight: 700; fill: rgb(${paint[3].join(',')})` }, partsLayer).textContent = board.text.value;
		const strips = new Map<number, Array<{ lens: SVGElement; halo: SVGElement }>>();
		const singles = new Map<number, Array<{ lens: SVGElement; halo: SVGElement; color: string; low: boolean }>>();
		const tfts = new Map<string, { back: SVGElement; image: SVGElement; canvas: HTMLCanvasElement; at: [number, number]; size: string }>();
		/** 彩屏按画面的长宽摆，长边 22 毫米 */
		const fitTft = (s: { back: SVGElement; image: SVGElement; at: [number, number]; size: string }, w: number, h: number) => {
			s.size = `${w}x${h}`;
			const k = 22 / Math.max(w, h);
			const [pw, ph] = [w * k, h * k];
			const put = (node: SVGElement, m: number) => {
				for (const [key, v] of Object.entries({ x: s.at[0] - pw / 2 - m, y: Y(s.at[1]) - ph / 2 - m, width: pw + 2 * m, height: ph + 2 * m }))
					node.setAttribute(key, String(v));
			};
			put(s.back, 1.6);
			put(s.image, 0);
		};
		const oleds = new Map<number, { image: SVGElement; canvas: HTMLCanvasElement }>();
		const readings = new Map<number | string, SVGElement>();
		const caps = new Map<number, SVGElement>();
		for (const part of board.parts) {
			if (part.kind === 'ws2812') {
				const leds = part.leds.map(([x, y]) => {
					const halo = svgEl('circle', { cx: x, cy: Y(y), r: 3.4, fill: '#000', opacity: 0, filter: 'url(#glow)' }, glowLayer);
					svgEl('rect', { 'x': x - 1.1, 'y': Y(y) - 1.1, 'width': 2.2, 'height': 2.2, 'rx': 0.25, 'fill': '#f1f1ee', 'stroke': '#9a9a9a', 'stroke-width': 0.12 }, partsLayer);
					const lens = svgEl('circle', { cx: x, cy: Y(y), r: 0.72, fill: '#2b2b2b' }, lightLayer);
					return { lens, halo };
				});
				strips.set(part.pin, [...strips.get(part.pin) ?? [], ...leds]);
			}
			else if (part.kind === 'button') {
				const [x, y] = part.at;
				const g = svgEl('g', { class: 'button' }, partsLayer);
				svgEl('rect', { 'x': x - 3, 'y': Y(y) - 3, 'width': 6, 'height': 6, 'rx': 0.5, 'fill': '#3a3d42', 'stroke': '#a9adb3', 'stroke-width': 0.2 }, g);
				caps.set(part.pin, svgEl('circle', { 'cx': x, 'cy': Y(y), 'r': 1.9, 'fill': '#16181b', 'stroke': '#61666d', 'stroke-width': 0.25 }, g));
				labelOf(x, Y(y) + 5.2, nameOf(part));
				g.addEventListener('pointerdown', (event) => {
					event.preventDefault();
					press(part.pin, true);
				});
				for (const name of ['pointerup', 'pointerleave', 'pointercancel'])
					g.addEventListener(name, () => press(part.pin, false));
			}
			else if (part.kind === 'buzzer' || part.kind === 'motor' || part.kind === 'knob') {
				const [x, y] = part.at;
				svgEl('circle', { 'cx': x, 'cy': Y(y), 'r': 4.2, 'fill': part.kind === 'motor' ? '#b9bec5' : '#17191c', 'stroke': '#61666d', 'stroke-width': 0.3 }, partsLayer);
				svgEl('circle', { cx: x, cy: Y(y), r: part.kind === 'knob' ? 2.4 : 0.8, fill: part.kind === 'knob' ? '#4a4f56' : '#0a0b0c' }, partsLayer);
				labelOf(x, Y(y) + 6.4, part.label);
			}
			else if (part.kind === 'led') {
				const [x, y] = part.at;
				const halo = svgEl('circle', { cx: x, cy: Y(y), r: 3, fill: part.color, opacity: 0, filter: 'url(#glow)' }, glowLayer);
				const lens = svgEl('circle', { 'cx': x, 'cy': Y(y), 'r': 1.1, 'fill': '#3b1515', 'stroke': '#777', 'stroke-width': 0.12 }, lightLayer);
				singles.set(part.pin, [...singles.get(part.pin) ?? [], { lens, halo, color: part.color, low: !!part.low }]);
				labelOf(x, Y(y) + 3.4, part.label);
			}
			else if (part.kind === 'oled') {
				const [x, y] = part.at;
				const sw = 22;
				const sh = sw * part.height / part.width;
				svgEl('rect', { 'x': x - sw / 2 - 1.6, 'y': Y(y) - sh / 2 - 2.6, 'width': sw + 3.2, 'height': sh + 5.2, 'rx': 0.8, 'fill': '#1f3f8f', 'stroke': '#0f2457', 'stroke-width': 0.2 }, partsLayer);
				svgEl('rect', { x: x - sw / 2, y: Y(y) - sh / 2, width: sw, height: sh, fill: '#050608' }, partsLayer);
				const image = svgEl('image', { x: x - sw / 2, y: Y(y) - sh / 2, width: sw, height: sh, preserveAspectRatio: 'none', style: 'image-rendering: pixelated' }, partsLayer);
				oleds.set(part.address, { image, canvas: doc.createElement('canvas') });
				labelOf(x, Y(y) + sh / 2 + 4, part.label);
			}
			else if (part.kind === 'tft') {
				const s = {
					back: svgEl('rect', { 'rx': 0.8, 'fill': '#16306b', 'stroke': '#0f2457', 'stroke-width': 0.2 }, partsLayer),
					image: svgEl('image', { preserveAspectRatio: 'none' }, partsLayer),
					canvas: doc.createElement('canvas'),
					at: part.at,
					size: '',
				};
				fitTft(s, part.width ?? 240, part.height ?? 240);
				tfts.set(part.id, s);
			}
			else if (part.kind === 'servo' || part.kind === 'relay' || part.kind === 'pir') {
				const [x, y] = part.at;
				if (part.kind === 'pir')
					svgEl('circle', { 'cx': x, 'cy': Y(y), 'r': 3.6, 'fill': '#f2f2ee', 'stroke': '#b9bec5', 'stroke-width': 0.3 }, partsLayer);
				else
					svgEl('rect', { 'x': x - 4.5, 'y': Y(y) - 3, 'width': 9, 'height': 6, 'rx': 0.5, 'fill': part.kind === 'servo' ? '#17191c' : '#1f58b8', 'stroke': '#61666d', 'stroke-width': 0.2 }, partsLayer);
				labelOf(x, Y(y) + 5.4, nameOf(part));
				if (part.kind !== 'pir')
					readings.set(part.id, labelOf(x, Y(y) + 7.6, '', 'reading'));
			}
			else if (part.kind === 'sensor' || part.kind === 'clock') {
				const [x, y] = part.at;
				svgEl('rect', { 'x': x - 1.5, 'y': Y(y) - 1.5, 'width': 3, 'height': 3, 'rx': 0.3, 'fill': '#222', 'stroke': '#888', 'stroke-width': 0.12 }, partsLayer);
				labelOf(x, Y(y) - 2.4, nameOf(part));
				readings.set(part.address, labelOf(x, Y(y) + 3.6, readingText(part.address), 'reading'));
			}
			else if (part.kind === 'mcu') {
				const [x, y] = part.at;
				const [mw, mh] = [13.2, 16.6];
				svgEl('rect', { 'x': x - mw / 2, 'y': Y(y) - mh / 2, 'width': mw, 'height': mh, 'rx': 0.4, 'fill': '#1d1f22', 'stroke': '#555', 'stroke-width': 0.15 }, partsLayer);
				svgEl('rect', { 'x': x - mw / 2 + 0.6, 'y': Y(y) - mh / 2 + 4.6, 'width': mw - 1.2, 'height': mh - 5.2, 'rx': 0.3, 'fill': '#c3c7cc', 'stroke': '#8b9096', 'stroke-width': 0.15 }, partsLayer);
				const name = svgEl('text', { 'x': x, 'y': Y(y) + 2.2, 'text-anchor': 'middle', 'class': 'chip' }, partsLayer);
				name.textContent = part.label.replace(/[（(].*$/, '').replace(/\s*主控$/, '').trim();
			}
		}
		const single = (pin: number, value: number, off = false) => {
			for (const led of singles.get(pin) ?? []) {
				const level = off ? 0 : led.low ? 1 - value : value;
				led.lens.setAttribute('fill', level > 0.02 ? led.color : '#3b1515');
				led.halo.setAttribute('opacity', String(Math.min(0.9, level)));
			}
		};
		return {
			strip: (pin, colors) => (strips.get(pin) ?? []).forEach((led, i) => {
				const look = lightOf(colors[i] ?? [0, 0, 0]);
				const fill = look.glow ? `rgb(${look.rgb.map(v => Math.round(v * 255)).join(',')})` : '#2b2b2b';
				led.lens.setAttribute('fill', fill);
				led.halo.setAttribute('fill', fill);
				led.halo.setAttribute('opacity', String(look.glow));
			}),
			level: (pin, value) => single(pin, value),
			tft: (event, light) => {
				const s = tfts.get(event.id);
				if (!s)
					return;
				if (s.size !== `${event.width}x${event.height}`)
					fitTft(s, event.width, event.height);
				paintTft(event, s.canvas, light);
				s.image.setAttribute('href', s.canvas.toDataURL());
			},
			oled: (event) => {
				const o = oleds.get(event.address);
				if (o) {
					paintOled(event, o.canvas);
					o.image.setAttribute('href', o.canvas.toDataURL());
				}
			},
			reading: (address) => {
				const node = readings.get(address);
				if (node)
					node.textContent = readingText(address);
			},
			press: (pin, down) => caps.get(pin)?.setAttribute('fill', down ? '#4a4f57' : '#16181b'),
			point: () => {},
			clear: () => {
				for (const pin of strips.keys()) {
					for (const led of strips.get(pin)!) {
						led.lens.setAttribute('fill', '#2b2b2b');
						led.halo.setAttribute('opacity', '0');
					}
				}
				for (const pin of singles.keys())
					single(pin, 0, true);
				for (const o of [...oleds.values(), ...tfts.values()])
					o.image.removeAttribute('href');
			},
			look: (command, value) => {
				if (command === 'night')
					doc.body.classList.toggle('night', !!value);
			},
			photo: () => {
				const copy = svg.cloneNode(true) as SVGElement;
				copy.setAttribute('xmlns', SVG);
				copy.setAttribute('width', '1200');
				copy.setAttribute('height', String(Math.round(1200 * (maxY - minY) / (maxX - minX))));
				const style = doc.createElementNS(SVG, 'style');
				style.textContent = '.label{font:1.8px sans-serif;fill:#f0f0f0}.reading{font:700 1.8px sans-serif;fill:#7ee787}.chip{font:700 1.7px sans-serif;fill:#333}';
				copy.prepend(style);
				return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(copy))}`;
			},
		};
	};

	const sceneView = (scene: NonNullable<SimBoard['scene']>): View => {
		const canvas = el('canvas', { class: 'gl' });
		const overlay = el('div', { class: 'overlay' });
		const hint = el('div', { class: 'hint3d' }, t('拖动旋转 · 右键或 Shift 拖动平移 · 滚轮缩放 · 双击复位 · 点板上的按键试试', 'Drag to rotate · right-drag or Shift to pan · wheel to zoom · double-click to reset · click the buttons on the board'));
		stage.classList.add('three');
		stage.append(canvas, overlay, hint);
		const gl = canvas.getContext('webgl2', { antialias: true });
		const groupIndex = new Map(scene.groups.map((g, i) => [g.ref, i]));
		const groupsOf = (part: SimPart) => (part.refs ?? []).map(ref => groupIndex.get(ref) ?? -1);
		const G = scene.groups.length;
		const state = new Float32Array(G * 4);
		let dirty = true;
		const strips = new Map<number, number[]>();
		const singles = new Map<number, Array<{ g: number; rgb: [number, number, number]; low: boolean }>>();
		const buttons = new Map<number, number[]>();
		const buttonOfGroup = new Map<number, number>();
		const glows: Array<{ g: number; rgb: [number, number, number]; level: number }> = [];
		const glowOf = new Map<number, (typeof glows)[number]>();
		for (const part of board.parts) {
			const groups = groupsOf(part);
			if (part.kind === 'ws2812') {
				strips.set(part.pin, [...strips.get(part.pin) ?? [], ...groups]);
			}
			else if (part.kind === 'led') {
				singles.set(part.pin, [...singles.get(part.pin) ?? [], ...groups.map(g => ({ g, rgb: hexRgb(part.color), low: !!part.low }))]);
			}
			else if (part.kind === 'button') {
				buttons.set(part.pin, groups);
				for (const g of groups)
					buttonOfGroup.set(g, part.pin);
			}
			if (part.kind === 'ws2812' || part.kind === 'led') {
				for (const g of groups) {
					if (g >= 0 && !glowOf.has(g)) {
						const glow = { g, rgb: [0, 0, 0] as [number, number, number], level: 0 };
						glows.push(glow);
						glowOf.set(g, glow);
					}
				}
			}
		}
		const light = (g: number, rgb: [number, number, number], level: number) => {
			if (g < 0)
				return;
			state.set([rgb[0] * level, rgb[1] * level, rgb[2] * level], g * 4);
			const glow = glowOf.get(g);
			if (glow) {
				glow.rgb = rgb;
				glow.level = level;
			}
			dirty = true;
		};
		const box = (g: number) => scene.groups[g]!.box;
		const center = (g: number): [number, number, number] => {
			const b = box(g);
			return [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, b[5]];
		};

		const labels: Array<{ node: HTMLElement; at: () => [number, number, number] }> = [];
		const outline = scene.outline as Array<[number, number]>;
		const onBoard = (g: number) => {
			const [x, y] = center(g);
			return inPolygon(x, y, outline);
		};
		const tag = (g: number, text: string, cls = '') => {
			const node = el('div', { class: `tag ${cls}` }, text);
			overlay.append(node);
			labels.push({ node, at: () => {
				const [x, y, z] = center(g);
				return [x, y, z + 1.2 + state[g * 4 + 3]!];
			} });
			return node;
		};
		const readings = new Map<number | string, HTMLElement>();
		const names = new Map<SimPart, HTMLElement>();
		const missing: string[] = [];
		for (const part of board.parts) {
			const groups = groupsOf(part);
			for (const [i, g] of groups.entries()) {
				if (g < 0)
					missing.push(part.refs![i]!);
			}
			const g = groups.find(x => x >= 0);
			if (g === undefined)
				continue;
			const off = groups.some(x => x >= 0 && !onBoard(x));
			if (off) {
				tag(g, `${nameOf(part)}${part.refs?.[0] ? ` ${part.refs[0]}` : ''} · ${t('不在板上', 'off the board')}`, 'warn');
			}
			else if (part.kind === 'button') {
				names.set(part, tag(g, part.title ? 'BOOT' : plainKeys > 1 ? String(buttonPins.indexOf(part.pin) + 1) : t('按我', 'Press'), part.title ? 'name' : 'num'));
			}
			else if (part.kind === 'sensor' || part.kind === 'clock' || part.kind === 'servo' || part.kind === 'relay') {
				const node = tag(g, `${nameOf(part)} `, 'name');
				const key = 'address' in part ? part.address : part.id;
				const value = el('b', {}, readingText(key));
				node.append(value);
				readings.set(key, value);
				names.set(part, node);
			}
			else if (part.kind !== 'ws2812' && part.kind !== 'oled' && part.kind !== 'tft') {
				names.set(part, tag(g, nameOf(part), 'name'));
			}
		}
		const offBoard = board.parts.flatMap(part => groupsOf(part).flatMap((g, i) => (g >= 0 && !onBoard(g) ? [part.refs![i]!] : [])));
		if (offBoard.length)
			stage.append(el('div', { class: 'banner warn' }, t(`${offBoard.join('、')} 还没摆到板子上（在板外，缩小视图能看到）`, `${offBoard.join(', ')} ${offBoard.length > 1 ? 'are' : 'is'} not on the board yet (zoom out to see)`)));
		if (missing.length)
			board.notes.unshift(t(`PCB 上找不到 ${missing.join('、')}：原理图改过还没更新到 PCB？`, `${missing.join(', ')} not found on the PCB: update the PCB from the schematic?`));
		if (scene.omitted)
			board.notes.push(t(`离板子远的 ${scene.omitted} 个元件和模拟无关，没有画出来`, `${scene.omitted} parts far from the board are not shown`));

		interface Screen { canvas: HTMLCanvasElement; quad: number[]; face: number[]; body: number[][]; skin: HTMLCanvasElement; skinTexture: WebGLTexture | null; texture: WebGLTexture | null }
		const screens = new Map<number | string, Screen>();
		/** 彩屏的画面换了长宽，模块跟着重摆 */
		const refit = new Map<string, (w: number, h: number) => void>();
		const moduleSkin = (w: number, h: number, pins: number, glassBox: [number, number, number, number]) => {
			const k = 24;
			const c = doc.createElement('canvas');
			c.width = Math.round(w * k);
			c.height = Math.round(h * k);
			const ctx = c.getContext('2d')!;
			ctx.fillStyle = '#16306b';
			ctx.fillRect(0, 0, c.width, c.height);
			for (const [x, y] of [[2.2, 2.2], [w - 2.2, 2.2], [2.2, h - 2.2], [w - 2.2, h - 2.2]] as const) {
				ctx.fillStyle = '#c9a35a';
				ctx.beginPath();
				ctx.arc(x * k, y * k, 1.55 * k, 0, 7);
				ctx.fill();
				ctx.fillStyle = '#101114';
				ctx.beginPath();
				ctx.arc(x * k, y * k, 1.05 * k, 0, 7);
				ctx.fill();
			}
			for (let i = 0; i < pins; i++) {
				const x = w / 2 + (i - (pins - 1) / 2) * 2.54;
				ctx.fillStyle = '#c9a35a';
				ctx.beginPath();
				ctx.arc(x * k, 2.2 * k, 0.85 * k, 0, 7);
				ctx.fill();
				ctx.fillStyle = '#e6e8ec';
				ctx.fillRect((x - 0.32) * k, (2.2 - 0.32) * k, 0.64 * k, 0.64 * k);
			}
			ctx.fillStyle = '#07080a';
			const [gx, gy, gw, gh] = glassBox.map(v => v * k) as [number, number, number, number];
			ctx.fillRect(gx, gy, gw, gh);
			const glass = ctx.createLinearGradient(0, gy, 0, gy + gh);
			glass.addColorStop(0, 'rgba(255,255,255,.02)');
			glass.addColorStop(1, 'rgba(255,255,255,.09)');
			ctx.fillStyle = glass;
			ctx.fillRect(gx, gy, gw, gh);
			return c;
		};
		const boardBox = scene.groups[0]!.box;
		const boardCenter = [(boardBox[0] + boardBox[3]) / 2, (boardBox[1] + boardBox[4]) / 2];
		for (const part of board.parts) {
			if (part.kind !== 'oled' && part.kind !== 'tft')
				continue;
			const g = groupsOf(part).find(x => x >= 0);
			if (g === undefined)
				continue;
			const b = box(g);
			const [hx, hy] = [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2];
			const alongX = b[3] - b[0] >= b[4] - b[1];
			// 模块从排针往板子中间那边伸出去
			const toward = alongX ? Math.sign(boardCenter[1]! - hy) || -1 : Math.sign(boardCenter[0]! - hx) || -1;
			const away: [number, number] = alongX ? [0, toward] : [toward, 0];
			const right: [number, number] = [-away[1], away[0]];
			const z = b[5] + 0.3;
			const at = (u: number, v: number, dz = 0): number[] => [hx + right[0] * u + away[0] * (v - 2.2), hy + right[1] * u + away[1] * (v - 2.2), z + dz];
			const rect = (u0: number, v0: number, u1: number, v1: number, dz: number) => [...at(u0, v0, dz), ...at(u1, v0, dz), ...at(u1, v1, dz), ...at(u0, v1, dz)];
			const wall = (u0: number, v0: number, u1: number, v1: number) => [...at(u0, v0), ...at(u1, v1), ...at(u1, v1, 1.2), ...at(u0, v0, 1.2)];
			const pins = part.kind === 'oled' ? 4 : 8;
			const shape = (w: number, h: number, m: number) => {
				const [W, H] = [Math.max(w + 2 * m, pins * 2.54 + 4), h + 10 + m];
				return {
					top: H,
					skin: moduleSkin(W, H, pins, [W / 2 - w / 2 - 1.6, 5, w + 3.2, h + 3.4]),
					face: rect(-W / 2, 0, W / 2, H, 1.2),
					body: [rect(-W / 2, 0, W / 2, H, 0), wall(-W / 2, 0, W / 2, 0), wall(W / 2, 0, W / 2, H), wall(W / 2, H, -W / 2, H), wall(-W / 2, H, -W / 2, 0)],
					quad: rect(-w / 2, 6.8, w / 2, 6.8 + h, 1.3),
				};
			};
			const sized = (w: number, h: number) => shape(32 * w / Math.max(w, h), 32 * h / Math.max(w, h), 2.6);
			const first = part.kind === 'oled' ? shape(22, 11, 2.65) : sized(part.width ?? 240, part.height ?? 240);
			let top = part.kind === 'oled' ? 27.8 : first.top;
			const made: Screen = { canvas: doc.createElement('canvas'), ...first, skinTexture: null, texture: null };
			if (part.kind === 'oled') {
				// 0.96 寸模块比屏幕高一截
				const [W, H] = [27.3, 27.8];
				Object.assign(made, {
					skin: moduleSkin(W, H, 4, [W / 2 - 13, 5, 26, 15.5]),
					face: rect(-W / 2, 0, W / 2, H, 1.2),
					body: [rect(-W / 2, 0, W / 2, H, 0), wall(-W / 2, 0, W / 2, 0), wall(W / 2, 0, W / 2, H), wall(W / 2, H, -W / 2, H), wall(-W / 2, H, -W / 2, 0)],
				});
			}
			else {
				let size = `${part.width ?? 240}x${part.height ?? 240}`;
				refit.set(part.id, (w, h) => {
					if (size === `${w}x${h}`)
						return;
					size = `${w}x${h}`;
					const next = sized(w, h);
					top = next.top;
					Object.assign(made, next);
					made.skinTexture = still(made.skin);
				});
			}
			screens.set(part.kind === 'oled' ? part.address : part.id, made);
			labels.push({ node: (() => {
				const node = el('div', { class: 'tag name module' }, part.kind === 'tft' ? t('彩屏（插在排针上）', 'Colour display (plugs into the header)') : t('屏幕（插在排针上）', 'Display (plugs into the header)'));
				overlay.append(node);
				return node;
			})(), at: () => at(0, top, 1.3) as [number, number, number] });
		}

		const api: View = {
			// 相机建好以后换成真的
			look: () => {},
			photo: () => '',
			strip: (pin, colors) => (strips.get(pin) ?? []).forEach((g, i) => {
				const look = lightOf(colors[i] ?? [0, 0, 0]);
				light(g, look.rgb, look.glow);
			}),
			level: (pin, value) => (singles.get(pin) ?? []).forEach((led) => {
				const v = led.low ? 1 - value : value;
				light(led.g, led.rgb, v > 0.02 ? 0.35 + 0.65 * v : 0);
			}),
			tft: (event, light) => {
				const s = screens.get(event.id);
				if (!s || !gl)
					return;
				refit.get(event.id)?.(event.width, event.height);
				paintTft(event, s.canvas, light);
				uploadScreen(s);
			},
			oled: (event) => {
				const s = screens.get(event.address);
				if (s) {
					paintOled(event, s.canvas);
					uploadScreen(s);
				}
			},
			reading: (address) => {
				const node = readings.get(address);
				if (node)
					node.textContent = readingText(address);
			},
			press: (pin, down) => {
				for (const g of buttons.get(pin) ?? []) {
					if (g >= 0)
						state[g * 4 + 3] = down ? 0.35 : 0;
				}
				dirty = true;
			},
			point: part => names.forEach((node, key) => node.classList.toggle('point', key === part)),
			clear: () => {
				for (let g = 0; g < G; g++)
					state.set([0, 0, 0], g * 4);
				for (const glow of glows)
					glow.level = 0;
				for (const s of screens.values()) {
					s.canvas.width = 1;
					s.canvas.height = 1;
					uploadScreen(s);
				}
				dirty = true;
			},
		};
		if (!gl) {
			stage.append(el('div', { class: 'banner error' }, t('这个浏览器不支持 WebGL2，画不了 3D 板子', 'This browser has no WebGL2, so the 3D board cannot be drawn')));
			return api;
		}

		// ---- WebGL ----
		const shader = (type: number, source: string) => {
			const s = gl.createShader(type)!;
			gl.shaderSource(s, source);
			gl.compileShader(s);
			if (!gl.getShaderParameter(s, gl.COMPILE_STATUS))
				throw new Error(gl.getShaderInfoLog(s) ?? 'shader');
			return s;
		};
		const program = (vs: string, fs: string) => {
			const p = gl.createProgram()!;
			gl.attachShader(p, shader(gl.VERTEX_SHADER, vs));
			gl.attachShader(p, shader(gl.FRAGMENT_SHADER, fs));
			gl.linkProgram(p);
			if (!gl.getProgramParameter(p, gl.LINK_STATUS))
				throw new Error(gl.getProgramInfoLog(p) ?? 'program');
			return p;
		};
		const meshProgram = program(`#version 300 es
in vec3 a_pos; in uint a_group; in vec3 a_color;
uniform mat4 u_mvp; uniform vec3 u_origin; uniform vec3 u_scale; uniform highp sampler2D u_state;
out vec3 v_world; out vec3 v_color; out vec4 v_state; flat out uint v_group;
void main() {
	vec3 w = u_origin + a_pos * u_scale;
	vec4 st = texelFetch(u_state, ivec2(int(a_group), 0), 0);
	w.z -= st.a;
	v_world = w; v_color = a_color; v_state = st; v_group = a_group;
	gl_Position = u_mvp * vec4(w, 1.0);
}`, `#version 300 es
precision highp float;
in vec3 v_world; in vec3 v_color; in vec4 v_state; flat in uint v_group;
uniform vec3 u_eye; uniform int u_pick; uniform float u_day; uniform int u_mark;
uniform int u_lamps; uniform vec3 u_lamp[24]; uniform vec3 u_light[24];
out vec4 o;
vec3 aces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
void main() {
	if (u_pick == 1) {
		uint g = v_group + 1u;
		o = vec4(float(g & 255u) / 255.0, float((g >> 8) & 255u) / 255.0, 0.0, 1.0);
		return;
	}
	vec3 n = normalize(cross(dFdx(v_world), dFdy(v_world)));
	vec3 view = normalize(u_eye - v_world);
	if (dot(n, view) < 0.0) n = -n;
	vec3 base = pow(v_color, vec3(2.2));
	float hi = max(max(v_color.r, v_color.g), v_color.b);
	float lo = min(min(v_color.r, v_color.g), v_color.b);
	bool metal = v_group != 0u && ((hi - lo < 0.07 && hi > 0.7 && hi < 0.95) || (hi > 0.9 && v_color.b < 0.65 && v_color.g > 0.7));
	vec3 l1 = normalize(vec3(0.35, -0.55, 0.9));
	vec3 l2 = normalize(vec3(-0.7, 0.45, 0.35));
	// 一间暗屋子：头顶一盏柔光灯箱，侧后一点补光；金属和板面的漆会映出灯箱
	vec3 r = reflect(-view, n);
	float box = smoothstep(0.80, 0.97, dot(r, l1));
	vec3 env = vec3(0.05, 0.052, 0.058) + vec3(0.22, 0.23, 0.26) * smoothstep(-0.2, 1.0, r.z) + vec3(1.5, 1.45, 1.38) * box;
	float amb = 0.10 + 0.12 * (n.z * 0.5 + 0.5);
	float key = max(dot(n, l1), 0.0) * 0.85 + max(dot(n, l2), 0.0) * 0.22;
	float fr = 0.04 + 0.96 * pow(1.0 - max(dot(n, view), 0.0), 5.0);
	// 板面是一层有点反光的漆：底色压深，亮处靠反光，不是平涂的绿
	bool paint = v_group == 0u && !metal && hi < 0.9;
	vec3 c = metal ? base * (env * 1.15 + amb) : paint ? base * (amb + key * 0.62) + env * (fr * 0.9 + 0.035) : base * (amb + key) + env * fr * 0.8;
	c *= u_day;
	// 板上每颗亮着的灯都照得到旁边
	for (int i = 0; i < u_lamps; i++) {
		vec3 L = u_lamp[i] - v_world;
		float d2 = dot(L, L);
		float face = dot(n, L) / sqrt(d2 + 0.01);
		vec3 h = normalize(normalize(L) + view);
		c += u_light[i] * (base * max(0.0, face * 0.7 + 0.3) + pow(max(dot(n, h), 0.0), 40.0) * (metal ? 0.5 : 0.10)) * 26.0 / (d2 + 5.0);
	}
	if (u_mark >= 0) c = int(v_group) == u_mark ? mix(c, vec3(1.0, 0.72, 0.1), 0.6) : c * 0.45;
	float e = max(max(v_state.r, v_state.g), v_state.b);
	if (e > 0.0) {
		float top = clamp(n.z, 0.0, 1.0);
		c = mix(c, (v_state.rgb / e * 1.6 + 0.9) * (0.4 + e), clamp(e * (0.35 + 0.65 * top), 0.0, 1.0));
	}
	o = vec4(pow(aces(c * 1.15), vec3(1.0 / 2.2)), 1.0);
}`);
		const glowProgram = program(`#version 300 es
in vec3 a_pos; in vec4 a_color;
uniform mat4 u_mvp; uniform float u_px;
out vec4 v_color;
void main() {
	gl_Position = u_mvp * vec4(a_pos, 1.0);
	gl_PointSize = min(512.0, u_px * a_color.a / gl_Position.w);
	v_color = a_color;
}`, `#version 300 es
precision mediump float;
in vec4 v_color;
out vec4 o;
void main() {
	float d = length(gl_PointCoord - 0.5) * 2.0;
	float a = max(0.0, exp(-d * d * 26.0) * 0.7 + exp(-d * d * 4.5) * 0.30) * (1.0 - smoothstep(0.7, 1.0, d));
	o = vec4(v_color.rgb * a, 0.0);
}`);
		const quadProgram = program(`#version 300 es
in vec3 a_pos; in vec2 a_uv;
uniform mat4 u_mvp;
out vec2 v_uv;
void main() { v_uv = a_uv; gl_Position = u_mvp * vec4(a_pos, 1.0); }`, `#version 300 es
precision mediump float;
in vec2 v_uv;
uniform sampler2D u_tex; uniform vec4 u_color; uniform int u_textured;
out vec4 o;
void main() {
	if (u_textured == 0) o = u_color;
	else if (u_textured == 2) o = vec4(0.0, 0.0, 0.0, texture(u_tex, v_uv).a * u_color.a);
	else o = vec4(texture(u_tex, v_uv).rgb * u_color.rgb, 1.0);
}`);

		const stateTex = gl.createTexture();
		gl.bindTexture(gl.TEXTURE_2D, stateTex);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, G, 1, 0, gl.RGBA, gl.FLOAT, state);

		const meshVao = gl.createVertexArray();
		let indexCount = 0;
		const glowVao = gl.createVertexArray();
		const glowBuffer = gl.createBuffer();
		const quadVao = gl.createVertexArray();
		const quadBuffer = gl.createBuffer();
		gl.bindVertexArray(glowVao);
		gl.bindBuffer(gl.ARRAY_BUFFER, glowBuffer);
		gl.enableVertexAttribArray(gl.getAttribLocation(glowProgram, 'a_pos'));
		gl.vertexAttribPointer(gl.getAttribLocation(glowProgram, 'a_pos'), 3, gl.FLOAT, false, 28, 0);
		gl.enableVertexAttribArray(gl.getAttribLocation(glowProgram, 'a_color'));
		gl.vertexAttribPointer(gl.getAttribLocation(glowProgram, 'a_color'), 4, gl.FLOAT, false, 28, 12);
		gl.bindVertexArray(quadVao);
		gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
		gl.enableVertexAttribArray(gl.getAttribLocation(quadProgram, 'a_pos'));
		gl.vertexAttribPointer(gl.getAttribLocation(quadProgram, 'a_pos'), 3, gl.FLOAT, false, 20, 0);
		gl.enableVertexAttribArray(gl.getAttribLocation(quadProgram, 'a_uv'));
		gl.vertexAttribPointer(gl.getAttribLocation(quadProgram, 'a_uv'), 2, gl.FLOAT, false, 20, 12);
		gl.bindVertexArray(null);
		function uploadScreen(s: Screen) {
			if (!gl)
				return;
			s.texture ??= gl.createTexture();
			gl.bindTexture(gl.TEXTURE_2D, s.texture);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, s.canvas);
			dirty = true;
		}
		function still(source: HTMLCanvasElement) {
			if (!gl)
				return null;
			const texture = gl.createTexture();
			gl.bindTexture(gl.TEXTURE_2D, texture);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
			gl.generateMipmap(gl.TEXTURE_2D);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
			return texture;
		}
		for (const s of screens.values()) {
			s.canvas.width = 1;
			s.canvas.height = 1;
			uploadScreen(s);
			s.skinTexture = still(s.skin);
		}
		const shadow = (() => {
			const xs = outline.map(p => p[0]);
			const ys = outline.map(p => p[1]);
			const reach = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) * 0.3;
			const [x0, y0, x1, y1] = [Math.min(...xs) - reach, Math.min(...ys) - reach, Math.max(...xs) + reach, Math.max(...ys) + reach];
			if (![x0, y0, x1, y1].every(Number.isFinite))
				return undefined;
			const c = doc.createElement('canvas');
			c.width = c.height = 256;
			const ctx = c.getContext('2d')!;
			ctx.filter = 'blur(16px)';
			ctx.beginPath();
			for (const [x, y] of outline)
				ctx.lineTo((x - x0) / (x1 - x0) * 256, (y - y0) / (y1 - y0) * 256);
			ctx.fill();
			return { texture: still(c), quad: [x0, y0, -5, x1, y0, -5, x1, y1, -5, x0, y1, -5] };
		})();

		const loading = el('div', { class: 'banner' }, t('正在载入 3D 板子…', 'Loading the 3D board…'));
		stage.append(loading);
		(async () => {
			const packed = Uint8Array.from(atob(scene.data), c => c.charCodeAt(0));
			const stream = new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip'));
			const buffer = await new Response(stream).arrayBuffer();
			const I = scene.indices;
			const V = scene.vertices;
			gl.bindVertexArray(meshVao);
			const index = gl.createBuffer();
			gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, index);
			gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(buffer, 0, I), gl.STATIC_DRAW);
			const attr = (name: string, data: ArrayBufferView, size: number, type: number, normalized: boolean, integer = false) => {
				const b = gl.createBuffer();
				gl.bindBuffer(gl.ARRAY_BUFFER, b);
				gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
				const loc = gl.getAttribLocation(meshProgram, name);
				gl.enableVertexAttribArray(loc);
				if (integer)
					gl.vertexAttribIPointer(loc, size, type, 0, 0);
				else
					gl.vertexAttribPointer(loc, size, type, normalized, 0, 0);
			};
			attr('a_pos', new Uint16Array(buffer, I * 4, V * 3), 3, gl.UNSIGNED_SHORT, false);
			attr('a_group', new Uint16Array(buffer, I * 4 + V * 6, V), 1, gl.UNSIGNED_SHORT, false, true);
			const colors = new Uint8Array(buffer, I * 4 + V * 8, V * 3);
			if (board.mask && board.mask !== 'green') {
				const group = new Uint16Array(buffer, I * 4 + V * 6, V);
				for (let i = 0; i < V; i++) {
					if (group[i])
						continue;
					const [r, g, b] = [colors[i * 3]!, colors[i * 3 + 1]!, colors[i * 3 + 2]!];
					if (r === 26 && g === 102 && b === 54)
						colors.set(paint[2], i * 3);
					else if (Math.min(r, g, b) > 240)
						colors.set(paint[3], i * 3);
				}
			}
			attr('a_color', colors, 3, gl.UNSIGNED_BYTE, true);
			gl.bindVertexArray(null);
			indexCount = I;
			loading.remove();
			dirty = true;
		})().catch((error) => {
			loading.textContent = `${t('3D 板子载入失败：', '3D board failed to load: ')}${String(error)}`;
			loading.classList.add('error');
		});

		const all = (Number.isFinite(boardBox[0]) ? [boardBox] : scene.groups.map(g => g.box)).filter(b => Number.isFinite(b[0]));
		const lo = [0, 1, 2].map(a => Math.min(...all.map(b => b[a]!)));
		const hi = [0, 1, 2].map(a => Math.max(...all.map(b => b[a + 3]!)));
		const home = { target: [(lo[0]! + hi[0]!) / 2, (lo[1]! + hi[1]!) / 2, 0], yaw: -Math.PI / 2, pitch: 0.95, dist: Math.max(hi[0]! - lo[0]!, hi[1]! - lo[1]!) * 1.5 + 10 };
		let cam = { ...home, target: [...home.target] };
		let day = 1;
		let mark = -1;
		let spin = false;
		const fov = 0.62;
		const eyeOf = () => {
			const c = Math.cos(cam.pitch);
			return [cam.target[0]! + cam.dist * c * Math.cos(cam.yaw), cam.target[1]! + cam.dist * c * Math.sin(cam.yaw), cam.target[2]! + cam.dist * Math.sin(cam.pitch)];
		};
		const mvpOf = (aspect: number) => {
			const eye = eyeOf();
			const f = cam.target.map((v, i) => v - eye[i]!);
			const fl = Math.hypot(...f);
			const fw = f.map(v => v / fl);
			let s = [fw[1]! * 1 - 0, 0 - fw[0]! * 1, 0];
			const sl = Math.hypot(...s) || 1;
			s = s.map(v => v / sl);
			const u = [s[1]! * fw[2]! - s[2]! * fw[1]!, s[2]! * fw[0]! - s[0]! * fw[2]!, s[0]! * fw[1]! - s[1]! * fw[0]!];
			const dot = (a: number[], b: number[]) => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
			const view = [s[0]!, u[0]!, -fw[0]!, 0, s[1]!, u[1]!, -fw[1]!, 0, s[2]!, u[2]!, -fw[2]!, 0, -dot(s, eye), -dot(u, eye), dot(fw, eye), 1];
			const near = cam.dist * 0.02;
			const far = cam.dist * 20;
			const k = 1 / Math.tan(fov / 2) * Math.min(1, aspect / 1.15);
			const proj = [k / aspect, 0, 0, 0, 0, k, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0];
			const out = new Float32Array(16);
			for (let c = 0; c < 4; c++) {
				for (let r = 0; r < 4; r++)
					out[c * 4 + r] = proj[r]! * view[c * 4]! + proj[4 + r]! * view[c * 4 + 1]! + proj[8 + r]! * view[c * 4 + 2]! + proj[12 + r]! * view[c * 4 + 3]!;
			}
			return { mvp: out, eye };
		};

		// ---- 画一帧 ----
		let pickBuffer: { fb: WebGLFramebuffer; w: number; h: number } | undefined;
		const draw = (pick: boolean) => {
			const w = canvas.width;
			const h = canvas.height;
			const { mvp, eye } = mvpOf(w / Math.max(1, h));
			gl.viewport(0, 0, w, h);
			gl.enable(gl.DEPTH_TEST);
			gl.disable(gl.BLEND);
			gl.depthMask(true);
			// 底是透明的，背景的明暗由页面的样式管
			gl.clearColor(0, 0, 0, 0);
			gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
			if (!indexCount)
				return;
			gl.useProgram(meshProgram);
			gl.uniformMatrix4fv(gl.getUniformLocation(meshProgram, 'u_mvp'), false, mvp);
			gl.uniform3fv(gl.getUniformLocation(meshProgram, 'u_origin'), scene.origin);
			gl.uniform3fv(gl.getUniformLocation(meshProgram, 'u_scale'), scene.scale);
			gl.uniform3fv(gl.getUniformLocation(meshProgram, 'u_eye'), eye);
			gl.uniform1i(gl.getUniformLocation(meshProgram, 'u_pick'), pick ? 1 : 0);
			gl.uniform1f(gl.getUniformLocation(meshProgram, 'u_day'), day);
			gl.uniform1i(gl.getUniformLocation(meshProgram, 'u_mark'), mark);
			const shining = glows.filter(g => g.level > 0).slice(0, 24);
			gl.uniform1i(gl.getUniformLocation(meshProgram, 'u_lamps'), shining.length);
			if (shining.length) {
				gl.uniform3fv(gl.getUniformLocation(meshProgram, 'u_lamp'), shining.flatMap((g) => {
					const b = box(g.g);
					return [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, b[5] + 0.9];
				}));
				gl.uniform3fv(gl.getUniformLocation(meshProgram, 'u_light'), shining.flatMap(g => g.rgb.map(v => v ** 2.2 * g.level)));
			}
			gl.activeTexture(gl.TEXTURE0);
			gl.bindTexture(gl.TEXTURE_2D, stateTex);
			gl.uniform1i(gl.getUniformLocation(meshProgram, 'u_state'), 0);
			gl.bindVertexArray(meshVao);
			gl.drawElements(gl.TRIANGLES, indexCount, gl.UNSIGNED_INT, 0);
			if (pick)
				return;
			const quads = () => {
				gl.useProgram(quadProgram);
				gl.uniformMatrix4fv(gl.getUniformLocation(quadProgram, 'u_mvp'), false, mvp);
				gl.uniform1i(gl.getUniformLocation(quadProgram, 'u_tex'), 0);
				gl.activeTexture(gl.TEXTURE0);
				gl.bindVertexArray(quadVao);
				gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
				gl.enable(gl.BLEND);
				gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
			};
			const quad = (corners: number[], mode: number, color: number[], texture: WebGLTexture | null = null) => {
				const uv = [0, 0, 1, 0, 1, 1, 0, 1];
				const v: number[] = [];
				for (const i of [0, 1, 2, 0, 2, 3])
					v.push(corners[i * 3]!, corners[i * 3 + 1]!, corners[i * 3 + 2]!, uv[i * 2]!, uv[i * 2 + 1]!);
				gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(v), gl.DYNAMIC_DRAW);
				gl.uniform1i(gl.getUniformLocation(quadProgram, 'u_textured'), mode);
				gl.uniform4fv(gl.getUniformLocation(quadProgram, 'u_color'), color);
				if (texture)
					gl.bindTexture(gl.TEXTURE_2D, texture);
				gl.drawArrays(gl.TRIANGLES, 0, 6);
			};
			// 板子在桌上的影子：从背面看就不画了
			if (shadow && cam.pitch > 0.05) {
				quads();
				gl.depthMask(false);
				quad(shadow.quad, 2, [0, 0, 0, 0.55], shadow.texture);
				gl.depthMask(true);
			}
			// 灯的光晕：叠加混合，不挡后面
			const lit = glows.filter(g => g.level > 0);
			gl.enable(gl.BLEND);
			if (lit.length) {
				const data = new Float32Array(lit.length * 7);
				lit.forEach((glow, i) => {
					const b = box(glow.g);
					const size = Math.max(b[3] - b[0], b[4] - b[1]) * 7;
					data.set([(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, b[5] - state[glow.g * 4 + 3]! + 0.2, glow.rgb[0] * glow.level, glow.rgb[1] * glow.level, glow.rgb[2] * glow.level, size], i * 7);
				});
				gl.useProgram(glowProgram);
				gl.uniformMatrix4fv(gl.getUniformLocation(glowProgram, 'u_mvp'), false, mvp);
				gl.uniform1f(gl.getUniformLocation(glowProgram, 'u_px'), h / (2 * Math.tan(fov / 2)));
				gl.bindVertexArray(glowVao);
				gl.bindBuffer(gl.ARRAY_BUFFER, glowBuffer);
				gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
				gl.blendFunc(gl.ONE, gl.ONE);
				gl.disable(gl.DEPTH_TEST);
				gl.drawArrays(gl.POINTS, 0, lit.length);
				gl.enable(gl.DEPTH_TEST);
			}
			// 屏幕模块盖在光晕上面，字才看得清
			quads();
			const dusk = 0.35 + 0.65 * day;
			for (const s of screens.values()) {
				for (const side of s.body)
					quad(side, 0, [0.05 * dusk, 0.1 * dusk, 0.24 * dusk, 1]);
				quad(s.face, 1, [dusk, dusk, dusk, 1], s.skinTexture);
				quad(s.quad, 1, [1, 1, 1, 1], s.texture);
			}
			gl.bindVertexArray(null);
			// 标签跟着转
			const rect = canvas.getBoundingClientRect();
			const project = (x: number, y: number, z: number): [number, number, number] => {
				const cw = mvp[3]! * x + mvp[7]! * y + mvp[11]! * z + mvp[15]!;
				return [((mvp[0]! * x + mvp[4]! * y + mvp[8]! * z + mvp[12]!) / cw + 1) / 2 * rect.width, (1 - (mvp[1]! * x + mvp[5]! * y + mvp[9]! * z + mvp[13]!) / cw) / 2 * rect.height, cw];
			};
			const glass = [...screens.values()].map(s => ({ z: s.quad[2]!, ring: [0, 3, 6, 9].map(i => project(s.quad[i]!, s.quad[i + 1]!, s.quad[i + 2]!).slice(0, 2) as [number, number]) }));
			for (const label of labels) {
				const [x, y, z] = label.at();
				const [px, py, cw] = project(x, y, z);
				const covers = glass.some(g => z < g.z && [0, 14, 28].some(up => inPolygon(px, py - up, g.ring)));
				label.node.style.display = cw > 0 && !covers ? '' : 'none';
				label.node.style.transform = `translate(${px.toFixed(1)}px, ${py.toFixed(1)}px) translate(-50%, -100%)`;
			}
		};
		/** 鼠标下面是哪一组（-1 是空白） */
		const pickAt = (px: number, py: number): number => {
			if (!indexCount)
				return -1;
			const w = canvas.width;
			const h = canvas.height;
			if (!pickBuffer || pickBuffer.w !== w || pickBuffer.h !== h) {
				const fb = gl.createFramebuffer()!;
				gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
				const color = gl.createRenderbuffer();
				gl.bindRenderbuffer(gl.RENDERBUFFER, color);
				gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, w, h);
				gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, color);
				const depth = gl.createRenderbuffer();
				gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
				gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
				gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
				pickBuffer = { fb, w, h };
			}
			gl.bindFramebuffer(gl.FRAMEBUFFER, pickBuffer.fb);
			draw(true);
			const pixel = new Uint8Array(4);
			const ratio = w / canvas.clientWidth;
			gl.readPixels(Math.floor(px * ratio), Math.floor(h - py * ratio), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
			gl.bindFramebuffer(gl.FRAMEBUFFER, null);
			dirty = true;
			return pixel[0]! + pixel[1]! * 256 - 1;
		};

		let drag: { x: number; y: number; pan: boolean } | undefined;
		let pressed: number | undefined;
		canvas.addEventListener('contextmenu', event => event.preventDefault());
		const fingers = new Map<number, { x: number; y: number }>();
		const spread = () => {
			const [a, b] = [...fingers.values()] as [{ x: number; y: number }, { x: number; y: number }];
			return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
		};
		const pan = (dx: number, dy: number) => {
			const k = cam.dist / canvas.clientHeight * 1.1;
			const [sx, sy] = [-Math.sin(cam.yaw), Math.cos(cam.yaw)];
			const [fx, fy] = [-Math.cos(cam.yaw), -Math.sin(cam.yaw)];
			cam.target[0] = cam.target[0]! - (dx * sx - dy * fx) * k;
			cam.target[1] = cam.target[1]! - (dx * sy - dy * fy) * k;
		};
		const zoom = (factor: number) => {
			cam.dist = Math.min(home.dist * 4, Math.max(home.dist * 0.08, cam.dist * factor));
			dirty = true;
		};
		canvas.addEventListener('pointerdown', (event) => {
			if (event.pointerType === 'touch') {
				fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
				if (fingers.size === 2) {
					drag = undefined;
					canvas.setPointerCapture(event.pointerId);
					return;
				}
			}
			const r = canvas.getBoundingClientRect();
			const g = pickAt(event.clientX - r.left, event.clientY - r.top);
			const pin = buttonOfGroup.get(g);
			canvas.setPointerCapture(event.pointerId);
			if (pin !== undefined && event.button === 0) {
				pressed = pin;
				press(pin, true);
				return;
			}
			drag = { x: event.clientX, y: event.clientY, pan: event.button === 2 || event.shiftKey };
		});
		let lastHover = 0;
		canvas.addEventListener('pointermove', (event) => {
			if (fingers.has(event.pointerId)) {
				const before = fingers.size === 2 ? spread() : undefined;
				fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
				if (before) {
					const after = spread();
					pan(after.x - before.x, after.y - before.y);
					zoom(before.d / after.d);
					return;
				}
			}
			if (drag) {
				const dx = event.clientX - drag.x;
				const dy = event.clientY - drag.y;
				drag.x = event.clientX;
				drag.y = event.clientY;
				if (drag.pan) {
					pan(dx, dy);
				}
				else {
					cam.yaw -= dx * 0.008;
					cam.pitch = Math.min(1.55, Math.max(-1.2, cam.pitch + dy * 0.008));
				}
				dirty = true;
				return;
			}
			if (event.pointerType !== 'touch' && pressed === undefined && performance.now() - lastHover > 80) {
				lastHover = performance.now();
				const r = canvas.getBoundingClientRect();
				canvas.style.cursor = buttonOfGroup.has(pickAt(event.clientX - r.left, event.clientY - r.top)) ? 'pointer' : 'grab';
			}
		});
		const release = (event: PointerEvent) => {
			fingers.delete(event.pointerId);
			drag = undefined;
			if (pressed !== undefined)
				press(pressed, false);
			pressed = undefined;
		};
		canvas.addEventListener('pointerup', release);
		canvas.addEventListener('pointercancel', release);
		canvas.addEventListener('wheel', (event) => {
			event.preventDefault();
			zoom(Math.exp(event.deltaY * 0.0012));
		}, { passive: false });
		canvas.addEventListener('dblclick', () => {
			cam = { ...home, target: [...home.target] };
			dirty = true;
		});

		const resize = () => {
			const ratio = Math.min(2, window.devicePixelRatio || 1);
			canvas.width = Math.max(1, Math.round(canvas.clientWidth * ratio));
			canvas.height = Math.max(1, Math.round(canvas.clientHeight * ratio));
			dirty = true;
		};
		new ResizeObserver(resize).observe(canvas);
		resize();
		api.look = (command, value) => {
			if (command === 'night') {
				day = value ? 0.16 : 1;
				doc.body.classList.toggle('night', !!value);
			}
			else if (command === 'spin') {
				spin = !!value;
			}
			else if (command === 'mark') {
				mark = typeof value === 'string' ? groupIndex.get(value) ?? -1 : -1;
			}
			else if (command === 'view') {
				cam = { ...home, target: [...home.target] };
				if (value === 'top')
					cam.pitch = 1.55;
				else if (value === 'back')
					cam.pitch = -1.2;
				else if (value === 'low')
					cam.pitch = 0.35;
			}
			dirty = true;
		};
		api.photo = () => {
			draw(false);
			return canvas.toDataURL('image/png');
		};
		const frame = () => {
			if (spin && !drag) {
				cam.yaw += 0.006;
				dirty = true;
			}
			if (dirty) {
				gl.bindTexture(gl.TEXTURE_2D, stateTex);
				gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, G, 1, gl.RGBA, gl.FLOAT, state);
				draw(false);
				dirty = false;
			}
			requestAnimationFrame(frame);
		};
		requestAnimationFrame(frame);
		return api;
	};

	const view = board.scene ? sceneView(board.scene) : sketchView();
	views.current = view;

	const foldable = (box: HTMLElement, folded: boolean) => {
		box.classList.add('fold');
		if (folded)
			box.classList.add('folded');
		box.querySelector('h3')!.addEventListener('click', () => box.classList.toggle('folded'));
	};
	const panel = (title: string, fold = false, play = false) => {
		const box = el('section', { class: play ? 'panel play' : 'panel' });
		box.append(el('h3', {}, title));
		if (fold)
			foldable(box, true);
		side.append(box);
		return box;
	};
	const link = (node: HTMLElement, part: SimPart) => {
		node.title = detail(part);
		for (const name of ['pointerenter', 'focusin'])
			node.addEventListener(name, () => view.point(part));
		for (const name of ['pointerleave', 'focusout'])
			node.addEventListener(name, () => view.point());
	};
	const slider = (box: HTMLElement, part: SimPart, name: string, range: { min: number; max: number; step?: number; value: number; unit: string; ends?: [string, string] }, change: (value: number) => void) => {
		const row = el('label', { class: 'slider' });
		const input = el('input', { type: 'range', min: String(range.min), max: String(range.max), step: String(range.step ?? 1), value: String(range.value) });
		const value = el('b', {}, `${range.value}${range.unit}`);
		const fill = () => input.style.setProperty('--at', `${(Number(input.value) - range.min) / (range.max - range.min) * 100}%`);
		fill();
		input.addEventListener('input', () => {
			value.textContent = `${input.value}${range.unit}`;
			fill();
			change(Number(input.value));
		});
		row.append(el('span', {}, name), value, input);
		if (range.ends)
			row.append(el('small', {}, range.ends[0]), el('small', {}, range.ends[1]));
		link(row, part);
		box.append(row);
	};
	const sensors = board.parts.flatMap(p => (p.kind === 'sensor' ? [p] : []));
	const knobs = board.parts.flatMap(p => (p.kind === 'knob' ? [p] : []));
	/** 旋钮和感光的值，满量程 65535 */
	const knobValues = new Map<number, number>();
	const analog = (box: HTMLElement, part: Extract<SimPart, { kind: 'buzzer' | 'motor' | 'knob' }>) => {
		knobValues.set(part.pin, 32768);
		slider(box, part, nameOf(part), { min: 0, max: 100, value: 50, unit: '%', ...part.light && { ends: [t('暗', 'dark'), t('亮', 'bright')] } }, (value) => {
			const raw = Math.round(value * 655.35);
			knobValues.set(part.pin, raw);
			current?.hw.setAdc(part.pin, raw);
			chipRun?.chip.setAdc(part.pin, raw);
		});
	};
	const dial = (box: HTMLElement, part: SimPart, name: string, change: (value: number) => void) => {
		const row = el('div', { class: 'turn' });
		const knob = el('div', { 'class': 'dial', 'role': 'slider', 'tabindex': '0', 'aria-label': name, 'aria-valuemin': '0', 'aria-valuemax': '360', 'aria-valuenow': '0' });
		const value = el('b', {}, '0°');
		let angle = 0;
		const set = (next: number) => {
			angle = next;
			const shown = Math.round((angle % 360 + 360) % 360) % 360;
			knob.style.setProperty('--turn', `${angle}deg`);
			knob.setAttribute('aria-valuenow', String(shown));
			value.textContent = `${shown}°`;
			change(angle);
		};
		let last: number | undefined;
		const pointAt = (event: PointerEvent) => {
			const r = knob.getBoundingClientRect();
			return Math.atan2(event.clientY - r.top - r.height / 2, event.clientX - r.left - r.width / 2) * 180 / Math.PI;
		};
		knob.addEventListener('pointerdown', (event) => {
			knob.setPointerCapture(event.pointerId);
			last = pointAt(event);
		});
		knob.addEventListener('pointermove', (event) => {
			if (last === undefined)
				return;
			const now = pointAt(event);
			set(angle + ((now - last + 540) % 360) - 180);
			last = now;
		});
		for (const type of ['pointerup', 'pointercancel'])
			knob.addEventListener(type, () => (last = undefined));
		knob.addEventListener('wheel', (event) => {
			event.preventDefault();
			set(angle + Math.sign(event.deltaY) * 5);
		}, { passive: false });
		knob.addEventListener('keydown', (event) => {
			const step = ({ ArrowRight: 5, ArrowUp: 5, ArrowLeft: -5, ArrowDown: -5 } as Record<string, number>)[event.key];
			if (step) {
				event.preventDefault();
				set(angle + step);
			}
		});
		const words = el('div');
		words.append(el('span', {}, name), value, el('small', {}, t('按住转，滚轮也行', 'Drag around it, or scroll')));
		row.append(knob, words);
		link(row, part);
		box.append(row);
	};
	const pirs = board.parts.flatMap(p => (p.kind === 'pir' ? [p] : []));
	const setSensor = (key: number, values: Record<string, number>) => {
		current?.hw.setSensor(key, values);
		chipRun?.chip.setSensor(key, values);
	};
	if (sensors.length || pirs.length || knobs.some(k => k.light)) {
		const box = panel(t('环境', 'Surroundings'), false, true);
		for (const s of sensors) {
			const values: Record<string, number> = {};
			sensorValues.set(s.address, values);
			// 有两个温度的时候要分得清是谁的
			const clash = sensors.some(o => o !== s && slidersOf(o).some(k => slidersOf(s).some(m => m.name === k.name)));
			for (const k of slidersOf(s)) {
				values[k.key] = k.value;
				const name = clash ? `${k.name}（${s.refs?.[0] ?? nameOf(s)}）` : k.name;
				const change = (v: number) => {
					values[k.key] = v;
					setSensor(s.address, values);
					view.reading(s.address);
				};
				if (k.dial)
					dial(box, s, name, change);
				else
					slider(box, s, name, k, change);
			}
			if (s.model === 'mpu6050') {
				const row = el('div', { class: 'row' });
				const shake = el('button', {}, t('晃一下', 'Shake'));
				shake.addEventListener('click', () => setSensor(s.address, { shake: 1 }));
				link(shake, s);
				row.append(shake);
				box.append(row);
			}
			view.reading(s.address);
		}
		if (pirs.length) {
			const row = el('div', { class: 'keys' });
			for (const part of pirs) {
				const name = t('有人走过', 'Someone walks by');
				const key = el('button', { class: 'key' }, pirs.length > 1 ? `${name} ${pirs.indexOf(part) + 1}` : name);
				link(key, part);
				let timer: ReturnType<typeof setTimeout> | undefined;
				key.addEventListener('click', () => {
					clearTimeout(timer);
					key.classList.add('down');
					press(part.pin, true);
					// 模块感应到以后会保持几秒
					timer = setTimeout(() => {
						key.classList.remove('down');
						press(part.pin, false);
					}, 3000);
				});
				row.append(key);
			}
			box.append(row);
		}
		for (const knob of knobs) {
			if (knob.light)
				analog(box, knob);
		}
	}
	if (knobs.some(k => !k.light)) {
		const box = panel(t('旋钮', 'Knob'), false, true);
		for (const knob of knobs) {
			if (!knob.light)
				analog(box, knob);
		}
	}
	for (const part of board.parts) {
		if (part.kind !== 'clock')
			continue;
		clockShift.set(part.address, 0);
		const box = panel(t('时间', 'Time'), false, true);
		box.append(el('p', { class: 'hint' }, t('想试闹钟，把时间拨到响之前一点', 'To try an alarm, set the time to just before it')));
		const row = el('div', { class: 'row' });
		link(row, part);
		const input = el('input', { 'id': `clock-${part.address}`, 'type': 'time', 'step': '1', 'value': readingText(part.address), 'aria-label': t('时间', 'Time') });
		const set = el('button', {}, t('拨过去', 'Set'));
		set.addEventListener('click', () => {
			const [h = 0, m = 0, s = 0] = input.value.split(':').map(Number);
			const time = h * 3600 + m * 60 + s;
			const today = localNow() + (clockShift.get(part.address) ?? 0);
			clockShift.set(part.address, Math.floor(today / 86400000) * 86400000 + time * 1000 - localNow());
			current?.hw.setSensor(part.address, { time });
			chipRun?.chip.setSensor(part.address, { time });
			view.reading(part.address);
		});
		row.append(input, set);
		box.append(row);
		view.reading(part.address);
		setInterval(() => view.reading(part.address), 1000);
	}
	if (buttonPins.length) {
		const box = panel(t('按键', 'Buttons'), false, true);
		box.append(el('p', { class: 'hint' }, t('板子上的按键也能点；键盘按 1、2… 也行', 'You can also press the buttons on the board, or keys 1, 2…')));
		const list = el('div', { class: 'keys' });
		for (const part of board.parts) {
			if (part.kind !== 'button')
				continue;
			const key = el('button', { class: 'key' }, nameOf(part));
			link(key, part);
			key.addEventListener('pointerdown', (event) => {
				event.preventDefault();
				key.setPointerCapture(event.pointerId);
				key.classList.add('down');
				press(part.pin, true);
			});
			for (const name of ['pointerup', 'pointercancel']) {
				key.addEventListener(name, () => {
					key.classList.remove('down');
					press(part.pin, false);
				});
			}
			key.addEventListener('contextmenu', event => event.preventDefault());
			list.append(key);
		}
		box.append(list);
	}

	/** 蜂鸣器、震动电机的引脚 → 出声、震 */
	const feel = new Map<number, (freq: number, level: number) => void>();
	const servos = new Map<number, (us: number, hz: number) => void>();
	const relays = new Map<number, (level: number | undefined) => void>();
	const movers = board.parts.flatMap(p => (p.kind === 'servo' || p.kind === 'relay' ? [p] : []));
	if (movers.length) {
		const box = panel(t('会动的', 'Moving parts'), false, true);
		side.prepend(box);
		const row = el('div', { class: 'movers' });
		box.append(row);
		for (const part of movers) {
			const card = el('div', { class: `mover ${part.kind}` });
			const words = el('div');
			const value = el('b');
			words.append(el('span', {}, nameOf(part)), value);
			const art = el('i');
			art.append(el('i'));
			card.append(art, words);
			link(card, part);
			row.append(card);
			const say = (text: string, wrong = false) => {
				value.textContent = text;
				card.classList.toggle('wrong', wrong);
				said.set(part.id, text);
				view.reading(part.id);
			};
			if (part.kind === 'servo') {
				const move = (us: number, hz: number) => {
					if (!us || !hz)
						return say(t('没信号', 'No signal'));
					if (hz < 35 || hz > 350)
						return say(t(`不动：信号是 ${Math.round(hz)} Hz，要 50 Hz`, `Still: ${Math.round(hz)} Hz, needs 50 Hz`), true);
					const angle = Math.max(0, Math.min(180, (us - part.min) / (part.max - part.min) * 180));
					art.style.setProperty('--turn', `${angle - 90}deg`);
					say(`${Math.round(angle)}°`);
				};
				servos.set(part.pin, move);
				move(0, 0);
			}
			else {
				const turn = (level: number | undefined) => {
					const on = level !== undefined && (part.low ? level < 0.5 : level > 0.5);
					card.classList.toggle('on', on);
					say(on ? t('吸合', 'Closed') : t('断开', 'Open'));
				};
				relays.set(part.pin, turn);
				turn(undefined);
			}
		}
	}
	const rest = () => {
		servos.forEach(set => set(0, 0));
		relays.forEach(set => set(undefined));
	};
	const backlight = new Map<string, number>();
	const frames = new Map<string, TftEvent>();
	const showTft = (id: string) => {
		const frame = frames.get(id);
		if (frame)
			view.tft(frame, backlight.get(id) ?? 1);
	};
	const pinLevel = (pin: number, freq: number, level: number) => {
		feel.get(pin)?.(freq, level);
		relays.get(pin)?.(level);
		view.level(pin, level);
		for (const s of board.wired?.screens ?? []) {
			if (s.bl === pin) {
				backlight.set(s.id, level);
				showTft(s.id);
			}
		}
	};

	const buzzers = new Set(board.parts.flatMap(p => (p.kind === 'buzzer' ? [p.pin] : [])));
	const motors = new Set(board.parts.flatMap(p => (p.kind === 'motor' ? [p.pin] : [])));
	let audio: AudioContext | undefined;
	let mute = false;
	const quiet = () => {
		for (const set of feel.values())
			set(0, 0);
	};
	if (buzzers.size || motors.size) {
		const box = panel(motors.size ? t('声音和震动', 'Sound and vibration') : t('声音', 'Sound'), false, true);
		const row = el('div', { class: 'row' });
		if (buzzers.size) {
			const sound = el('button', { class: 'sound' }, t('打开声音', 'Turn sound on'));
			// 浏览器要用户点过才让出声
			const wake = () => {
				audio ??= new AudioContext();
				void audio.resume();
				if (!mute)
					sound.textContent = t('声音开着', 'Sound on');
			};
			let opened = false;
			doc.addEventListener('pointerdown', (event) => {
				if (event.target === sound)
					return;
				opened = true;
				wake();
			}, { once: true });
			sound.addEventListener('click', () => {
				if (opened)
					mute = !mute;
				opened = true;
				wake();
				if (mute) {
					sound.textContent = t('已静音', 'Muted');
					quiet();
				}
			});
			row.append(sound);
		}
		box.append(row);
		for (const part of board.parts) {
			if (part.kind !== 'buzzer' && part.kind !== 'motor')
				continue;
			const idle = part.kind === 'buzzer' ? t('没在响', 'Silent') : t('没在震', 'Still');
			const light = el('span', { class: 'chipmark' }, idle);
			link(light, part);
			row.append(light);
			let tone: { osc: OscillatorNode; gain: GainNode } | undefined;
			let shaking: ReturnType<typeof setInterval> | undefined;
			feel.set(part.pin, (freq, level) => {
				const active = part.kind === 'buzzer' ? freq >= 20 && freq <= 20000 && level > 0 && level < 1 : level > 0;
				light.classList.toggle('on', active);
				if (part.kind === 'buzzer') {
					light.textContent = active ? `${t('在响', 'Beeping')} ${Math.round(freq)} Hz` : idle;
					if (!audio)
						return;
					if (!tone) {
						tone = { osc: audio.createOscillator(), gain: audio.createGain() };
						tone.osc.type = 'square';
						tone.gain.gain.value = 0;
						tone.osc.connect(tone.gain).connect(audio.destination);
						tone.osc.start();
					}
					if (active)
						tone.osc.frequency.setValueAtTime(freq, audio.currentTime);
					tone.gain.gain.setTargetAtTime(active && !mute ? 0.06 : 0, audio.currentTime, 0.004);
				}
				else {
					light.textContent = active ? t('在震', 'Shaking') : idle;
					doc.body.classList.toggle('shaking', active);
					clearInterval(shaking);
					shaking = undefined;
					if (active && 'vibrate' in navigator) {
						const buzz = () => navigator.vibrate(220);
						buzz();
						shaking = setInterval(buzz, 200);
					}
				}
			});
		}
	}
	const consoleBox = panel(!micropython ? t('串口输出（Serial）', 'Serial output') : t('串口输出（print）', 'Serial output (print)'));
	const log = el('pre', { class: 'console' });
	consoleBox.append(log);
	let open: HTMLDivElement | null = null;
	const trim = () => {
		while (log.childNodes.length > 300)
			log.firstChild?.remove();
		log.scrollTop = log.scrollHeight;
	};
	const write = (text: string, cls?: string) => {
		tell({ type: 'log', text, level: cls ?? '' });
		open = null;
		log.append(el('div', cls ? { class: cls } : {}, text));
		trim();
	};
	const stream = (text: string) => {
		for (const part of text.replace(/\r/g, '').split(/(\n)/)) {
			if (part === '\n') {
				open = null;
				continue;
			}
			if (!part)
				continue;
			if (!open) {
				open = el('div');
				log.append(open);
			}
			let line = open.textContent ?? '';
			for (const ch of part)
				line = ch === '\b' ? line.slice(0, -1) : line + ch;
			open.textContent = line;
		}
		trim();
	};
	const sendRow = el('form', { class: 'send', hidden: '' });
	const sendInput = el('input', { type: 'text', placeholder: t('发到串口，回车发送', 'Send to serial, press Enter') });
	sendRow.append(sendInput);
	consoleBox.append(sendRow);
	sendRow.addEventListener('submit', (event) => {
		event.preventDefault();
		chipRun?.chip.send(`${sendInput.value}\r\n`);
		sendInput.value = '';
	});
	const small = window.matchMedia('(max-width: 900px)').matches;
	const codeBox = panel(!micropython ? t('程序', 'Program') : t('程序（可以直接改，改完点运行）', 'Program (edit it, then Run)'), small);
	const editor = el('textarea', { spellcheck: 'false', class: 'code', ...!micropython && { readonly: '' } });
	editor.value = board.firmware;
	codeBox.append(editor);
	if (!micropython) {
		const copy = el('button', {}, t('复制程序', 'Copy sketch'));
		copy.addEventListener('click', () => {
			editor.select();
			void navigator.clipboard?.writeText(editor.value).catch(() => doc.execCommand('copy'));
			copy.textContent = t('已复制', 'Copied');
			setTimeout(() => (copy.textContent = t('复制程序', 'Copy sketch')), 1500);
		});
		codeBox.append(copy, el('p', { class: 'hint' }, board.compiled
			? t('想改哪里跟灵鹊说一声，改完自动编译。自己编好的 .hex、.elf 或 .bin 也能拖上来。', 'Tell Magpie what to change and it is compiled for you. You can also drop your own .hex, .elf or .bin here.')
			: arduino
				? t('要改程序：复制到 Arduino IDE，板子选 Arduino Uno，改完点「项目 → 导出已编译的二进制文件」，再把 .hex 拖到这个页面上。', 'To change it: paste it into the Arduino IDE, select Arduino Uno, use Sketch → Export Compiled Binary, then drop the .hex on this page.')
				: t('要改程序：在你平时用的开发环境里改好、编译，再把 .hex、.elf 或 .bin 拖到这个页面上。', 'To change it: edit and build it in your usual toolchain, then drop the .hex, .elf or .bin on this page.')));
	}
	const notes = el('ul', { class: 'notes' });
	for (const note of board.notes)
		notes.append(el('li', {}, note));
	side.append(notes);

	const controls = side.querySelectorAll('.play :is(.slider, .key, .row, .turn, .mover)').length;
	doc.body.classList.add(controls > 3 ? 'rich' : controls ? 'few' : 'bare');

	const setStatus = (text: string, cls: string) => {
		status.textContent = text;
		status.className = `status ${cls}`;
		tell({ type: 'status', text, state: cls });
	};
	if (embed) {
		window.addEventListener('message', (event) => {
			const m = event.data as { magpie?: boolean; command?: string; value?: unknown } | undefined;
			if (event.source !== window.parent || !m?.magpie || typeof m.command !== 'string')
				return;
			if (m.command === 'photo')
				tell({ type: 'photo', data: view.photo() });
			else
				view.look(m.command, m.value);
		});
	}
	const onEvent = (event: SimEvent) => {
		if (event.type === 'neopixel')
			view.strip(event.pin, event.colors);
		else if (event.type === 'pin')
			pinLevel(event.pin, 0, event.value);
		else if (event.type === 'pwm')
			pinLevel(event.pin, event.freq, event.duty);
		else if (event.type === 'servo')
			servos.get(event.pin)?.(event.us, event.hz);
		else if (event.type === 'tft')
			frames.set(event.id, event) && showTft(event.id);
		else if (event.type === 'oled')
			view.oled(event);
		else if (event.type === 'clock')
			clockShift.set(event.address, event.at - localNow());
		else if (event.type === 'uart')
			chipRun ? stream(event.text) : write(event.text);
		else if (event.type === 'reset')
			restart();
	};
	function restart() {
		write(t('— 程序调用了 reset，重新开始 —', '— reset() called, restarting —'), 'muted');
		setTimeout(() => void start(), 50);
	}
	async function stop() {
		const running = current;
		if (!running)
			return;
		running.hw.stop();
		await running.done;
		if (current === running)
			current = null;
	}
	async function start() {
		await stop();
		stopChip();
		if (!mp)
			return;
		view.clear();
		quiet();
		rest();
		frames.clear();
		backlight.clear();
		write(t('— 开始运行 —', '— started —'), 'muted');
		const hw = lib.createHardware({ clock: 'real', buttons: buttonPins, i2c: board.i2c, createDevices: lib.createI2cDevices, wired: board.wired, createTft: lib.createTft, adcBase: board.limits?.adcBase, pinTrouble: (pin, use) => lib.pinTrouble(board.limits, pin, use, zh), clockStart: clockStart(), onEvent });
		for (const [address, values] of sensorValues)
			hw.setSensor(address, values);
		for (const [pin, value] of knobValues)
			hw.setAdc(pin, value);
		setStatus(t('运行中', 'Running'), 'running');
		const done = lib.runFirmware(mp, hw, editor.value, lib.shims, lib.prepareFirmware, lib.mapTraceback).then((result) => {
			if (!result.ok) {
				write(result.error ?? 'Error', 'error');
				setStatus(t('程序出错了', 'Error'), 'error');
			}
			else if (current?.hw === hw) {
				setStatus(t('已停止', 'Stopped'), 'idle');
			}
		});
		current = { hw, done };
	}
	let image: FirmwareImage | null = null;
	let fileName = '';
	let chipLib: Promise<unknown> | null = null;
	const loadChipLib = () => {
		chipLib ??= runtime?.chip
			? import(/* @vite-ignore */ URL.createObjectURL(new Blob([runtime.chip], { type: 'text/javascript' })))
			: import(/* @vite-ignore */ lib.chip!.cdn);
		return chipLib;
	};
	function stopChip() {
		if (chipRun)
			chipRun.stopped = true;
		chipRun = null;
		sendRow.hidden = true;
	}
	async function startChip() {
		if (!image || !lib.chip)
			return;
		await stop();
		stopChip();
		let module: unknown;
		try {
			module = await loadChipLib();
		}
		catch (error) {
			chipLib = null;
			setStatus(t('加载失败', 'Load failed'), 'error');
			write(`${t('芯片模拟器没加载上：', 'The chip simulator failed to load: ')}${String(error)}`, 'error');
			return;
		}
		view.clear();
		quiet();
		rest();
		frames.clear();
		backlight.clear();
		write(t(`— 从头运行固件 ${fileName}（${lib.chip.name} 芯片模拟） —`, `— running ${fileName} from reset (${lib.chip.name} chip simulation) —`), 'muted');
		const strips = board.parts.flatMap(p => (p.kind === 'ws2812' ? [p.pin] : []));
		const chip = lib.chip.create(module, image, { buttons: buttonPins, strips, i2c: board.i2c, ...board.clock && { clock: board.clock }, clockStart: clockStart(), wired: board.wired, kit: { createPinDevices: lib.createPinDevices, createTft: lib.createTft }, onEvent });
		for (const [address, values] of sensorValues)
			chip.setSensor(address, values);
		for (const [pin, value] of knobValues)
			chip.setAdc(pin, value);
		const run = { chip, stopped: false };
		chipRun = run;
		sendRow.hidden = false;
		setStatus(t('固件运行中', 'Firmware running'), 'running');
		let last = performance.now();
		let wall = 0;
		let simulated = 0;
		const tick = () => {
			if (run.stopped)
				return;
			const now = performance.now();
			const gap = now - last;
			const dt = gap > 1000 ? 16 : gap;
			last = now;
			simulated += chip.run(dt, gap > 50 ? 30 : 14);
			wall += dt;
			if (wall > 1000) {
				const speed = simulated / wall;
				setStatus(speed > 0.95 ? t('固件运行中 · 实时', 'Firmware running · real time') : t(`固件运行中 · ${Math.round(speed * 100)}% 速度`, `Firmware running · ${Math.round(speed * 100)}% speed`), 'running');
				wall = 0;
				simulated = 0;
			}
			requestAnimationFrame(tick);
		};
		requestAnimationFrame(tick);
	}
	if (lib.chip) {
		const chipLibrary = lib.chip;
		const box = el('section', { class: 'panel firmware' });
		box.append(el('h3', {}, `${t('编译好的固件', 'Compiled firmware')} (${chipLibrary.accept.split(',').join(' / ')})`));
		box.append(el('p', { class: 'hint' }, arduino
			? t('Arduino IDE 里板子选 Uno 或 Nano 编译出来的 .hex 拖到页面上，就在模拟的 ATmega328P 芯片上一条一条指令地跑；引脚按这块板子的接线连到灯、按键和屏幕上。', 'Drop the .hex the Arduino IDE builds for an Uno or Nano on this page and it runs instruction by instruction on a simulated ATmega328P, wired to this board\'s lights, buttons and screen.')
			: ported
				? t(`按 ${chipLibrary.name} 编译出来的 .hex、.elf、.bin 拖到页面上或者点下面选文件，就在模拟的芯片上一条一条指令地跑；引脚按这块板子的接线连到灯、按键和屏幕上。`, `Drop the .hex, .elf or .bin built for the ${chipLibrary.name} on this page, or pick it below, and it runs instruction by instruction on a simulated chip wired to this board's lights, buttons and screen.`)
				: t(
						'Arduino、Pico SDK 编出来的固件，或者 MicroPython 官方固件，拖到页面上或者点下面选文件，就在模拟的 RP2040 芯片上一条一条指令地跑；引脚按这块板子的接线连到灯、按键和屏幕上。',
						'Firmware built with Arduino or the Pico SDK, or the official MicroPython firmware: drop it on the page or pick it below and it runs instruction by instruction on a simulated RP2040, wired to this board\'s lights, buttons and screen.',
					)));
		const picker = el('input', { type: 'file', accept: chipLibrary.accept });
		const choose = el('button', {}, t('选择固件文件', 'Choose firmware file'));
		const back = el('button', { hidden: '' }, t('改回跑 MicroPython 程序', 'Back to the MicroPython program'));
		const info = el('p', { class: 'hint' });
		const row = el('div', { class: 'row' });
		row.append(choose, back);
		picker.hidden = true;
		box.append(row, info, picker);
		foldable(box, small);
		consoleBox.before(box);
		choose.addEventListener('click', () => picker.click());
		const take = async (name: string, bytes: Uint8Array, given = false) => {
			const read = chipLibrary.read(bytes, name, zh);
			if ('error' in read) {
				info.textContent = `${name}：${read.error}`;
				info.className = 'hint error';
				return;
			}
			image = read;
			fileName = name;
			info.textContent = t(`${name}：${read.format.toUpperCase()}，${(read.size / 1024).toFixed(1)} KB。点「运行」从头再跑。`, `${name}: ${read.format.toUpperCase()}, ${(read.size / 1024).toFixed(1)} KB. Run restarts it from reset.`);
			info.className = 'hint';
			back.hidden = !micropython;
			codeBox.classList.toggle('dim', !given);
			void startChip();
		};
		const takeFile = async (file: File) => take(file.name, new Uint8Array(await file.arrayBuffer()));
		if (board.compiled) {
			const { name, data } = board.compiled;
			void take(name, Uint8Array.from(atob(data), c => c.charCodeAt(0)), true);
		}
		picker.addEventListener('change', () => {
			if (picker.files?.[0])
				void takeFile(picker.files[0]);
			picker.value = '';
		});
		back.addEventListener('click', () => {
			image = null;
			back.hidden = true;
			info.textContent = '';
			codeBox.classList.remove('dim');
			void start();
		});
		doc.addEventListener('dragover', (event) => {
			event.preventDefault();
			doc.body.classList.add('dropping');
		});
		doc.addEventListener('dragleave', (event) => {
			if (!event.relatedTarget)
				doc.body.classList.remove('dropping');
		});
		doc.addEventListener('drop', (event) => {
			event.preventDefault();
			doc.body.classList.remove('dropping');
			const file = event.dataTransfer?.files?.[0];
			if (file)
				void takeFile(file);
		});
	}

	runButton.addEventListener('click', () => void (image ? startChip() : start()));
	stopButton.addEventListener('click', () => {
		stopChip();
		quiet();
		void stop().then(() => setStatus(t('已停止', 'Stopped'), 'idle'));
	});
	const typing = (event: Event) => event.target instanceof HTMLTextAreaElement || (event.target instanceof HTMLInputElement && event.target.type !== 'range');
	doc.addEventListener('keydown', (event) => {
		if (typing(event) || event.repeat)
			return;
		const index = Number(event.key) - 1;
		if (index >= 0 && buttonPins[index] !== undefined)
			press(buttonPins[index]!, true);
	});
	doc.addEventListener('keyup', (event) => {
		const index = Number(event.key) - 1;
		if (index >= 0 && buttonPins[index] !== undefined)
			press(buttonPins[index]!, false);
	});

	const stdout = (line: string) => write(line);
	const stderr = (line: string) => write(line, 'error');
	const load = async () => {
		if (runtime?.mjs) {
			const url = URL.createObjectURL(new Blob([runtime.mjs], { type: 'text/javascript' }));
			const module = await import(/* @vite-ignore */ url);
			return module.loadMicroPython({ url: `data:application/wasm;base64,${runtime.wasm}`, stdout, stderr });
		}
		const base = 'https://cdn.jsdelivr.net/npm/@micropython/micropython-webassembly-pyscript@1.29.0-6/';
		const module = await import(/* @vite-ignore */ `${base}micropython.mjs`);
		return module.loadMicroPython({ url: `${base}micropython.wasm`, stdout, stderr });
	};
	if (!micropython) {
		if (!board.compiled)
			setStatus(t('等一个编译好的程序', 'Waiting for compiled firmware'), 'idle');
		return;
	}
	load().then((instance) => {
		mp = instance;
		void start();
	}, (error) => {
		setStatus(t('加载失败', 'Load failed'), 'error');
		write(`${t('MicroPython 没加载上：', 'MicroPython failed to load: ')}${String(error)}`, 'error');
	});
}
