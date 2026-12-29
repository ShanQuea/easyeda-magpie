import type { KeyObject } from 'node:crypto';
import type { Brick, BrickCategory, BrickStatus, Text } from './types';
import type { BuildReport, VetGate } from './vet';
import { Buffer } from 'node:buffer';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { saveUserBrick } from './node';
import { validateBrick } from './validate';
import { brickHash } from './vet';

export interface CommunityEntry {
	id: string;
	version: string;
	hash: string;
	name: Text;
	summary: Text;
	category: BrickCategory;
	tags?: string[];
	level: BrickStatus;
	builds: number;
	failures: number;
	withdrawn?: boolean;
	/** 作者的公钥指纹 */
	by: string;
	at: string;
}

export interface CommunityIndex {
	updated: string;
	bricks: CommunityEntry[];
}

export interface Waiting {
	bricks: Array<{ brick: Brick; hash: string; by: string; at: string; review: string[] }>;
	vet: Array<{ id: string; version: string; next: string[] }>;
	builds: Array<BuildReport & { id: string }>;
}

export interface Identity {
	/** 公钥指纹，社区里认人用 */
	id: string;
	publicKey: string;
	privateKey: KeyObject;
}

export const fingerprint = (publicKey: string) => createHash('sha256').update(publicKey).digest('hex').slice(0, 16);

export async function identity(file = join(homedir(), '.magpie', 'community.json')): Promise<Identity> {
	const open = (pem: string): Identity => {
		const privateKey = createPrivateKey(pem);
		const publicKey = (createPublicKey(privateKey).export({ format: 'jwk' }) as { x: string }).x;
		return { id: fingerprint(publicKey), publicKey, privateKey };
	};
	const saved = await readFile(file, 'utf8').catch(() => undefined);
	if (saved)
		return open((JSON.parse(saved) as { key: string }).key);
	const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, `${JSON.stringify({ key })}\n`, { mode: 0o600, flag: 'wx' });
	return open(key);
}

const signed = (path: string, at: string, body: string) => Buffer.from(`${path}\n${at}\n${createHash('sha256').update(body).digest('hex')}`);

export function signRequest(me: Identity, path: string, body: string, at = new Date().toISOString()): Record<string, string> {
	return { 'content-type': 'application/json', 'x-magpie-key': me.publicKey, 'x-magpie-at': at, 'x-magpie-sig': sign(null, signed(path, at, body), me.privateKey).toString('base64url') };
}

export function checkRequest(headers: { key?: string; at?: string; sig?: string }, path: string, body: string, now = Date.now()): string | undefined {
	const { key, at, sig } = headers;
	if (!key || !at || !sig || !/^[\w-]{43}$/.test(key) || !(Math.abs(now - Date.parse(at)) < 5 * 60_000))
		return undefined;
	try {
		const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key }, format: 'jwk' });
		return verify(null, signed(path, at, body), publicKey, Buffer.from(sig, 'base64url')) ? fingerprint(key) : undefined;
	}
	catch {
		return undefined;
	}
}

const MAX_INDEX = 8 << 20;
const MAX_BRICK = 512 << 10;

/** 网站回了错误码 */
export class CommunityError extends Error {
	constructor(readonly status: number, message: string) {
		super(message);
	}
}

export class Community {
	private readonly base: string;

	constructor(url: string, private readonly me: () => Promise<Identity> = identity, private readonly get: typeof fetch = fetch) {
		const parsed = new URL(url);
		if (parsed.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname))
			throw new Error('积木社区的网址要用 https / The community address must use https');
		this.base = parsed.href.replace(/\/+$/, '');
	}

	private async read(path: string, max: number): Promise<unknown> {
		const reply = await this.get(this.base + path, { signal: AbortSignal.timeout(20_000), redirect: 'error' });
		if (!reply.ok)
			throw new CommunityError(reply.status, `积木社区没有回应（${reply.status}） / The community answered ${reply.status}`);
		const text = await reply.text();
		if (text.length > max)
			throw new Error('The answer is too large');
		return JSON.parse(text);
	}

	private async post(path: string, value: unknown): Promise<any> {
		const body = JSON.stringify(value);
		const reply = await this.get(this.base + path, { method: 'POST', body, headers: signRequest(await this.me(), path, body), signal: AbortSignal.timeout(60_000), redirect: 'error' });
		const answer = await reply.json().catch(() => ({})) as { error?: string };
		if (!reply.ok)
			throw new Error(answer.error ?? `The community answered ${reply.status}`);
		return answer;
	}

	async index(): Promise<CommunityIndex> {
		const all = await this.read('/index.json', MAX_INDEX) as CommunityIndex;
		if (!Array.isArray(all?.bricks))
			throw new Error('This address is not a brick community');
		return all;
	}

	async fetchBrick(entry: Pick<CommunityEntry, 'id' | 'version' | 'hash'>): Promise<Brick> {
		if (!/^[a-z0-9.-]+$/.test(entry.id) || !/^\d+\.\d+\.\d+$/.test(entry.version))
			throw new Error('Bad brick address');
		const brick = await this.read(`/bricks/${entry.id}/${entry.version}.json`, MAX_BRICK) as Brick;
		const problems = validateBrick(brick);
		if (problems.length)
			throw new Error(`The brick file is broken: ${problems[0]}`);
		if (brick.id !== entry.id || await brickHash(brick) !== entry.hash)
			throw new Error('The brick file does not match the catalogue, so it was not installed');
		return brick;
	}

	async install(id: string, save: (id: string, json: string) => Promise<{ path?: string }> = saveUserBrick): Promise<{ entry: CommunityEntry; path?: string }> {
		const entry = (await this.index()).bricks.find(b => b.id === id);
		if (!entry)
			throw new Error(`社区里没有 ${id} / No brick ${id} in the community`);
		if (entry.withdrawn)
			throw new Error(`${id} 有人做出来不能用，已经撤下 / ${id} was withdrawn after a failed build`);
		const brick = await this.fetchBrick(entry);
		return { entry, ...await save(id, `${JSON.stringify({ ...brick, status: 'draft' }, null, '\t')}\n`) };
	}

	submit(brick: Brick, consent: boolean): Promise<{ state: string; review?: string[]; hash: string }> {
		const { status: _status, evidence: _evidence, ...rest } = brick;
		return this.post('/api/submit', { brick: { ...rest, status: 'draft' }, consent });
	}

	/** 领一个一次性口令，写进自检程序 */
	challenge(id: string, version: string): Promise<{ code: string; expires: string }> {
		return this.post('/api/challenge', { id, version });
	}

	waiting(): Promise<Waiting> {
		return this.post('/api/waiting', {});
	}

	/** 交一条机器检查结果 */
	prove(input: { id: string; version: string; gate: VetGate; ok: boolean; notes?: string[] }): Promise<{ level: BrickStatus }> {
		return this.post('/api/prove', input);
	}

	judge(input: { id: string; version: string; list: boolean; reason?: string }): Promise<{ state: string }> {
		return this.post('/api/judge', input);
	}

	approve(input: { id: string; maker: string; at: string; ok: boolean }): Promise<{ level: BrickStatus }> {
		return this.post('/api/approve', input);
	}

	photoUrl(name: string): string {
		return `${this.base}/photos/${name}`;
	}

	report(input: { id: string; version: string; works: boolean; receipt?: string; photo?: string; note?: string }): Promise<{ state: string }> {
		return this.post('/api/report', input);
	}
}
