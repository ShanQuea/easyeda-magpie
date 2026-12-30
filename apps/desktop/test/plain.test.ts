import { LlmError } from '@jlc-magpie/agent';
import { describe, expect, it } from 'vitest';
import { plainError } from '../src/server/plain';

describe('出错时说的话', () => {
	it('照 AI 那边回的状态码说', () => {
		expect(plainError(new LlmError('Authentication Fails', 401)).title).toContain('密钥不对');
		expect(plainError(new LlmError('Insufficient Balance', 402)).title).toContain('余额不够');
		expect(plainError(new LlmError('slow down', 429)).title).toContain('太忙');
		expect(plainError(new LlmError('Bad gateway', 502)).title).toContain('暂时用不了');
	});

	it('板子上的话里碰巧有这些数字、字眼，不赖到密钥头上', () => {
		expect(plainError(new Error('U3.401 is off the board')).title).not.toContain('密钥');
		expect(plainError(new Error('invalid position for KEY1')).title).not.toContain('密钥');
		expect(plainError(new Error('net 4290 has no pads')).title).not.toContain('太忙');
	});
});
