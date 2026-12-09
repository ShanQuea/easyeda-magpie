import type { LlmConfig, Provider, Transport } from './types';
import { anthropic } from './anthropic';
import { openai } from './openai';
import { responses } from './responses';

export * from './presets';
export * from './types';

export function createProvider(config: LlmConfig, transport: Transport): Provider {
	return config.provider === 'anthropic' ? anthropic(config, transport) : config.provider === 'responses' ? responses(config, transport) : openai(config, transport);
}
