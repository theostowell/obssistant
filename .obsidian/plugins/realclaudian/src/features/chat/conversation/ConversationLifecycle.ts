import { Notice } from 'obsidian';

import type {
  Conversation,
  ConversationMeta,
  ConversationPlacement,
  ProjectMutations,
  ProjectReader,
} from '@/core/types';
import type { ChatTabManagerHost, ChatViewHost, TabId } from '@/features/chat/ChatFeatureHost';
import { t } from '@/i18n/i18n';

/** Application conversation writes the lifecycle applies after its tab policy. */
export interface ConversationLifecycleStore {
  ensureAllConversationMetadataLoaded(): Promise<void>;
  getConversationList(): readonly Pick<ConversationMeta, 'id' | 'isArchived' | 'projectId'>[];
  deleteConversation(id: string): Promise<void>;
  renameConversation(id: string, title: string): Promise<void>;
  setConversationArchived(id: string, isArchived: boolean): Promise<void>;
  setConversationsPlacement(ids: readonly string[], placement: ConversationPlacement): Promise<void>;
  /** `mirror: false` applies state the provider's sessions already have; nothing is sent back. */
  restoreConversations(ids: readonly string[], options?: { mirror?: boolean }): Promise<void>;
  archiveProjectIfEmpty(projectId: string): Promise<void>;
  archiveConversationsIf(
    ids: readonly string[],
    shouldArchive: (conversation: Readonly<Conversation>) => boolean,
    options?: { mirror?: boolean },
  ): Promise<number>;
}

/** The session pool operations the lifecycle coordinates with. */
export interface ConversationLifecycleSessions {
  /** The live session, whose pending session messages the lifecycle discards. */
  get(conversationId: string): { readonly mailbox: { clear(): void } | null } | null;
  isRunning(conversationId: string): boolean;
  retire(conversationId: string): Promise<void>;
  whenSettled(conversationId: string): Promise<boolean>;
}

/**
 * Mirrors a user's own pin, rename and delete onto the provider's session (Hermes), after the application write
 * commits. Archive and restore are mirrored by the conversation store for every committed change.
 */
export interface ConversationLifecycleNativeSessions {
  pinned(conversationIds: readonly string[]): void;
  renamed(conversationId: string): void;
  /** Called before the record is deleted; the returned call mirrors the committed delete. */
  prepareDelete(conversationId: string): () => void;
  /** Resolves once every change admitted so far has reached the provider. */
  whenSettled(): Promise<void>;
}

/**
 * What another app did to a provider session this vault shows (Hermes Desktop renamed, pinned, archived or deleted
 * it). Omitted fields are unchanged.
 */
export type NativeSessionChange =
  | { readonly conversationId: string; readonly deleted: true }
  | {
    readonly conversationId: string;
    readonly deleted?: false;
    readonly title?: string;
    readonly isArchived?: boolean;
    readonly isPinned?: boolean;
  };

export interface ConversationLifecycleDeps {
  readonly sessions: ConversationLifecycleSessions;
  readonly nativeSessions?: ConversationLifecycleNativeSessions;
  readonly conversations: ConversationLifecycleStore;
  readonly projects: Pick<ProjectReader, 'get'> & Pick<ProjectMutations, 'setArchived'>;
  readonly views: { getAllViews(): readonly ChatViewHost[] };
}

interface BoundTab {
  readonly manager: ChatTabManagerHost;
  readonly tabId: TabId;
}

export type ArchivableConversation = Readonly<Pick<Conversation, 'id' | 'isPinned' | 'lastActivityAt'>>;

/**
 * The single owner of archive, restore, pin, project placement, and delete across every chat view. A session
 * counts as running while its runtime has foreground or background work, including without a view. An archived
 * project keeps no active member: it is archived after all of them, and restoring any of them restores it first.
 */
export class ConversationLifecycle {
  constructor(private readonly deps: ConversationLifecycleDeps) {}

  /** Includes session work with no attached tab. */
  isRunning(conversationId: string): boolean {
    return this.deps.sessions.isRunning(conversationId);
  }

  /** Pins or unpins sessions in one batch; pinning affects only the session list. */
  async setPinned(conversationIds: readonly string[], isPinned: boolean): Promise<void> {
    await this.deps.conversations.setConversationsPlacement(conversationIds, { isPinned });
    this.deps.nativeSessions?.pinned(conversationIds);
  }

  /** A user's rename. */
  async rename(conversationId: string, title: string): Promise<void> {
    await this.deps.conversations.renameConversation(conversationId, title);
    this.deps.nativeSessions?.renamed(conversationId);
  }

  /**
   * Moves sessions into a live project (`projectId`), out of any (`null`), and pins or unpins them, in one write per
   * session and one list refresh. Omitted fields stay; an unknown project rejects.
   */
  async setPlacement(conversationIds: readonly string[], placement: ConversationPlacement): Promise<void> {
    await this.deps.conversations.setConversationsPlacement(conversationIds, placement);
    if (placement.isPinned !== undefined) this.deps.nativeSessions?.pinned(conversationIds);
  }

  /** Archives after closing the session's idle tabs, or restores it without opening one. */
  async setArchived(conversationId: string, isArchived: boolean): Promise<void> {
    if (!isArchived) {
      await this.deps.conversations.setConversationArchived(conversationId, false);
      return;
    }
    if (!await this.#closeTabsBeforeArchive(conversationId)) {
      new Notice(t('chat.lifecycleFeedback.runningArchive'));
      return;
    }
    await this.#archiveAndClear([conversationId], conversation =>
      !this.isRunning(conversation.id) && this.#boundTabs(conversation.id).length === 0);
  }

  /** Archives a batch, skipping sessions that are running or reopened before their write. */
  async archive(conversationIds: readonly string[]): Promise<void> {
    await this.#archiveClosing(conversationIds);
  }

  /** Archives every active member, then the project; it stays active when any member is skipped. */
  async archiveProject(projectId: string): Promise<void> {
    await this.deps.conversations.ensureAllConversationMetadataLoaded();
    const memberIds = this.#memberIds(projectId, false);
    if (await this.#archiveClosing(memberIds) === memberIds.length) {
      await this.deps.conversations.archiveProjectIfEmpty(projectId);
    }
  }

  /** Restores the project, then its archived members. */
  async restoreProject(projectId: string): Promise<void> {
    await this.deps.conversations.ensureAllConversationMetadataLoaded();
    await this.deps.projects.setArchived(projectId, false);
    const memberIds = this.#memberIds(projectId, true);
    if (memberIds.length > 0) await this.deps.conversations.restoreConversations(memberIds);
  }

  /** Returns how many sessions were archived. */
  async #archiveClosing(conversationIds: readonly string[]): Promise<number> {
    const closedIds: string[] = [];
    for (const conversationId of conversationIds) {
      if (await this.#closeTabsBeforeArchive(conversationId)) closedIds.push(conversationId);
    }
    // A session can be reopened while later tabs close; recheck at each archive write.
    const archivedCount = closedIds.length === 0
      ? 0
      : await this.#archiveAndClear(
          closedIds,
          conversation => !this.isRunning(conversation.id) && this.#boundTabs(conversation.id).length === 0,
        );
    const skippedCount = conversationIds.length - archivedCount;
    if (skippedCount > 0) {
      new Notice(t(skippedCount === 1
        ? 'chat.lifecycleFeedback.archiveSkippedOne'
        : 'chat.lifecycleFeedback.archiveSkippedOther', { count: skippedCount }));
    }
    return archivedCount;
  }

  /** Archives closed sessions whose `shouldArchive` still holds at each write. */
  archiveIf(
    conversationIds: readonly string[],
    shouldArchive: (conversation: ArchivableConversation) => boolean,
  ): Promise<number> {
    return this.#archiveAndClear(conversationIds, conversation =>
      !this.isRunning(conversation.id) && shouldArchive(conversation));
  }

  async #archiveAndClear(
    ids: readonly string[],
    shouldArchive: (conversation: Readonly<Conversation>) => boolean,
  ): Promise<number> {
    try {
      return await this.deps.conversations.archiveConversationsIf(ids, shouldArchive);
    } finally {
      // Persistence may commit part of a batch before failing. Read committed metadata only,
      // outside its write queue, and revalidate so a concurrent restore keeps its mailbox.
      const archived = new Set(this.deps.conversations.getConversationList()
        .filter(conversation => conversation.isArchived).map(conversation => conversation.id));
      for (const id of ids) {
        if (archived.has(id)) this.deps.sessions.get(id)?.mailbox?.clear();
      }
    }
  }

  async restore(conversationIds: readonly string[]): Promise<void> {
    await this.deps.conversations.restoreConversations(conversationIds);
  }

  /** Resolves once the vault's own changes so far have reached the provider, so a read of its sessions sees them. */
  async whenNativeSessionsSettled(): Promise<void> {
    await this.deps.nativeSessions?.whenSettled();
  }

  /**
   * Applies what another app already did to provider sessions, the way a user's change here is applied, but sends
   * nothing back: the sessions already have it. A running session is left for the next sync; an archive first closes
   * the session's idle tabs, as a user's archive does.
   */
  async adoptNativeChanges(changes: readonly NativeSessionChange[]): Promise<void> {
    const archive: string[] = [];
    const restore: string[] = [];
    const pin = new Map<boolean, string[]>();
    for (const change of changes) {
      const id = change.conversationId;
      if (this.isRunning(id)) continue;
      if (change.deleted) {
        await this.deps.conversations.deleteConversation(id);
        continue;
      }
      if (change.title !== undefined) await this.deps.conversations.renameConversation(id, change.title);
      if (change.isPinned !== undefined) pin.set(change.isPinned, [...pin.get(change.isPinned) ?? [], id]);
      if (change.isArchived === true && await this.#closeTabsBeforeArchive(id)) archive.push(id);
      if (change.isArchived === false) restore.push(id);
    }
    for (const [isPinned, ids] of pin) await this.deps.conversations.setConversationsPlacement(ids, { isPinned });
    if (restore.length > 0) await this.deps.conversations.restoreConversations(restore, { mirror: false });
    if (archive.length > 0) {
      await this.deps.conversations.archiveConversationsIf(
        archive,
        conversation => !this.isRunning(conversation.id) && this.#boundTabs(conversation.id).length === 0,
        { mirror: false },
      );
    }
  }

  #memberIds(projectId: string, isArchived: boolean): string[] {
    return this.deps.conversations.getConversationList()
      .filter(conversation => conversation.projectId === projectId && !!conversation.isArchived === isArchived)
      .map(conversation => conversation.id);
  }

  /**
   * Deletes sessions in order, skipping any whose runtimes are running. Tabs bound to a
   * deleted session are reset by the deletion callback, not here.
   */
  async delete(conversationIds: readonly string[]): Promise<void> {
    let skippedCount = 0;
    for (const conversationId of conversationIds) {
      if (this.isRunning(conversationId)) {
        skippedCount += 1;
        continue;
      }
      const mirrorDelete = this.deps.nativeSessions?.prepareDelete(conversationId);
      await this.deps.conversations.deleteConversation(conversationId);
      mirrorDelete?.();
    }
    if (skippedCount === 0) return;
    new Notice(conversationIds.length === 1
      ? t('chat.lifecycleFeedback.runningDelete')
      : t(skippedCount === 1
          ? 'chat.lifecycleFeedback.deleteSkippedOne'
          : 'chat.lifecycleFeedback.deleteSkippedOther', { count: skippedCount }));
  }

  /**
   * Repository deletion callback: returns every view's tabs bound to the record to a blank draft.
   * User deletion skips running sessions, so a running session here is a provider-reported missing
   * session deleted from inside its own turn. That turn is awaiting this callback and returns its
   * unsent input to the composer when it settles; the tabs reset afterwards and carry that input.
   */
  async resetDeletedConversationTabs(conversationId: string): Promise<void> {
    this.deps.sessions.get(conversationId)?.mailbox?.clear();
    if (this.deps.sessions.isRunning(conversationId)) {
      void this.deps.sessions.whenSettled(conversationId)
        .then(settled => settled ? this.#retireDeletedSession(conversationId) : undefined)
        .catch((error: unknown) => {
          new Notice(error instanceof Error ? error.message : t('chat.lifecycleFeedback.deletedCloseFallback'));
        });
      return;
    }
    await this.#retireDeletedSession(conversationId);
  }

  async #retireDeletedSession(conversationId: string): Promise<void> {
    const errors: unknown[] = [];
    for (const manager of this.#managers()) {
      try {
        await manager.resetConversationTabs(conversationId);
      } catch (error) {
        errors.push(error);
      }
    }
    // A tab that failed to reset still shows the session; it is disposed once that tab lets go.
    try { await this.deps.sessions.retire(conversationId); }
    catch (error) { errors.push(error); }
    if (errors.length > 0) {
      const first = errors[0];
      throw first instanceof Error ? first : new Error(String(first));
    }
  }

  /** Closes every tab showing the session; returns false without closing anything when it is running. */
  async #closeTabsBeforeArchive(conversationId: string): Promise<boolean> {
    const boundTabs = this.#boundTabs(conversationId);
    // Running sessions cannot be archived, including detached main and side work.
    if (this.isRunning(conversationId)) return false;

    for (const { manager, tabId } of boundTabs) {
      if (!await manager.closeTab(tabId)) {
        throw new Error('Failed to close the session before archiving');
      }
    }
    return true;
  }

  #boundTabs(conversationId: string): BoundTab[] {
    const boundTabs: BoundTab[] = [];
    for (const manager of this.#managers()) {
      for (const tab of manager.getTabIdentities()) {
        if (tab.conversationId === conversationId) boundTabs.push({ manager, tabId: tab.id });
      }
    }
    return boundTabs;
  }

  #managers(): ChatTabManagerHost[] {
    const managers = new Set<ChatTabManagerHost>();
    for (const view of this.deps.views.getAllViews()) {
      const manager = view.getTabManager();
      if (manager) managers.add(manager);
    }
    return [...managers];
  }
}
