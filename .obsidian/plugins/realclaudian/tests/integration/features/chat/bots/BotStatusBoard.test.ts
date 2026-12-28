import { createProjectsFake, projectRecord } from '@test/helpers/features/chat/ProjectsFake';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';

import type { BotProfileStatus, ProviderBotProfiles } from '@/core/providers/bots/ProviderBotProfiles';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { ProviderWorkspaceServices } from '@/core/providers/types';
import type { ConversationMetadataSnapshot } from '@/core/types';
import { presentBotStatus } from '@/features/chat/bots/botProfiles';
import { BotStatusBoard, classifyBotFailure } from '@/features/chat/bots/BotStatusBoard';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { hermesProviderRegistration } from '@/providers/hermes/registration';

registerProviderModules([claudeProviderRegistration, hermesProviderRegistration]);

const bot = projectRecord({
  id: 'bot', name: 'Obssistant', bot: { title: '', description: '', profile: { providerId: 'hermes', name: 'obssistant' } },
});

async function setup(statuses: BotProfileStatus[]) {
  const readStatus = vi.fn(async () => statuses.shift() ?? { kind: 'ready', provider: 'anthropic', model: 'claude-sonnet-5-5' } as const);
  ProviderWorkspaceRegistry.clear();
  ProviderWorkspaceRegistry.register('hermes', {
    providesBotProfiles: true,
    initialize: () => Promise.reject(new Error('the test seeds Hermes services directly')),
  });
  ProviderWorkspaceRegistry.setServices('hermes', {
    botProfiles: { readStatus } as unknown as ProviderBotProfiles,
  } as unknown as ProviderWorkspaceServices);
  onTestFinished(async () => {
    await ProviderWorkspaceRegistry.disposeInitialized();
    ProviderWorkspaceRegistry.clear();
    for (const registration of [claudeProviderRegistration, hermesProviderRegistration]) {
      ProviderWorkspaceRegistry.register(registration.id, registration.workspace);
    }
  });
  const projects = createProjectsFake([bot, projectRecord({ id: 'plain', name: 'Plain project' })]);
  const conversations = new Map<string, Pick<ConversationMetadataSnapshot, 'projectId'>>([
    ['bot-chat', { projectId: 'bot' }],
    ['side', { projectId: 'bot' }],
    ['elsewhere', { projectId: 'plain' }],
  ]);
  const { host: providerHost } = await createProviderHostFixture();
  const onChanged = vi.fn();
  const board = new BotStatusBoard({
    providerHost,
    projects,
    getConversationMetadata: id => (conversations.get(id) ?? null) as ConversationMetadataSnapshot | null,
    onChanged,
  });
  onTestFinished(() => { board.dispose(); });
  const shown = () => presentBotStatus(board.get('bot'), 'obssistant');
  return { board, readStatus, onChanged, projects, shown };
}

it('shows a Bot as ready once its profile is checked, and why it needs attention when it is not', async () => {
  const { board, readStatus, shown } = await setup([{ kind: 'no-model' }]);
  expect(shown()).toBeNull();

  board.refresh();
  await vi.waitFor(() => expect(board.get('bot').profile).toEqual({ kind: 'no-model' }));
  expect(shown()).toMatchObject({ tone: 'warn', needsAttention: true, fixWithModelSetup: true });
  // Only profile Bots are checked.
  expect(readStatus).toHaveBeenCalledWith('obssistant');
  expect(readStatus).toHaveBeenCalledTimes(1);

  // Fixed in Terminal, then checked again.
  await board.check('bot');
  expect(shown()).toEqual({
    tone: 'good', label: 'Ready · claude-sonnet-5-5', needsAttention: false, fixWithModelSetup: false,
  });
});

it('marks a Bot from its failed turns, ignores transient failures, and clears on the next good turn', async () => {
  const { board, shown, onChanged } = await setup([]);
  await board.check('bot');
  onChanged.mockClear();

  board.noteTurn('side', 'Provider error: 429 Too Many Requests');
  board.noteTurn('elsewhere', 'Insufficient credits: payment required');
  expect(board.get('bot').attention).toBeNull();
  expect(onChanged).not.toHaveBeenCalled();

  board.noteTurn('side', 'Error code: 402 - Your credit balance is too low (insufficient balance)');
  expect(board.get('bot').attention).toMatchObject({ reason: 'quota' });
  expect(shown()).toMatchObject({ tone: 'warn', label: 'Needs attention: quota or balance used up', needsAttention: true });
  expect(onChanged).toHaveBeenCalled();

  // A failure also checks the profile again; a passing check does not clear a quota problem.
  await board.check('bot');
  expect(board.get('bot').attention).toMatchObject({ reason: 'quota' });

  board.noteTurn('bot-chat', null);
  expect(board.get('bot').attention).toBeNull();
  expect(shown()).toMatchObject({ tone: 'good' });
});

it('forgets a Bot that goes', async () => {
  const { board, projects } = await setup([]);
  await board.check('bot');
  board.noteTurn('side', 'Hermes could not run this turn. Check that the selected model has a working provider (run `hermes model` in a terminal), then try again.');
  expect(board.get('bot').attention).toMatchObject({ reason: 'missing-config' });

  projects.remove('bot');
  board.refresh();
  expect(board.get('bot')).toEqual({ profile: null, attention: null });
});

it.each([
  ['No LLM provider configured. Run `hermes model`', 'missing-config'],
  ['Error code: 401 - invalid x-api-key', 'provider-auth'],
  ['Request was blocked by the safety system', 'blocked'],
  ['Upstream server error (502)', null],
  ['Request timed out', null],
  ['Something unexpected happened', null],
] as const)('classifies "%s" as %s', (error, reason) => {
  expect(classifyBotFailure(error)).toBe(reason);
});
