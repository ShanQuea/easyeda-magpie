import type { DesignHost } from '@jlc-magpie/agent';

declare const __MICROPYTHON_MJS_GZIP__: string;
declare const __MICROPYTHON_WASM_GZIP__: string;
declare const __RP2040_MJS_GZIP__: string;
declare const __AVR_MJS_GZIP__: string;

async function gunzip(base64: string): Promise<Uint8Array> {
	const compressed = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
	const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

function toBase64(bytes: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < bytes.length; i += 0x8000)
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}

let runtime: Promise<{ mjs: string; wasm: string; rp2040?: string; avr?: string }> | undefined;

export const simRuntime: NonNullable<DesignHost['simRuntime']> = async () => {
	if (typeof __MICROPYTHON_MJS_GZIP__ !== 'string' || typeof __MICROPYTHON_WASM_GZIP__ !== 'string' || typeof DecompressionStream === 'undefined')
		throw new Error('MicroPython is not bundled here');
	runtime ??= (async () => ({
		mjs: new TextDecoder().decode(await gunzip(__MICROPYTHON_MJS_GZIP__)),
		wasm: toBase64(await gunzip(__MICROPYTHON_WASM_GZIP__)),
		...typeof __RP2040_MJS_GZIP__ === 'string' && { rp2040: new TextDecoder().decode(await gunzip(__RP2040_MJS_GZIP__)) },
		...typeof __AVR_MJS_GZIP__ === 'string' && { avr: new TextDecoder().decode(await gunzip(__AVR_MJS_GZIP__)) },
	}))();
	return runtime.catch((error) => {
		runtime = undefined;
		throw error;
	});
};

export const showSimulation: NonNullable<DesignHost['showSimulation']> = async (html, title) => {
	if (typeof document === 'undefined')
		return { shown: false };
	document.getElementById('magpie-sim')?.remove();
	const layer = document.createElement('div');
	layer.id = 'magpie-sim';
	layer.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:#0d1117;display:flex;flex-direction:column';
	const bar = document.createElement('div');
	bar.style.cssText = 'display:flex;justify-content:flex-end;align-items:center;gap:8px;padding:4px 8px;background:#0d1117;border-bottom:1px solid #2a313c;color:#8b949e;font:12px system-ui,sans-serif';
	const name = document.createElement('span');
	name.textContent = title;
	name.style.cssText = 'margin-right:auto';
	const save = document.createElement('button');
	save.textContent = '下载网页';
	const close = document.createElement('button');
	close.textContent = '✕ 关闭';
	for (const b of [save, close])
		b.style.cssText = 'background:#21262d;color:#e6edf3;border:1px solid #2a313c;border-radius:6px;padding:2px 10px;cursor:pointer;font:inherit';
	bar.append(name, save, close);
	const frame = document.createElement('iframe');
	frame.style.cssText = 'flex:1;border:0;width:100%';
	frame.srcdoc = html;
	layer.append(bar, frame);
	document.body.append(layer);
	const onKey = (event: KeyboardEvent) => {
		if (event.key === 'Escape')
			dismiss();
	};
	function dismiss() {
		layer.remove();
		document.removeEventListener('keydown', onKey);
	}
	close.addEventListener('click', dismiss);
	document.addEventListener('keydown', onKey);
	save.addEventListener('click', () => {
		const link = document.createElement('a');
		link.href = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
		link.download = `${title}.html`;
		link.click();
		setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
	});
	return { shown: true };
};
