import { Notice } from 'obsidian';

import {
  BOT_CHAT_TITLE, type BotRecord, findBotChat, findProfileBot, isBotRecord, isProfileBot, type ProfileBotRecord,
} from '@/core/bots/botChat';
import type { ConversationMeta } from '@/core/types';
import { BotEditorModal } from '@/features/chat/bots/BotEditorModal';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import type { NativeSessionChange } from '@/features/chat/conversation/ConversationLifecycle';
import { ProjectMemoryModal } from '@/features/chat/projects/ProjectMemoryModal';
import { t } from '@/i18n/i18n';

import { getBotChats } from './botProfiles';

/** What Bot UI needs from the chat host: modals and the project owner that stores Bots. */
type BotUIHost = Pick<ChatFeatureHost, 'app' | 'projects'>;

/** Creates a Bot: a project with a persona, whose memory file lives under `.obssistant/bots/`. */
export function createBot(host: BotUIHost): void {
  new BotEditorModal(host.app, {
    bot: null,
    save: async (input) => { await host.projects.create(input); },
  }).open();
}

export function editBot(host: BotUIHost, bot: BotRecord): void {
  new BotEditorModal(host.app, {
    bot,
    // A profile Bot's soul is the profile's own SOUL.md, edited from the Bot's menu.
    editsSoul: !isProfileBot(bot),
    // Another window may have committed unrelated changes since this editor opened.
    save: input => host.projects.update(bot.id, {
      ...(input.name !== bot.name ? { name: input.name } : {}),
      ...(input.instructions !== bot.instructions ? { instructions: input.instructions } : {}),
      bot: input.bot,
    }),
    openMemory: () => openBotMemory(host, bot),
  }).open();
}

export type BotChatHost = Pick<
  ChatFeatureHost,
  | 'getConversationList' | 'getConversationMetadata' | 'ensureConversationMetadataLoaded' | 'providerHost'
  | 'createConversation' | 'renameConversation' | 'updateConversation' | 'conversationLifecycle'
>;

interface BotChatNavigation {
  onSelectConversation: (id: string) => Promise<void>;
  onStartProjectConversation?: (projectId: string) => Promise<void>;
}

/**
 * Opens the Bot's canonical Bot Chat.
 *
 * A profile Bot (Hermes) is Hermes Bot Mode's agent: its Bot Chat is the profile's hidden session titled "Bot Chat",
 * which Hermes owns and this resolves by name on every open, as Hermes Desktop's agent row does. The plugin
 * conversation is only a view bound to that session; Hermes' other sessions of the profile are mirrored under the Bot.
 * A plugin-only Bot's Bot Chat is its member session titled "Bot Chat", or a draft that becomes it on the first message.
 */
export async function openBotChat(host: BotChatHost, bot: BotRecord, navigation: BotChatNavigation): Promise<void> {
  if (isProfileBot(bot)) {
    await openProfileBotChat(host, bot, navigation);
    return;
  }
  const chat = findBotChat(host.getConversationList(), bot.id);
  if (chat) {
    await navigation.onSelectConversation(chat.id);
    return;
  }
  await navigation.onStartProjectConversation?.(bot.id);
}

async function openProfileBotChat(host: BotChatHost, bot: ProfileBotRecord, navigation: BotChatNavigation): Promise<void> {
  // The view already bound to the Bot Chat opens at once; Hermes confirms by name meanwhile, and only a different
  // answer (a first open, or a chat Hermes now names instead) moves the view.
  const known = findBotChat(host.getConversationList(), bot.id);
  if (known) await navigation.onSelectConversation(known.id);
  let conversationId: string;
  try {
    conversationId = await bindProfileBotChat(host, bot);
  } catch (error) {
    // Hermes is unreachable: the bound view still shows the chat's history, and the next open retries.
    new Notice(`${t('chat.bots.errors.open')} ${error instanceof Error ? error.message : String(error)}`, 10_000);
    return;
  }
  if (conversationId !== known?.id) await navigation.onSelectConversation(conversationId);
  void syncProfileBotSessions(host, bot).catch(() => undefined);
}

/** One binding per Bot at a time, so a double click never creates two views of the same chat. */
const bindings = new Map<string, Promise<string>>();

function bindProfileBotChat(host: BotChatHost, bot: ProfileBotRecord): Promise<string> {
  const inflight = bindings.get(bot.id);
  if (inflight) return inflight;
  const flight = (async () => {
    const workingDirectory = host.providerHost.workingDirectory;
    if (!workingDirectory) throw new Error(t('chat.bots.setup.noFolder'));
    const profiles = await getBotChats(host.providerHost, bot.bot.profile.providerId);
    const sessionId = await profiles.ensureBotChat(bot.bot.profile.name, workingDirectory);
    const members = await memberSessions(host, bot.id);
    // Views titled "Bot Chat" but bound elsewhere (an earlier chat Hermes no longer names) step aside.
    for (const member of members) {
      if (member.sessionId !== sessionId && member.meta.title === BOT_CHAT_TITLE) {
        await host.renameConversation(member.meta.id, EARLIER_BOT_CHAT_TITLE);
      }
    }
    const bound = members.find(member => member.sessionId === sessionId && !member.meta.isArchived);
    if (bound) {
      if (bound.meta.title !== BOT_CHAT_TITLE) await host.renameConversation(bound.meta.id, BOT_CHAT_TITLE);
      return bound.meta.id;
    }
    const created = await host.createConversation({
      providerId: bot.bot.profile.providerId,
      sessionId,
      projectId: bot.id,
    });
    await host.renameConversation(created.id, BOT_CHAT_TITLE);
    return created.id;
  })().finally(() => { if (bindings.get(bot.id) === flight) bindings.delete(bot.id); });
  bindings.set(bot.id, flight);
  return flight;
}

/**
 * Brings the profile's other Hermes sessions under the Bot up to date, as Hermes Desktop shows them under the agent:
 * a session started elsewhere gets a view here, and a rename, pin, archive or delete made in another app is applied to
 * the view that shows it. The Bot Chat is Hermes' own and is never touched here.
 */
export function syncProfileBotSessions(host: BotChatHost, bot: ProfileBotRecord): Promise<void> {
  // One sync per Bot at a time (two would each see a session as unshown and add it twice). A request during a sync
  // runs once more after it, so a change made meanwhile is not missed.
  const state = syncs.get(bot.id);
  if (state) {
    state.again = true;
    return state.flight;
  }
  const entry = { again: false, flight: Promise.resolve() };
  entry.flight = (async () => {
    try {
      do {
        entry.again = false;
        await reconcileProfileBotSessions(host, bot);
      } while (entry.again);
    } finally {
      syncs.delete(bot.id);
    }
  })();
  syncs.set(bot.id, entry);
  return entry.flight;
}

const syncs = new Map<string, { again: boolean; flight: Promise<void> }>();

async function reconcileProfileBotSessions(host: BotChatHost, bot: ProfileBotRecord): Promise<void> {
  const profiles = await getBotChats(host.providerHost, bot.bot.profile.providerId);
  // The vault's own changes reach Hermes first, so the read below can't undo one still on its way.
  await host.conversationLifecycle.whenNativeSessionsSettled();
  const conversations = host.getConversationList();
  await host.ensureConversationMetadataLoaded(conversations.map(conversation => conversation.id));
  const { providerId } = bot.bot.profile;
  const shown = new Set<string>();
  const members: { meta: ConversationMeta; sessionId: string }[] = [];
  for (const meta of conversations) {
    const metadata = host.getConversationMetadata(meta.id);
    if (!metadata?.sessionId) continue;
    shown.add(metadata.sessionId);
    if (meta.projectId === bot.id && metadata.providerId === providerId && meta.title !== BOT_CHAT_TITLE) {
      members.push({ meta, sessionId: metadata.sessionId });
    }
  }
  const sessions = await profiles.readSessions(bot.bot.profile.name, [...new Set(members.map(m => m.sessionId))]);

  const changes: NativeSessionChange[] = [];
  const activity: { id: string; at: number }[] = [];
  for (const { meta, sessionId } of members) {
    if (!sessions.known.has(sessionId)) continue;
    const session = sessions.known.get(sessionId);
    if (!session) {
      changes.push({ conversationId: meta.id, deleted: true });
      continue;
    }
    const change = {
      ...(session.title && session.title !== meta.title ? { title: session.title } : {}),
      ...(session.isArchived !== !!meta.isArchived ? { isArchived: session.isArchived } : {}),
      ...(session.isPinned !== !!meta.isPinned ? { isPinned: session.isPinned } : {}),
    };
    if (Object.keys(change).length > 0) changes.push({ conversationId: meta.id, ...change });
    // A turn taken in another app moves the session up the list, as it does there.
    if (session.lastActiveAt > meta.lastActivityAt) activity.push({ id: meta.id, at: session.lastActiveAt });
  }
  await host.conversationLifecycle.adoptNativeChanges(changes);
  for (const { id, at } of activity) {
    if (!host.conversationLifecycle.isRunning(id) && host.getConversationMetadata(id)) {
      await host.updateConversation(id, { lastActivityAt: at });
    }
  }

  // Oldest first, so each new view's creation order matches Hermes' own.
  for (const session of [...sessions.recent].reverse()) {
    if (shown.has(session.sessionId) || session.messageCount <= 0 || session.isArchived) continue;
    const created = await host.createConversation({ providerId, sessionId: session.sessionId, projectId: bot.id });
    if (session.title) await host.renameConversation(created.id, session.title);
    const lastActivityAt = Math.max(session.lastActiveAt, session.startedAt);
    if (lastActivityAt > 0) await host.updateConversation(created.id, { lastActivityAt });
    if (session.isPinned) await host.conversationLifecycle.adoptNativeChanges([{ conversationId: created.id, isPinned: true }]);
  }
}

/** The Bot's member conversations with the provider session each is bound to. */
async function memberSessions(host: BotChatHost, botId: string) {
  const members = host.getConversationList().filter(conversation => conversation.projectId === botId);
  await host.ensureConversationMetadataLoaded(members.map(member => member.id));
  return members.map(meta => ({ meta, sessionId: host.getConversationMetadata(meta.id)?.sessionId ?? null }));
}

const EARLIER_BOT_CHAT_TITLE = 'Earlier Bot Chat';

/**
 * The Bot that sessions-off chat lands on: the vault's profile Bot (Hermes). A vault without one is set up from the
 * welcome screen, so nothing is created here.
 */
export function findDefaultBot(host: Pick<ChatFeatureHost, 'projects'>): BotRecord | null {
  return findProfileBot(host.projects);
}

/** The Bot a view works under: the shown session's live Bot, else the vault's default Bot. */
export function botOfProject(host: Pick<ChatFeatureHost, 'projects'>, projectId: string | undefined): BotRecord | null {
  const shown = host.projects.get(projectId);
  return isBotRecord(shown) && !shown.isArchived ? shown : findDefaultBot(host);
}

export function openBotMemory(host: BotUIHost, bot: BotRecord): void {
  new ProjectMemoryModal(host.app, { project: bot, memory: host.projects }).open();
}
