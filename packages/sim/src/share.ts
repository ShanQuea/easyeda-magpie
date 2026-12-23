import type { Buffer } from 'node:buffer';
import type { Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { gzipSync } from 'node:zlib';
import qrcode from 'qrcode-generator';

export interface SharedPage {
	url: string;
	minutes: number;
	close: () => void;
}

export function lanAddress(interfaces = networkInterfaces()): string | undefined {
	const found: Array<{ address: string; rank: number }> = [];
	for (const [name, list] of Object.entries(interfaces)) {
		for (const item of list ?? []) {
			if (item.family !== 'IPv4' || item.internal || item.address.startsWith('169.254.'))
				continue;
			const virtual = /vEthernet|VirtualBox|VMware|WSL|docker|Hyper-V|TAP|TUN|tailscale|zerotier|Clash|Meta|wg\d/i.test(name);
			const home = item.address.startsWith('192.168.') ? 0 : item.address.startsWith('10.') ? 1 : /^172\.(?:1[6-9]|2\d|3[01])\./.test(item.address) ? 2 : 5;
			found.push({ address: item.address, rank: home + (virtual ? 10 : 0) + (/wi-?fi|wlan|无线/i.test(name) ? -0.5 : 0) });
		}
	}
	return found.sort((a, b) => a.rank - b.rank)[0]?.address;
}

let current: { server: Server; close: () => void } | undefined;

export async function sharePage(html: string, options: { minutes?: number; address?: string } = {}): Promise<SharedPage> {
	const minutes = options.minutes ?? 120;
	const address = options.address ?? lanAddress();
	if (!address)
		throw new Error('没有找到局域网地址：电脑先连上 WiFi 或路由器 / No local network address: connect this computer to a network first');
	current?.close();
	const path = `/${randomBytes(9).toString('base64url')}`;
	const plain = html;
	const packed: Buffer = gzipSync(plain);
	const server = createServer((request, response) => {
		if ((request.method !== 'GET' && request.method !== 'HEAD') || request.url?.split('?')[0] !== path) {
			response.writeHead(404).end();
			return;
		}
		const gzip = /\bgzip\b/.test(String(request.headers['accept-encoding'] ?? ''));
		response.writeHead(200, {
			'content-type': 'text/html; charset=utf-8',
			'cache-control': 'no-store',
			'referrer-policy': 'no-referrer',
			'x-content-type-options': 'nosniff',
			...gzip && { 'content-encoding': 'gzip' },
		});
		response.end(request.method === 'HEAD' ? undefined : gzip ? packed : plain);
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, address, resolve);
	});
	// 不拦着程序退出
	server.unref();
	const timer = setTimeout(() => close(), minutes * 60_000);
	timer.unref();
	function close() {
		clearTimeout(timer);
		server.close();
		server.closeAllConnections();
		if (current?.server === server)
			current = undefined;
	}
	current = { server, close };
	const port = (server.address() as { port: number }).port;
	return { url: `http://${address}:${port}${path}`, minutes, close };
}

/** 二维码，SVG */
export function qrSvg(text: string): string {
	const qr = qrcode(0, 'M');
	qr.addData(text);
	qr.make();
	const n = qr.getModuleCount();
	let d = '';
	for (let y = 0; y < n; y++) {
		for (let x = 0; x < n; x++) {
			if (qr.isDark(y, x))
				d += `M${x + 4} ${y + 4}h1v1h-1z`;
		}
	}
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n + 8} ${n + 8}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

/** 电脑上弹出来给手机扫的那一页 */
export function qrPage(url: string, title: string, minutes: number): string {
	const safe = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
	return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${safe(title)} · 手机扫码试玩</title><style>
:root { color-scheme: dark; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0d1117; color: #e6edf3; font: 16px/1.6 system-ui, "Microsoft YaHei", sans-serif; text-align: center; }
main { padding: 24px; } h1 { font-size: 24px; margin: 0 0 16px; } svg { width: min(60vh, 80vw); border-radius: 16px; display: block; margin: 0 auto 16px; }
p { margin: 4px 0; color: #8b949e; } code { color: #a5c8ff; word-break: break-all; }
</style></head><body><main><h1>${safe(title)}</h1>${qrSvg(url)}<p>手机连上和电脑同一个 WiFi，扫码就能玩</p><p><code>${safe(url)}</code></p><p>${minutes} 分钟内有效；打不开时，在 Windows 防火墙弹窗里允许「专用网络」</p></main></body></html>`;
}
