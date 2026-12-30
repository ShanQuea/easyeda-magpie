import type { RouteOptions } from '@jlc-magpie/agent';
import type { RouteOutput, RouteTask } from '@jlc-magpie/router';
import process from 'node:process';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { createRouteRun } from '@jlc-magpie/router';

interface Job { jlcMagpieRoute: RouteTask; timeout?: number }
type Message = { type: 'progress'; phase: string; progress: number; elapsed: number } | { type: 'done'; out?: RouteOutput; error?: string };

export const isRouteWorker = !isMainThread && !!(workerData as Job | undefined)?.jlcMagpieRoute;

let current: Worker | undefined;

export function route(task: RouteTask, options: RouteOptions, log: (line: string) => void): Promise<{ out?: RouteOutput; error?: string }> {
	if (options.signal?.aborted)
		return Promise.resolve({ error: 'stopped' });
	if (!options.beside)
		void current?.terminate();
	const timeout = options.timeout ?? (Number(process.env.MAGPIE_ROUTE_TIMEOUT) * 1000 || undefined);
	const url = new URL(import.meta.url);
	const job = { workerData: { jlcMagpieRoute: task, timeout } satisfies Job };
	const worker = url.pathname.endsWith('.ts')
		? new Worker(`import(${JSON.stringify(import.meta.resolve('tsx/esm/api'))}).then(tsx => tsx.register()).then(() => import(${JSON.stringify(url.href)}))`, { ...job, eval: true })
		: new Worker(url, job);
	if (!options.beside)
		current = worker;
	log(`routing ${task.nets.length} nets`);
	return new Promise((resolve) => {
		let phase = '';
		const stop = () => finish({ error: 'stopped' });
		function finish(result: { out?: RouteOutput; error?: string }) {
			if (current === worker)
				current = undefined;
			void worker.terminate();
			options.signal?.removeEventListener('abort', stop);
			resolve(result);
		};
		options.signal?.addEventListener('abort', stop, { once: true });
		worker.on('message', (m: Message) => {
			if (m.type === 'done') {
				log(m.out ? 'routing finished' : `routing failed: ${m.error}`);
				return finish(m);
			}
			if (m.phase !== phase) {
				phase = m.phase;
				log(`  ${(m.elapsed / 1000).toFixed(0)}s ${Math.round(m.progress * 100)}% ${m.phase}`);
			}
		});
		worker.on('error', error => finish({ error: error.message }));
		worker.on('exit', () => finish({ error: 'router thread stopped' }));
	});
}

if (isRouteWorker) {
	const { jlcMagpieRoute: task, timeout } = workerData as Job;
	const run = createRouteRun(task);
	while (!run.done) {
		const p = run.step(500);
		parentPort!.postMessage({ type: 'progress', phase: p.phase, progress: p.progress, elapsed: p.elapsed } satisfies Message);
		if (timeout && p.elapsed > timeout)
			run.stop();
	}
	const out = run.output();
	parentPort!.postMessage({ type: 'done', out, error: out ? undefined : run.error ?? 'timed out' } satisfies Message);
}
