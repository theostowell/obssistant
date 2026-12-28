import { isProfileBot, type ProfileBotRecord } from '@/core/bots/botChat';
import type { ProjectReader } from '@/core/types';

import type { ChatSessionRuntimes } from '../ChatFeatureHost';
import { type BotChatHost, syncProfileBotSessions } from './botActions';
import { getBotChats } from './botProfiles';

/**
 * Keeps every live profile Bot's session list in step with Hermes while the plugin runs, as Hermes Desktop's list is:
 * each Bot's profile is watched, and a change from any app (a session started, renamed, pinned, archived or deleted
 * in Desktop) syncs that Bot and checks its open chats, so a turn taken in Desktop shows up here. `refresh` follows the vault's Bots; each newly watched Bot syncs once, which also picks
 * up what changed while Obsidian was closed.
 */
export class BotSessionWatch {
  readonly #watches = new Map<string, { readonly key: string; readonly stop: () => void }>();
  #disposed = false;

  constructor(private readonly host: BotChatHost & {
    readonly projects: Pick<ProjectReader, 'list'>;
    readonly sessionRuntimes: Pick<ChatSessionRuntimes, 'getAttachment' | 'revalidate'>;
  }) {}

  refresh(): void {
    if (this.#disposed) return;
    const bots = new Map(this.host.projects.list()
      .filter((project): project is ProfileBotRecord => isProfileBot(project) && !project.isArchived)
      .map(bot => [bot.id, bot]));
    for (const [botId, watch] of this.#watches) {
      const bot = bots.get(botId);
      if (!bot || watchKey(bot) !== watch.key) {
        watch.stop();
        this.#watches.delete(botId);
      }
    }
    for (const bot of bots.values()) {
      if (this.#watches.has(bot.id)) continue;
      this.#watches.set(bot.id, { key: watchKey(bot), stop: this.#watch(bot) });
    }
  }

  dispose(): void {
    this.#disposed = true;
    for (const watch of this.#watches.values()) watch.stop();
    this.#watches.clear();
  }

  #watch(bot: ProfileBotRecord): () => void {
    let stop: (() => void) | null = null;
    let stopped = false;
    const sync = () => {
      if (stopped) return;
      void syncProfileBotSessions(this.host, bot).catch(() => undefined).then(() => {
        if (!stopped) this.#revalidateOpen(bot.id);
      });
    };
    void getBotChats(this.host.providerHost, bot.bot.profile.providerId).then((profiles) => {
      if (stopped) return;
      stop = profiles.watchSessions(bot.bot.profile.name, sync);
      sync();
    }).catch(() => undefined);
    return () => {
      stopped = true;
      stop?.();
    };
  }

  /** The pool reloads an open chat of the Bot whose transcript another app changed; an unchanged one stays as is. */
  #revalidateOpen(botId: string): void {
    const { sessionRuntimes } = this.host;
    for (const { id, projectId } of this.host.getConversationList()) {
      const attachment = projectId === botId ? sessionRuntimes.getAttachment(id) : null;
      if (attachment) void sessionRuntimes.revalidate(id, attachment)?.catch(() => undefined);
    }
  }
}

/** A Bot whose provider or profile changes is watched afresh. */
function watchKey(bot: ProfileBotRecord): string {
  return `${bot.bot.profile.providerId}\u0000${bot.bot.profile.name}`;
}
