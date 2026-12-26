import type { AddressInfo } from 'node:net';
import type { WebSocket } from 'ws';
import { randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';

const MAX_MESSAGE = 32 << 20;

export class LinkLost extends Error {
	override name = 'LinkLost';
}

export class LinkTimeout extends Error {
	override name = 'LinkTimeout';
}

interface Pending {
	resolve: (reply: unknown) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

export class EditorLink {
	private socket?: WebSocket;
	private readonly pending = new Map<number, Pending>();
	private sequence = 0;

	private constructor(private readonly server: WebSocketServer, readonly url: string) {
		server.on('connection', (socket) => {
			if (this.socket) {
				socket.close();
				return;
			}
			this.socket = socket;
			socket.on('message', data => this.receive(String(data)));
			socket.on('error', () => {});
			socket.on('close', () => this.lost());
		});
		server.on('error', () => this.lost());
	}

	static async listen(): Promise<EditorLink> {
		const path = `/${randomBytes(24).toString('hex')}`;
		const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path, maxPayload: MAX_MESSAGE });
		await new Promise<void>((resolve, reject) => {
			server.once('listening', resolve);
			server.once('error', reject);
		});
		return new EditorLink(server, `ws://127.0.0.1:${(server.address() as AddressInfo).port}${path}`);
	}

	get ready(): boolean {
		return !!this.socket && this.socket.readyState === this.socket.OPEN;
	}

	/** 编辑器说连上了，这边可能慢一拍才看到 */
	async connected(wait = 3000): Promise<boolean> {
		for (const end = Date.now() + wait; !this.ready && Date.now() < end;)
			await new Promise(resolve => setTimeout(resolve, 20));
		return this.ready;
	}

	call<T>(method: string, params: unknown[], timeout: number): Promise<T> {
		const n = ++this.sequence;
		return new Promise<T>((resolve, reject) => {
			if (!this.ready) {
				reject(new LinkLost('not connected'));
				return;
			}
			const timer = setTimeout(() => {
				this.pending.delete(n);
				reject(new LinkTimeout(method));
			}, timeout);
			this.pending.set(n, { resolve: resolve as (reply: unknown) => void, reject, timer });
			this.socket!.send(JSON.stringify({ n, method, params }));
		});
	}

	close(): void {
		this.lost();
		this.server.close();
	}

	private receive(text: string): void {
		let message: { n?: number; reply?: unknown };
		try {
			message = JSON.parse(text) as typeof message;
		}
		catch {
			return;
		}
		const waiting = this.pending.get(message.n!);
		if (!waiting)
			return;
		clearTimeout(waiting.timer);
		this.pending.delete(message.n!);
		waiting.resolve(message.reply);
	}

	private lost(): void {
		const socket = this.socket;
		this.socket = undefined;
		socket?.terminate();
		for (const waiting of this.pending.values()) {
			clearTimeout(waiting.timer);
			waiting.reject(new LinkLost('the connection to EasyEDA closed'));
		}
		this.pending.clear();
	}
}
