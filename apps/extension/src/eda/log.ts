let sink: ((line: string) => void) | undefined;

const KEY = 'jlc-magpie.log';
/** 留多少行：够看清最近几轮工具调用 */
const KEEP = 400;
/** 日志多久落一次盘 */
const FLUSH = 3000;
let lines: string[] | undefined;

export function setLogSink(fn: ((line: string) => void) | undefined): void {
	sink = fn;
}

let flush: ReturnType<typeof setTimeout> | undefined;

export function log(line: string): void {
	sink?.(line);
	try {
		lines ??= JSON.parse(localStorage.getItem(KEY) ?? '[]') as string[];
	}
	catch {
		return;
	}
	lines.push(`${new Date().toISOString().slice(11, 23)} ${line}`);
	lines.splice(0, Math.max(0, lines.length - KEEP));
	flush ??= setTimeout(() => {
		flush = undefined;
		try {
			localStorage.setItem(KEY, JSON.stringify(lines));
		}
		catch {}
	}, FLUSH);
}

export async function timed<T>(name: string, work: Promise<T>, ms?: number): Promise<T> {
	const t = Date.now();
	log(`→ ${name}`);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const result = await (ms
			? Promise.race([work, new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error(`${name} 超过 ${Math.round(ms / 1000)} 秒没返回，嘉立创可能卡在加载上`)), ms);
				})])
			: work);
		log(`← ${name} ${Date.now() - t}ms`);
		return result;
	}
	catch (error) {
		log(`✕ ${name} ${Date.now() - t}ms ${error instanceof Error ? error.message : String(error)}`);
		throw error;
	}
	finally {
		clearTimeout(timer);
	}
}
