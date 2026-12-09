import { log } from './log';

type Target = Parameters<typeof eda.sch_PrimitiveComponent.modify>[0];
type Props = Parameters<typeof eda.sch_PrimitiveComponent.modify>[1];

const WAITS = [200, 400, 800, 1500];

export async function modifyComponent(id: Target, props: Props, what = '修改器件'): Promise<NonNullable<Awaited<ReturnType<typeof eda.sch_PrimitiveComponent.modify>>>> {
	let last = '';
	for (let attempt = 0; ; attempt++) {
		try {
			const result = await eda.sch_PrimitiveComponent.modify(id, props);
			if (result)
				return result;
			last = 'modify returned nothing';
		}
		catch (error) {
			last = error instanceof Error ? error.message : String(error);
		}
		const wait = WAITS[attempt];
		if (wait === undefined)
			break;
		log(`${what}: ${last}; retry in ${wait}ms`);
		await new Promise(resolve => setTimeout(resolve, wait));
	}
	throw new Error(`嘉立创没能${what}（重试 ${WAITS.length} 次仍失败，编辑器可能正忙或这个器件已不在当前页：${last}）`);
}
