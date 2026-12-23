export async function openWhenReady<T>(open: () => Promise<T>, log?: (line: string) => void, waits = [5_000, 10_000, 15_000, 30_000]): Promise<T> {
	for (let i = 0; ; i++) {
		try {
			return await open();
		}
		catch (error) {
			const wait = waits[i];
			if (wait === undefined || !/did not finish opening|No single board named/i.test(error instanceof Error ? error.message : String(error)))
				throw error;
			log?.(`  工程还没加载完，${wait / 1000}s 后再试`);
			await new Promise(resolve => setTimeout(resolve, wait));
		}
	}
}
