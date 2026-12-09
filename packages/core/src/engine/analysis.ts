import type { Snapshot } from '@jlc-magpie/model';
import type { ResolvedConfig } from './config';
import type { Analyses, AnalysisContext, AnalysisId } from './types';
import { analyses } from '../analyses';

export function createAnalysisContext(snapshot: Snapshot, config: ResolvedConfig): AnalysisContext {
	const cache = new Map<AnalysisId, unknown>();
	const computing = new Set<AnalysisId>();

	const ctx: AnalysisContext = {
		snapshot,
		config,
		get<K extends AnalysisId>(id: K): Analyses[K] {
			if (cache.has(id))
				return cache.get(id) as Analyses[K];
			if (computing.has(id))
				throw new Error(`分析层循环依赖：${[...computing, id].join(' → ')}`);
			computing.add(id);
			try {
				const value = analyses[id](ctx);
				cache.set(id, value);
				return value;
			}
			finally {
				computing.delete(id);
			}
		},
	};
	return ctx;
}
