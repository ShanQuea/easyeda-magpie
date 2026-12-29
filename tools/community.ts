// npx tsx tools/community.ts check   检查积木
// npx tsx tools/community.ts index   重写目录
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { readShelf } from '@jlc-magpie/bricks/shelf';

const folder = resolve(process.cwd(), 'community');
const when = (file: string) => execFileSync('git', ['log', '-1', '--format=%cI', '--', join('community/bricks', file)], { encoding: 'utf8' }).trim();
const { index, problems, review } = await readShelf(folder, when);
review.forEach(r => console.log(`要人看一眼：${r}`));
problems.forEach(p => console.error(`不行：${p}`));
if (problems.length)
	process.exit(1);
if (process.argv[2] === 'index')
	writeFileSync(join(folder, 'index.json'), `${JSON.stringify(index, null, '\t')}\n`);
console.log(`${index.bricks.length} 块积木，没有问题`);
