import { DEFAULT_CLAUDIAN_SETTINGS } from '@test/helpers/defaultSettings';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { testDate } from '@test/helpers/testClock';

import { ConversationRepository } from '@/app/conversations/ConversationRepository';
import { ConversationService } from '@/app/conversations/ConversationService';
import { NativeSessionArchiveSync } from '@/app/conversations/NativeSessionArchiveSync';
import type { ProfileBotRecord } from '@/core/bots/botChat';
import type { BotProfileSession, ProviderBotProfiles } from '@/core/providers/bots/ProviderBotProfiles';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { ProviderSessionArchive, ProviderWorkspaceServices } from '@/core/providers/types';
import type { Conversation, ProjectRecord } from '@/core/types';
import { syncProfileBotSessions } from '@/features/chat/bots/botActions';
import { BotSessionWatch } from '@/features/chat/bots/BotSessionWatch';
import { ConversationLifecycle } from '@/features/chat/conversation/ConversationLifecycle';
import type { SessionAttachment } from '@/features/chat/sessions/SessionRuntimePool';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { hermesProviderRegistration } from '@/providers/hermes/registration';

registerProviderModules([claudeProviderRegistration, hermesProviderRegistration]);

const earlier = testDate({ hours: -3 }).getTime();
const later = testDate({ hours: -1 }).getTime();

const bot: ProfileBotRecord = {
  id: 'bot', name: 'Obssistant', createdAt: earlier, updatedAt: earlier,
  bot: { title: '', description: '', profile: { providerId: 'hermes', name: 'obssistant' } },
} as unknown as ProfileBotRecord;

function conversation(id: string, sessionId: string, patch: Partial<Conversation> = {}): Conversation {
  return {
    id, providerId: 'hermes', title: id, sessionId, projectId: 'bot',
    createdAt: earlier, lastActivityAt: earlier, messages: [], ...patch,
  };
}

function session(sessionId: string, patch: Partial<BotProfileSession> = {}): BotProfileSession {
  return {
    sessionId, title: '', startedAt: earlier, lastActiveAt: earlier, messageCount: 2,
    isArchived: false, isPinned: false, ...patch,
  };
}

/** The real conversation store, lifecycle and native mirroring, with Hermes as a recording session archive. */
async function setup(read: ProviderBotProfiles['readSessions']) {
  const settings = structuredClone(DEFAULT_CLAUDIAN_SETTINGS);
  const repository = new ConversationRepository({
    providers: ProviderRegistry,
    providerSettings: ProviderSettingsCoordinator,
    getSettings: () => settings,
    getVaultPath: () => '/vault',
    persistence: {
      metadataReader: {} as never,
      saveMetadata: vi.fn().mockResolvedValue(undefined),
      deleteCurrentMetadata: vi.fn().mockResolvedValue(undefined),
      assignMetadataToDevice: vi.fn().mockResolvedValue(undefined),
    },
    onConversationDeleted: async () => undefined,
    projects: { get: id => (id === bot.id ? bot : null) },
  });
  const sentToHermes: string[] = [];
  const archive: ProviderSessionArchive = {
    setSessionsArchived: async (changes) => { sentToHermes.push(...changes.map(c => `archive ${c.conversation.sessionId}`)); },
    setSessionsPinned: async (changes) => { sentToHermes.push(...changes.map(c => `pin ${c.conversation.sessionId}`)); },
    renameSession: async (c) => { sentToHermes.push(`rename ${c.sessionId}`); },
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
    sessionMetadata: { ensureLoaded: async () => undefined, ensureAllLoaded: async () => undefined },
    pinnedLinkedContentPaths: {} as never,
    nativeSessionArchives: nativeSessions,
    onConversationListChanged: () => undefined,
  });
  const conversationLifecycle = new ConversationLifecycle({
    conversations,
    nativeSessions,
    projects: { get: () => null, setArchived: async () => undefined },
    sessions: { get: () => null, isRunning: () => false, retire: async () => undefined, whenSettled: async () => true },
    views: { getAllViews: () => [] },
  });

  const watchers = new Map<string, () => void>();
  const profiles = {
    readSessions: vi.fn(read),
    watchSessions: vi.fn((profile: string, onChange: () => void) => {
      watchers.set(profile, onChange);
      return () => { watchers.delete(profile); };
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
    providerHost,
    conversationLifecycle,
    getConversationList: () => conversations.getConversationList(),
    getConversationMetadata: (id: string) => conversations.getConversationMetadata(id),
    ensureConversationMetadataLoaded: (ids: readonly string[]) => conversations.ensureConversationMetadataLoaded(ids),
    createConversation: (options: Parameters<ConversationService['createConversation']>[0]) =>
      conversations.createConversation(options),
    renameConversation: (id: string, title: string) => conversations.renameConversation(id, title),
    updateConversation: (id: string, updates: Parameters<ConversationService['updateConversation']>[1]) =>
      conversations.updateConversation(id, updates),
  };
  return { repository, host, profiles, nativeSessions, sentToHermes, watchers };
}

it('applies renames, pins, archives, restores and deletes made in another Hermes app, without sending them back', async () => {
  const { repository, host, profiles, nativeSessions, sentToHermes } = await setup(async () => ({
    recent: [
      session('local-new', { title: 'Started in Desktop', lastActiveAt: later, isPinned: true }),
      session('local-empty', { messageCount: 0 }),
      session('local-archived-elsewhere', { isArchived: true }),
    ],
    known: new Map<string, BotProfileSession | null>([
      ['local-renamed', session('local-renamed', { title: 'Renamed in Desktop' })],
      ['local-archived', session('local-archived', { isArchived: true })],
      ['local-restored', session('local-restored')],
      ['local-pinned', session('local-pinned', { isPinned: true, lastActiveAt: later })],
      ['local-deleted', null],
      // Hermes has no title for it yet: the vault keeps its own.
      ['local-untitled', session('local-untitled')],
      // `local-unvouched` is absent: the store could not say, so it stays as it is.
    ]),
  }));
  repository.replaceAll([
    conversation('chat', 'local-bot', { title: 'Bot Chat' }),
    conversation('renamed', 'local-renamed', { title: 'Old title' }),
    conversation('archived', 'local-archived'),
    conversation('restored', 'local-restored', { isArchived: true }),
    conversation('pinned', 'local-pinned'),
    conversation('deleted', 'local-deleted'),
    conversation('untitled', 'local-untitled', { title: 'Vault title' }),
    conversation('unvouched', 'local-unvouched'),
    // Another provider's session under the Bot is not Hermes' to report on.
    conversation('claude', 'claude-1', { providerId: 'claude' }),
  ]);

  await syncProfileBotSessions(host, bot);
  await nativeSessions.whenSettled();

  // The Bot Chat is Hermes' own: never asked about, never changed here.
  expect(profiles.readSessions).toHaveBeenCalledWith('obssistant', [
    'local-renamed', 'local-archived', 'local-restored', 'local-pinned', 'local-deleted', 'local-untitled', 'local-unvouched',
  ]);
  const byId = (id: string) => repository.getMetadataSync(id);
  expect(byId('chat')).toMatchObject({ title: 'Bot Chat' });
  expect(byId('chat')?.isArchived).toBeFalsy();
  expect(byId('renamed')?.title).toBe('Renamed in Desktop');
  expect(byId('archived')?.isArchived).toBe(true);
  expect(byId('restored')?.isArchived).toBe(false);
  expect(byId('pinned')).toMatchObject({ isPinned: true, lastActivityAt: later });
  expect(byId('deleted')).toBeNull();
  expect(byId('untitled')?.title).toBe('Vault title');
  expect(byId('unvouched')).toMatchObject({ title: 'unvouched' });
  expect(byId('unvouched')?.isArchived).toBeFalsy();

  // Only the session started elsewhere with messages, and not archived there, gets a new view.
  const added = repository.list().filter(meta => !['chat', 'renamed', 'archived', 'restored', 'pinned', 'untitled', 'unvouched', 'claude'].includes(meta.id));
  expect(added.map(meta => byId(meta.id))).toEqual([
    expect.objectContaining({
      sessionId: 'local-new', title: 'Started in Desktop', projectId: 'bot', providerId: 'hermes', isPinned: true, lastActivityAt: later,
    }),
  ]);

  // Hermes already has every one of these changes.
  expect(sentToHermes).toEqual([]);
});

it('runs once more when asked during a sync, so a change made meanwhile is not missed', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let reads = 0;
  const { repository, host, profiles } = await setup(async () => {
    reads += 1;
    if (reads === 1) await held;
    return {
      recent: reads === 1 ? [] : [session('local-later', { title: 'Made meanwhile' })],
      known: new Map(),
    };
  });
  repository.replaceAll([conversation('chat', 'local-bot', { title: 'Bot Chat' })]);

  const first = syncProfileBotSessions(host, bot);
  await vi.waitFor(() => expect(profiles.readSessions).toHaveBeenCalledTimes(1));
  const second = syncProfileBotSessions(host, bot);
  const third = syncProfileBotSessions(host, bot);
  release();
  await Promise.all([first, second, third]);

  // Two requests during the held read collapse into one more read.
  expect(profiles.readSessions).toHaveBeenCalledTimes(2);
  expect(repository.list().map(meta => meta.title)).toContain('Made meanwhile');
});

it('watches each live Bot\'s profile while the plugin runs, syncing at once and on every change', async () => {
  const { repository, host, profiles, watchers } = await setup(async () => ({
    recent: [session('local-new', { title: 'Started in Desktop' })],
    known: new Map(),
  }));
  repository.replaceAll([conversation('chat', 'local-bot', { title: 'Bot Chat' })]);
  let bots: ProjectRecord[] = [bot, { ...bot, id: 'gone', isArchived: true }];
  const attachment = {} as SessionAttachment;
  const sessionRuntimes = {
    getAttachment: (id: string) => (id === 'chat' ? attachment : null),
    revalidate: vi.fn((_id: string, _attachment?: SessionAttachment) => null),
  };
  const watch = new BotSessionWatch({ ...host, projects: { list: () => bots }, sessionRuntimes });
  onTestFinished(() => { watch.dispose(); });

  watch.refresh();
  // What changed while Obsidian was closed shows at once; an archived Bot is not watched.
  await vi.waitFor(() => expect(repository.list().map(meta => meta.title)).toContain('Started in Desktop'));
  expect([...watchers.keys()]).toEqual(['obssistant']);
  expect(profiles.readSessions).toHaveBeenCalledTimes(1);

  watch.refresh();
  watchers.get('obssistant')!();
  await vi.waitFor(() => expect(profiles.readSessions).toHaveBeenCalledTimes(2));
  expect(profiles.watchSessions).toHaveBeenCalledTimes(1);
  // Each sync checks the Bot's open chats (only those), so a turn taken in Desktop is loaded into the open view.
  await vi.waitFor(() => expect(sessionRuntimes.revalidate).toHaveBeenCalledTimes(2));
  expect(sessionRuntimes.revalidate).toHaveBeenCalledWith('chat', attachment);
  expect(sessionRuntimes.revalidate.mock.calls.every(([id]) => id === 'chat')).toBe(true);

  // A Bot that goes is no longer watched.
  bots = [];
  watch.refresh();
  expect(watchers.size).toBe(0);
});
