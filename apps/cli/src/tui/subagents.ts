import type { GuidanceTranscriptMessage } from '@jlc-magpie/agent';
import { clip, elapsed } from './format';

/** 这些工具其实是派一个子代理去干活 */
export const SUBAGENT_TOOLS: Record<string, 'reader' | 'reviewer'> = {
	get_component_guidance: 'reader',
	plan_typical_block: 'reader',
	ask_reviewer: 'reviewer',
};

export interface AgentStep {
	at: number;
	text: string;
}

/** 一次子代理运行的全部记录，给详情页用 */
export interface SubagentRun {
	id: string;
	tool: string;
	role: string;
	title: string;
	question?: string;
	startedAt: number;
	endedAt?: number;
	steps: AgentStep[];
	transcript: GuidanceTranscriptMessage[];
	/** 正在流的字，按批次 */
	streams: Record<number, string>;
	result?: unknown;
	isError?: boolean;
}

/** 正在跑的子代理在界面上要的那点东西 */
export interface AgentLive {
	role: string;
	title: string;
	startedAt: number;
	steps: AgentStep[];
	live?: string;
}

/** 收起后的一行 */
export interface AgentDone {
	role: string;
	title: string;
	seconds: number;
	slowest?: string;
}

export function isHeartbeat(text: string): boolean {
	return /仍在|still (?:running|waiting)/i.test(text);
}

export function agentTitle(tool: string, input: Record<string, unknown>): string {
	const str = (v: unknown) => typeof v === 'string' ? v.trim() : '';
	if (tool === 'ask_reviewer')
		return clip(str(input.question), 64);
	const part = str(input.ref) || str(input.lcsc) || str(input.partNumber);
	const topic = str(input.question) || (tool === 'plan_typical_block' ? '典型应用电路' : str(input.topic));
	return clip([part, topic].filter(Boolean).join(' · '), 64);
}

export function finalTitle(run: SubagentRun): string {
	const r = run.result as Record<string, unknown> | undefined;
	const mpn = typeof r?.partNumber === 'string' ? r.partNumber : undefined;
	if (!mpn || run.title.startsWith(mpn))
		return run.title;
	const [, ...rest] = run.title.split(' · ');
	return clip([mpn, ...rest].join(' · '), 64);
}

export function stepDurations(run: Pick<SubagentRun, 'steps' | 'endedAt'>, now = Date.now()): Array<AgentStep & { ms: number }> {
	return run.steps.map((step, i) => ({ ...step, ms: (run.steps[i + 1]?.at ?? run.endedAt ?? now) - step.at }));
}

/** 最慢的一步，超过总时长三成才值得提 */
export function slowestStep(run: SubagentRun): string | undefined {
	const total = (run.endedAt ?? Date.now()) - run.startedAt;
	const slow = stepDurations(run).sort((a, b) => b.ms - a.ms)[0];
	if (!slow || total < 3000 || slow.ms < total * 0.3)
		return undefined;
	return `${clip(slow.text.replace(/[。.]$/, ''), 36)} ${elapsed(slow.ms)}`;
}

/** 正在流的字取最后一行的尾巴 */
export function liveTail(run: SubagentRun, batch: number, width = 60): string {
	const text = run.streams[batch] ?? '';
	const line = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean).at(-1) ?? '';
	const count = run.transcript.find(m => m.batch === batch)?.batchCount ?? 1;
	const prefix = batch === 0 ? '定位页码：' : count > 1 ? `第 ${batch}/${count} 批：` : '';
	return `${prefix}${line.length > width ? `…${line.slice(-width)}` : line}`;
}

const ROLE_NAMES: Record<string, string> = { system: '系统提示', user: '发给模型', assistant: '模型回答' };
const TOPIC_NAMES: Record<string, string> = { 'pinout': '引脚', 'power': '电源', 'layout': '布局', 'thermal': '散热', 'rf': '射频', 'lifecycle': '生命周期', 'land-pattern': '焊盘', 'other': '其他' };

function fence(text: string): string {
	const body = text.trim() || '（空）';
	return `\`\`\`\n${body.replace(/```/g, 'ˋˋˋ')}\n\`\`\``;
}

export function formatAgentDetail(run: SubagentRun, now = Date.now()): string {
	const out: string[] = [];
	const total = (run.endedAt ?? now) - run.startedAt;
	out.push(`## ${run.role.split(' · ')[0]} · ${finalTitle(run)}`);
	out.push(`模型：${run.role.split(' · ').slice(1).join(' · ') || run.role} · ${run.endedAt ? `用时 ${elapsed(total)}` : `已运行 ${elapsed(total)}，还没结束`}${run.isError ? ' · 出错' : ''}`);
	if (run.question)
		out.push(`问题：${run.question}`);

	if (run.steps.length) {
		out.push('', '### 过程');
		for (const step of stepDurations(run, now))
			out.push(`- +${((step.at - run.startedAt) / 1000).toFixed(1)}s ${step.text}（${elapsed(step.ms)}）`);
	}

	const batches = [...new Set(run.transcript.map(m => m.batch))].sort((a, b) => a - b);
	for (const batch of batches) {
		const messages = run.transcript.filter(m => m.batch === batch);
		const count = messages[0]?.batchCount ?? 1;
		out.push('', `### ${batch === 0 ? '定位页码' : count > 1 ? `第 ${batch}/${count} 批分析` : '分析'}`);
		for (const m of messages) {
			if (m.role === 'system') {
				out.push(`${ROLE_NAMES.system}：${m.text.length} 字（固定的读手册规则，略）`);
				continue;
			}
			if (m.role === 'user') {
				const figures = m.figures?.length ? `，附 ${m.figures.length} 张整页图（第 ${m.figures.map(f => f.page).join('、')} 页）` : '';
				const pages = [...new Set([...m.text.matchAll(/\bpage (\d+)\b/gi)].map(x => Number(x[1])))];
				out.push(`${ROLE_NAMES.user}：${m.text.length} 字${pages.length ? `，第 ${pages.slice(0, 16).join('、')}${pages.length > 16 ? ' 等' : ''} 页` : ''}${figures}`);
				out.push(fence(m.text.length > 600 ? `${m.text.slice(0, 600)}\n…（后面还有 ${m.text.length - 600} 字）` : m.text));
				continue;
			}
			out.push(`${ROLE_NAMES.assistant}：`);
			out.push(fence(m.text));
		}
		const streaming = run.streams[batch];
		if (streaming && !messages.some(m => m.role === 'assistant'))
			out.push('正在写：', fence(streaming));
	}

	const r = run.result as Record<string, any> | undefined;
	if (run.tool === 'ask_reviewer' && typeof r?.reviewer === 'string') {
		out.push('', '### 审查意见', r.reviewer.trim());
	}
	else if (r && typeof r === 'object') {
		out.push('', '### 结论');
		const head = [
			r.applicability?.status && `适用性 ${r.applicability.status}`,
			typeof r.pageCount === 'number' && `手册 ${r.pageCount} 页`,
			typeof r.textPagesProvided === 'number' && `读了 ${r.textPagesProvided} 页文字`,
			r.referencePagesProvided ? `${r.referencePagesProvided} 张图` : undefined,
			typeof r.cache === 'string' && r.cache,
		].filter(Boolean);
		if (head.length)
			out.push(head.join(' · '));
		for (const c of Array.isArray(r.claims) ? r.claims : [])
			out.push(`- [${TOPIC_NAMES[c.topic] ?? c.topic}] ${c.requirement}（第 ${c.page} 页${c.basis === 'figure' ? '，图' : ''}${c.confidence && c.confidence !== 'high' ? `，可信度 ${c.confidence}` : ''}）`);
		for (const p of Array.isArray(r.passages) ? r.passages : [])
			out.push(`- 第 ${p.page} 页：${String(p.text).replace(/\s+/g, ' ').slice(0, 160)}`);
		for (const w of Array.isArray(r.notFound) ? r.notFound : [])
			out.push(`- 手册里没有「${w}」这个词`);
		for (const u of Array.isArray(r.unknowns) ? r.unknowns.slice(0, 6) : [])
			out.push(`- 未确认：${u}`);
		if (typeof r.error === 'string')
			out.push(r.error);
	}
	else if (typeof run.result === 'string') {
		out.push('', '### 结果', run.result);
	}
	return out.join('\n');
}
