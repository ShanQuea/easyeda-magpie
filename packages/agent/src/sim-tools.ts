import type { Pt, SimDevice } from '@jlc-magpie/bricks';
import type { Board } from '@jlc-magpie/model';
import type { PackedScene, PlayResult } from '@jlc-magpie/sim';
import type { Tool, ToolContext } from './tools';
import type { Workspace } from './workspace';
import { planDesign } from '@jlc-magpie/bricks';
import { bodyOf } from '@jlc-magpie/core';
import { buildSimPage, findWiring, layoutSimBoard, packScene } from '@jlc-magpie/sim';
import { shapedOutline } from './board-view';
import { libraryOf } from './brick-library';
import { brickRefs, designSchema, lang, parseDesign } from './brick-tools';
import { currentShape } from './shape-tools';
import { parseObj, place } from './view3d';

function base64(text: string): string {
	const bytes = new TextEncoder().encode(text);
	let bin = '';
	for (let i = 0; i < bytes.length; i += 0x8000)
		bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(bin);
}

const SOLDER_MASK = [0.1, 0.4, 0.21];

const scenes = new WeakMap<Workspace, { key: string; scene: PackedScene }>();

async function sceneFor(ctx: ToolContext, board: Board, keep: string[]): Promise<PackedScene> {
	const { workspace } = ctx;
	const outline: Pt[] = board.outlineShape ?? (() => {
		const o = board.outline!;
		return [[o[0], o[1]], [o[2], o[1]], [o[2], o[3]], [o[0], o[3]]];
	})();
	const key = JSON.stringify([outline, board.components.map(c => [c.ref, c.x, c.y, c.angle, c.side]), keep]);
	const cached = scenes.get(workspace);
	if (cached?.key === key)
		return cached.scene;
	ctx.onProgress?.('exporting the 3D board from EasyEDA');
	const { obj, mtl } = await workspace.host.export3d!();
	const mesh = parseObj(obj, mtl);
	const placed = place(mesh, board);
	if (!placed.matched)
		throw new Error(placed.note);
	const triangles = mesh.tris.length / 3;
	const color = new Float32Array(triangles * 3);
	const shape = (t: number) => {
		const [a, b, c] = [0, 1, 2].map(k => mesh.tris[3 * t + k]!) as [number, number, number];
		const p = placed.pos;
		const u = [p[3 * b]! - p[3 * a]!, p[3 * b + 1]! - p[3 * a + 1]!, p[3 * b + 2]! - p[3 * a + 2]!];
		const v = [p[3 * c]! - p[3 * a]!, p[3 * c + 1]! - p[3 * a + 1]!, p[3 * c + 2]! - p[3 * a + 2]!];
		const n = [u[1]! * v[2]! - u[2]! * v[1]!, u[2]! * v[0]! - u[0]! * v[2]!, u[0]! * v[1]! - u[1]! * v[0]!];
		const length = Math.hypot(...n);
		return { area: length / 2, up: Math.abs(n[2]!) / (length || 1) };
	};
	const normalZ = (t: number) => shape(t).up;
	const boardArea = new Map<number, number>();
	for (let t = 0; t < triangles; t++) {
		if (placed.board[t])
			boardArea.set(mesh.mat[t]!, (boardArea.get(mesh.mat[t]!) ?? 0) + shape(t).area);
	}
	const boardMat = [...boardArea].sort((a, b) => b[1] - a[1])[0]?.[0];
	for (let t = 0; t < triangles; t++) {
		if (placed.board[t] && mesh.mat[t] === boardMat && normalZ(t) > 0.9) {
			color.set(SOLDER_MASK, 3 * t);
		}
		else if (mesh.col) {
			for (let k = 0; k < 3; k++)
				color[3 * t + k] = (mesh.col[3 * mesh.tris[3 * t]! + k]! + mesh.col[3 * mesh.tris[3 * t + 1]! + k]! + mesh.col[3 * mesh.tris[3 * t + 2]! + k]!) / 3;
		}
		else {
			color.set(mesh.kd[mesh.mats[mesh.mat[t]!] ?? ''] ?? [0.62, 0.62, 0.6], 3 * t);
		}
	}
	const scene = await packScene({
		pos: placed.pos,
		tris: mesh.tris,
		color,
		boardTri: placed.board,
		outline,
		parts: board.components.map(c => ({ ref: c.ref, box: bodyOf(c) })),
		keep,
	});
	scenes.set(workspace, { key, scene });
	return scene;
}

function pinLabel(chip: string | undefined, pin: unknown): string {
	const n = Number(pin);
	if (chip === 'stm32g030' || chip === 'ch32v003')
		return `P${'ABCDEF'[n >> 4]}${n & 15}`;
	if (chip !== 'atmega328p')
		return `GPIO${n}`;
	return n >= 14 && n <= 19 ? `A${n - 14}` : `D${n}`;
}

export function compareWiring(planned: SimDevice[], actual: SimDevice[], zh: boolean, chip?: string): string[] {
	const out: string[] = [];
	const describe = (d: SimDevice) => Object.entries(d.pins).map(([k, v]) => `${k.split('.').pop()}=${pinLabel(chip, v)}`).sort().join(' ');
	const same = (a: SimDevice, b: SimDevice) => Object.keys(a.pins).length === 1 && Object.keys(b.pins).length === 1 ? Object.values(a.pins)[0] === Object.values(b.pins)[0] : describe(a) === describe(b);
	for (const model of ['ws2812', 'button', 'led', 'ssd1306', 'aht20', 'buzzer', 'motor', 'knob']) {
		const want = planned.filter(d => d.model === model);
		const have = actual.filter(d => d.model === model);
		want.forEach((d, i) => {
			const at = have.findIndex((h, k) => k >= i && same(h, d));
			if (at > i)
				have.splice(i, 0, ...have.splice(at, 1));
		});
		want.forEach((d, i) => {
			const real = have[i];
			if (!real)
				out.push(zh ? `积木方案里的 ${d.instance}（${d.name.zh}）在原理图里没找到，或者没接到主控` : `${d.instance} (${d.name.en}) from the brick plan is missing from the schematic or not wired to the MCU`);
			else if (!same(d, real))
				out.push(zh ? `程序按方案给 ${d.instance} 用 ${describe(d)}，板上 ${real.refs?.[0] ?? real.instance} 实际接的是 ${describe(real)}：要么改程序，要么改接线` : `The program drives ${d.instance} on ${describe(d)}, but ${real.refs?.[0] ?? real.instance} is wired to ${describe(real)}: change the program or the wiring`);
		});
	}
	return out;
}

const returned = new WeakMap<Workspace, string>();
const pages = new WeakMap<Workspace, { html: string; title: string }>();

export const simTools: Tool[] = [
	{
		name: 'play_on_phone',
		group: 'bricks',
		description: 'Show a QR code so the user can open the play page made by simulate_board on a phone: lights, touch buttons, buzzer sound and (on Android) real vibration. The page is served only from this computer to the same Wi-Fi network, under a random address, and stops by itself. Call simulate_board (or design_gift) first. The user is asked to confirm.',
		input: { type: 'object', properties: {} },
		write: true,
		async run(ctx) {
			const zh = ctx.locale === 'zh';
			const page = pages.get(ctx.workspace);
			if (!page)
				throw new Error('No play page yet: call simulate_board or design_gift first');
			const { host } = ctx.workspace;
			if (!host.sharePage)
				return { shared: false, reason: zh ? '在嘉立创面板里不能开局域网地址：点模拟页右上角的「下载网页」，把文件发到手机上用浏览器打开' : 'The EasyEDA panel cannot serve the page: use the download button on the play page and open the file in the phone\'s browser' };
			if (!await host.confirm([zh ? `在同一个 WiFi 里分享「${page.title}」的试玩页：连着这个网络、拿到地址的人能看到这块板子和它的程序，一段时间后自动关闭` : `Share the play page of "${page.title}" on the local network: anyone on it who has the address can see this board and its program; it closes by itself`]))
				return { shared: false, reason: 'User declined' };
			const shared = await host.sharePage(page.html, page.title);
			return {
				shared: true,
				...shared,
				tell: zh
					? `告诉用户：手机连同一个 WiFi，扫弹出来的二维码（或者打开 ${shared.url}）。${shared.minutes} 分钟内有效，关掉这个程序也会失效。打不开多半是 Windows 防火墙拦了，弹窗里选「允许专用网络」`
					: `Tell the user: join the same Wi-Fi on the phone and scan the QR code (or open ${shared.url}). It works for ${shared.minutes} minutes and ends when this program closes. If it does not open, Windows Firewall probably blocked it: allow private networks`,
			};
		},
	},
	{
		name: 'simulate_board',
		group: 'bricks',
		description: 'Let the user play with the board before it is made: opens a web page where the MicroPython program really runs (MicroPython in the browser). The board on the page is the real one: the 3D model exported from EasyEDA (every part\'s own 3D model, the real outline), and which GPIO drives which LED, button, OLED or sensor is traced from the schematic netlist, through series resistors and level shifters. LEDs light up on the 3D board, buttons can be clicked, the OLED shows what the program draws, sensor values can be dragged, print output appears, and the user can edit the program and run it again. Parts not placed on the board and wiring that does not reach the MCU are pointed out. Before the bricks are drawn it simulates the brick plan on a sketch instead. Battery-backed clock chips (DS3231, DS1307, PCF8563) are simulated too, so read and write them for real. A clock program must not reset the time at power-up, must give the user a way to set it, and an alarm must stop on one tap and still ring the next day: the program is tried for all of this first. Give the same instances and links as plan_bricks (or only firmware for a board that is already drawn); firmware replaces the generated program. On an RP2040 board the page also takes compiled firmware (.uf2/.hex/.elf/.bin from Arduino, the Pico SDK or the official MicroPython build), dropped on the page, and runs it instruction by instruction on a simulated RP2040 wired the same way; On an ATmega328P (Arduino Uno/Nano) board the program is an Arduino sketch: it is compiled with the Arduino IDE installed on this computer when there is one and starts running on a simulated ATmega328P; otherwise the user drops the .hex they compiled on the page. STM32G030F6 and CH32V003 boards run the .hex/.elf/.bin the user built (STM32Cube, PlatformIO, ch32fun, Arduino) on a simulated chip. A buzzer really sounds, a vibration motor shakes the page. ESP32-C3 boards run MicroPython only. Not simulated: power, WiFi/Bluetooth, analog behaviour. Offer it after plan_bricks, after placing the PCB, and whenever the program changes.',
		input: {
			type: 'object',
			properties: {
				...designSchema,
				firmware: { type: 'string', description: 'Program to run instead of the generated skeleton: MicroPython, or a complete Arduino sketch when the MCU is an ATmega328P' },
				title: { type: 'string', description: 'Board name shown on the page, e.g. 心形灯牌' },
				text: { type: 'string', description: 'Words that will be printed on the board; shown on the sketch while there is no PCB' },
			},
		},
		async run(ctx, input) {
			const l = lang(ctx);
			const zh = l === 'zh';
			const { workspace } = ctx;
			const hasDesign = Array.isArray(input.instances) && input.instances.length > 0;
			const library = await libraryOf(ctx);
			const plan = hasDesign ? planDesign(parseDesign(input), id => library.get(id), workspace.brickPins) : undefined;
			if (plan && !plan.ok)
				return { shown: false, reason: 'The brick plan has errors; fix them with plan_bricks first', problems: plan.problems.filter(p => p.level === 'error').map(p => p.message[l]) };
			const firmware = typeof input.firmware === 'string' && input.firmware.trim() ? input.firmware : plan?.firmware?.arduino ?? plan?.firmware?.micropython;
			if (!firmware)
				throw new Error(hasDesign ? 'The design has no MCU brick, so there is no program to run' : 'Give the brick design (instances, links) or the program (firmware)');

			const snapshot = (await workspace.analysis().catch(() => undefined))?.snapshot;
			const found = snapshot?.components.length ? findWiring(snapshot.components, library, l) : undefined;
			const onSchematic = new Set(snapshot?.components.map(c => c.lcsc) ?? []);
			const planDrawn = !plan || brickRefs(workspace).size > 0 || plan.devices.every((d) => {
				const brick = library.get(d.brick);
				const main = brick?.parts.find(p => !/^(?:[RCL]|FB)\d/.test(p.key));
				return !main || onSchematic.has(main.lcsc);
			});
			const wiring = found?.mcu && planDrawn ? found : undefined;
			const problems: string[] = [];
			let devices: SimDevice[];
			if (wiring) {
				devices = wiring.devices;
				problems.push(...wiring.problems, ...plan ? compareWiring(plan.devices, devices, zh, found?.mcu?.model) : []);
			}
			else if (plan) {
				devices = plan.devices;
				if (!snapshot)
					problems.push(zh ? '没读到原理图，按积木方案的接法模拟' : 'Could not read the schematic; simulating the brick plan');
			}
			else {
				throw new Error(found?.problems.join('; ') || 'Could not read the schematic; give the brick design (instances, links)');
			}

			const board = wiring ? snapshot?.board : undefined;
			let scene: PackedScene | undefined;
			if (wiring && board?.outline && board.components.length && workspace.host.export3d) {
				try {
					scene = await sceneFor(ctx, board, devices.flatMap(d => d.refs ?? []));
				}
				catch (error) {
					problems.push(zh ? `3D 板子没导出来（${(error as Error).message}），先画示意图` : `The 3D board could not be exported (${(error as Error).message}); showing a sketch`);
				}
			}
			const placed: Record<string, Pt[]> = {};
			let outline = currentShape(workspace);
			if (board?.outline) {
				const o = board.outline;
				const where = (ref: string): Pt | undefined => {
					const part = board.components.find(c => c.ref === ref);
					if (!part)
						return;
					const [x0, y0, x1, y1] = bodyOf(part);
					return [(x0 + x1) / 2 - o[0], (y0 + y1) / 2 - o[1]];
				};
				for (const device of devices) {
					const points = (device.refs ?? []).map(where);
					if (points.length && points.every(p => p))
						placed[device.instance] = points as Pt[];
				}
				if (Object.keys(placed).length) {
					const shape = shapedOutline(board);
					outline = shape ? shape.map(([x, y]): Pt => [x - o[0], y - o[1]]) : [[0, 0], [o[2] - o[0], 0], [o[2] - o[0], o[3] - o[1]], [0, o[3] - o[1]]];
				}
			}
			const simulatedIds = new Set(devices.map(d => d.instance));
			const skipped = wiring || !hasDesign ? [] : parseDesign(input).instances.map(i => i.id).filter(id => !simulatedIds.has(id));
			const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : (zh ? '我的板子' : 'My board');
			const arduino = devices.some(d => d.model === 'atmega328p');
			const compiledOnly = arduino || devices.some(d => d.model === 'stm32g030' || d.model === 'ch32v003');
			if (arduino && !/\bvoid\s+(?:setup|loop)\s*\(/.test(firmware))
				throw new Error(zh ? '主控是 ATmega328P，firmware 要给完整的 Arduino 程序（setup 和 loop），不是 MicroPython' : 'The MCU is an ATmega328P: firmware must be a complete Arduino sketch (setup and loop), not MicroPython');
			let compiled: { name: string; data: string } | undefined;
			let compileError: string | undefined;
			if (arduino && workspace.host.compileArduino) {
				ctx.onProgress?.('compiling the Arduino sketch');
				const built = await workspace.host.compileArduino(firmware).catch(error => ({ error: (error as Error).message }));
				if (built && 'hex' in built)
					compiled = { name: 'sketch.ino.hex', data: built.hex };
				else
					compileError = built?.error;
			}
			const sim = layoutSimBoard(devices, { title, ...typeof input.text === 'string' && { text: input.text }, firmware, locale: l, ...outline && { outline }, placed, skipped, problems, ...scene && { scene }, ...compiled && { compiled } });
			let played: PlayResult | undefined;
			if (!compiledOnly && workspace.host.playTest) {
				ctx.onProgress?.(zh ? '先自己玩一遍' : 'trying the program first');
				const label = (p: { label: string; title?: string; refs?: string[] }) => [...new Set([p.title ?? p.label, ...p.refs ?? []])].join(' ');
				const buttons = sim.parts.flatMap(p => (p.kind === 'button' ? [{ pin: p.pin, name: label(p) }] : []));
				const knobs = sim.parts.flatMap(p => (p.kind === 'knob' ? [{ pin: p.pin, name: label(p) }] : []));
				played = await workspace.host.playTest({ firmware, buttons, knobs, buzzers: sim.parts.flatMap(p => (p.kind === 'buzzer' ? [p.pin] : [])), i2c: sim.i2c, lights: sim.parts.some(p => p.kind === 'ws2812'), zh }).catch(() => undefined);
				if (played && !played.ok && returned.get(workspace) !== firmware) {
					returned.set(workspace, firmware);
					return { shown: false, reason: 'I played with the program before showing it and found problems. Fix the program and call simulate_board again; if one of them is intended, send the same program again and it will be shown', problems: played.problems, seen: played.seen };
				}
			}
			const runtime = await workspace.host.simRuntime?.().catch(() => undefined);
			const html = buildSimPage(sim, runtime);
			pages.set(workspace, { html, title });

			let shown = false;
			let path: string | undefined;
			if (workspace.host.showSimulation) {
				({ shown, path } = await workspace.host.showSimulation(html, title));
			}
			else if (workspace.host.saveFiles) {
				const [saved] = await workspace.host.saveFiles([{ name: 'magpie-sim.html', data: base64(html) }]);
				path = saved?.path;
				shown = false;
			}
			else {
				throw new Error('This host cannot show the simulator page');
			}
			return {
				shown,
				...path && { path },
				board: scene ? '3D model exported from EasyEDA' : Object.keys(placed).length ? 'sketch with PCB positions' : 'sketch, laid out automatically (no PCB yet)',
				wiring: wiring ? 'traced from the schematic netlist' : 'from the brick plan (not drawn yet)',
				simulated: sim.parts.map(p => `${p.refs?.join(',') ?? p.id} (${p.kind}${'pin' in p ? ` ${pinLabel(sim.chip, p.pin)}` : ''}${'address' in p ? ` 0x${p.address.toString(16)}` : ''})`),
				...sim.parts.some(p => p.kind === 'button') && { buttonsOnPage: { names: Object.fromEntries(sim.parts.flatMap(p => (p.kind === 'button' ? [p] : [])).map((p, i, all) => [p.refs?.[0] ?? p.id, all.length > 1 ? `${zh ? '按键' : 'Button'} ${i + 1}` : zh ? '按键' : 'Button'])), note: 'The page shows these names, not the designators. Use them when talking to the user' } },
				...problems.length && { problems },
				...played && { playtest: { ...!played.ok && { problems: played.problems }, seen: played.seen, note: 'What the program really did. Do not tell the user anything that contradicts it' } },
				notes: sim.notes.filter(n => !problems.includes(n)),
				...!runtime && { needsInternet: 'The simulator loads from a CDN on this host' },
				...sim.chip && { chip: sim.chip },
				...compiledOnly && { program: compiled ? 'compiled on this computer and running on the page' : 'not running yet: the page waits for a compiled .hex' },
				...compileError && { compileError, next: 'The sketch did not compile. If it is a mistake in the sketch, fix it and call simulate_board again; if a library is missing, tell the user which one to install in the Arduino IDE library manager' },
				tell: (compiledOnly && !arduino
					? (zh ? '告诉用户：这颗主控要用编译好的程序：把开发环境编出来的 .hex、.elf 或 .bin 拖到页面上，就在模拟芯片上跑；板子可以拖动旋转，按键能按。problems 里的接线问题要先讲清楚' : 'Tell the user: this MCU needs compiled firmware: drop the .hex, .elf or .bin from their toolchain on the page and it runs on the simulated chip; the board can be rotated and its buttons pressed. Explain any wiring problems first')
					: arduino
						? (zh ? '告诉用户：板子可以拖动旋转、滚轮缩放，点板上的按键试试，拖传感器滑块；换程序就把 Arduino IDE 导出的 .hex 拖到页面上。problems 里的接线问题要先讲清楚' : 'Tell the user: drag to rotate the board, scroll to zoom, click the buttons on it, drag the sensor sliders; to change the program, drop the .hex exported by the Arduino IDE on the page. Explain any wiring problems first')
						: zh
							? '告诉用户：板子可以拖动旋转、滚轮缩放，点板上的按键试试，拖传感器滑块；右边的程序可以直接改了再点运行。problems 里的接线问题要先讲清楚'
							: 'Tell the user: drag to rotate the board, scroll to zoom, click the buttons on it, drag the sensor sliders, edit the program on the right and press Run. Explain any wiring problems first')
						+ (sim.chip === 'rp2040'
							? (zh ? '。这是 RP2040 板子：Arduino、Pico SDK 编好的 .uf2/.hex/.elf/.bin 固件直接拖到页面上就能在模拟芯片上跑' : '. This is an RP2040 board: compiled .uf2/.hex/.elf/.bin firmware from Arduino or the Pico SDK can be dropped on the page and runs on the simulated chip')
							: ''),
			};
		},
	},
];
