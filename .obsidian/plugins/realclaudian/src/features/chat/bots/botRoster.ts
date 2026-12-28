import { Notice } from 'obsidian';

import { noteBotAvatarsChanged, profileBotAvatarPath } from '@/core/bots/botAvatarImage';
import { botMachine, findProfileBot, isChatOnlyBot, isProfileBot, type ProfileBotRecord } from '@/core/bots/botChat';
import type { BotProfileListing, ProviderBotChats } from '@/core/providers/bots/ProviderBotProfiles';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { t } from '@/i18n/i18n';
import { confirm } from '@/shared/modals/ConfirmModal';

import { getBotChats, getBotProfiles, resolveBotProfileProvider } from './botProfiles';

/** What Hermes Desktop's roster actions need: the Bots, their sessions, and the provider that hosts their profiles. */
export type BotRosterHost = Pick<
  ChatFeatureHost,
  'app' | 'projects' | 'providerHost' | 'getConversationList' | 'conversationLifecycle'
>;

/** The note a profile Bot keeps in the vault, beside its other files. */
export function profileBotNotePath(profile: string): string {
  return `.obssistant/bots/${profile}/${profile}.md`;
}

/**
 * Gives every profile the provider can reach (here and on the user's other machines) a Bot, so no agent is hidden
 * unless the provider hides it. A new Bot takes its name, description, pin and hidden flag from the provider's roster;
 * after that they are the vault's. Every Bot's picture follows the provider's. Returns how many Bots were added.
 * This computer's profiles are left out until the user chooses it (`addThisComputer`): from then on the vault has a Bot
 * from here, and new ones join it.
 */
export async function syncProfileBots(host: BotRosterHost): Promise<number> {
  let added = 0;
  for (const providerId of [
    ...ProviderWorkspaceRegistry.getBotProfileProviderIds(),
    ...ProviderWorkspaceRegistry.getChatOnlyBotProviderIds(),
  ]) {
    // A provider that can't be reached doesn't keep the others' Bots away; the next sync tries it again.
    added += await syncProviderBots(host, providerId).catch(() => 0);
  }
  return added;
}

/** `syncProfileBots` for one provider; rejects when its bots can't be read. */
export async function syncProviderBots(
  host: Pick<BotRosterHost, 'app' | 'projects' | 'providerHost'>,
  providerId: string,
  { addThisComputer = false } = {},
): Promise<number> {
  const profiles = await getBotChats(host.providerHost, providerId);
  const usesThisComputer = addThisComputer || !ProviderWorkspaceRegistry.getBotProfileProviderIds().includes(providerId)
    || hasBotsFrom(host.projects, '');
  const listings = (await profiles.listProfiles?.() ?? []).filter(({ profile }) => usesThisComputer || profile.includes('@'));
  const adapter = host.app.vault.adapter;
  let avatarsChanged = false;
  for (const listing of listings) {
    avatarsChanged = await syncAvatar(adapter, profiles, listing).catch(() => false) || avatarsChanged;
  }
  if (avatarsChanged) noteBotAvatarsChanged();
  const bots = host.projects.list().filter(isProfileBot).filter(bot => bot.bot.profile.providerId === providerId);
  const known = new Set(bots.map(bot => bot.bot.profile.name));
  const names = new Set(bots.map(bot => bot.name));
  let added = 0;
  for (const listing of listings) {
    if (known.has(listing.profile)) continue;
    const [profileName, remote] = listing.profile.split('@');
    // A fresh Hermes has one unnamed profile, called `default`.
    let name = listing.title.trim() || (profileName === 'default' ? 'Obssistant' : profileName);
    // Two machines' default profiles are often both "Obssistant": say which one this is.
    if (names.has(name) && remote) name = `${name} (${remote})`;
    names.add(name);
    const record = await host.projects.create({
      name,
      instructions: '',
      memoryPath: profileBotNotePath(listing.profile),
      bot: {
        title: '',
        description: listing.description.trim(),
        profile: { providerId, name: listing.profile },
        ...(listing.hidden ? { hidden: true } : {}),
      },
    });
    if (listing.pinned) await host.projects.setPinned(record.id, true);
    added++;
  }
  return added;
}

/** Copies the profile's picture when the provider's changed since the last copy; a profile without one has none. */
async function syncAvatar(
  adapter: BotRosterHost['app']['vault']['adapter'],
  profiles: ProviderBotChats,
  listing: BotProfileListing,
): Promise<boolean> {
  const imagePath = profileBotAvatarPath(listing.profile);
  const revisionPath = imagePath.replace(/\.png$/, '.rev');
  const stored = await adapter.exists(revisionPath) ? (await adapter.read(revisionPath)).trim() : null;
  if (stored === listing.avatarRevision) return false;
  if (listing.avatarRevision === null) {
    if (await adapter.exists(imagePath)) await adapter.remove(imagePath);
    await adapter.remove(revisionPath);
    return true;
  }
  const bytes = await profiles.readAvatar?.(listing.profile);
  if (!bytes) return false;
  const folder = imagePath.slice(0, imagePath.lastIndexOf('/'));
  if (!await adapter.exists(folder)) await adapter.mkdir(folder);
  await adapter.writeBinary(imagePath, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  await adapter.write(revisionPath, listing.avatarRevision);
  return true;
}

/** Whether the vault has a Bot that lives on this machine: a server's name, or '' for this computer. */
export function hasBotsFrom(projects: Pick<BotRosterHost['projects'], 'list'>, machine: string): boolean {
  return botsFrom(projects, machine).length > 0;
}

/** The vault's Bots on one machine, chat-only ones aside. */
export function botsFrom(projects: Pick<BotRosterHost['projects'], 'list'>, machine: string): ProfileBotRecord[] {
  return projects.list().filter(isProfileBot).filter(bot => !isChatOnlyBot(bot) && botMachine(bot) === machine);
}

/** Stops using a server, or this computer (''): its Bots and their views leave the vault. Hermes keeps everything. */
export async function disconnectMachine(host: BotRosterHost, machine: string): Promise<void> {
  const provider = await resolveBotProfileProvider(host.providerHost);
  if (!provider) throw new Error(t('chat.bots.profile.unavailable'));
  const bots = botsFrom(host.projects, machine);
  const ids = new Set(bots.map(bot => bot.id));
  await removeBots(host, bots, host.getConversationList().filter(({ projectId }) => !!projectId && ids.has(projectId)));
  const next = findProfileBot(host.projects);
  await provider.profiles.disconnect(machine, next && !isChatOnlyBot(next) ? next.bot.profile.name : null);
}

/** Takes a chat-only provider's Bots out of the vault, with their views. The bots and their chats stay in its app. */
export async function removeProviderBots(host: BotRosterHost, providerId: string): Promise<void> {
  const bots = host.projects.list().filter(isProfileBot).filter(bot => bot.bot.profile.providerId === providerId);
  await removeBots(host, bots, host.getConversationList().filter(conversation => conversation.providerId === providerId));
}

async function removeBots(
  host: BotRosterHost,
  bots: readonly ProfileBotRecord[],
  views: ReturnType<BotRosterHost['getConversationList']>,
): Promise<void> {
  for (const bot of bots) {
    if (views.some(view => view.projectId === bot.id && host.conversationLifecycle.isRunning(view.id))) {
      throw new Error(t('chat.bots.delete.running', { name: bot.name }));
    }
  }
  await host.conversationLifecycle.adoptNativeChanges(views.map(view => ({ conversationId: view.id, deleted: true })));
  for (const bot of bots) await host.projects.delete(bot.id);
}

/**
 * Copies the Bot, as Hermes Desktop's "Duplicate": a new profile cloned from its own (config, soul and skills, not its
 * sessions), named "<name> (copy)" until the user renames it.
 */
export async function duplicateBot(host: BotRosterHost, bot: ProfileBotRecord): Promise<void> {
  const profiles = await getBotProfiles(host.providerHost, bot);
  const working = new Notice(t('chat.bots.duplicate.working', { name: bot.name }), 0);
  try {
    const profile = await profiles.duplicateProfile(bot.bot.profile.name, bot.bot.description);
    const name = t('chat.bots.duplicate.name', { name: bot.name });
    await host.projects.create({
      name,
      instructions: '',
      memoryPath: profileBotNotePath(profile),
      bot: {
        title: bot.bot.title,
        description: bot.bot.description,
        profile: { providerId: bot.bot.profile.providerId, name: profile },
      },
    });
    new Notice(t('chat.bots.duplicate.done', { name }));
  } finally {
    working.hide();
  }
}

/**
 * Deletes the Bot and its Hermes profile for good, as Hermes Desktop's "Delete Bot": its soul, memory, skills and
 * every session, the Bot Chat included. The vault's views of its sessions go with it.
 */
export async function deleteBotWithProfile(host: BotRosterHost, bot: ProfileBotRecord): Promise<void> {
  const confirmed = await confirm(
    host.app,
    t('chat.bots.delete.confirm', { name: bot.name, profile: bot.bot.profile.name }),
    t('chat.bots.delete.action'),
  );
  if (!confirmed) return;
  const members = host.getConversationList().filter(conversation => conversation.projectId === bot.id);
  if (members.some(member => host.conversationLifecycle.isRunning(member.id))) {
    throw new Error(t('chat.bots.delete.running', { name: bot.name }));
  }
  const profiles = await getBotProfiles(host.providerHost, bot);
  // The views close first, stopping their Hermes processes: one still attached would hold the profile while Hermes
  // deletes it. Nothing is sent to Hermes for them, since the whole profile goes next.
  await host.conversationLifecycle.adoptNativeChanges(members.map(member => ({ conversationId: member.id, deleted: true })));
  // Conversations that predate per-Bot profiles run on the connected profile; another Bot's takes its place.
  const fallback = host.projects.list().find((project): project is ProfileBotRecord => (
    isProfileBot(project) && project.id !== bot.id && !project.isArchived
    && project.bot.profile.providerId === bot.bot.profile.providerId
  ))?.bot.profile.name ?? null;
  await profiles.deleteProfile(bot.bot.profile.name, fallback);
  await host.projects.delete(bot.id);
  new Notice(t('chat.bots.delete.done', { name: bot.name }));
}
