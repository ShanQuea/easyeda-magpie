const CHIP = /(?:^|\D)(01005|0201|0402|0603|0805|1206|1210|1812|2010|2512)(?!\d)/;

export function chipPackage(footprint: string | undefined): string | undefined {
	return footprint ? CHIP.exec(footprint)?.[1] : undefined;
}

export function samePackage(a: string | undefined, b: string | undefined): boolean {
	if (!a || !b)
		return false;
	const pa = chipPackage(a);
	const pb = chipPackage(b);
	return pa && pb ? pa === pb : a.trim().toUpperCase() === b.trim().toUpperCase();
}
