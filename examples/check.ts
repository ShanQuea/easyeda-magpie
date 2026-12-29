// 案例一：给一块有毛病的板子体检。npx tsx examples/check.ts
import { readFileSync } from 'node:fs';
import { review } from '@jlc-magpie/core';
import { parseJlcNetlist } from '@jlc-magpie/source';
import { expect } from './expect';

const text = readFileSync(new URL('../fixtures/demo-board.netlist.json', import.meta.url), 'utf8');
const check = (netlist: string) => review(parseJlcNetlist(netlist, '示例板')).findings;

console.log('原样查一遍');
const before = check(text);
before.filter(f => f.severity !== 'info').forEach(f => console.log(`  ${f.severity === 'error' ? '必须改' : '最好看看'}：${f.text.zh}`));
expect('查出 1 处必须改、6 处最好看看', before.filter(f => f.severity === 'error').length === 1 && before.filter(f => f.severity === 'warning').length === 6, before.map(f => f.severity));
expect('必须改的是 U2 的输出电压', before.some(f => f.severity === 'error' && f.refs.includes('U2') && f.nets.includes('+3V3')));

console.log('把 R3 从 453kΩ 换成 680kΩ，再查');
const after = check(text.replaceAll('453kΩ', '680kΩ'));
expect('没有必须改的了', !after.some(f => f.severity === 'error'), after.filter(f => f.severity === 'error').map(f => f.text.zh));
expect('别的问题还在，没被一起抹掉', after.filter(f => f.severity === 'warning').length === 6);

console.log('给它一个坏文件');
let said = '';
try {
	check('{}');
}
catch (error) {
	said = (error as Error).message;
}
expect('说清楚哪里不对，不硬查', said.includes('不是嘉立创EDA专业版网表'), said);
