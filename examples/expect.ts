import process from 'node:process';

/** 对得上打勾，对不上打叉；有一处对不上，退出码就是 1 */
export function expect(what: string, ok: boolean, got?: unknown): void {
	console.log(`${ok ? '✓' : '✗'} ${what}${ok || got === undefined ? '' : `，实际是 ${JSON.stringify(got)}`}`);
	if (!ok)
		process.exitCode = 1;
}
