import type { GiftEffect } from '@jlc-magpie/bricks';
import type { Tool } from './tools';
import { GIFT_EFFECTS, GIFT_TEMPLATES, giftDesign, giftProgram, giftTemplate, planDesign, PRESET_SHAPES } from '@jlc-magpie/bricks';
import { libraryOf } from './brick-library';
import { lang } from './brick-tools';
import { WithImages } from './llm';
import { previewShape } from './shape-tools';
import { simTools } from './sim-tools';

const effects = Object.keys(GIFT_EFFECTS) as GiftEffect[];

export const giftTools: Tool[] = [
	{
		name: 'design_gift',
		group: 'core',
		description: 'The easiest start for someone who has never made a circuit board: a light-up gift (heart lamp, singing birthday card, cat lamp, star night light, cloud lamp, name plate). Call it without a template to get the templates and the three plain questions to ask (who is it for, which look, which light). Call it with a template (and optionally text, effect, shape, size) to get a checked brick design, the finished program, a picture, a play page that opens at once, and the exact steps that turn it into a real board. Never show the user words like net, DRC or GPIO unless they ask.',
		input: {
			type: 'object',
			properties: {
				template: { type: 'string', enum: GIFT_TEMPLATES.map(g => g.id) },
				text: { type: 'string', description: 'Words printed on the board, e.g. a name (at most 24 characters)' },
				effect: { type: 'string', enum: effects, description: 'First light effect; the button on the board cycles through all of them' },
				color: { type: 'array', items: { type: 'number' }, description: 'Main colour [r, g, b], 0-255' },
				shape: { type: 'string', enum: [...PRESET_SHAPES, 'image'], description: 'Another outline than the template\'s; image traces the user\'s picture' },
				image: { type: 'string', description: 'shape image: picture file path' },
				width: { type: 'number', description: 'Board width in mm' },
				height: { type: 'number', description: 'Board height in mm; default follows the shape' },
				leds: { type: 'number', description: 'Number of lights, 4 to 16' },
				sound: { type: 'boolean', description: 'Add a buzzer that plays Happy Birthday on a long press' },
				play: { type: 'boolean', description: 'false: do not open the play page' },
			},
		},
		async run(ctx, input) {
			const l = lang(ctx);
			const zh = l === 'zh';
			if (input.template === undefined) {
				return {
					templates: GIFT_TEMPLATES.map(g => ({ id: g.id, name: g.name[l], for: g.occasion[l], light: GIFT_EFFECTS[g.effect][l], ...g.sound && { sings: true } })),
					ask: zh ? ['送给谁，什么场合？', '想要什么样子？（可以选模板，也可以给一张图）', '板上写什么字？'] : ['Who is it for, and what is the occasion?', 'Which look? (a template, or a picture of theirs)', 'What should it say?'],
					next: 'If the user already said enough, do not ask: pick the closest template and call design_gift again with it. Otherwise ask these with ask_user in one go.',
				};
			}
			const template = giftTemplate(String(input.template));
			if (!template)
				throw new Error(`template must be one of ${GIFT_TEMPLATES.map(g => g.id).join(', ')}`);
			const effect = (input.effect ?? template.effect) as GiftEffect;
			if (!effects.includes(effect))
				throw new Error(`effect must be one of ${effects.join(', ')}`);
			const text = (typeof input.text === 'string' && input.text.trim() ? input.text.trim() : template.text[l]).replace(/\s+/g, ' ');
			if ([...text].length > 24)
				throw new Error('text is too long to read on a small board: keep it to 24 characters');
			const leds = Math.min(16, Math.max(4, Math.round(Number(input.leds ?? template.leds)) || template.leds));
			const rgb = Array.isArray(input.color) && input.color.length === 3 ? input.color.map(v => Math.min(255, Math.max(0, Math.round(Number(v)) || 0))) as [number, number, number] : template.color;
			const sound = input.sound === undefined ? !!template.sound : !!input.sound;

			const design = giftDesign({ leds, sound });
			const library = await libraryOf(ctx);
			const plan = planDesign(design, id => library.get(id));
			if (!plan.ok)
				throw new Error(plan.problems.filter(p => p.level === 'error').map(p => p.message[l]).join('; '));
			const name = `${template.name[l]} · ${text}`;
			const firmware = giftProgram({ name, effect, color: rgb, devices: plan.devices, locale: l });

			const ownShape = input.shape !== undefined && input.shape !== template.shape;
			const shape = await previewShape(ctx, {
				shape: input.shape ?? template.shape,
				width: input.width ?? template.width,
				...input.height !== undefined ? { height: input.height } : !ownShape && template.height && input.width === undefined && { height: template.height },
				...input.image !== undefined && { image: input.image },
			}, leds, 3);
			const facts = (shape instanceof WithImages ? shape.result : shape) as Record<string, unknown>;
			const warnings = facts.warnings as string[] | undefined;

			const page = input.play === false
				? undefined
				: await simTools.find(t => t.name === 'simulate_board')!.run(ctx, { ...design, firmware, title: name, text }).catch(error => ({ shown: false, reason: (error as Error).message })) as Record<string, unknown>;
			const result = {
				name,
				size: facts.size,
				lights: `${leds} × ${GIFT_EFFECTS[effect][l]}`,
				...warnings && { warnings },
				...page && { playPage: { shown: page.shown, ...page.path !== undefined && { path: page.path }, ...page.reason !== undefined && { reason: page.reason } } },
				powerNotes: plan.problems.filter(p => p.level === 'warning').map(p => p.message[l]),
				design,
				firmware,
				tell: zh
					? '用大白话告诉用户：这是什么、网页里可以先点按键玩一玩、满意了再画成真板子。想改字、改颜色、换形状直接说。下单和付款由用户自己决定'
					: 'Tell the user in plain words what it is, that they can play with it in the page first, and that it becomes a real board when they like it. They can ask for other words, colours or shapes. Ordering and paying is their own decision',
				stepsWhenTheUserLikesIt: [
					'draw_bricks with design.instances and design.links',
					'update_pcb',
					'set_shape_outline with no arguments (draws the shape shown here)',
					'place_along_outline with the LED units draw_bricks returned',
					'arrange or place_parts for the rest: the USB socket on the bottom edge facing out, the MCU module with its antenna at a board edge away from copper, the level shifter near the first LED',
					`add_silkscreen_image with text ${JSON.stringify(text)} on a free area`,
					'pour_ground, route_board, apply_routing, connect_ground, run_drc until it reports 0 errors',
					'simulate_board with this firmware again: the page then shows the real 3D board; play_on_phone gives a QR code for it',
				],
			};
			return shape instanceof WithImages ? new WithImages(result, shape.images) : result;
		},
	},
];
