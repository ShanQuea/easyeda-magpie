// 案例三：往社区交一块积木，好的收，坏的退。npx tsx examples/brick.ts
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { builtinLibrary } from '@jlc-magpie/bricks';
import { readShelf } from '@jlc-magpie/bricks/shelf';
import { expect } from './expect';

const { evidence: _, ...lamp } = builtinLibrary().get('light.led')!;
const mine = { ...lamp, id: 'example.my-lamp', status: 'draft' as const, name: { zh: '我的指示灯', en: 'My indicator' } };

/** 按社区的规矩查一块 */
async function submit(brick: object) {
	const folder = await mkdtemp(join(tmpdir(), 'magpie-example-'));
	await mkdir(join(folder, 'bricks', mine.id), { recursive: true });
	await writeFile(join(folder, 'bricks', mine.id, `${mine.version}.json`), JSON.stringify(brick));
	const { index, problems } = await readShelf(folder);
	await rm(folder, { recursive: true, force: true });
	problems.forEach(p => console.log(`  退回：${p}`));
	return { listed: index.bricks.length, problems };
}

console.log('交一块好的');
const good = await submit(mine);
expect('收下，编进目录', good.listed === 1 && good.problems.length === 0, good);

console.log('说明里夹一个网址');
const link = await submit({ ...mine, summary: { zh: '看 www.example.com', en: 'x' } });
expect('退回，说明原因', link.listed === 0 && link.problems.length > 0, link);

console.log('少放一个零件');
const wires = JSON.parse(JSON.stringify(mine));
wires.parts = wires.parts.slice(1);
const loose = await submit(wires);
expect('退回，说明原因', loose.listed === 0 && loose.problems.length > 0, loose);
