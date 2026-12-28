/** @vitest-environment jsdom */
import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { DEFAULT_CLAUDIAN_SETTINGS } from '@test/helpers/defaultSettings';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { fireEvent, screen, within } from '@testing-library/dom';
import { App } from 'obsidian';

import { ConversationRepository } from '@/app/conversations/ConversationRepository';
import { ConversationService } from '@/app/conversations/ConversationService';
import { NativeSessionArchiveSync } from '@/app/conversations/NativeSessionArchiveSync';
import { ProjectService } from '@/app/projects/ProjectService';
import { ProjectStore } from '@/app/projects/ProjectStore';
import { isProfileBot } from '@/core/bots/botChat';
import type { ProviderBotProfiles } from '@/core/providers/bots/ProviderBotProfiles';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { ProviderSessionArchive, ProviderWorkspaceServices } from '@/core/providers/types';
import { deleteBotWithProfile, duplicateBot, syncProfileBots } from '@/features/chat/bots/botRoster';
import { ConversationLifecycle } from '@/features/chat/conversation/ConversationLifecycle';
import { t } from '@/i18n/i18n';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { hermesProviderRegistration } from '@/providers/hermes/registration';

registerProviderModules([claudeProviderRegistration, hermesProviderRegistration]);

afterEach(() => { document.body.replaceChildren(); });

/**
 * Two Hermes Bots in the real project store, with sessions in the real conversation store, lifecycle and native
 * mirroring. Hermes' profiles are a recording fake: what the CLI does to profiles is covered by `HermesBotProfiles`.
 */
async function setup() {
  const vault = await DesktopVault.create();
  const projects = new ProjectService([], { store: new ProjectStore(vault.files), memory: vault.files });
  onTestFinished(() => projects.dispose());
  const createBot = async (name: string, profile: string) => {
    const record = await projects.create({
      name, instructions: '', memoryPath: `.obssistant/bots/${profile}/${profile}.md`,
      bot: { title: `${name} title`, description: `${name} helps.`, profile: { providerId: 'hermes', name: profile } },
    });
    if (!isProfileBot(record)) throw new Error('Expected a profile Bot');
    return record;
  };
  const main = await createBot('Obssistant', 'obssistant');
  const helper = await createBot('Helper', 'helper');

  const settings = structuredClone(DEFAULT_CLAUDIAN_SETTINGS);
  const repository = new ConversationRepository({
    providers: ProviderRegistry,
    providerSettings: ProviderSettingsCoordinator,
    getSettings: () => settings,
    getVaultPath: () => vault.root,
    persistence: {
      metadataReader: {} as never,
      saveMetadata: async () => undefined,
      deleteCurrentMetadata: async () => undefined,
      assignMetadataToDevice: async () => undefined,
    },
    onConversationDeleted: async () => undefined,
    projects,
  });
  const sentToHermes: string[] = [];
  const archive: ProviderSessionArchive = {
    setSessionsArchived: async (changes) => { sentToHermes.push(...changes.map(c => `archive ${c.conversation.sessionId}`)); },
    deleteSession: async (c) => { sentToHermes.push(`delete ${c.sessionId}`); },
  };
  const nativeSessions = new NativeSessionArchiveSync({
    getConversation: id => repository.getMetadataSync(id),
    getSessionArchive: async () => archive,
    onFailure: (_id, error) => { throw error; },
    onControlFailure: (_id, error) => { throw error; },
  });
  const conversations = new ConversationService({
    repository,
    projects,
    sessionMetadata: { ensureLoaded: async () => undefined, ensureAllLoaded: async () => undefined },
    pinnedLinkedContentPaths: {} as never,
    nativeSessionArchives: nativeSessions,
    onConversationListChanged: () => undefined,
  });
  const running = new Set<string>();
  const conversationLifecycle = new ConversationLifecycle({
    conversations,
    nativeSessions,
    projects,
    sessions: { get: () => null, isRunning: id => running.has(id), retire: async () => undefined, whenSettled: async () => true },
    views: { getAllViews: () => [] },
  });
  const helperChat = await conversations.createConversation({ providerId: 'hermes', sessionId: 'helper-bot-chat', projectId: helper.id });
  const helperSide = await conversations.createConversation({ providerId: 'hermes', sessionId: 'helper-side', projectId: helper.id });
  const mainChat = await conversations.createConversation({ providerId: 'hermes', sessionId: 'main-bot-chat', projectId: main.id });

  const profileCalls: string[] = [];
  const profiles = {
    duplicateProfile: vi.fn(async (source: string, description: string) => {
      profileCalls.push(`duplicate ${source} ${description}`);
      return `${source}-2`;
    }),
    deleteProfile: vi.fn(async (profile: string, fallback: string | null) => {
      // The Bot's views are gone first: none may hold the profile while Hermes deletes it.
      const left = conversations.getConversationList().filter(conversation => conversation.projectId === helper.id);
      profileCalls.push(`delete ${profile} → ${fallback ?? 'none'} with ${left.length} views left`);
    }),
  } as unknown as ProviderBotProfiles;
  ProviderWorkspaceRegistry.clear();
  ProviderWorkspaceRegistry.register('hermes', {
    providesBotProfiles: true,
    initialize: () => Promise.reject(new Error('the test seeds Hermes services directly')),
  });
  ProviderWorkspaceRegistry.setServices('hermes', { botProfiles: profiles } as unknown as ProviderWorkspaceServices);
  onTestFinished(async () => {
    await ProviderWorkspaceRegistry.disposeInitialized();
    ProviderWorkspaceRegistry.clear();
    for (const registration of [claudeProviderRegistration, hermesProviderRegistration]) {
      ProviderWorkspaceRegistry.register(registration.id, registration.workspace);
    }
  });
  const { host: providerHost } = await createProviderHostFixture();
  const host = {
    app: new App(),
    projects,
    providerHost,
    conversationLifecycle,
    getConversationList: () => conversations.getConversationList(),
  };
  const ids = () => conversations.getConversationList().map(conversation => conversation.id).sort();
  return { host, main, helper, helperChat, helperSide, mainChat, profileCalls, sentToHermes, nativeSessions, ids, running };
}

function answer(button: string) {
  const dialog = screen.getByRole('dialog', { name: t('common.confirm') });
  fireEvent.click(within(dialog).getByRole('button', { name: button }));
}

it('copies a Bot as a new Bot on a copy of its profile, keeping its title and description', async () => {
  const { host, helper } = await setup();

  await duplicateBot(host, helper);

  const copy = host.projects.list().find(project => project.name === t('chat.bots.duplicate.name', { name: 'Helper' }));
  expect(copy?.bot).toEqual({
    title: 'Helper title', description: 'Helper helps.', profile: { providerId: 'hermes', name: 'helper-2' },
  });
  expect(copy?.memoryPath).toBe('.obssistant/bots/helper-2/helper-2.md');
});

it('deletes a Bot with its profile only once confirmed, closing its views first and mirroring nothing per session', async () => {
  const { host, helper, main, mainChat, profileCalls, sentToHermes, nativeSessions, ids } = await setup();
  const before = ids();

  const cancelled = deleteBotWithProfile(host, helper);
  answer(t('common.cancel'));
  await cancelled;
  expect(ids()).toEqual(before);
  expect(profileCalls).toEqual([]);

  const deleted = deleteBotWithProfile(host, helper);
  const dialog = screen.getByRole('dialog', { name: t('common.confirm') });
  expect(within(dialog).getByText(/Hermes profile “helper”/)).toBeTruthy();
  answer(t('chat.bots.delete.action'));
  await deleted;
  await nativeSessions.whenSettled();

  expect(ids()).toEqual([mainChat.id]);
  // The profile goes whole; the Bot that stays takes over as the connected profile.
  expect(profileCalls).toEqual(['delete helper → obssistant with 0 views left']);
  expect(sentToHermes).toEqual([]);
  expect(host.projects.list().map(project => project.id)).toEqual([main.id]);
});

it('refuses to delete a Bot while one of its sessions is working, changing nothing', async () => {
  const { host, helper, helperSide, profileCalls, ids, running } = await setup();
  const before = ids();
  running.add(helperSide.id);

  const attempt = deleteBotWithProfile(host, helper);
  answer(t('chat.bots.delete.action'));
  await expect(attempt).rejects.toThrow(t('chat.bots.delete.running', { name: 'Helper' }));
  expect(ids()).toEqual(before);
  expect(profileCalls).toEqual([]);
  expect(host.projects.get(helper.id)).not.toBeNull();
});

it('gives every reachable profile a Bot with Hermes\' look, and copies pictures only when they change', async () => {
  const { host } = await setup();
  const files = new Map<string, string | ArrayBuffer>();
  const adapter = {
    exists: async (path: string) => files.has(path) || [...files.keys()].some(key => key.startsWith(`${path}/`)),
    read: async (path: string) => String(files.get(path)),
    write: async (path: string, data: string) => { files.set(path, data); },
    writeBinary: async (path: string, data: ArrayBuffer) => { files.set(path, data); },
    remove: async (path: string) => { files.delete(path); },
    mkdir: async () => undefined,
  };
  Object.assign(host.app.vault, { adapter });
  const profiles = ProviderWorkspaceRegistry.getServices('hermes')!.botProfiles!;
  const row = { description: '', hidden: false, pinned: false, avatarRevision: null };
  let revision = 'png:1';
  Object.assign(profiles, {
    listProfiles: async () => [
      { ...row, profile: 'obssistant', title: 'Already here' },
      { ...row, profile: 'default', title: '' },
      { ...row, profile: 'default@vps', title: 'Obssistant', description: 'The CEO.', pinned: true, avatarRevision: revision },
      { ...row, profile: 'job-search@vps', title: 'Job Search', hidden: true },
    ],
    readAvatar: vi.fn(async () => new Uint8Array([1, 2, 3])),
  });

  await expect(syncProfileBots(host)).resolves.toBe(3);
  const bots = host.projects.list().filter(isProfileBot);
  const byProfile = (name: string) => bots.find(bot => bot.bot.profile.name === name);
  expect(byProfile('default')).toMatchObject({ name: 'Obssistant', isPinned: false });
  expect(byProfile('default@vps')).toMatchObject({ name: 'Obssistant (vps)', isPinned: true, bot: { description: 'The CEO.' } });
  expect(byProfile('job-search@vps')).toMatchObject({ name: 'Job Search', bot: { hidden: true } });
  expect(files.get('.obssistant/bots/default@vps/avatar.rev')).toBe('png:1');

  await expect(syncProfileBots(host)).resolves.toBe(0);
  expect(profiles.readAvatar).toHaveBeenCalledTimes(1);
  revision = 'png:2';
  await syncProfileBots(host);
  expect(profiles.readAvatar).toHaveBeenCalledTimes(2);
});

it('adds no Bot from this computer to a vault that has none from here', async () => {
  const { host } = await setup();
  for (const bot of host.projects.list().filter(isProfileBot)) await host.projects.delete(bot.id);
  const row = { title: '', description: '', hidden: false, pinned: false, avatarRevision: null };
  Object.assign(host.app.vault, { adapter: { exists: async () => false } });
  Object.assign(ProviderWorkspaceRegistry.getServices('hermes')!.botProfiles!, {
    listProfiles: async () => [{ ...row, profile: 'default' }, { ...row, profile: 'default@vps' }],
  });
  await syncProfileBots(host);
  expect(host.projects.list().filter(isProfileBot).map(bot => bot.bot.profile.name)).toEqual(['default@vps']);
});

it('still adds one provider\'s Bots when another\'s cannot be read', async () => {
  const { host } = await setup();
  const listing = { profile: 'agent-1', title: 'Personal', description: '', hidden: false, pinned: false, avatarRevision: null };
  Object.assign(ProviderWorkspaceRegistry.getServices('hermes')!.botProfiles!, {
    listProfiles: async () => { throw new Error('Hermes is not installed'); },
  });
  ProviderWorkspaceRegistry.register('grokbot', {
    providesChatOnlyBots: true,
    initialize: () => Promise.reject(new Error('the test seeds the services directly')),
  });
  ProviderWorkspaceRegistry.setServices('grokbot', {
    botChats: { listProfiles: async () => [listing] },
  } as unknown as ProviderWorkspaceServices);
  Object.assign(host.app.vault, { adapter: { exists: async () => false } });

  await expect(syncProfileBots(host)).resolves.toBe(1);
  await expect(syncProfileBots(host)).resolves.toBe(0);
  expect(host.projects.list().filter(isProfileBot).find(bot => bot.bot.profile.providerId === 'grokbot'))
    .toMatchObject({ name: 'Personal', bot: { profile: { name: 'agent-1' } } });
});
