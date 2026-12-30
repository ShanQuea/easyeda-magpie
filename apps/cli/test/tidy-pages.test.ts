import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tidyPages } from '../src/eda/tidy-pages';

const page = (id: string) => `{"type":"DOCHEAD"}||{"docType":"SYMBOL","uuid":"s1"}|\n{"type":"DOCHEAD"}||{"docType":"SCH_PAGE","client":"c","uuid":"${id}"}|\n`;

describe('工程里多出来的旧图页', () => {
	let root: string;
	let sheets: string;
	const project = () => join(root, 'work', '旋钮.eprj3');
	const left = () => readdirSync(sheets).sort();
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'magpie-pages-'));
		sheets = join(root, 'work', 'sch', 'Schematic1');
		mkdirSync(sheets, { recursive: true });
		writeFileSync(project(), JSON.stringify({ profile: { sheets: { a: { title: 'P1' }, b: { title: 'P2' } } } }));
		writeFileSync(join(sheets, 'P1.esch2'), page('a'));
		writeFileSync(join(sheets, 'P2.esch2'), page('b'));
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	it('同一页有两份：留登记的那份，另一份挪走、不删', () => {
		writeFileSync(join(sheets, '5. 驱动.esch2'), page('b'));
		expect(tidyPages(project(), join(root, 'away'))).toEqual(['5. 驱动.esch2']);
		expect(left()).toEqual(['P1.esch2', 'P2.esch2']);
		expect(readdirSync(join(root, 'away', readdirSync(join(root, 'away'))[0]!))).toEqual(['5. 驱动.esch2']);
	});

	it('名字都对不上，留最新的', () => {
		writeFileSync(join(sheets, 'old.esch2'), page('c'));
		writeFileSync(join(sheets, 'new.esch2'), page('c'));
		utimesSync(join(sheets, 'old.esch2'), 1, 1);
		expect(tidyPages(project(), join(root, 'away'))).toEqual(['old.esch2']);
	});

	it('没有重复的、没登记的单独一页、读不懂的工程，都不动', () => {
		writeFileSync(join(sheets, 'extra.esch2'), page('z'));
		expect(tidyPages(project(), join(root, 'away'))).toEqual([]);
		writeFileSync(join(sheets, '5. 驱动.esch2'), page('b'));
		writeFileSync(project(), '不是 JSON');
		expect(tidyPages(project(), join(root, 'away'))).toEqual([]);
		expect(tidyPages(join(root, 'nope.eprj3'))).toEqual([]);
		expect(left()).toHaveLength(4);
	});
});
