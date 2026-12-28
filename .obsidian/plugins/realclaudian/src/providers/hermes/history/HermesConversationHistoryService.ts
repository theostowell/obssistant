import { copyProviderHistoryState } from '@/core/providers/providerHistory';
import { t } from '@/i18n/i18n';

import { mergePersistedProviderState } from '../../../core/providers/providerState';
import type {
  ProviderConversationHistoryService,
  ProviderHistoryEnvironment,
  ProviderHistoryInput,
  ProviderHistoryPathContext,
  ProviderHistoryUpdate,
  ProviderSessionBinding,
} from '../../../core/providers/types';
import type { ChatMessage } from '../../../core/types';
import {
  buildPersistedHermesProviderState,
  HERMES_PROVIDER_STATE_KEYS,
  type HermesProviderState,
  parseHermesProviderState,
} from '../types';

/** Workspace-owned access to Hermes' gateway; history reads and forks each run in a short-lived `hermes acp`. */
export interface HermesHistoryPort {
  /** `profile` is the session's own profile; undefined reads the connected one. */
  readHistory(sessionId: string, cwd: string, profile?: string): Promise<ChatMessage[]>;
  fork(sourceSessionId: string, cwd: string, profile?: string): Promise<string>;
}

/** Reads a session's transcript revision from the profile's store (no gateway, no ACP session). */
export interface HermesRevisionPort {
  readSessionRevision(sessionId: string, profile?: string): Promise<string | null>;
}

/**
 * Native history is the transcript Hermes' gateway replays when a session is loaded. A fork is a full copy of its
 * source, so its own transcript already holds the inherited turns.
 */
export class HermesConversationHistoryService implements ProviderConversationHistoryService {
  // shortcut: in-memory and unbounded for the plugin's lifetime; cap it if very many long sessions get opened.
  readonly #transcripts = new Map<string, { revision: string; messages: ChatMessage[] }>();

  constructor(
    private readonly getPort: () => HermesHistoryPort,
    private readonly getRevisionPort: () => HermesRevisionPort,
  ) {}

  async hydrateConversationHistory(
    input: ProviderHistoryInput,
    vaultPath: string | null,
    pathContext?: ProviderHistoryEnvironment & Partial<ProviderHistoryPathContext>,
  ): Promise<ProviderHistoryUpdate> {
    const conversation = copyProviderHistoryState(input);
    const state = parseHermesProviderState(conversation.providerState);
    const sessionId = conversation.sessionId ?? state.forkSessionId;
    if (!sessionId || !vaultPath) return conversation;
    await pathContext?.ensureWorkspace?.();
    let messages: ChatMessage[];
    try {
      messages = await this.#readTranscript(sessionId, vaultPath, state.profile);
    } catch {
      // An unreachable gateway or a session Hermes no longer has leaves the conversation as stored.
      return conversation;
    }
    if (messages.length === 0) return conversation;
    conversation.messages = messages;
    // A transcript under the live binding proves Hermes holds the conversation context.
    if (conversation.sessionId && state.nativeConversationContextEstablished === false) {
      conversation.providerState = mergePersistedProviderState(
        conversation.providerState,
        HERMES_PROVIDER_STATE_KEYS,
        buildPersistedHermesProviderState({ ...state, nativeConversationContextEstablished: true }) as
          Record<string, unknown> | undefined,
      );
    }
    return conversation;
  }

  /**
   * Replaying a session starts a `hermes acp` (seconds); the store's revision is a ~0.2s read. An unchanged revision
   * reuses the last replay, so returning to a session is near instant.
   */
  async #readTranscript(sessionId: string, cwd: string, profile?: string): Promise<ChatMessage[]> {
    // Read before the replay: a write in between caches newer messages under an older revision, which only refetches.
    const revision = await this.getRevisionPort().readSessionRevision(sessionId, profile).catch(() => null);
    const cached = this.#transcripts.get(sessionId);
    if (revision && cached?.revision === revision) return structuredClone(cached.messages);
    const messages = await this.getPort().readHistory(sessionId, cwd, profile);
    if (revision && messages.length > 0) this.#transcripts.set(sessionId, { revision, messages: structuredClone(messages) });
    return messages;
  }

  /**
   * The stored transcript's revision, read from the profile's `state.db` by a short bridge script, so a turn taken in
   * Hermes Desktop (or any other app) marks an open view stale and it reloads. The script reads the store only; it
   * starts no gateway or ACP session.
   */
  async readNativeHistoryRevision(conversation: ProviderHistoryInput): Promise<string | null> {
    const sessionId = conversation.sessionId;
    if (!sessionId) return null;
    return this.getRevisionPort().readSessionRevision(sessionId, parseHermesProviderState(conversation.providerState).profile);
  }

  resolveSessionIdForConversation(conversation: ProviderSessionBinding | null): string | null {
    return conversation?.sessionId ?? parseHermesProviderState(conversation?.providerState).forkSessionId ?? null;
  }

  /** Forks are created natively before the conversation exists, so none is pending. */
  isPendingForkConversation(): boolean {
    return false;
  }

  /** Hermes forks the whole session, so forking is offered only on the latest reply and happens now. */
  async buildForkProviderState(
    sourceSessionId: string,
    _resumeAt: string,
    sourceProviderState?: Record<string, unknown>,
    vaultPath?: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<Record<string, unknown>> {
    if (!vaultPath) throw new Error(t('chat.fork.errorHistoryUnavailable'));
    await pathContext?.ensureWorkspace?.();
    // The fork is a session of the source's profile.
    const { profile } = parseHermesProviderState(sourceProviderState);
    const forkSessionId = await this.getPort().fork(sourceSessionId, vaultPath, profile);
    const state: HermesProviderState = {
      ...(profile ? { profile } : {}),
      forkSessionId,
      nativeConversationContextEstablished: true,
    };
    return buildPersistedHermesProviderState(state) as Record<string, unknown>;
  }

  /** A Bot's conversations are sessions of its profile. */
  buildProfileProviderState(profile: string): Record<string, unknown> {
    return buildPersistedHermesProviderState({ profile }) as Record<string, unknown>;
  }

  buildPersistedProviderState(conversation: ProviderHistoryInput): Record<string, unknown> | undefined {
    return mergePersistedProviderState(
      conversation.providerState,
      HERMES_PROVIDER_STATE_KEYS,
      buildPersistedHermesProviderState(parseHermesProviderState(conversation.providerState)) as Record<string, unknown> | undefined,
    );
  }
}
