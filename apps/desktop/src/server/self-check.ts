import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatasheetReader } from '@jlc-magpie/cli/src/datasheet';

const WORDS = 'MAGPIE SELF CHECK VDD 3.3V';

/** 一页字的小 PDF */
function onePage(): string {
	const text = `BT /F1 18 Tf 60 700 Td (${WORDS}) Tj ET`;
	const objects = [
		'<< /Type /Catalog /Pages 2 0 R >>',
		'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
		'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
		`<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
		'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
	];
	let out = '%PDF-1.4\n';
	const at = objects.map((body, i) => {
		const offset = out.length;
		out += `${i + 1} 0 obj\n${body}\nendobj\n`;
		return offset;
	});
	const xref = out.length;
	return `${out}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

export async function selfCheck(): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), 'magpie-check-'));
	try {
		const read = createDatasheetReader({ dir, fetch: async () => new Response(onePage(), { headers: { 'content-type': 'application/pdf' } }) });
		const manual = await read('https://example.com/check.pdf', false, { fullText: true });
		if (!manual.fullText?.some(p => p.text.includes(WORDS)))
			throw new Error('手册读出来的字不对');
	}
	finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
