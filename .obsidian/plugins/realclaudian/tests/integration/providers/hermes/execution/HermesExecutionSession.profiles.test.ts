import { DEFAULT_CLAUDIAN_SETTINGS } from '@test/helpers/defaultSettings';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { HermesNativeProcess, HermesProfiles } from '@test/helpers/providers/hermes/HermesNativeProcess';
import { testDate } from '@test/helpers/testClock';
import spawn from 'cross-spawn';

import { ConversationRepository } from '@/app/conversations/ConversationRepository';
import type { ProfileBotRecord } from '@/core/bots/botChat';
import type {
  ProviderExecutionEvent, ProviderExecutionRequest, ProviderExecutionSession, ProviderSessionConfig,
} from '@/core/execution';
import { withModelProfile } from '@/core/providers/models/modelScope';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { Conversation } from '@/core/types';
import { createConversationExecutionBinding } from '@/features/chat/sessions/sessionExecution';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { HermesProbe } from '@/providers/hermes/app/HermesProbe';
import { HermesExecutionBackend } from '@/providers/hermes/execution/HermesExecutionBackend';
import { hermesModelPolicy } from '@/providers/hermes/HermesModelPolicy';
import { HermesConversationHistoryService } from '@/providers/hermes/history/HermesConversationHistoryService';
import { hermesProviderRegistration } from '@/providers/hermes/registration';
import { HermesModelCatalog } from '@/providers/hermes/runtime/HermesModelCatalog';
import { updateHermesProviderSettings } from '@/providers/hermes/settings';

vi.mock('cross-spawn', () => ({ default: vi.fn() }));

registerProviderModules([claudeProviderRegistration, hermesProviderRegistration]);

const created = testDate({ hours: -2 }).getTime();
/** The second Bot: its own Hermes profile, signed in to a provider the connected profile is not. */
const helper = {
  id: 'helper', name: 'Helper', instructions: '', memoryPath: '.obssistant/bots/helper/helper.md',
  isPinned: false, isArchived: false, createdAt: created,
  bot: { title: '', description: '', profile: { providerId: 'hermes', name: 'helper' } },
} satisfies ProfileBotRecord;

let spawned: HermesNativeProcess[] = [];
const sessions: ProviderExecutionSession[] = [];

afterEach(async () => {
  await Promise.all(sessions.splice(0).map(session => session.dispose()));
  spawned = [];
  vi.mocked(spawn).mockReset();
});

/** Hermes connected to the first Bot's profile, which the vault's earlier conversations belong to. */
async function setup() {
  const profiles = new HermesProfiles();
  profiles.add('first', ['openai:gpt-5.5', 'openai:gpt-5.5-mini'], ['first-earlier']);
  profiles.add('helper', ['anthropic:claude-haiku-5-5']);
  vi.mocked(spawn).mockImplementation((_command, args) => {
    const peer = new HermesNativeProcess(args ?? [], profiles, 'first');
    spawned.push(peer);
    return peer.child;
  });
  const { host } = await createProviderHostFixture({
    overrides: { getResolvedProviderCliPath: async () => 'hermes' },
    settings: { providerConfigs: { hermes: { enabled: true } } },
  });
  updateHermesProviderSettings(host.settings, { profile: 'first' });
  const settings = structuredClone(DEFAULT_CLAUDIAN_SETTINGS);
  const repository = new ConversationRepository({
    providers: ProviderRegistry,
    providerSettings: ProviderSettingsCoordinator,
    getSettings: () => settings,
    getVaultPath: () => host.workingDirectory,
    persistence: {
      metadataReader: {} as never,
      saveMetadata: async () => undefined,
      deleteCurrentMetadata: async () => undefined,
      assignMetadataToDevice: async () => undefined,
    },
    onConversationDeleted: async () => undefined,
    projects: { get: id => (id === helper.id ? helper : null) },
  });
  const backend = new HermesExecutionBackend(host.getRuntimeHost('hermes'));
  const probe = new HermesProbe(host.getRuntimeHost('hermes'));
  onTestFinished(() => probe.dispose());
  // The profile store's revision of a session, as the bridge reads it: only the profile that holds it answers.
  const revisions = {
    readSessionRevision: async (sessionId: string, profile?: string) =>
      (profiles.stores.get(profile ?? 'first')?.sessions.has(sessionId) ? `${profile}:${sessionId}` : null),
  };
  const history = new HermesConversationHistoryService(() => probe, () => revisions);
  const run = async (conversation: Conversation, model: string, extra: Partial<ProviderSessionConfig> = {}) => {
    const session = backend.createSession({
      ...extra,
      interactionPort: { askUserQuestion: vi.fn(), dismissInteraction: vi.fn(), requestApproval: vi.fn() },
      lifecycle: 'persistent',
      nativePersistence: 'enabled',
      resumeSeed: createConversationExecutionBinding(conversation).resumeSeed,
      workingDirectory: host.workingDirectory!,
    });
    sessions.push(session);
    const events: ProviderExecutionEvent[] = [];
    for await (const event of session.execute(request(model)).events) events.push(event);
    return { events, peer: spawned.at(-1)! };
  };
  return { profiles, repository, run, history, vault: host.workingDirectory! };
}

function request(model: string): ProviderExecutionRequest {
  return {
    configuration: {
      model: `hermes/${model}`,
      permissionMode: 'normal',
      systemInstructions: { instructions: '', kind: 'main-agent' },
    },
    input: [{ text: 'Hello', type: 'text' }],
    signal: new AbortController().signal,
    toolPolicy: { kind: 'provider-default' },
  };
}

const outcome = (events: readonly ProviderExecutionEvent[]) => events.at(-1)?.type;

it('runs a Bot\'s conversation on the Bot\'s own profile, whichever profile Hermes is connected to', async () => {
  const { profiles, repository, run } = await setup();

  // A new conversation under the second Bot, as its draft becomes one on the first message.
  const conversation = await repository.create({ providerId: 'hermes', projectId: helper.id });
  // The model menu offers the connected profile's models; the helper's profile keeps its own.
  const { events, peer } = await run(conversation, 'openai:gpt-5.5');

  expect(peer.profile).toBe('helper');
  expect(outcome(events)).toBe('turn_completed');
  expect(peer.prompts).toHaveLength(1);
  expect([...profiles.stores.get('helper')!.sessions]).toEqual([peer.prompts[0].sessionId]);
  expect(profiles.stores.get('first')!.sessions.has(peer.prompts[0].sessionId)).toBe(false);
  expect(profiles.stores.get('helper')!.model).toBe('anthropic:claude-haiku-5-5');
  expect(peer.configRequests.filter(change => change.configId === 'model')).toEqual([]);
});

it('resumes a conversation from before Bots had their own profiles on the connected profile, and refuses a model it lacks', async () => {
  const { profiles, repository, run } = await setup();
  const earlier = await repository.create({ providerId: 'hermes', sessionId: 'first-earlier' });

  const switched = await run(earlier, 'openai:gpt-5.5-mini');
  expect(switched.peer.profile).toBe('first');
  expect(switched.peer.loadRequests).toEqual(['first-earlier']);
  expect(outcome(switched.events)).toBe('turn_completed');
  expect(profiles.stores.get('first')!.model).toBe('openai:gpt-5.5-mini');

  // On the connected profile the menu is the profile's own, so a model it lacks is an error, not ignored.
  const refused = await run(earlier, 'anthropic:claude-haiku-5-5');
  expect(outcome(refused.events)).toBe('execution_error');
  expect(refused.peer.prompts).toEqual([]);
});

it('opens a session Hermes Desktop started without the Obsidian session tools, which Hermes refuses there', async () => {
  const { profiles, repository, run } = await setup();
  profiles.stores.get('first')!.desktopSessions = new Set(['first-earlier']);
  const earlier = await repository.create({ providerId: 'hermes', sessionId: 'first-earlier' });
  const sessionTools = { list: vi.fn(), send: vi.fn(), read: vi.fn() };

  const { events, peer } = await run(earlier, 'openai:gpt-5.5', { sessionTools });
  expect(outcome(events)).toBe('turn_completed');
  expect(peer.loadRequests).toEqual(['first-earlier', 'first-earlier']);
  expect(peer.loadMcpServers).toEqual([0]);
  expect(peer.prompts).toHaveLength(1);
});

it('reads and forks a Bot\'s conversation on the Bot\'s own profile', async () => {
  const { profiles, repository, run, history, vault } = await setup();
  const conversation = await repository.create({ providerId: 'hermes', projectId: helper.id });
  const { peer } = await run(conversation, 'anthropic:claude-haiku-5-5');
  const sessionId = peer.prompts[0].sessionId;
  const bound = { ...conversation, sessionId };

  await history.hydrateConversationHistory(bound, vault);
  expect(spawned.at(-1)!.profile).toBe('helper');
  expect(spawned.at(-1)!.loadRequests).toEqual([sessionId]);
  // Its revision, which marks an open view stale after a turn in another app, is read from the same profile.
  expect(await history.readNativeHistoryRevision(bound)).toBe(`helper:${sessionId}`);

  const forkState = await history.buildForkProviderState(sessionId, 'latest', bound.providerState, vault);
  expect(spawned.at(-1)!.profile).toBe('helper');
  // The fork is a session of the same profile, and runs there too.
  const fork = await repository.create({ providerId: 'hermes' });
  const forked = await run({ ...fork, providerState: forkState }, 'anthropic:claude-haiku-5-5');
  expect(forked.peer.profile).toBe('helper');
  expect(forked.peer.loadRequests).toEqual([forked.peer.prompts[0].sessionId]);
  expect(profiles.stores.get('helper')!.sessions.size).toBe(2);
});

it('deletes the session an auxiliary request made once it is done, and keeps a chat\'s', async () => {
  const { profiles, run, vault } = await setup();
  const deleted: (string | null)[] = [];
  const { host } = await createProviderHostFixture({
    overrides: { getResolvedProviderCliPath: async () => 'hermes' },
    settings: { providerConfigs: { hermes: { enabled: true } } },
  });
  updateHermesProviderSettings(host.settings, { profile: 'first' });
  const backend = new HermesExecutionBackend(host.getRuntimeHost('hermes'), {
    deleteSession: async binding => { deleted.push(binding.sessionId); },
  });
  const auxiliary = backend.createSession({
    interactionPort: { askUserQuestion: vi.fn(), dismissInteraction: vi.fn(), requestApproval: vi.fn() },
    lifecycle: 'ephemeral',
    nativePersistence: 'enabled',
    workingDirectory: vault,
  });
  const events: ProviderExecutionEvent[] = [];
  for await (const event of auxiliary.execute(request('openai:gpt-5.5')).events) events.push(event);
  expect(outcome(events)).toBe('turn_completed');
  const sessionId = spawned.at(-1)!.prompts[0].sessionId;
  expect(profiles.stores.get('first')!.sessions.has(sessionId)).toBe(true);
  expect(deleted).toEqual([]);

  await auxiliary.dispose();
  await vi.waitFor(() => expect(deleted).toEqual([sessionId]));

  // A chat's own session is never deleted by closing it.
  const chat = await run({ id: 'chat', providerId: 'hermes', title: '', createdAt: created, lastActivityAt: created, messages: [], sessionId: null }, 'openai:gpt-5.5');
  expect(outcome(chat.events)).toBe('turn_completed');
  await Promise.all(sessions.splice(0).map(session => session.dispose()));
  expect(deleted).toEqual([sessionId]);
});

it('discovers and merges each Bot profile\'s models into its own catalog without overwriting the connected profile', async () => {
  const { host } = await createProviderHostFixture({
    overrides: { getResolvedProviderCliPath: async () => 'hermes' },
    settings: { providerConfigs: { hermes: { enabled: true } } },
  });
  updateHermesProviderSettings(host.settings, { profile: 'first' });
  const profiles = new HermesProfiles();
  profiles.add('first', ['openai:gpt-5.5', 'openai:gpt-5.5-mini']);
  profiles.add('helper', ['anthropic:claude-haiku-5-5', 'anthropic:claude-sonnet-5-5']);
  vi.mocked(spawn).mockImplementation((_command, args) => {
    const peer = new HermesNativeProcess(args ?? [], profiles, 'first');
    spawned.push(peer);
    return peer.child;
  });

  const runtimeHost = host.getRuntimeHost('hermes');
  const probe = new HermesProbe(runtimeHost);
  const catalog = new HermesModelCatalog(runtimeHost, probe);
  onTestFinished(async () => {
    catalog.dispose();
    await probe.dispose();
  });

  const connectedResult = await catalog.refreshProfile('first');
  expect(connectedResult.changed).toBe(true);
  expect(hermesModelPolicy.getModelOptions(withModelProfile(host.settings, 'first')).map(o => o.value))
    .toEqual(['hermes/openai:gpt-5.5', 'hermes/openai:gpt-5.5-mini']);

  const helperResult = await catalog.refreshProfile('helper');
  expect(helperResult.changed).toBe(true);
  // Connected profile catalog stays intact.
  expect(hermesModelPolicy.getModelOptions(host.settings).map(o => o.value))
    .toEqual(['hermes/openai:gpt-5.5', 'hermes/openai:gpt-5.5-mini']);
  // Helper Bot gets its own profile's models.
  expect(hermesModelPolicy.getModelOptions(withModelProfile(host.settings, 'helper')).map(o => o.value))
    .toEqual(['hermes/anthropic:claude-haiku-5-5', 'hermes/anthropic:claude-sonnet-5-5']);
  expect(spawned.map(peer => peer.profile)).toEqual(['first', 'helper']);

  // Live session for helper updates only helper's catalog.
  const backend = new HermesExecutionBackend(runtimeHost, { modelSink: catalog });
  const session = backend.createSession({
    interactionPort: { askUserQuestion: vi.fn(), dismissInteraction: vi.fn(), requestApproval: vi.fn() },
    lifecycle: 'persistent',
    nativePersistence: 'enabled',
    resumeSeed: { providerState: { profile: 'helper' } },
    workingDirectory: host.workingDirectory!,
  });
  sessions.push(session);
  profiles.add('helper', ['anthropic:claude-opus-5-5']);
  const events = session.execute(request('anthropic:claude-opus-5-5')).events;
  const collected: ProviderExecutionEvent[] = [];
  for await (const event of events) collected.push(event);
  expect(outcome(collected)).toBe('turn_completed');
  await vi.waitFor(() => {
    expect(hermesModelPolicy.getModelOptions(withModelProfile(host.settings, 'helper')).map(o => o.value))
      .toEqual(['hermes/anthropic:claude-opus-5-5']);
  });
  expect(hermesModelPolicy.getModelOptions(host.settings).map(o => o.value))
    .toEqual(['hermes/openai:gpt-5.5', 'hermes/openai:gpt-5.5-mini']);
});
