import { type App, Notice } from 'obsidian';

import type { ProfileBotRecord } from '@/core/bots/botChat';
import type { BotProfileFile, ProviderBotChats, ProviderBotProfiles } from '@/core/providers/bots/ProviderBotProfiles';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { t } from '@/i18n/i18n';
import type { TranslationKey } from '@/i18n/types';
import { TextFileEditorModal } from '@/shared/modals/TextFileEditorModal';

import { BotModelModal } from './BotModelModal';
import type { BotStatus, BotStatusReader } from './BotStatusBoard';

export interface BotProfileProvider {
  readonly providerId: string;
  readonly profiles: ProviderBotProfiles;
}

/** The first registered provider that hosts Bot profiles (Hermes), initialized on demand; null when there is none. */
export async function resolveBotProfileProvider(host: ProviderHost): Promise<BotProfileProvider | null> {
  for (const providerId of ProviderWorkspaceRegistry.getBotProfileProviderIds()) {
    await ProviderWorkspaceRegistry.ensureInitialized(host, providerId, 'bot-profiles');
    const profiles = ProviderWorkspaceRegistry.getServices(providerId)?.botProfiles;
    if (profiles) return { providerId, profiles };
  }
  return null;
}

/** The provider services of a profile Bot's own provider. */
export async function getBotProfiles(host: ProviderHost, bot: ProfileBotRecord): Promise<ProviderBotProfiles> {
  const { providerId } = bot.bot.profile;
  await ProviderWorkspaceRegistry.ensureInitialized(host, providerId, 'bot-profiles');
  const profiles = ProviderWorkspaceRegistry.getServices(providerId)?.botProfiles;
  if (!profiles) throw new Error(t('chat.bots.profile.unavailable'));
  return profiles;
}

/** A profile Bot's chats, whether its provider also lets Obssistant manage the Bot (Hermes) or not (Grok Bot). */
export async function getBotChats(host: ProviderHost, providerId: string): Promise<ProviderBotChats> {
  await ProviderWorkspaceRegistry.ensureInitialized(host, providerId, 'bot-chats');
  const services = ProviderWorkspaceRegistry.getServices(providerId);
  const chats = services?.botProfiles ?? services?.botChats;
  if (!chats) throw new Error(t('chat.bots.profile.unavailable'));
  return chats;
}

const FILE_LABELS: Record<BotProfileFile, { title: TranslationKey; desc: TranslationKey }> = {
  soul: { title: 'chat.bots.profile.soul', desc: 'chat.bots.profile.soulDesc' },
  memory: { title: 'chat.bots.profile.memory', desc: 'chat.bots.profile.memoryDesc' },
  user: { title: 'chat.bots.profile.user', desc: 'chat.bots.profile.userDesc' },
};

/** Opens one of the Bot's profile files (soul, memory, what it knows about the user) for editing. */
export function editBotProfileFile(
  host: { readonly app: App; readonly providerHost: ProviderHost },
  bot: ProfileBotRecord,
  file: BotProfileFile,
): void {
  const labels = FILE_LABELS[file];
  const profile = bot.bot.profile.name;
  new TextFileEditorModal(host.app, {
    title: t(labels.title, { name: bot.name }),
    description: t(labels.desc, { profile }),
    load: async () => (await getBotProfiles(host.providerHost, bot)).readFile(profile, file),
    save: async content => (await getBotProfiles(host.providerHost, bot)).writeFile(profile, file, content),
  }).open();
}

/** Picks the Bot's model from the providers its profile is signed in to; its status is checked again after. */
export function openBotModel(
  host: { readonly app: App; readonly providerHost: ProviderHost; readonly botStatus: BotStatusReader },
  bot: ProfileBotRecord,
): void {
  const profile = bot.bot.profile.name;
  new BotModelModal(host.app, {
    botName: bot.name,
    profile,
    load: async () => (await getBotProfiles(host.providerHost, bot)).readModels(profile),
    save: async (provider, model) => {
      await (await getBotProfiles(host.providerHost, bot)).setModel(profile, provider, model);
      void host.botStatus.check(bot.id);
    },
    setUpInTerminal: () => { setUpBotModelInTerminal(host, bot); },
  }).open();
}

/** Hermes' own interactive model and sign-in setup for the Bot's profile, in a terminal the user answers. */
export function setUpBotModelInTerminal(host: { readonly providerHost: ProviderHost }, bot: ProfileBotRecord): void {
  void getBotProfiles(host.providerHost, bot)
    .then(profiles => profiles.runModelSetupInTerminal(bot.bot.profile.name))
    .then(() => { new Notice(t('chat.bots.model.terminalOpened', { name: bot.name })); })
    .catch((error: unknown) => { new Notice(error instanceof Error ? error.message : String(error)); });
}

export type BotStatusTone = 'good' | 'warn' | 'bad' | 'muted';

export interface BotStatusPresentation {
  readonly tone: BotStatusTone;
  /** One line: what the roster shows on hover and reads out. */
  readonly label: string;
  /** The status asks the user to act. */
  readonly needsAttention: boolean;
  /** Hermes' model and sign-in setup is the fix. */
  readonly fixWithModelSetup: boolean;
}

const ATTENTION_LABELS: Record<NonNullable<BotStatus['attention']>['reason'], TranslationKey> = {
  'missing-config': 'chat.bots.status.missingConfig',
  'provider-auth': 'chat.bots.status.providerAuth',
  quota: 'chat.bots.status.quota',
  blocked: 'chat.bots.status.blocked',
};

/** How the roster shows a Bot's status, as Hermes Desktop's agent rows do; null before anything is known. */
export function presentBotStatus(status: BotStatus, profile: string): BotStatusPresentation | null {
  const health = status.profile;
  if (health?.kind === 'not-installed') return attention('bad', t('chat.bots.status.notInstalled'), false);
  if (health?.kind === 'missing') return attention('bad', t('chat.bots.status.missing', { profile }), false);
  if (health?.kind === 'no-model') return attention('warn', t('chat.bots.status.noModel'), true);
  if (health?.kind === 'signed-out') {
    return attention('warn', t('chat.bots.status.signedOut', { provider: health.provider }), true);
  }
  if (status.attention) {
    const reason = status.attention.reason;
    return attention('warn', t(ATTENTION_LABELS[reason]), reason === 'missing-config' || reason === 'provider-auth');
  }
  if (health?.kind === 'ready') {
    return { tone: 'good', label: t('chat.bots.status.ready', { model: health.model }), needsAttention: false, fixWithModelSetup: false };
  }
  if (health?.kind === 'unknown') {
    return { tone: 'muted', label: t('chat.bots.status.unknown', { message: health.message }), needsAttention: false, fixWithModelSetup: false };
  }
  return null;
}

function attention(tone: BotStatusTone, label: string, fixWithModelSetup: boolean): BotStatusPresentation {
  return { tone, label, needsAttention: true, fixWithModelSetup };
}
