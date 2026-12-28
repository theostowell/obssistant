/** @vitest-environment jsdom */
import { axe } from '@test/helpers/accessibility';
import { createFeatureHostFixture } from '@test/helpers/FeatureHostFixture';
import { controlChangeSettled } from '@test/helpers/ObsidianHost';
import { createObsidianPlugin, mountSettingTab } from '@test/helpers/ObsidianSettingsHost';
import { fireEvent, within } from '@testing-library/dom';

import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { ClaudianSettings } from '@/core/types';
import { ClaudianSettingTab } from '@/features/settings/ClaudianSettings';
import { t } from '@/i18n/i18n';
import { BUILT_IN_PROVIDER_MODULES } from '@/providers';

registerProviderModules(BUILT_IN_PROVIDER_MODULES);

afterEach(async () => {
  await ProviderWorkspaceRegistry.disposeInitialized();
  document.body.replaceChildren();
});

async function openSettings(overrides: Partial<ClaudianSettings> = {}) {
  const fixture = await createFeatureHostFixture({
    settings: { enableAutoTitleGeneration: false, providerConfigs: { hermes: { enabled: true } }, ...overrides },
    providerOverrides: { getResolvedProviderCliPath: async () => null },
  });
  const container = document.body.createEl('main');
  const tab = new ClaudianSettingTab(fixture.host.app, createObsidianPlugin(fixture.host.app), fixture.host);
  const dispose = mountSettingTab(tab, container);
  onTestFinished(async () => { dispose(); await fixture.dispose(); });
  return { ...fixture, container, ui: within(container) };
}

it('talks only about Hermes, in General, Hermes and Advanced tabs, without the controls Hermes ignores', async () => {
  const { ui, container } = await openSettings();
  const tabs = Array.from(container.querySelectorAll('.claudian-settings-tabs button'), button => button.textContent);
  expect(tabs).toEqual([t('settings.tabs.general'), t('settings.tabs.hermes'), t('settings.tabs.advanced')]);

  for (const id of ['hermes', 'advanced'] as const) {
    fireEvent.click(ui.getByRole('button', { name: t(`settings.tabs.${id}`) }));
  }
  await ui.findByRole('button', { name: t('settings.hermes.update') });
  await ui.findByRole('textbox', { name: t('settings.hermes.profile.name') });
  const text = container.textContent ?? '';
  for (const harness of ['Claude Code', 'Codex', 'OpenCode', 'Grok', 'Antigravity', 'DeepSeek', 'Skills']) {
    expect(text).not.toContain(harness);
  }
  for (const hidden of ['settings.userName.name', 'settings.systemPrompt.name', 'settings.sharedEnvironment.name'] as const) {
    expect(ui.queryByRole('textbox', { name: t(hidden) })).toBeNull();
  }
  // With Hermes the only agent, it cannot be switched off, and each Bot's files live on its own page.
  expect(ui.queryByRole('switch', { name: t('settings.providerEnablement.name', { provider: 'Hermes' }) })).toBeNull();
  expect(ui.queryByRole('button', { name: t('chat.bots.profile.menuSoul') })).toBeNull();
  expect(ui.getByRole('textbox', { name: t('settings.hermes.environment.name') })).toBeDefined();
  expect(ui.getByRole('textbox', { name: t('settings.navMappings.name') })).toBeDefined();
  expect(ui.getByRole('switch', { name: t('settings.allowPluginAPIActions.name') })).toBeDefined();
  expect(await axe(container)).toHaveNoViolations();
});

it('shows auto-archive only while Sessions are on, after the choice commits', async () => {
  const { ui, settingsStorage } = await openSettings({ enableSessions: false });
  expect(ui.queryByRole('combobox', { name: t('settings.sessionAutoArchiveAfter.name') })).toBeNull();
  const sessions = ui.getByRole('switch', { name: t('settings.bots.sessions.name') });
  fireEvent.click(sessions);
  await controlChangeSettled(sessions);
  expect((await settingsStorage.load()).enableSessions).toBe(true);
  expect(ui.getByRole('combobox', { name: t('settings.sessionAutoArchiveAfter.name') })).toBeDefined();
});

it('keeps a shared environment in view while it holds anything, since Hermes still receives it', async () => {
  const { ui } = await openSettings({ sharedEnvironmentVariables: 'HTTPS_PROXY=http://proxy:8080' });
  const shared = ui.getByRole<HTMLTextAreaElement>('textbox', { name: t('settings.sharedEnvironment.name') });
  expect(shared.value).toBe('HTTPS_PROXY=http://proxy:8080');
});

it('reports why Hermes could not be updated', async () => {
  const { ui, container } = await openSettings();
  fireEvent.click(ui.getByRole('button', { name: t('settings.tabs.hermes') }));
  fireEvent.click(await ui.findByRole('button', { name: t('settings.hermes.update') }));
  const status = container.querySelector('.claudian-hermes-status')!;
  await vi.waitFor(() => {
    expect(status.textContent).toBe(t('settings.hermes.updateFailed', { message: 'Hermes is not installed.' }));
  });
});

it('saves the approval mode new Hermes chats start in, as the chat toolbar does, leaving other providers\' alone', async () => {
  const { ui, settingsStorage, settings } = await openSettings({
    settingsProvider: 'hermes', permissionMode: 'yolo', savedProviderPermissionMode: { hermes: 'yolo', claude: 'normal' },
  });
  const mode = ui.getByRole<HTMLSelectElement>('combobox', { name: t('settings.approvalMode.name') });
  expect(Array.from(mode.options, option => [option.value, option.text])).toEqual([
    ['normal', 'Ask'], ['acceptEdits', 'Accept edits'], ['yolo', 'YOLO'],
  ]);
  expect(mode.value).toBe('yolo');
  fireEvent.change(mode, { target: { value: 'acceptEdits' } });
  await controlChangeSettled(mode);
  expect(mode.value).toBe('acceptEdits');
  expect(settings.permissionMode).toBe('acceptEdits');
  expect((await settingsStorage.load()).savedProviderPermissionMode).toEqual({ hermes: 'acceptEdits', claude: 'normal' });
  expect(await axe(mode.closest<HTMLElement>('.setting-item')!)).toHaveNoViolations();
});
