import { copyProviderHistoryState } from '@/core/providers/providerHistory';
import type {
  ProviderConversationHistoryService,
  ProviderHistoryInput,
  ProviderHistoryPathContext,
  ProviderHistoryUpdate,
  ProviderSessionBinding,
} from '@/core/providers/types';
import { t } from '@/i18n/i18n';

import type { GrokBotClient } from '../client/GrokBotClient';
import { buildGrokBotMessages } from './grokBotTranscript';

/** shortcut: only a bot's latest entries are shown; page back with `beforeSeq` when people miss older messages. */
const HISTORY_ENTRIES = 200;
/** Stands for a transcript that could not be read, so the next successful check loads it. */
const UNREAD = 'unread';

/** A conversation's session id is its bot's id: each Grok Bot has one chat, kept by Grok. */
export class GrokBotConversationHistoryService implements ProviderConversationHistoryService {
  readonly #revisions = new Map<string, string>();
  readonly #unread = new Set<string>();

  constructor(private readonly getClient: () => Pick<GrokBotClient, 'listEntries'>) {}

  async hydrateConversationHistory(
    input: ProviderHistoryInput,
    _vaultPath: string | null,
    pathContext?: Partial<ProviderHistoryPathContext>,
  ): Promise<ProviderHistoryUpdate> {
    const conversation = copyProviderHistoryState(input);
    const agentId = conversation.sessionId;
    if (!agentId) return conversation;
    try {
      await pathContext?.ensureWorkspace?.();
      const { entries } = await this.getClient().listEntries(agentId, HISTORY_ENTRIES);
      conversation.messages = buildGrokBotMessages(entries);
    } catch {
      // Unreachable, off or signed out: the conversation stays as stored, and the Bot's status says why.
      this.#unread.add(agentId);
    }
    return conversation;
  }

  async readNativeHistoryRevision(conversation: ProviderHistoryInput): Promise<string | null> {
    const agentId = conversation.sessionId;
    if (!agentId) return null;
    let revision: string;
    if (this.#unread.delete(agentId)) {
      revision = UNREAD;
    } else {
      try {
        ({ revision } = await this.getClient().listEntries(agentId, 1));
      } catch {
        // Going offline is not a change: reporting one would replace the open chat with an empty one.
        revision = this.#revisions.get(agentId) ?? UNREAD;
      }
    }
    this.#revisions.set(agentId, revision);
    return revision;
  }

  resolveSessionIdForConversation(conversation: ProviderSessionBinding | null): string | null {
    return conversation?.sessionId ?? null;
  }

  isPendingForkConversation(): boolean {
    return false;
  }

  buildForkProviderState(): never {
    throw new Error(t('chat.fork.errorHistoryUnavailable'));
  }
}
