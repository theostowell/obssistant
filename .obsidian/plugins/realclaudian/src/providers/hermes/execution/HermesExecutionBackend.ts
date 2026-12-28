import type {
  ProviderExecutionBackend,
  ProviderExecutionSession,
  ProviderSessionConfig,
} from '../../../core/execution';
import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import {
  HermesExecutionSession,
  type HermesExecutionSessionOptions,
} from './HermesExecutionSession';

export class HermesExecutionBackend implements ProviderExecutionBackend {
  readonly providerId = 'hermes' as const;

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly options: HermesExecutionSessionOptions = {},
  ) {}

  createSession(config: ProviderSessionConfig): ProviderExecutionSession {
    return new HermesExecutionSession(this.host, config, this.options);
  }
}
