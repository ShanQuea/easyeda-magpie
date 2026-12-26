import type { GiftChoice } from '../shared/types';
import { bbox, inset, PRESET_SHAPES, presetShape, slotsAlong } from '@jlc-magpie/bricks';

type RGB = [number, number, number];

export const MASKS: Record<string, [string, string, string, string]> = {
	green: ['绿', '#1f7a58', '#0d4632', '244,244,236'],
	red: ['红', '#c8262c', '#7d1015', '248,242,234'],
	blue: ['蓝', '#2360c4', '#0f2f6d', '244,244,240'],
	black: ['黑', '#323338', '#141517', '240,240,234'],
	white: ['白', '#f4f4f0', '#c9c9c4', '30,30,32'],
	yellow: ['黄', '#e6b325', '#a87908', '252,250,242'],
	purple: ['紫', '#64309a', '#331250', '244,240,246'],
};

function wheel(v: number): RGB {
	let x = ((v % 255) + 255) % 255;
	if (x < 85)
		return [255 - x * 3, x * 3, 0];
	if (x < 170) {
		x -= 85;
		return [0, 255 - x * 3, x * 3];
	}
	x -= 170;
	return [x * 3, 0, 255 - x * 3];
}

/** 第 i 颗灯此刻的颜色和亮度 */
function glow(gift: GiftChoice, ms: number, flame: number[], i: number): [RGB, number] {
	const n = gift.leds;
	switch (gift.effect) {
		case 'breathe':
			return [gift.color, (1 - Math.cos(ms / 4000 * 2 * Math.PI)) / 2];
		case 'rainbow':
			return [wheel(Math.floor(ms / 12) + Math.floor(i * 255 / n)), 1];
		case 'candle':
			return [[255, 110, 15], 0.45 + 0.55 * flame[i]!];
		case 'twinkle':
			return [gift.color, 0.08 + 0.92 * flame[i]!];
		case 'heartbeat': {
			const t = ms % 1100;
			return [gift.color, 0.12 + 0.88 * Math.max(0, 1 - Math.abs(t - 120) / 120, 0.7 - Math.abs(t - 380) / 170)];
		}
		case 'chase': {
			const behind = ((ms / 90 % n) - i + n) % n;
			return [gift.color, Math.max(0.05, 1 - behind / 4)];
		}
	}
}

const lamps = new Set<{ canvas: HTMLCanvasElement; paint: (ms: number) => void; seen: boolean }>();
const still = window.matchMedia('(prefers-reduced-motion: reduce)');
let running = false;
let before = 0;
function loop(ms: number): void {
	for (const lamp of lamps) {
		if (!lamp.canvas.isConnected)
			lamps.delete(lamp);
	}
	if (!lamps.size) {
		running = false;
		return;
	}
	if (ms - before > 41) {
		before = ms;
		for (const lamp of lamps) {
			if (lamp.seen)
				lamp.paint(still.matches ? 1100 : ms);
		}
	}
	requestAnimationFrame(loop);
}
const watcher = new IntersectionObserver((entries) => {
	for (const e of entries) {
		const lamp = [...lamps].find(l => l.canvas === e.target);
		if (lamp)
			lamp.seen = e.isIntersecting;
	}
});

export function lamp(gift: GiftChoice, width: number, height: number): HTMLCanvasElement {
	const canvas = document.createElement('canvas');
	const ratio = Math.min(2, window.devicePixelRatio || 1);
	canvas.width = width * ratio;
	canvas.height = height * ratio;
	canvas.style.aspectRatio = `${width} / ${height}`;
	const c = canvas.getContext('2d')!;
	const shape = (PRESET_SHAPES as string[]).includes(gift.shape) ? gift.shape as typeof PRESET_SHAPES[number] : 'circle';
	const outline = presetShape(shape, { width: gift.width, ...gift.height && { height: gift.height } });
	const [, , w, hh] = bbox(outline);
	const k = Math.min(width * 0.74 / w, height * 0.7 / hh) * ratio;
	const X = (x: number) => canvas.width / 2 + (x - w / 2) * k;
	const Y = (y: number) => canvas.height / 2 - (y - hh / 2) * k;
	const spots = slotsAlong(inset(outline, 3.4) ?? outline, gift.leds);
	const flame = Array.from({ length: gift.leds }, () => 0.5);
	const path = new Path2D();
	outline.forEach(([x, y], i) => (i ? path.lineTo(X(x), Y(y)) : path.moveTo(X(x), Y(y))));
	path.closePath();
	const [, top, bottom, ink] = MASKS[gift.mask ?? 'green'] ?? MASKS.green!;
	const board = c.createLinearGradient(0, Y(hh), 0, Y(0));
	board.addColorStop(0, top);
	board.addColorStop(1, bottom);
	const paint = (ms: number) => {
		for (let i = 0; i < flame.length; i++)
			flame[i] = gift.effect === 'twinkle' ? flame[i]! * 0.9 : flame[i]! + (Math.random() - flame[i]!) * 0.35;
		if (gift.effect === 'twinkle' && Math.random() < 0.36)
			flame[Math.floor(Math.random() * flame.length)] = 1;
		c.clearRect(0, 0, canvas.width, canvas.height);
		const lights = spots.map((p, i) => ({ x: X(p.x), y: Y(p.y), light: glow(gift, ms, flame, i) }));
		for (const { x, y, light: [rgb, level] } of lights) {
			const r = 22 * k * (0.55 + 0.45 * level);
			const g = c.createRadialGradient(x, y, 0, x, y, r);
			g.addColorStop(0, `rgba(${rgb.join(',')},${0.34 * level})`);
			g.addColorStop(1, `rgba(${rgb.join(',')},0)`);
			c.fillStyle = g;
			c.fillRect(x - r, y - r, 2 * r, 2 * r);
		}
		c.save();
		c.shadowColor = 'rgba(0,0,0,.5)';
		c.shadowBlur = 5 * k;
		c.shadowOffsetY = 2 * k;
		c.fillStyle = board;
		c.fill(path);
		c.restore();
		c.strokeStyle = 'rgba(255,255,255,.22)';
		c.lineWidth = 0.4 * k;
		c.stroke(path);
		const size = Math.min(hh * 0.17, w * 0.62 / Math.max(1.5, [...gift.text].reduce((n, ch) => n + (ch.codePointAt(0)! > 0x2E80 ? 1 : 0.62), 0)));
		c.fillStyle = `rgba(${ink},.92)`;
		c.font = `700 ${size * k}px "Microsoft YaHei UI", "PingFang SC", "Noto Sans CJK SC", sans-serif`;
		c.textAlign = 'center';
		c.textBaseline = 'middle';
		c.fillText(gift.text, X(w / 2), Y(hh * (shape === 'heart' ? 0.56 : shape === 'star' ? 0.5 : 0.48)));
		c.save();
		c.clip(path);
		c.globalCompositeOperation = 'lighter';
		for (const { x, y, light: [rgb, level] } of lights) {
			const r = 11 * k;
			const g = c.createRadialGradient(x, y, 0, x, y, r);
			g.addColorStop(0, `rgba(${rgb.join(',')},${0.55 * level})`);
			g.addColorStop(1, `rgba(${rgb.join(',')},0)`);
			c.fillStyle = g;
			c.fillRect(x - r, y - r, 2 * r, 2 * r);
		}
		c.restore();
		for (const { x, y, light: [rgb, level] } of lights) {
			const e = 2.1 * k;
			c.fillStyle = '#eceae2';
			c.fillRect(x - e / 2, y - e / 2, e, e);
			c.fillStyle = `rgb(${rgb.map(v => Math.round(40 + (Math.min(255, v + 70) - 40) * level)).join(',')})`;
			c.beginPath();
			c.arc(x, y, e * 0.38, 0, 7);
			c.fill();
		}
	};
	const entry = { canvas, paint, seen: true };
	lamps.add(entry);
	watcher.observe(canvas);
	paint(performance.now());
	if (!running) {
		running = true;
		requestAnimationFrame(loop);
	}
	return canvas;
}
