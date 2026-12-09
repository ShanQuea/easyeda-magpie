import type { Component, FixAction, Locale, Quantity, Snapshot } from '@jlc-magpie/model';
import type { DesignHost, PartCandidate } from './host';
import { chipPackage, formatQuantity, near, parseQuantity, samePackage } from '@jlc-magpie/model';
import { basicResistorMpn } from './basic-parts';
import { comparePartCandidates, lifecycleWarning, partLifecycle } from './selection';

export interface Step {
	ref: string;
	from?: string;
	part: PartCandidate;
}

export class PlanError extends Error {
	override name = 'PlanError';
}

export async function planFix(actions: FixAction[], snapshot: Snapshot, host: DesignHost): Promise<Step[]> {
	const steps: Step[] = [];
	for (const action of actions) {
		if (action.kind === 'usePart') {
			const part = (await host.searchParts({ lcsc: action.lcsc, limit: 1 }))[0] ?? { lcsc: action.lcsc, partClass: 'unknown' };
			for (const ref of action.refs)
				steps.push({ ref, from: component(snapshot, ref).lcsc, part });
			continue;
		}
		const c = component(snapshot, action.ref);
		steps.push({ ref: c.ref, from: c.lcsc, part: await pickPart(c, action.value, host) });
	}
	return steps;
}

async function pickPart(c: Component, value: Quantity, host: DesignHost): Promise<PartCandidate> {
	const text = formatQuantity(value);
	const pkg = chipPackage(c.footprint) ?? c.footprint;
	const basicMpn = value.unit === 'Ω' ? basicResistorMpn(value.value, c.footprint) : undefined;
	const found = [
		...basicMpn ? await host.searchParts({ mpn: basicMpn, limit: 1 }) : [],
		...await host.searchParts({ value: text, footprint: pkg, limit: 50 }),
	];
	const maxTol = percentOf(c.params.Tolerance) ?? Infinity;
	const best = found
		.filter((p) => {
			const v = p.value && parseQuantity(p.value, value.unit);
			const lifecycle = partLifecycle(p).status;
			return lifecycle !== 'nrnd' && lifecycle !== 'obsolete'
				&& v && near(v, value, 1e-3)
				&& (!c.footprint || samePackage(p.footprint, c.footprint))
				&& (percentOf(p.tolerance) ?? Infinity) <= maxTol;
		})
		.sort((a, b) => comparePartCandidates(a, b) || (percentOf(b.tolerance) ?? 0) - (percentOf(a.tolerance) ?? 0))[0];
	if (!best)
		throw new PlanError(`没在器件库里找到 ${text} ${pkg ?? ''} 的料，需要手动换`);
	return best;
}

function percentOf(tol: string | undefined): number | undefined {
	const m = tol?.match(/(\d+(?:\.\d+)?)\s*%/);
	return m ? Number(m[1]) : undefined;
}

function component(snapshot: Snapshot, ref: string) {
	const c = snapshot.components.find(c => c.ref === ref);
	if (!c)
		throw new PlanError(`原理图里没有 ${ref}`);
	return c;
}

const CLASS_NAME: Record<Locale, Record<string, string>> = {
	zh: { basic: '基础库', preferred: '优选库', extended: '扩展库', unknown: '' },
	en: { basic: 'basic', preferred: 'preferred', extended: 'extended', unknown: '' },
};

export function describeStep(step: Step, locale: Locale): string {
	const p = step.part;
	const label = [
		p.value ?? p.mpn,
		p.lcsc,
		CLASS_NAME[locale][p.partClass],
		lifecycleWarning(p, locale),
	].filter(Boolean).join(' · ');
	return locale === 'zh'
		? `${step.ref}：${step.from ?? '无编号'} → ${label}`
		: `${step.ref}: ${step.from ?? 'no part'} → ${label}`;
}

export interface StepResult {
	step: Step;
	error?: string;
}

export async function applySteps(steps: Step[], host: DesignHost, locale: Locale): Promise<StepResult[] | undefined> {
	if (!await host.confirm(steps.map(s => describeStep(s, locale))))
		return undefined;
	const results: StepResult[] = [];
	for (const step of steps) {
		try {
			await host.replacePart(step.ref, step.part.lcsc);
			results.push({ step });
		}
		catch (error) {
			results.push({ step, error: error instanceof Error ? error.message : String(error) });
		}
	}
	return results;
}
