export interface HermesProviderState {
  /**
   * The Hermes profile the session belongs to (a Bot's profile): it runs, loads, forks and is mirrored there. Absent
   * for a conversation from before Bots had their own profiles, which uses the connected profile.
   */
  profile?: string;
  /** A native fork not yet bound as the session; execution loads it in place of creating one. */
  forkSessionId?: string;
  /** False until a new native session accepts its first prompt; until then history is replayed inline. */
  nativeConversationContextEstablished?: boolean;
}

export const HERMES_PROVIDER_STATE_KEYS = [
  'profile',
  'forkSessionId',
  'nativeConversationContextEstablished',
] as const;

function readSessionId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function parseHermesProviderState(value: unknown): HermesProviderState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const forkSessionId = readSessionId(record.forkSessionId);
  const profile = readSessionId(record.profile);
  return {
    ...(profile ? { profile } : {}),
    ...(forkSessionId ? { forkSessionId } : {}),
    ...(typeof record.nativeConversationContextEstablished === 'boolean'
      ? { nativeConversationContextEstablished: record.nativeConversationContextEstablished }
      : {}),
  };
}

export function buildPersistedHermesProviderState(state: HermesProviderState): HermesProviderState | undefined {
  const persisted = parseHermesProviderState(state);
  return Object.keys(persisted).length > 0 ? persisted : undefined;
}
