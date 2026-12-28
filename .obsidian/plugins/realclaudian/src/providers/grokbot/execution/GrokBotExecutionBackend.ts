import type { ProviderExecutionBackend, ProviderExecutionSession, ProviderSessionConfig } from '@/core/execution';

import type { GrokBotClient } from '../client/GrokBotClient';
import { GROK_BOT_PROVIDER_ID } from '../settings';
import { GrokBotExecutionSession } from './GrokBotExecutionSession';

export class GrokBotExecutionBackend implements ProviderExecutionBackend {
  readonly providerId = GROK_BOT_PROVIDER_ID;

  constructor(private readonly client: Pick<GrokBotClient, 'listEntries' | 'sendMessage' | 'interrupt'>) {}

  createSession(config: ProviderSessionConfig): ProviderExecutionSession {
    return new GrokBotExecutionSession(this.client, config);
  }
}
