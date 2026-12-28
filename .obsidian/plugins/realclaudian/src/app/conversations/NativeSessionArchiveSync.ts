import type {
  ProviderId,
  ProviderSessionArchive,
  ProviderSessionArchiveChange,
  ProviderSessionBinding,
} from '../../core/providers/types';
import type { ConversationMetadataSnapshot } from '../../core/types';

export interface NativeSessionArchiveSyncDeps {
  getConversation(id: string): ConversationMetadataSnapshot | null;
  /** Null when the provider has no native archive; may initialize provider services. */
  getSessionArchive(providerId: ProviderId): Promise<ProviderSessionArchive | null>;
  onFailure(providerId: ProviderId, error: unknown): void;
  /** A user's pin, rename or delete could not be mirrored. */
  onControlFailure(providerId: ProviderId, error: unknown): void;
}

type NativeControl = (archive: ProviderSessionArchive, conversation: ProviderSessionBinding) => Promise<void> | undefined;

/**
 * Mirrors committed application session state onto provider-native sessions.
 * Archive batches run one at a time and read the latest committed state, so native results cannot
 * finish out of commit order. A user's pin, rename and delete run in the order they were made, after the
 * write that committed them. Failures are reported without rolling back application state.
 */
export class NativeSessionArchiveSync {
  private readonly pending = new Set<string>();
  private draining: Promise<void> | null = null;
  private controls: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly deps: NativeSessionArchiveSyncDeps) {}

  /** Resolves once these sessions, and any queued alongside them, have been mirrored. */
  sync(ids: Iterable<string>): Promise<void> {
    if (this.disposed) return Promise.resolve();
    for (const id of ids) this.pending.add(id);
    if (this.pending.size > 0) this.draining ??= this.#drain();
    return this.draining ?? Promise.resolve();
  }

  /** Mirrors the sessions' committed pin state. */
  pinned(ids: Iterable<string>): void {
    for (const id of ids) {
      const isPinned = this.deps.getConversation(id)?.isPinned === true;
      this.#control(id, (archive, conversation) => archive.setSessionsPinned?.([{ conversation, isPinned }]));
    }
  }

  /** Mirrors a user's rename with the committed title; automatic titles are never passed here. */
  renamed(id: string): void {
    const title = this.deps.getConversation(id)?.title;
    if (title) this.#control(id, (archive, conversation) => archive.renameSession?.(conversation, title));
  }

  /** Reads the session's binding while its record still exists; the returned call mirrors the committed delete. */
  prepareDelete(id: string): () => void {
    const binding = this.#binding(id);
    return () => {
      if (binding) this.#enqueue(binding.providerId, binding.conversation, (archive, conversation) => archive.deleteSession?.(conversation));
    };
  }

  /** Resolves once every control admitted so far has run. */
  whenControlsSettled(): Promise<void> {
    return this.controls;
  }

  /** Resolves once everything admitted so far, archive changes and controls, has reached the provider. */
  async whenSettled(): Promise<void> {
    await Promise.all([this.draining, this.controls]);
  }

  /** Stops admission and finishes already admitted work before provider services shut down. */
  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all([this.draining, this.controls]);
  }

  #binding(id: string): { providerId: ProviderId; conversation: ProviderSessionBinding } | null {
    const conversation = this.deps.getConversation(id);
    if (!conversation?.sessionId) return null;
    return {
      providerId: conversation.providerId,
      conversation: {
        sessionId: conversation.sessionId,
        providerState: conversation.providerState,
        resumeAtMessageId: conversation.resumeAtMessageId,
      },
    };
  }

  #control(id: string, control: NativeControl): void {
    const binding = this.#binding(id);
    if (binding) this.#enqueue(binding.providerId, binding.conversation, control);
  }

  #enqueue(providerId: ProviderId, conversation: ProviderSessionBinding, control: NativeControl): void {
    if (this.disposed) return;
    this.controls = this.controls.then(async () => {
      try {
        const archive = await this.deps.getSessionArchive(providerId);
        if (archive) await control(archive, conversation);
      } catch (error) {
        this.deps.onControlFailure(providerId, error);
      }
    });
  }

  async #drain(): Promise<void> {
    try {
      while (this.pending.size > 0) {
        const ids = [...this.pending];
        this.pending.clear();
        const changesByProvider = new Map<ProviderId, ProviderSessionArchiveChange[]>();
        for (const id of ids) {
          const conversation = this.deps.getConversation(id);
          if (!conversation) continue;
          const changes = changesByProvider.get(conversation.providerId) ?? [];
          changes.push({
            conversation: {
              sessionId: conversation.sessionId,
              providerState: conversation.providerState,
              resumeAtMessageId: conversation.resumeAtMessageId,
            },
            isArchived: conversation.isArchived === true,
          });
          changesByProvider.set(conversation.providerId, changes);
        }
        await Promise.all([...changesByProvider].map(
          ([providerId, changes]) => this.#apply(providerId, changes),
        ));
      }
    } finally {
      // Cleared in the same tick as the empty check so a later sync() starts a new drain.
      this.draining = null;
    }
  }

  async #apply(providerId: ProviderId, changes: ProviderSessionArchiveChange[]): Promise<void> {
    try {
      const archive = await this.deps.getSessionArchive(providerId);
      await archive?.setSessionsArchived(changes);
    } catch (error) {
      this.deps.onFailure(providerId, error);
    }
  }
}
