/** @vitest-environment jsdom */

import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { createProjectsFake } from '@test/helpers/features/chat/ProjectsFake';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, waitFor, within } from '@testing-library/dom';

import type { ProfileBotRecord } from '@/core/bots/botChat';
import { getInstallationKey } from '@/core/device/InstallationKey';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { Conversation } from '@/core/types';
import type { ToolbarCallbacks } from '@/features/chat/composer/toolbar/types';
import { getSessionChatUIConfig, getSessionSettingsSnapshot, updateSessionReasoning } from '@/features/chat/sessions/sessionSettings';
import { resolveBlankTabReselection } from '@/features/chat/tabs/TabIdentity';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { hermesProviderRegistration } from '@/providers/hermes/registration';
import { HermesModelCatalog } from '@/providers/hermes/runtime/HermesModelCatalog';
import { getHermesProviderSettings, updateHermesProviderSettings } from '@/providers/hermes/settings';
import { EffortSelector } from '@/shared/toolbar/EffortSelector';
import { ModelSelector } from '@/shared/toolbar/ModelSelector';
import { ToolbarMenuGroup } from '@/shared/toolbar/ToolbarMenu';

HTMLElement.prototype.empty = function () { this.replaceChildren(); };
HTMLElement.prototype.addClass = function (...classes) { this.classList.add(...classes); };
HTMLElement.prototype.removeClass = function (...classes) { this.classList.remove(...classes); };
HTMLElement.prototype.hasClass = function (name) { return this.classList.contains(name); };
HTMLElement.prototype.toggleClass = function (classes, value) {
  for (const name of typeof classes === 'string' ? [classes] : classes) this.classList.toggle(name, value);
};

registerProviderModules([claudeProviderRegistration, hermesProviderRegistration]);

const mountedMenus: ToolbarMenuGroup[] = [];

afterEach(() => {
  for (const menus of mountedMenus.splice(0)) menus.destroy();
  document.body.replaceChildren();
});

const created = testDate({ hours: -1 }).getTime();
const firstBot: ProfileBotRecord = {
  id: 'bot-first', name: 'First', instructions: '', memoryPath: '.obssistant/bots/first/first.md',
  isPinned: true, isArchived: false, createdAt: created,
  bot: { title: '', description: '', profile: { providerId: 'hermes', name: 'first' } },
};
const helperBot: ProfileBotRecord = {
  id: 'bot-helper', name: 'Helper', instructions: '', memoryPath: '.obssistant/bots/helper/helper.md',
  isPinned: false, isArchived: false, createdAt: created,
  bot: { title: '', description: '', profile: { providerId: 'hermes', name: 'helper' } },
};

it('loads a Bot\'s own profile models into the in-chat model selector when opened', async () => {
  const settings: Record<string, unknown> = {
    model: '',
    settingsProvider: 'hermes',
    providerConfigs: { hermes: { enabled: true } },
  };
  updateHermesProviderSettings(settings, { profile: 'first' });

  const helperChat: Conversation = {
    id: 'helper-chat',
    providerId: 'hermes',
    projectId: helperBot.id,
    sessionId: 'helper-session',
    title: 'Bot Chat',
    messages: [],
    createdAt: created,
    lastActivityAt: created,
  };

  const controls: { selector?: ModelSelector; effort?: EffortSelector } = {};
  const providerFixture = await createProviderHostFixture({
    settings,
    overrides: {
      notifyProviderChatOptionsChanged: () => {
        controls.selector?.updateDisplay();
        controls.selector?.renderOptions();
        controls.effort?.updateDisplay();
      },
    },
  });
  const runtimeHost = providerFixture.host.getRuntimeHost('hermes');
  const loadMetadata = vi.fn(async (_signal?: AbortSignal, profile?: string) => {
    if (profile === 'helper') {
      return {
        currentModelId: 'anthropic:claude-haiku-5-5',
        models: [
          {
            displayName: 'Anthropic · claude-haiku-5-5',
            rawId: 'anthropic:claude-haiku-5-5',
            reasoningEfforts: [{ label: 'Low', value: 'low' }, { label: 'High', value: 'high' }],
          },
          {
            displayName: 'Anthropic · claude-sonnet-5-5',
            rawId: 'anthropic:claude-sonnet-5-5',
            reasoningEfforts: [{ label: 'High', value: 'high' }],
          },
        ],
      };
    }
    return {
      currentModelId: 'openai:gpt-5.5',
      models: [{ displayName: 'OpenAI · gpt-5.5', rawId: 'openai:gpt-5.5', reasoningEfforts: [] }],
    };
  });
  const catalog = new HermesModelCatalog(runtimeHost, { loadMetadata });
  onTestFinished(() => catalog.dispose());

  const chatHost = await createChatFeatureHost({
    settings: providerFixture.host.settings,
    projects: createProjectsFake([firstBot, helperBot]),
    getCommittedSettings: () => providerFixture.host.settings as never,
    getConversationSummary: id => (id === helperChat.id ? helperChat : null),
  });
  const tab = {
    conversationId: helperChat.id,
    providerId: 'hermes' as const,
    draftModel: null,
    identityRevision: 1,
    admitsConversationOperations: true,
    reasoningSelections: new Map<string, string>(),
    providerSelections: new Map<string, { permissionMode: string; serviceTier: string }>(),
  };

  const hostEl = document.body.createDiv();
  const menus = new ToolbarMenuGroup();
  mountedMenus.push(menus);
  const callbacks: ToolbarCallbacks = {
    getSettings: () => getSessionSettingsSnapshot(tab, chatHost),
    getUIConfig: () => getSessionChatUIConfig(tab, chatHost),
    getCapabilities: () => ({
      providerId: 'hermes',
      supportsNativeHistory: true,
      supportsEphemeralSessions: false,
      supportsRewind: false,
      supportsFork: true,
      supportsProviderCommands: true,
      supportsImageAttachments: true,
      reasoningControl: 'effort',
    }),
    onModelChange: async (model: string) => { helperChat.selectedModel = model; },
    onEffortLevelChange: async () => {},
    onServiceTierChange: async () => {},
    onPermissionModeChange: async () => {},
    onOpen: () => { void catalog.refreshProfile('helper', { force: true }); },
  };
  controls.selector = new ModelSelector(hostEl, callbacks, menus);
  controls.effort = new EffortSelector(controls.selector, callbacks);

  // Before discovery, the button asks to set up models.
  const button = within(hostEl).getByRole('button', { name: /Set up models/ });
  fireEvent.click(button);

  await waitFor(() => {
    expect(loadMetadata).toHaveBeenCalledWith(expect.any(AbortSignal), 'helper');
    expect(within(hostEl).getAllByRole('option', { name: /Anthropic · / }).map(el => el.textContent))
      .toEqual(['Anthropic · claude-haiku-5-5', 'Anthropic · claude-sonnet-5-5']);
  });
  expect(within(hostEl).getByRole('button', { name: /Anthropic · claude-haiku-5-5/ })).toBeTruthy();

  fireEvent.click(within(hostEl).getByRole('option', { name: 'Anthropic · claude-sonnet-5-5' }));
  await waitFor(() => {
    expect(helperChat.selectedModel).toBe('hermes/anthropic:claude-sonnet-5-5');
    expect(within(hostEl).getByRole('button', { name: /Anthropic · claude-sonnet-5-5/ })).toBeTruthy();
  });
});

it('shows the Bot\'s own model for a chat seeded with the connected profile\'s, and saves reasoning against it', async () => {
  const settings: Record<string, unknown> = {
    model: 'hermes/openai:gpt-5.5',
    settingsProvider: 'hermes',
    providerConfigs: { hermes: { enabled: true } },
  };
  const model = (rawId: string) => ({
    displayName: rawId, rawId, reasoningEfforts: [{ label: 'Low', value: 'low' }, { label: 'High', value: 'high' }],
  });
  updateHermesProviderSettings(settings, {
    profile: 'first',
    catalogsByHost: {
      [getInstallationKey()]: { defaultModelId: 'openai:gpt-5.5', models: [model('openai:gpt-5.5')], refreshedAt: 1 },
    },
    profileCatalogsByHost: {
      [getInstallationKey()]: {
        helper: {
          defaultModelId: 'anthropic:claude-haiku-5-5',
          models: [model('anthropic:claude-haiku-5-5'), model('anthropic:claude-sonnet-5-5')],
          refreshedAt: 1,
        },
      },
    },
  });
  const chat: Conversation = {
    id: 'seeded-chat', providerId: 'hermes', projectId: helperBot.id, sessionId: 'seeded-session', title: 'Bot Chat',
    selectedModel: 'hermes/openai:gpt-5.5', messages: [], createdAt: created, lastActivityAt: created,
  };
  const { host } = await createProviderHostFixture({ settings });
  const plugin = await createChatFeatureHost({
    settings: host.settings,
    projects: createProjectsFake([firstBot, helperBot]),
    getCommittedSettings: () => host.settings as never,
    getConversationSummary: id => (id === chat.id ? chat : null),
    mutateSettings: async mutate => { await mutate(host.settings as never); },
  });
  const tab = {
    conversationId: chat.id as string | null,
    providerId: 'hermes' as const,
    draftModel: null as string | null,
    identityRevision: 1,
    admitsConversationOperations: true,
    reasoningSelections: new Map<string, string>(),
    providerSelections: new Map<string, { permissionMode: string; serviceTier: string }>(),
    peekModel: { conversationController: { project: { projectId: helperBot.id } } },
  };

  expect(getSessionSettingsSnapshot(tab, plugin)).toMatchObject({
    model: 'hermes/anthropic:claude-haiku-5-5', followsBotModel: true,
  });
  await updateSessionReasoning(tab as never, plugin, 'high');
  expect(getHermesProviderSettings(host.settings).preferredReasoningByModel).toEqual({ 'anthropic:claude-haiku-5-5': 'high' });

  // A picked model is sent; the connected Bot's chat keeps its own.
  chat.selectedModel = 'hermes/anthropic:claude-sonnet-5-5';
  const picked = getSessionSettingsSnapshot(tab, plugin);
  expect(picked.model).toBe('hermes/anthropic:claude-sonnet-5-5');
  expect(picked.followsBotModel).toBeUndefined();
  const connected = { ...chat, projectId: firstBot.id, selectedModel: 'hermes/openai:gpt-5.5' };
  const kept = getSessionSettingsSnapshot(tab, plugin, connected as never);
  expect(kept.model).toBe('hermes/openai:gpt-5.5');
  expect(kept.followsBotModel).toBeUndefined();

  // A new chat's pick survives a model list refresh.
  const draft = { ...tab, conversationId: null, draftModel: 'hermes/anthropic:claude-sonnet-5-5' };
  expect(resolveBlankTabReselection(draft, plugin)).toBeNull();
});
