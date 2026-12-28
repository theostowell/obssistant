/** @vitest-environment jsdom */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { fireEvent, waitFor, within } from '@testing-library/dom';

import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { ProviderSettingsTabRenderHandle } from '@/core/providers/types';
import type { ClaudianSettings } from '@/core/types';
import { t } from '@/i18n/i18n';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import {
  createHermesWorkspaceServices,
  type HermesWorkspaceServices,
} from '@/providers/hermes/app/HermesWorkspaceServices';
import { hermesProviderRegistration } from '@/providers/hermes/registration';
import { getHermesProviderSettings } from '@/providers/hermes/settings';
import { hermesSettingsTabRenderer } from '@/providers/hermes/ui/HermesSettingsTab';

registerProviderModules([claudeProviderRegistration, hermesProviderRegistration]);

let fixture: Awaited<ReturnType<typeof createProviderHostFixture>>;
let workspace: HermesWorkspaceServices;
let container: HTMLElement;
let renderer: ProviderSettingsTabRenderHandle | undefined;
let cliPath: string | null;
let persist: ReturnType<typeof vi.fn<(settings: ClaudianSettings) => Promise<void>>>;

beforeEach(async () => {
  cliPath = null;
  persist = vi.fn(async () => undefined);
  fixture = await createProviderHostFixture({
    beforePersist: persist,
    overrides: { getResolvedProviderCliPath: async () => cliPath },
  });
  workspace = await createHermesWorkspaceServices(fixture.host);
  ProviderWorkspaceRegistry.setServices('hermes', workspace);
  container = document.body.createDiv();
});

afterEach(async () => {
  renderer?.dispose();
  renderer = undefined;
  await workspace.dispose();
  ProviderWorkspaceRegistry.setServices('hermes', undefined);
  await fixture.dispose();
  container.remove();
  vi.restoreAllMocks();
});

function render(): void {
  const rendered = hermesSettingsTabRenderer.render(container, {
    notifyProviderModelOptionsChanged: vi.fn(),
    plugin: fixture.host,
  });
  if (!rendered) throw new Error('Hermes settings must expose cleanup');
  renderer = rendered;
}

function checkButton(): HTMLButtonElement {
  return within(container).getByRole('button', { name: t('settings.hermes.check') }) as HTMLButtonElement;
}

function statusText(): string {
  return container.querySelector('.claudian-hermes-status')?.textContent ?? '';
}

/** A fake `hermes` that answers `--version` and `acp --check`, so no real installation is needed. */
async function fakeHermes(): Promise<string> {
  const file = path.join(fixture.vault.root, 'hermes');
  await fs.writeFile(file, [
    '#!/bin/sh',
    'for arg in "$@"; do',
    '  if [ "$arg" = "--check" ]; then echo "Hermes ACP check OK"; exit 0; fi',
    'done',
    'echo "1.0.0"',
    '',
  ].join('\n'), { mode: 0o755 });
  return file;
}

it('shows the connection and profile, with no model selection', () => {
  render();

  expect(within(container).getByRole('button', { name: t('settings.hermes.check') })).toBeTruthy();
  expect(within(container).getByRole('button', { name: t('settings.hermes.install') })).toBeTruthy();
  expect(within(container).getByRole('switch', { name: t('settings.providerEnablement.name', { provider: 'Hermes' }) })).toBeTruthy();
  expect(within(container).getByRole('textbox', { name: t('settings.hermes.profile.name') })).toBeTruthy();
  expect(container.querySelector('.claudian-provider-model-picker')).toBeNull();
});

it('reports a missing installation without connecting', async () => {
  render();
  fireEvent.click(checkButton());

  await waitFor(() => expect(statusText()).toBe(t('settings.hermes.notInstalled')));
  expect(getHermesProviderSettings(fixture.settings).enabled).toBe(false);
  expect(persist).not.toHaveBeenCalled();
});

it('verifies the ACP server, connects Hermes and persists enablement', async () => {
  cliPath = await fakeHermes();
  render();
  fireEvent.click(checkButton());

  await waitFor(() => expect(getHermesProviderSettings(fixture.settings).enabled).toBe(true));
  await waitFor(() => expect(statusText()).toBe(t('settings.hermes.ready')));
  expect(persist).toHaveBeenCalled();
});
