import type { ProviderCapabilities } from '../../core/providers/types';

/**
 * Hermes' ACP server persists every session in its gateway and has no rewind or non-persistent sessions. Its fork
 * copies the whole session, so only the latest reply forks.
 */
export const HERMES_PROVIDER_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  providerId: 'hermes',
  supportsResponseThroughput: false,
  supportsNativeHistory: true,
  supportsEphemeralSessions: false,
  supportsRewind: false,
  supportsFork: true,
  forkMode: 'full-session',
  supportsProviderCommands: true,
  supportsImageAttachments: true,
  supportsTurnSteer: false,
  reasoningControl: 'effort',
});
