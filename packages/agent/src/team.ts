import type { Image, Provider } from './llm';
import type { Tool, ToolContext } from './tools';
import { WithImages } from './llm';

export type RoleId = 'designer' | 'reviewer' | 'reader' | 'vision';

export interface RoleCard {
	id: RoleId;
	zh: string;
	en: string;
	/** 这张卡管什么、什么样的模型合适 */
	duty: { zh: string; en: string };
	/** 不配就怎样 */
	fallback: { zh: string; en: string };
}

export const ROLES: RoleCard[] = [
	{
		id: 'designer',
		zh: '主设计师',
		en: 'Designer',
		duty: { zh: '定平面图、选型、画原理图、布局布线，调用全部工具。用最强、能看图的模型', en: 'Floorplan, parts, schematic, layout and routing with every tool. Use the strongest model, ideally one that sees images' },
		fallback: { zh: '必配', en: 'required' },
	},
	{
		id: 'reviewer',
		zh: '审查员',
		en: 'Reviewer',
		duty: { zh: '独立挑错：看布局图和审查结果，指出问题。和主设计师用不同厂商的模型，盲点才不重合', en: 'Independent critique of the layout picture and review findings. Use a different vendor than the designer so blind spots do not overlap' },
		fallback: { zh: '不配就没有 ask_reviewer 工具', en: 'without it there is no ask_reviewer tool' },
	},
	{
		id: 'reader',
		zh: '资料员',
		en: 'Reader',
		duty: { zh: '读数据手册、抽取版图和电气要求。便宜、长上下文的模型就够', en: 'Reads datasheets and extracts layout/electrical requirements. A cheap long-context model is enough' },
		fallback: { zh: '跟随主设计师', en: 'uses the designer model' },
	},
	{
		id: 'vision',
		zh: '看图员',
		en: 'Vision',
		duty: { zh: '主设计师看不了图时，替它看布局图、3D 图并写成文字', en: 'When the designer cannot see images, looks at layout and 3D pictures and writes what matters as text' },
		fallback: { zh: '主设计师看不了图时只给字符图', en: 'a text-only designer gets character maps' },
	},
];

export interface Team {
	reviewer?: Provider;
	reader?: Provider;
	vision?: Provider;
}

const VISION_SYSTEM = `You are the eyes of a PCB design agent whose model cannot see images. You get a tool result and the pictures it produced (layout plots, 3D renders). Describe, in plain text the designer can act on, what the pictures show that the text does not already say: where parts and blocks sit, which ratsnest lines are long or cross, crowded or empty areas, connectors and their facing, routed tracks that wander, detour or run close, anything that looks wrong. Use the mm coordinates from the rulers. Be specific and brief; do not invent what you cannot see.`;

export async function describeImages(provider: Provider, tool: string, result: unknown, images: Image[], signal?: AbortSignal): Promise<string> {
	const text = JSON.stringify(result);
	const completion = await provider.complete({
		system: VISION_SYSTEM,
		messages: [{ role: 'user', content: [
			{ type: 'text', text: `Tool ${tool} returned:\n${text.length > 12_000 ? `${text.slice(0, 12_000)}…` : text}` },
			...images.map(image => ({ type: 'image' as const, mediaType: image.mediaType, data: image.data })),
		] }],
		tools: [],
	});
	if (signal?.aborted)
		throw new Error('stopped');
	return completion.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n').trim();
}

const REVIEWER_SYSTEM = `You are an independent senior hardware engineer reviewing another engineer's work on an EasyEDA Pro design. You did not design it and you owe it no loyalty. You get the designer's question, the current review findings and layout facts, and a picture of the board when available.
Answer like a design review: the problems that matter most first, each with where (refs, nets, mm coordinates), why it matters electrically or for manufacturing, and a concrete fix. Say plainly what is fine. Distinguish what you can see or compute from what you suspect. No praise, no filler, no generic checklists.`;

export function reviewerTool(provider: Provider, base: Tool[]): Tool {
	const run = (name: string, ctx: ToolContext, input: Record<string, unknown>) => {
		const tool = base.find(t => t.name === name);
		return tool ? tool.run(ctx, input).catch((error: unknown) => `${name} failed: ${error instanceof Error ? error.message : String(error)}`) : Promise.resolve(undefined);
	};
	return {
		name: 'ask_reviewer',
		description: 'Ask the independent reviewer (a different model, configured by the user) to critique the design. It sees the current review findings, the layout facts and quality, and the board picture, plus your question; it answers with problems ranked by importance and concrete fixes. Use it at milestones (floorplan placed, routing done, before declaring the board finished) or when you are unsure between options; it is a second opinion, so weigh it against your own evidence.',
		input: {
			type: 'object',
			properties: {
				question: { type: 'string', description: 'What you want reviewed, with your design intent, e.g. "Floorplan done: power enters at J1 left, buck top-left, MCU centre, USB right. Is the hot loop tight and is anything placed against signal flow?"' },
			},
			required: ['question'],
		},
		async run(ctx, input) {
			const question = String(input.question ?? '').trim();
			if (!question)
				throw new Error('question is required');
			ctx.onProgress?.(ctx.locale === 'zh' ? '审查员正在看图和审查结果' : 'Reviewer is looking at the board');
			const review = await run('review_design', ctx, { full: true });
			const hasBoard = !!ctx.workspace.snapshot?.board?.outline;
			const layout = hasBoard ? await run('get_layout', { ...ctx, vision: true }, {}) : undefined;
			const facts = layout instanceof WithImages ? layout.result : layout;
			const images = layout instanceof WithImages ? layout.images : [];
			const clip = (v: unknown, n: number) => {
				const s = typeof v === 'string' ? v : JSON.stringify(v);
				return s && s.length > n ? `${s.slice(0, n)}…` : s;
			};
			const completion = await provider.complete({
				system: REVIEWER_SYSTEM,
				messages: [{ role: 'user', content: [
					{ type: 'text', text: `Designer's question:\n${question}\n\nReview findings:\n${clip(review, 20_000)}\n\n${facts ? `Layout facts (mm from the outline bottom-left):\n${clip(facts, 20_000)}` : 'No PCB layout yet.'}\n\nAnswer in ${ctx.locale === 'zh' ? 'Simplified Chinese' : 'English'}.` },
					...images.map(image => ({ type: 'image' as const, mediaType: image.mediaType, data: image.data })),
				] }],
				tools: [],
			});
			const answer = completion.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n').trim();
			return { reviewer: answer || '(empty answer)', sawPicture: images.length > 0, note: 'Second opinion from a different model. Check its claims against the tools before acting.' };
		},
	};
}
