import { s } from './dom';

const INK = '#14161d';
const BLUE = '#1f5fe0';
const TAIL: Array<[d: string, color: string, x: number, y: number]> = [
	['M236 262 L160 338 H92', INK, 80, 338],
	['M252 300 L132 420', BLUE, 118, 434],
	['M286 332 L214 404 V444', INK, 214, 456],
];
const stops = (id: string, x2: number, ...colors: [string, string]) => s('linearGradient', { id, x1: 0, y1: 0, x2, y2: 1 }, ...colors.map((c, i) => s('stop', { 'offset': i, 'stop-color': c })));

export function bird(): SVGElement {
	return s('svg', { 'viewBox': '0 0 512 512', 'class': 'bird', 'aria-hidden': 'true' }, s('defs', {}, stops('bird-ground', 0.7, '#ffd98a', '#f3a13c'), stops('bird-wing', 0.5, '#4aa3ff', '#1c56d8')), s('rect', { width: 512, height: 512, rx: 116, fill: 'url(#bird-ground)' }), s('g', { 'fill': 'none', 'stroke-width': 24, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, ...TAIL.map(([d, stroke], i) => s('path', { d, stroke, class: 'wire', pathLength: 1, style: `--i:${i}` })), ...TAIL.map(([d], i) => s('path', { d, 'stroke': '#fff3d2', 'stroke-width': 10, 'class': 'flow', 'pathLength': 1, 'style': `--i:${i}` }))), s('g', { 'fill': '#fff6e2', 'stroke-width': 19 }, ...TAIL.map(([, stroke, cx, cy], i) => s('circle', { cx, cy, stroke, r: 21, class: 'end', style: `--i:${i}` }))), s('g', { transform: 'translate(24 -6) scale(.955)' }, s('path', { fill: INK, d: 'M316 84 C366 84 401 116 407 160 L462 178 C470 181 470 190 462 193 L404 207 C402 224 401 238 400 254 C396 334 338 392 262 392 C214 392 178 366 172 326 C168 296 186 270 210 240 C230 214 232 196 234 172 C237 120 268 84 316 84 Z' }), s('path', { fill: '#fff', d: 'M399 262 C391 338 334 389 262 389 C250 389 239 387 229 384 C300 372 340 322 342 262 C343 240 356 224 374 224 C391 224 401 240 399 262 Z' }), s('path', { fill: 'url(#bird-wing)', d: 'M176 338 C168 300 188 272 212 244 C226 227 236 214 262 214 C306 214 326 246 320 284 C312 334 262 366 206 372 C190 366 180 354 176 338 Z' }), s('path', { 'fill': 'none', 'stroke': '#fff', 'stroke-opacity': 0.9, 'stroke-width': 11, 'stroke-linecap': 'round', 'd': 'M214 330 C250 322 276 304 288 276' }), s('g', { class: 'eye' }, s('circle', { cx: 336, cy: 150, r: 25, fill: '#fff' }), s('circle', { cx: 342, cy: 151, r: 15, fill: INK }), s('circle', { cx: 348, cy: 144, r: 5.5, fill: '#fff' }))));
}
