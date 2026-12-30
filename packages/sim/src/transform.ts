export interface PreparedFirmware {
	code: string;
	lineMap: number[];
}

export function prepareFirmware(source: string): PreparedFirmware {
	const lines = source.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
	let origin = lines.map((_, i) => i + 1);
	const indentOf = (line: string) => line.length - line.trimStart().length;
	const isCode = (line: string) => line.trim() !== '' && !line.trim().startsWith('#');
	const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const bare = (line: string) => line.replace(/#.*$/, '').trimEnd();
	const assignTargets = (line: string): string | undefined => {
		for (let i = 0; i < line.length; i++) {
			const c = line[i]!;
			if (c === '=') {
				const prev = line[i - 1];
				if (line[i + 1] === '=' || prev === '!' || prev === '=' || ((prev === '<' || prev === '>') && line[i - 2] !== prev))
					return undefined;
				const lhs = line.slice(0, i).replace(/(?:\*\*|\/\/|<<|>>|[-+%&|^@*/])$/, '');
				return /^[\w\s,()[\]*]+$/.test(lhs) ? lhs : undefined;
			}
			if (!/[\w\s,()[\]*+\-%&|^@/<>]/.test(c))
				return undefined;
		}
		return undefined;
	};

	const timeAliases = new Set<string>();
	const bareSleeps = new Set<string>();
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const imp = /^(\s*)import\s+(\S.*)$/.exec(bare(line));
		if (imp) {
			const parts = imp[2]!.split(',').map((part) => {
				const [name, alias] = part.trim().split(/\s+as\s+/);
				if (name === 'time' || name === 'utime') {
					timeAliases.add(alias ?? name);
					return `sim_time as ${alias ?? name}`;
				}
				return part.trim();
			});
			lines[i] = `${imp[1]}import ${parts.join(', ')}`;
			continue;
		}
		const from = /^(\s*)from\s+u?time\s+import\s+(\S.*)$/.exec(bare(line));
		if (from) {
			for (const part of from[2]!.replace(/[()]/g, '').split(',')) {
				const [name, alias] = part.trim().split(/\s+as\s+/);
				if (/^sleep(?:_ms|_us)?$/.test(name!))
					bareSleeps.add(alias ?? name!);
			}
			lines[i] = `${from[1]}from sim_time import ${from[2]}`;
		}
	}

	const sleepCall = new RegExp(`(?<![\\w.])((?:${[...timeAliases].map(escape).join('|') || '__none__'})\\.sleep(?:_ms|_us)?${bareSleeps.size ? `|${[...bareSleeps].map(escape).join('|')}` : ''})\\s*\\(`, 'g');
	for (let i = 0; i < lines.length; i++) {
		if (!isCode(lines[i]!))
			continue;
		lines[i] = lines[i]!
			.replace(/(?<![\w.])(?:machine\.)?lightsleep\s*\(/g, '__simt.sleep_ms(')
			.replace(sleepCall, (match, _name, offset: number, whole: string) => (/\bawait\s+$/.test(whole.slice(0, offset)) ? match : `await ${match}`))
			.replace(/(?<!await\s)__simt\.sleep_ms\(/g, 'await __simt.sleep_ms(');
	}

	const withYields: string[] = [];
	const withYieldsOrigin: number[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		withYields.push(line);
		withYieldsOrigin.push(origin[i]!);
		if (/^\s*while\b.*:$/.test(bare(line))) {
			const next = lines.slice(i + 1).find(isCode);
			if (next && indentOf(next) > indentOf(line)) {
				withYields.push(`${' '.repeat(indentOf(next))}await __simt._yield()`);
				withYieldsOrigin.push(origin[i]!);
			}
		}
	}
	lines.splice(0, lines.length, ...withYields);
	origin = withYieldsOrigin;

	const asyncNames = new Set<string>();
	const classes: Array<{ name: string; base: string; from: number; to: number; indent: number }> = [];
	for (let i = 0; i < lines.length; i++) {
		const cls = /^(\s*)class\s+(\w+)((?:[^\w:][^:]*)?):/.exec(lines[i]!);
		if (!cls)
			continue;
		let to = i + 1;
		while (to < lines.length && (!isCode(lines[to]!) || indentOf(lines[to]!) > cls[1]!.length))
			to++;
		classes.push({ name: cls[2]!, base: /[\w.]+/.exec(cls[3]!)?.[0] ?? '', from: i, to, indent: cls[1]!.length });
	}
	const slowClasses = new Set<string>();
	const closing = (line: string, open: number) => {
		let depth = 0;
		let quote = '';
		for (let i = open; i < line.length; i++) {
			const c = line[i]!;
			if (quote) {
				if (c === '\\')
					i++;
				else if (c === quote)
					quote = '';
			}
			else if (c === '"' || c === '\'') {
				quote = c;
			}
			else if (c === '(') {
				depth++;
			}
			else if (c === ')' && !--depth) {
				return i;
			}
		}
		return -1;
	};
	const headOf = (line: string, at: number) => {
		let i = at;
		while (i > 1 && line[i - 1] === '.') {
			i--;
			while (i > 0 && /[\w)\]]/.test(line[i - 1]!)) {
				const close = line[i - 1]!;
				i--;
				if (close === ')' || close === ']') {
					const open = close === ')' ? '(' : '[';
					for (let depth = 1; i > 0 && depth;) {
						i--;
						depth += line[i] === close ? 1 : line[i] === open ? -1 : 0;
					}
				}
			}
		}
		return i;
	};
	for (let round = 0; round < 12; round++) {
		let changed = false;
		for (let i = 0; i < lines.length; i++) {
			const def = /^(\s*)(async\s+)?def\s+(\w+)\s*\(/.exec(lines[i]!);
			if (!def)
				continue;
			const indent = def[1]!.length;
			let end = i + 1;
			while (end < lines.length && (!isCode(lines[end]!) || indentOf(lines[end]!) > indent))
				end++;
			const body = lines.slice(i + 1, end);
			let nested = Infinity;
			const awaits = body.some((line) => {
				if (!isCode(line))
					return false;
				const depth = indentOf(line);
				if (depth <= nested)
					nested = Infinity;
				if (nested !== Infinity)
					return false;
				if (/^\s*(?:async\s+)?def\s/.test(line)) {
					nested = depth;
					return false;
				}
				return /\bawait\b/.test(line);
			});
			if (awaits && (def[3] === '__init__' || def[3] === '__sim_init__')) {
				const owner = classes.filter(c => i > c.from && i < c.to && indentOf(lines[i]!) > c.indent).sort((a, b) => b.indent - a.indent)[0];
				if (def[3] === '__init__') {
					lines[i] = lines[i]!.replace(/def\s+__init__/, 'async def __sim_init__');
					changed = true;
				}
				if (owner && !slowClasses.has(owner.name)) {
					slowClasses.add(owner.name);
					changed = true;
				}
				continue;
			}
			if (awaits && !def[2]) {
				lines[i] = lines[i]!.replace(/def\s/, 'async def ');
				changed = true;
			}
			if (awaits && !asyncNames.has(def[3]!)) {
				asyncNames.add(def[3]!);
				changed = true;
			}
		}
		for (const c of classes) {
			if (!slowClasses.has(c.base))
				continue;
			let own = false;
			for (let i = c.from + 1; i < c.to; i++) {
				own ||= /^\s*(?:async\s+)?def\s+__(?:sim_)?init__\s*\(/.test(lines[i]!);
				const next = lines[i]!.replace(new RegExp(`(?<!await\\s)(super\\([^)]*\\)|(?<![\\w.])${escape(c.base)})\\.__init__\\s*\\(`), 'await $1.__sim_init__(');
				if (next !== lines[i]) {
					lines[i] = next;
					changed = true;
				}
			}
			if (!own && !slowClasses.has(c.name)) {
				slowClasses.add(c.name);
				changed = true;
			}
		}
		for (const name of slowClasses) {
			const make = new RegExp(`(?<![\\w.])(?<!class\\s+)${escape(name)}\\s*\\(`, 'g');
			for (let i = 0; i < lines.length; i++) {
				if (!isCode(lines[i]!))
					continue;
				const next = lines[i]!.replace(make, `await __simt._new(${name}, `);
				if (next !== lines[i]) {
					lines[i] = next;
					changed = true;
				}
			}
		}
		for (const name of asyncNames) {
			const call = new RegExp(`(?<![\\w])${escape(name)}\\s*\\(`, 'g');
			for (let i = 0; i < lines.length; i++) {
				if (!isCode(lines[i]!))
					continue;
				let line = lines[i]!;
				call.lastIndex = 0;
				for (let m = call.exec(line); m; m = call.exec(line)) {
					const from = headOf(line, m.index);
					const before = line.slice(0, from);
					if (/(?:\bawait\s+|\bdef\s+|_wait\()$/.test(before))
						continue;
					const end = closing(line, m.index + m[0].length - 1);
					const dotted = from < m.index && end >= 0;
					const lead = dotted ? '(await __simt._wait(' : 'await ';
					line = before + lead + (dotted ? `${line.slice(from, end + 1)}))${line.slice(end + 1)}` : line.slice(from));
					call.lastIndex = m.index + lead.length + m[0].length;
				}
				if (line !== lines[i]) {
					lines[i] = line;
					changed = true;
				}
			}
		}
		if (!changed)
			break;
	}

	const globals = new Set<string>();
	const addNames = (text: string) => text.split(',').forEach((name) => {
		const clean = name.trim().replace(/^[(*\s]+|[)\s]+$/g, '');
		if (/^[A-Z_]\w*$/i.test(clean))
			globals.add(clean);
	});
	for (const raw of lines) {
		if (!isCode(raw) || indentOf(raw) > 0)
			continue;
		const line = bare(raw);
		const named = /^(?:async\s+)?def\s+(\w+)/.exec(line) ?? /^class\s+(\w+)/.exec(line);
		const imported = /^import\s+(\S.*)$/.exec(line);
		const fromImported = /^from\s+\S+\s+import\s+(\S.*)$/.exec(line);
		if (named) {
			globals.add(named[1]!);
		}
		else if (imported) {
			imported[1]!.split(',').forEach(part => addNames(part.trim().split(/\s+as\s+/).pop()!.split('.')[0]!));
		}
		else if (fromImported) {
			fromImported[1]!.replace(/[()]/g, '').split(',').forEach(part => addNames(part.trim().split(/\s+as\s+/).pop()!));
		}
		else if (/^for\s/.test(line)) {
			const end = line.search(/\sin\s/);
			if (end > 0)
				addNames(line.slice(4, end));
		}
		else if (/^with\s/.test(line)) {
			const alias = line.split(/\sas\s/).slice(1).pop();
			if (alias)
				addNames(alias.replace(/:$/, ''));
		}
		else {
			assignTargets(line)?.split('=').forEach(addNames);
		}
	}

	const head = ['import sim_time as __simt', 'async def __sim_main__():'];
	if (globals.size)
		head.push(`    global ${[...globals].join(', ')}`);
	const body = lines.map(line => (line.trim() ? `    ${line}` : ''));
	const code = [...head, ...body, '    pass', 'await __sim_main__()', ''].join('\n');
	const lineMap = [...head.map(() => 0), ...origin, 0, 0, 0];
	return { code, lineMap };
}

export function mapTraceback(text: string, lineMap: number[]): string {
	return text.replace(/line (\d+)/g, (match, n: string) => {
		const original = lineMap[Number(n) - 1];
		return original ? `line ${original}` : match;
	});
}
