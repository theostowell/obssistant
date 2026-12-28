import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { ConversationMeta, ProjectReader, ProjectRecord } from '@/core/types';

/**
 * The exact title that marks a Bot's canonical conversation, as in Hermes Bot Mode. A Bot Chat is found by this title
 * among the Bot's member sessions, never through a stored session pointer, so archiving it retires it and the next
 * open starts a fresh one.
 */
export const BOT_CHAT_TITLE = 'Bot Chat';

/** Hidden vault folder that holds each Bot's own files, such as its memory. */
export const BOTS_STORAGE_PATH = '.obssistant/bots';

export type BotRecord = ProjectRecord & { readonly bot: NonNullable<ProjectRecord['bot']> };

export function isBotRecord(project: ProjectRecord | null | undefined): project is BotRecord {
  return !!project?.bot;
}

/** A Bot that is a provider profile (Hermes): the provider owns its soul, memory and sessions. */
export type ProfileBotRecord = BotRecord & { readonly bot: { readonly profile: NonNullable<BotRecord['bot']['profile']> } };

export function isProfileBot(project: ProjectRecord | null | undefined): project is ProfileBotRecord {
  return isBotRecord(project) && !!project.bot.profile;
}

/**
 * A Bot that lives in its provider's own app (Grok Bot): it has its one Bot Chat and nothing to set up or start here.
 */
export function isChatOnlyBot(project: ProjectRecord | null | undefined): boolean {
  return isProfileBot(project)
    && ProviderWorkspaceRegistry.getChatOnlyBotProviderIds().includes(project.bot.profile.providerId);
}

/**
 * The machine a Bot's profile lives on: the remote's name for a profile key `<profile>@<remote>`, '' for this device
 * (and for a Bot that isn't a profile).
 */
export function botMachine(bot: BotRecord): string {
  const key = bot.bot.profile?.name ?? '';
  const at = key.lastIndexOf('@');
  return at < 0 ? '' : key.slice(at + 1);
}

/**
 * The vault's main Bot that is a provider profile, if it has one: the first one pinned to the top of the Bots list,
 * else the first one listed, preferring Bots that are not hidden, Obssistant's own agent over chat-only Bots, and a
 * server's Bots over this computer's.
 */
export function findProfileBot(projects: Pick<ProjectReader, 'list'>): ProfileBotRecord | null {
  const live = projects.list().filter((project): project is ProfileBotRecord => isProfileBot(project) && !project.isArchived);
  const rank = (bot: ProfileBotRecord) => (
    (isChatOnlyBot(bot) ? 8 : 0) + (bot.bot.hidden ? 4 : 0) + (bot.isPinned ? 0 : 2) + (botMachine(bot) ? 0 : 1)
  );
  return live.reduce<ProfileBotRecord | null>((best, bot) => (!best || rank(bot) < rank(best) ? bot : best), null);
}

/** The memory path offered for a new Bot: `.obssistant/bots/<name-slug>/memory.md`. */
export function defaultBotMemoryPath(name: string): string {
  return `${BOTS_STORAGE_PATH}/${slugifyBotName(name)}/memory.md`;
}

type BotChatCandidate = Pick<ConversationMeta, 'id' | 'title' | 'projectId' | 'isArchived' | 'lastActivityAt'>;

/**
 * The Bot's live canonical conversation: its non-archived member titled `BOT_CHAT_TITLE`. With several (a synced
 * device, an earlier version), the most recently active one wins.
 */
export function findBotChat<T extends BotChatCandidate>(conversations: readonly T[], botId: string): T | null {
  let best: T | null = null;
  for (const conversation of conversations) {
    if (conversation.projectId !== botId || conversation.isArchived || conversation.title !== BOT_CHAT_TITLE) continue;
    if (!best || activityOf(conversation) > activityOf(best)) best = conversation;
  }
  return best;
}

/** Whether this conversation is its Bot's canonical chat (the composer reroutes `/new` there to `/compact`). */
export function isBotChat(
  conversation: Pick<ConversationMeta, 'title' | 'projectId' | 'isArchived'> | null | undefined,
  project: ProjectRecord | null | undefined,
): boolean {
  return !!conversation && isBotRecord(project) && conversation.projectId === project.id
    && !conversation.isArchived && conversation.title === BOT_CHAT_TITLE;
}

function activityOf(conversation: BotChatCandidate): number {
  return conversation.lastActivityAt;
}

function slugifyBotName(name: string): string {
  const slug = name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .slice(0, 48)
    .replace(/[\uD800-\uDBFF]$/, '')
    .replace(/^-+|-+$/g, '');
  return slug || 'bot';
}
