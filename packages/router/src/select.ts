import type { RouteTask } from './task';
import { GridRun } from './grid';
import { RouteRun } from './run';

export type RouterRun = GridRun | RouteRun;

export function createRouteRun(task: RouteTask): RouterRun {
	return task.srj.differentialPairs?.length ? new RouteRun(task) : new GridRun(task);
}
