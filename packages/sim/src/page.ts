import type { SimBoard } from './board';
import { createAvr, readAvrFirmware } from './avr';
import { createRp2040, readFirmware } from './chip';
import { createHardware, runFirmware } from './engine';
import { createI2cDevices } from './i2c-devices';
import { createMcu32, readMcu32Firmware } from './mcu32';
import { simPage } from './page-script';
import { PYTHON_SHIMS } from './python';
import { RP2040_BOOTROM_B64 } from './rp2040-bootrom';
import { createRv32 } from './rv32';
import { mapTraceback, prepareFirmware } from './transform';

export interface SimRuntime {
	mjs: string;
	wasm: string;
	rp2040?: string;
	avr?: string;
}

const json = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');

const STYLE = `
:root { color-scheme: dark; --bg: #0d1117; --panel: #161b22; --line: #2a313c; --text: #e6edf3; --muted: #8b949e; --accent: #ffb547; --track: #3a424d; }
* { box-sizing: border-box; }
body { margin: 0; background: radial-gradient(1200px 700px at 30% 20%, #18202b, var(--bg)); color: var(--text); font: 14px/1.5 system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
header { display: flex; align-items: center; justify-content: space-between; padding: 12px 20px; border-bottom: 1px solid var(--line); background: rgba(13,17,23,.85); position: sticky; top: 0; z-index: 2; }
.title { display: flex; gap: 10px; align-items: center; font-size: 16px; font-weight: 600; }
.logo { background: linear-gradient(135deg, #ff7a59, #ffb547); color: #1a1006; padding: 2px 8px; border-radius: 6px; font-weight: 800; }
.actions { display: flex; gap: 8px; align-items: center; }
button { background: #21262d; color: var(--text); border: 1px solid var(--line); border-radius: 8px; padding: 6px 14px; font: inherit; cursor: pointer; }
button:hover { border-color: #8b949e; }
button.primary { background: var(--accent); border-color: var(--accent); color: #1a1006; font-weight: 700; }
.status { font-size: 12px; padding: 3px 10px; border-radius: 999px; background: #21262d; color: var(--muted); }
.status.running { background: #12361f; color: #3fb950; }
.status.error { background: #3d1418; color: #f85149; }
main { display: grid; grid-template-columns: minmax(0, 1fr) 360px; gap: 16px; padding: 16px 20px; height: calc(100vh - 58px); }
.stage { display: flex; align-items: center; justify-content: center; min-height: 0; }
svg.board { width: 100%; height: 100%; max-height: calc(100vh - 100px); filter: drop-shadow(0 18px 40px rgba(0,0,0,.45)); }
svg .label { font-size: 1.8px; fill: #f0f0f0; opacity: .85; }
svg .reading { font-size: 1.8px; fill: #7ee787; font-weight: 700; }
svg .chip { font-size: 1.7px; fill: #333; font-weight: 700; }
svg .silk { font-size: 3px; fill: #f5f5f5; opacity: .7; letter-spacing: .2px; }
svg .button { cursor: pointer; }
aside { overflow-y: auto; display: flex; flex-direction: column; gap: 12px; min-height: 0; }
.panel { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 10px 12px; }
.panel h3 { margin: 0 0 8px; font-size: 13px; color: var(--muted); font-weight: 600; }
.slider { display: grid; grid-template-columns: 1fr auto; gap: 5px 8px; align-items: baseline; margin: 10px 0; font-size: 13px; }
.slider b { text-align: right; font-weight: 600; font-variant-numeric: tabular-nums; }
.slider input { grid-column: 1 / -1; }
.slider small { color: var(--muted); font-size: 12px; margin-top: -3px; }
.slider small:last-child { text-align: right; }
input[type=range] { appearance: none; -webkit-appearance: none; width: 100%; height: 20px; margin: 0; background: none; cursor: pointer; --at: 50%; }
input[type=range]::-webkit-slider-runnable-track { height: 5px; border-radius: 3px; background: linear-gradient(90deg, var(--accent) var(--at), var(--track) var(--at)); }
input[type=range]::-moz-range-track { height: 5px; border-radius: 3px; background: linear-gradient(90deg, var(--accent) var(--at), var(--track) var(--at)); }
input[type=range]::-webkit-slider-thumb { -webkit-appearance: none; width: 17px; height: 17px; margin-top: -6px; border-radius: 50%; background: #fff; box-shadow: 0 1px 4px rgba(0,0,0,.5); }
input[type=range]::-moz-range-thumb { width: 17px; height: 17px; border: 0; border-radius: 50%; background: #fff; box-shadow: 0 1px 4px rgba(0,0,0,.5); }
input[type=range]:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 6px; }
input[type=time] { background: #0b0f14; color: var(--text); border: 1px solid var(--line); border-radius: 8px; padding: 5px 8px; font: inherit; }
.hint { margin: 0; color: var(--muted); font-size: 13px; }
.console { margin: 0; height: 180px; overflow-y: auto; background: #0b0f14; border-radius: 8px; padding: 8px; font: 12px/1.45 ui-monospace, "Cascadia Code", Consolas, monospace; white-space: pre-wrap; }
.console .error { color: #f85149; }
.console .muted { color: var(--muted); }
textarea.code { width: 100%; height: 260px; resize: vertical; background: #0b0f14; color: #d2dae3; border: 1px solid var(--line); border-radius: 8px; padding: 8px; font: 12px/1.5 ui-monospace, "Cascadia Code", Consolas, monospace; tab-size: 4; }
.notes { margin: 0; padding-left: 18px; color: var(--muted); font-size: 12px; }
.stage { position: relative; }
.banner { position: absolute; top: 8px; left: 50%; transform: translateX(-50%); max-width: 90%; background: rgba(56,139,253,.15); border: 1px solid rgba(56,139,253,.4); color: #a5c8ff; padding: 6px 12px; border-radius: 8px; font-size: 13px; z-index: 1; }
.banner.warn { background: rgba(210,153,34,.15); border-color: rgba(210,153,34,.5); color: #e3b341; }
.banner.error { background: rgba(248,81,73,.15); border-color: rgba(248,81,73,.45); color: #ffa198; }
.stage.three { display: block; overflow: hidden; border-radius: 12px; }
.stage.three, .embed { background: radial-gradient(75% 65% at 50% 42%, #303036, #1c1c20 72%); }
.night .stage.three, .embed.night { background: #09090b; }
canvas.gl { position: absolute; inset: 0; width: 100%; height: 100%; cursor: grab; touch-action: none; }
.overlay { position: absolute; inset: 0; pointer-events: none; overflow: hidden; }
.tag { position: absolute; left: 0; top: 0; white-space: nowrap; font-size: 12px; padding: 2px 9px; border-radius: 999px; background: rgba(16,16,19,.86); color: #f1efe9; }
.tag.name { opacity: 0; transition: opacity .18s; }
.tag.name b { font-weight: 600; color: var(--accent); }
.stage:hover .tag.name, .tag.name.point { opacity: 1; }
.tag.num { min-width: 22px; padding: 1px 6px; text-align: center; font-weight: 700; background: #f1efe9; color: #17171a; box-shadow: 0 1px 5px rgba(0,0,0,.5); }
.tag.point { background: var(--accent); color: #17130a; z-index: 1; }
.tag.point b { color: inherit; }
.tag.warn { color: #ffa198; }
.hint3d { position: absolute; bottom: 8px; left: 50%; transform: translateX(-50%); color: var(--muted); font-size: 12px; background: rgba(13,17,23,.6); padding: 3px 10px; border-radius: 8px; pointer-events: none; white-space: nowrap; }
form.send { margin-top: 6px; }
form.send input { width: 100%; box-sizing: border-box; background: #0d1117; color: var(--text, #e6edf3); border: 1px solid #2a313c; border-radius: 6px; padding: 5px 8px; font: 12px ui-monospace, Consolas, monospace; }
.panel.firmware .row { display: flex; gap: 8px; flex-wrap: wrap; }
.hint.error { color: #f85149; }
section.dim textarea { opacity: .45; }
body.dropping::after { content: ""; position: fixed; inset: 12px; border: 3px dashed #58a6ff; border-radius: 16px; background: rgba(88,166,255,.08); pointer-events: none; }
ul.pins { margin: 6px 0 0; padding-left: 18px; color: var(--muted); font-size: 12px; }
.keys { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.key { min-width: 72px; min-height: 40px; touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
.key.down { background: var(--accent); color: #1a1006; border-color: var(--accent); }
.row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.chipmark { font-size: 12px; padding: 3px 10px; border-radius: 999px; background: #21262d; color: var(--muted); }
.chipmark.on { background: #3a2a12; color: #ffb547; }
.panel.fold h3 { cursor: pointer; }
.panel.fold h3::after { content: " ▾"; }
.panel.folded h3 { margin: 0; }
.panel.folded h3::after { content: " ▸"; }
.panel.folded > :not(h3) { display: none; }
.night .parts, .night svg.board > path { filter: brightness(.3); }
.embed { height: 100vh; overflow: hidden; color-scheme: dark; --text: #f1efe9; --line: #45454d; --rule: #303036; --track: #45454d; --muted: #a9a7a5; }
.embed button { background: #34343a; }
.embed button:hover { background: #404047; }
.embed input[type=time] { background: #26262b; border-color: transparent; }
.embed .chipmark { background: #26262b; }
.embed .chipmark.on { background: #4a3413; }
.embed .stage.three { background: none; }
.daylight { transition: background .3s; }
.daylight:not(.night) { color-scheme: light; background: radial-gradient(75% 65% at 50% 42%, #fff, #e4e4e8 78%); --text: #1d1d1f; --line: #d8d8de; --rule: #dcdce1; --track: #cfcfd6; --accent: #d98a00; --muted: #65656b; }
.daylight:not(.night) button { background: #fff; }
.daylight:not(.night) input[type=time] { background: #fff; }
.daylight:not(.night) .chipmark { background: #e6e6ea; color: #55555c; }
.daylight:not(.night) .chipmark.on { background: #ffe2b0; color: #6b4300; }
.daylight:not(.night) .hint3d { background: rgba(255,255,255,.8); }
.daylight:not(.night) svg.board { filter: drop-shadow(0 10px 22px rgba(0,0,0,.22)); }
.embed header, .embed .panel:not(.play), .embed .notes, .embed .play > h3, .embed .play > .hint { display: none; }
.embed main { display: block; height: 100vh; padding: 0; }
.embed .stage, .embed .stage.three { width: 100%; height: 100vh; min-height: 0; border-radius: 0; }
.embed .banner:not(.error):not(.warn) { display: none; }
.embed svg.board { max-height: 100vh; padding: 16px 16px 72px; }
.embed.rich main { display: grid; grid-template-columns: minmax(0, 1fr) 236px; gap: 0; }
.embed.few main { display: grid; grid-template-rows: minmax(0, 1fr) auto; grid-template-columns: minmax(0, 1fr); gap: 0; }
.embed.rich .stage, .embed.rich .stage.three, .embed.few .stage, .embed.few .stage.three { height: auto; }
.embed.bare aside { display: none; }
.embed .play { background: none; border: 0; padding: 0; }
.embed.rich aside { gap: 0; padding: 4px 18px 14px 4px; }
.embed.rich .play { padding: 10px 0; border-radius: 0; }
.embed.rich .play + .play { border-top: 1px solid var(--rule); }
.embed.rich .play:has(.key, .row) > h3 { display: block; margin: 0 0 6px; font-size: 12px; }
.embed.rich .slider { margin: 4px 0; gap: 0 8px; }
.embed.rich .keys { display: grid; grid-template-columns: repeat(auto-fit, minmax(62px, 1fr)); gap: 6px; }
.embed.rich .key { min-width: 0; min-height: 36px; padding: 6px 4px; font-size: 13px; }
.embed.rich .row { flex-wrap: nowrap; gap: 6px; }
.embed.rich .row > * { white-space: nowrap; }
.embed.rich .row input, .embed.rich .row .sound { flex: 1 1 auto; min-width: 0; }
.embed.few aside { flex-direction: row; justify-content: center; align-items: center; flex-wrap: wrap; gap: 10px 22px; padding: 4px 16px 18px; overflow: visible; }
.embed.few .slider { width: 190px; margin: 0; }
.embed .keys { margin: 0; justify-content: center; }
.embed .key { flex: none; min-height: 40px; font-size: 14px; }
.embed button { border-color: transparent; }
.embed .key.down { background: var(--accent); }
.embed .hint3d { bottom: auto; top: 10px; opacity: 0; transition: opacity .2s; }
.embed .stage:hover .hint3d { opacity: 1; }
@keyframes shake { 0% { transform: translate(1px, 0); } 50% { transform: translate(-1px, 1px); } 100% { transform: translate(0, -1px); } }
body.shaking .stage { animation: shake .06s linear infinite; }
@media (prefers-reduced-motion: reduce) { body.shaking .stage { animation: none; } }
@media (max-width: 900px) {
	header { flex-wrap: wrap; gap: 6px 10px; padding: 8px 12px; }
	.title { min-width: 0; flex: 1 1 auto; }
	.title .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.logo { white-space: nowrap; }
	main { grid-template-columns: minmax(0, 1fr); height: auto; padding: 10px 12px calc(20px + env(safe-area-inset-bottom)); }
	.stage, .stage.three { height: 58vh; height: 58svh; min-height: 300px; }
	svg.board { max-height: 100%; }
	aside { overflow: visible; }
	button { min-height: 40px; }
	.key { flex: 1 1 96px; min-height: 56px; font-size: 16px; }
	.slider input { height: 32px; }
	.hint3d { font-size: 11px; }
}
@media (max-width: 640px) {
	.embed.rich main { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) auto; }
	.embed.rich .stage, .embed.rich .stage.three { min-height: 0; }
	.embed.rich aside { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 0 22px; padding: 0 18px 14px; max-height: 46vh; overflow-y: auto; }
	.embed.rich .play { padding: 8px 0; }
	.embed.rich .play + .play { border-top: 0; }
	form.send input, textarea.code { font-size: 16px; }
}
`;

export function renewSimPage(html: string): string {
	const pick = (id: string) => new RegExp(`<script id="${id}" type="application/json">([\\s\\S]*?)</script>`).exec(html)?.[1];
	try {
		const board = JSON.parse(pick('board')!) as SimBoard;
		const kept = JSON.parse(pick('runtime') ?? 'null') as { mjs?: string; wasm?: string; chip?: string } | null;
		return buildSimPage(board, kept ? { mjs: kept.mjs ?? '', wasm: kept.wasm ?? '', ...kept.chip && { rp2040: kept.chip, avr: kept.chip } } : undefined);
	}
	catch {
		return html;
	}
}

export function buildSimPage(board: SimBoard, runtime?: SimRuntime): string {
	const lib = [
		'const __name = (f) => f;',
		`const prepareFirmware = (${prepareFirmware.toString()});`,
		`const mapTraceback = (${mapTraceback.toString()});`,
		`const createHardware = (${createHardware.toString()});`,
		`const createI2cDevices = (${createI2cDevices.toString()});`,
		`const runFirmware = (${runFirmware.toString()});`,
		`const simPage = (${simPage.toString()});`,
		`const shims = ${json(PYTHON_SHIMS)};`,
		'const read = id => JSON.parse(document.getElementById(id).textContent);',
		...board.chip === 'rp2040'
			? [
					`const readFirmware = (${readFirmware.toString()});`,
					`const createRp2040 = (${createRp2040.toString()});`,
					`const bootrom = ${json(RP2040_BOOTROM_B64)};`,
					'const chip = { name: "RP2040", cdn: "https://cdn.jsdelivr.net/npm/rp2040js@1.4.3/dist/esm/index.js", accept: ".uf2,.hex,.elf,.bin", read: readFirmware, create: (module, image, config) => createRp2040(module, bootrom, image, config, createI2cDevices) };',
				]
			: board.chip === 'atmega328p'
				? [
						`const readFirmware = (${readAvrFirmware.toString()});`,
						`const createAvr = (${createAvr.toString()});`,
						'const chip = { name: "ATmega328P", cdn: "https://cdn.jsdelivr.net/npm/avr8js@0.21.1/+esm", accept: ".hex,.elf", read: readFirmware, create: (module, image, config) => createAvr(module, image, config, createI2cDevices) };',
					]
				: board.chip === 'stm32g030' || board.chip === 'ch32v003'
					? [
							`const readFirmware = (${readMcu32Firmware.toString()});`,
							`const createRv32 = (${createRv32.toString()});`,
							`const createMcu32 = (${createMcu32.toString()});`,
							`const chip = { name: ${json(board.chip === 'ch32v003' ? 'CH32V003' : 'STM32G030F6')}, cdn: ${json(board.chip === 'ch32v003' ? 'data:text/javascript,export default 0' : 'https://cdn.jsdelivr.net/npm/rp2040js@1.4.3/dist/esm/index.js')}, accept: ".hex,.elf,.bin", read: (bytes, name, zh) => readFirmware(bytes, name, zh, ${json(board.chip)}), create: (module, image, config) => createMcu32(module, image, config, createI2cDevices, createRv32) };`,
						]
					: ['const chip = undefined;'],
		'simPage(read("board"), read("runtime"), { prepareFirmware, mapTraceback, createHardware, createI2cDevices, runFirmware, shims, chip });',
	].join('\n');
	if (/<\/script/i.test(lib))
		throw new Error('simulator script contains a closing script tag');
	const micropython = !['atmega328p', 'stm32g030', 'ch32v003'].includes(board.chip ?? '');
	const chipModule = board.chip === 'rp2040' || board.chip === 'stm32g030' ? runtime?.rp2040 : board.chip === 'atmega328p' ? runtime?.avr : undefined;
	const pageRuntime = runtime ? { ...micropython && { mjs: runtime.mjs, wasm: runtime.wasm }, ...chipModule && { chip: chipModule } } : null;
	const title = board.title.replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]!);
	return `<!DOCTYPE html>
<html lang="${board.locale === 'zh' ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${title} · ${board.locale === 'zh' ? '灵鹊试玩' : 'Magpie Play'}</title>
<style>${STYLE}</style>
</head>
<body>
<div id="app"></div>
<script id="board" type="application/json">${json(board)}</script>
<script id="runtime" type="application/json">${json(pageRuntime)}</script>
<script type="module">
${lib}
</script>
</body>
</html>
`;
}
