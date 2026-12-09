import type { RawTrace, RouteOutput } from './convert';
import type { RouteTask } from './task';
import { AutoroutingPipelineSolver } from '@tscircuit/capacity-autorouter';
import { convert } from './convert';

export interface RouteProgress {
	phase: string;
	progress: number;
	elapsed: number;
	iterations: number;
}

type Solver = InstanceType<typeof AutoroutingPipelineSolver> & {
	solved: boolean;
	failed: boolean;
	error?: string | null;
	progress: number;
	iterations: number;
	step: () => void;
	getCurrentPhase: () => string;
	getOutputSimpleRouteJson: () => { traces?: RawTrace[] };
	visualize?: () => { lines?: Array<{ points: Array<{ x: number; y: number }> }> };
};

export class RouteRun {
	private solver: Solver;
	private started = 0;
	private spent = 0;
	stopped = false;

	constructor(readonly task: RouteTask) {
		this.solver = new AutoroutingPipelineSolver(task.srj as never, { cacheProvider: null } as never) as Solver;
	}

	get done(): boolean {
		return this.stopped || this.solver.solved || this.solver.failed;
	}

	get error(): string | undefined {
		return this.solver.failed ? this.solver.error ?? 'router failed' : undefined;
	}

	/** 跑 budget 毫秒，或者跑完为止 */
	step(budget = 50): RouteProgress {
		const t0 = Date.now();
		this.started ||= t0;
		try {
			while (!this.done && Date.now() - t0 < budget)
				this.solver.step();
		}
		catch (error) {
			this.solver.failed = true;
			this.solver.error = error instanceof Error ? error.message : String(error);
		}
		this.spent += Date.now() - t0;
		return this.progress();
	}

	progress(): RouteProgress {
		return {
			phase: this.solver.solved ? 'done' : safe(() => this.solver.getCurrentPhase()) ?? '',
			progress: this.solver.solved ? 1 : this.solver.progress ?? 0,
			elapsed: this.spent,
			iterations: this.solver.iterations ?? 0,
		};
	}

	stop(): void {
		this.stopped = true;
	}

	sketch(limit = Infinity): Array<Array<[number, number]>> {
		const lines = safe(() => this.solver.visualize?.().lines) ?? [];
		return lines.slice(0, limit).map(l => l.points.map(p => [p.x, p.y] as [number, number]));
	}

	/** 跑完才有结果 */
	output(): RouteOutput | undefined {
		if (!this.solver.solved)
			return undefined;
		return convert((this.solver.getOutputSimpleRouteJson().traces ?? []) as RawTrace[], this.task);
	}
}

function safe<T>(fn: () => T): T | undefined {
	try {
		return fn();
	}
	catch {
		return undefined;
	}
}
