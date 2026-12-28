import * as fs from 'node:fs';
import * as path from 'node:path';

import { normalizeConfiguredCLIPath } from '@/core/process/cliPath';
import { resolveExecutionTarget } from '@/core/process/execution-target/ExecutionTargetResolver';
import { runProcessProbe } from '@/core/process/ProcessProbe';
import { probeTargetCLIInstallation } from '@/core/providers/cli/TargetCLIInstallationProbe';
import { getRuntimeEnvironmentText } from '@/core/providers/providerEnvironment';
import { DEFAULT_INSTALLATION_SETTINGS } from '@/core/providers/settings/InstallationSettings';
import { HERMES_PROVIDER_ICON } from '@/shared/icons';
import { TextFileEditorModal } from '@/shared/modals/TextFileEditorModal';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { type CLIInstallationSettingControl, renderCLIInstallationSetting } from '@/shared/settings/CLIInstallationSetting';

import { ProviderSettingsCoordinator } from '../../../core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from '../../../core/providers/ProviderWorkspaceRegistry';
import type {
  ProviderSettingsTabRenderer,
  ProviderSettingsTabRendererContext,
  ProviderSettingsTabRenderHandle,
} from '../../../core/providers/types';
import type { ClaudianSettings } from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { renderEnvironmentSettingsSection } from '../../../shared/settings/EnvironmentSettingsSection';
import type { ProviderEnablementSettingOptions } from '../../../shared/settings/ProviderEnablementSetting';
import { renderLastEnabledProviderWarning } from '../../../shared/settings/ProviderModelEnablementWarning';
import type { HermesWorkspaceServices } from '../app/HermesWorkspaceServices';
import { normalizeHermesProfile } from '../config';
import { buildHermesACPArgs } from '../runtime/HermesExecutionContext';
import { buildHermesRuntimeEnv } from '../runtime/HermesRuntimeEnvironment';
import { getHermesProviderSettings, HERMES_PROVIDER_ID, updateHermesProviderSettings } from '../settings';
import { HermesInstallModal } from './HermesInstallModal';

const DISPLAY_NAME = 'Hermes';

/**
 * Obssistant's backend is one agent, so the panel shows the connection and leaves models, memory and skills to Hermes.
 * The Obssistant settings show it in two parts: the connection on the Hermes tab, the default profile and environment
 * on the Advanced tab. Each Bot's files and model are on its own page, so only the whole panel keeps them.
 */
export const hermesSettingsTabRenderer: ProviderSettingsTabRenderer = {
  render(container, context): ProviderSettingsTabRenderHandle {
    const showConnection = context.part !== 'advanced';
    const showAdvanced = context.part !== 'connection';
    const wholePanel = context.part === undefined;
    let disposed = false;
    const installation = showConnection
      ? renderConnection(container, context, wholePanel, () => disposed)
      : null;
    if (showAdvanced) renderAdvanced(container, context, wholePanel);

    return {
      refresh: () => { void installation?.refresh(); },
      dispose: () => { disposed = true; },
    };
  },
};

/** Installation, its check, and the buttons that install and update Hermes. */
function renderConnection(
  container: HTMLElement,
  context: ProviderSettingsTabRendererContext,
  wholePanel: boolean,
  isDisposed: () => boolean,
): CLIInstallationSettingControl {
  const settingsBag = context.plugin.settings as unknown as Record<string, unknown>;
  const hostnameKey = context.plugin.storage.installationKey;
  const workspace = getHermesWorkspaceServices();
  const hostCwd = () => context.plugin.workingDirectory ?? process.cwd();
  const profile = () => getHermesProviderSettings(settingsBag).profile;
  const isEnabled = () => getHermesProviderSettings(settingsBag).enabled;

  container.createEl('p', {
    cls: 'setting-item-description',
    text: t('settings.hermes.description'),
  });

  const enablement: Omit<ProviderEnablementSettingOptions, 'container' | 'description'> = {
    getValue: isEnabled,
    name: t('settings.providerEnablement.name', { provider: DISPLAY_NAME }),
    onChange: async (enabled) => {
      if (!ProviderSettingsCoordinator.canApplyProviderEnablement(settingsBag, HERMES_PROVIDER_ID, enabled)) {
        lastProviderWarning.showFor();
        return;
      }
      let accepted = true;
      await context.plugin.runProviderExecutionTransition(
        [HERMES_PROVIDER_ID],
        async () => context.plugin.mutateSettings((settings) => {
          accepted = ProviderSettingsCoordinator.applyProviderEnablement(settings, HERMES_PROVIDER_ID, enabled);
        }),
      );
      if (accepted) lastProviderWarning.hide();
      else lastProviderWarning.showFor();
      context.notifyProviderModelOptionsChanged(HERMES_PROVIDER_ID);
    },
  };

  const installationContainer = container.createDiv();
  const lastProviderWarning = renderLastEnabledProviderWarning(container);
  // With Hermes the only agent, it cannot be switched off; checking the installation connects it.
  const installation = renderCLIInstallationSetting({
    cliName: DISPLAY_NAME,
    container: installationContainer,
    ...(wholePanel ? { enablement } : {}),
    getValue: () => {
      const current = getHermesProviderSettings(settingsBag);
      return current.cliPathsByHost[hostnameKey] ?? current.cliPath ?? '';
    },
    icon: HERMES_PROVIDER_ICON,
    inspect: async () => {
      const config = getHermesProviderSettings(settingsBag);
      const command = await context.plugin.getResolvedProviderCliPath(HERMES_PROVIDER_ID);
      const environmentText = getRuntimeEnvironmentText(settingsBag, HERMES_PROVIDER_ID);
      return probeTargetCLIInstallation({
        args: ['--version'],
        command,
        configuredPath: config.cliPathsByHost[hostnameKey] || config.cliPath,
        env: buildHermesRuntimeEnv(environmentText, command ?? ''),
        hostCwd: hostCwd(),
        target: resolveExecutionTarget({ settings: DEFAULT_INSTALLATION_SETTINGS }),
      });
    },
    name: t('settings.cliPath.genericName'),
    onChange: async (value) => {
      const cliPathsByHost = { ...getHermesProviderSettings(settingsBag).cliPathsByHost };
      if (value) cliPathsByHost[hostnameKey] = value;
      else delete cliPathsByHost[hostnameKey];
      await context.plugin.applyProviderRuntimeSettings(
        [HERMES_PROVIDER_ID],
        (settings: ClaudianSettings) => { updateHermesProviderSettings(settings, { cliPath: '', cliPathsByHost }); },
        () => workspace.cliResolver.reset(),
      );
      context.notifyProviderModelOptionsChanged(HERMES_PROVIDER_ID);
    },
    placeholder: '~/.local/bin/hermes',
    renderDetails: details => {
      details.createEl('p', {
        cls: 'setting-item-description',
        text: t('settings.hermes.cliPathHint'),
      });
    },
    validate: validateCLIPath,
  });

  const connection = container.createDiv({ cls: 'claudian-hermes-connection' });
  const status = connection.createDiv({
    attr: { 'aria-live': 'polite', role: 'status' },
    cls: 'claudian-hermes-status',
  });
  const buttons = connection.createDiv({ cls: 'claudian-hermes-buttons' });
  const checkButton = buttons.createEl('button', {
    attr: { type: 'button' },
    cls: 'mod-cta',
    text: t('settings.hermes.check'),
  });
  const installButton = buttons.createEl('button', {
    attr: { type: 'button' },
    text: t('settings.hermes.install'),
  });
  const updateButton = buttons.createEl('button', {
    attr: { type: 'button' },
    text: t('settings.hermes.update'),
  });

  let checking = false;

  const connect = async (): Promise<void> => {
    if (isEnabled()) return;
    await context.plugin.runProviderExecutionTransition([HERMES_PROVIDER_ID], async () => {
      await context.plugin.mutateSettings((settings) => {
        ProviderSettingsCoordinator.applyProviderEnablement(settings, HERMES_PROVIDER_ID, true);
      });
    });
    context.notifyProviderModelOptionsChanged(HERMES_PROVIDER_ID);
  };

  /** ACP is what Obssistant launches, so a version alone is not enough to call the install ready. */
  const checkAcpServer = async (command: string): Promise<boolean> => {
    const environmentText = getRuntimeEnvironmentText(settingsBag, HERMES_PROVIDER_ID);
    const output = await runProcessProbe({
      args: [...buildHermesACPArgs(profile()), '--check'],
      command,
      cwd: hostCwd(),
      env: buildHermesRuntimeEnv(environmentText, command),
    });
    return output !== null;
  };

  /** Without Hermes here, its servers are what Obssistant runs on; null when there are none. */
  const checkServers = async (): Promise<string | null> => {
    const servers = workspace.botProfiles.listServers();
    if (servers.length === 0) return null;
    const lines = await Promise.all(servers.map(async ({ name }) => {
      const health = await workspace.botProfiles.readStatus(`default@${name}`);
      return health.kind === 'unknown'
        ? t('settings.hermes.serverUnreachable', { message: health.message, server: name })
        : t('settings.hermes.serverReady', { server: name });
    }));
    await connect();
    return lines.join('\n');
  };

  const checkInstallation = async (): Promise<void> => {
    if (checking) return;
    checking = true;
    checkButton.disabled = true;
    checkButton.setText(t('settings.hermes.checking'));
    status.setText(t('settings.hermes.checking'));
    try {
      await installation.refresh();
      const command = await context.plugin.getResolvedProviderCliPath(HERMES_PROVIDER_ID);
      if (isDisposed()) return;
      if (!command) {
        status.setText(await checkServers() ?? t('settings.hermes.notInstalled'));
        return;
      }
      if (!await checkAcpServer(command)) {
        if (!isDisposed()) status.setText(t('settings.hermes.acpUnavailable'));
        return;
      }
      if (isDisposed()) return;
      await connect();
      if (!isDisposed()) status.setText(t('settings.hermes.ready'));
    } catch {
      if (!isDisposed()) status.setText(t('settings.hermes.checkFailed'));
    } finally {
      checking = false;
      checkButton.disabled = false;
      checkButton.setText(t('settings.hermes.check'));
    }
  };

  checkButton.addEventListener('click', () => { void checkInstallation(); });
  installButton.addEventListener('click', () => { new HermesInstallModal(context.plugin.app).open(); });
  // Hermes updates itself in a terminal, where the user sees its progress and answers its questions.
  updateButton.addEventListener('click', () => {
    workspace.botProfiles.runUpdateInTerminal().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (!isDisposed()) status.setText(t('settings.hermes.updateFailed', { message }));
    });
  });

  return installation;
}

/** The default profile and Hermes' environment; the whole panel also keeps the connected profile's files. */
function renderAdvanced(
  container: HTMLElement,
  context: ProviderSettingsTabRendererContext,
  wholePanel: boolean,
): void {
  const settingsBag = context.plugin.settings as unknown as Record<string, unknown>;
  const workspace = getHermesWorkspaceServices();
  const profile = () => getHermesProviderSettings(settingsBag).profile;

  new AccessibleSetting(container)
    .setName(t('settings.hermes.profile.name'))
    .setDesc(t('settings.hermes.profile.desc'))
    .addText(text => {
      text
        .setPlaceholder(t('settings.hermes.profile.placeholder'))
        .setValue(profile())
        .onChange(async (value) => {
          const next = normalizeHermesProfile(value);
          if (value.trim() && !next) return;
          if (next === profile()) return;
          await context.plugin.applyProviderRuntimeSettings(
            [HERMES_PROVIDER_ID],
            (settings: ClaudianSettings) => { updateHermesProviderSettings(settings, { profile: next }); },
          );
          context.notifyProviderModelOptionsChanged(HERMES_PROVIDER_ID);
        });
    });

  new AccessibleSetting(container)
    .setName(t('settings.hermes.remotes.name'))
    .setDesc(t('settings.hermes.remotes.desc'))
    .addTextArea(area => {
      area
        .setPlaceholder('vps root@203.0.113.7 /root/vault')
        .setValue(getHermesProviderSettings(settingsBag).remotes)
        .onChange(async (value) => {
          await context.plugin.applyProviderRuntimeSettings(
            [HERMES_PROVIDER_ID],
            (settings: ClaudianSettings) => { updateHermesProviderSettings(settings, { remotes: value }); },
          );
        });
    });

  // The profile's own files, which Hermes reads at the start of each session (and after compaction).
  if (wholePanel) renderProfileFiles(container, context, profile, workspace);

  renderEnvironmentSettingsSection({
    container,
    desc: t('settings.hermes.environment.desc'),
    heading: t('settings.environment'),
    name: t('settings.hermes.environment.name'),
    placeholder: 'HERMES_HOME=~/.hermes',
    plugin: context.plugin,
    scope: `provider:${HERMES_PROVIDER_ID}`,
  });
}

function renderProfileFiles(
  container: HTMLElement,
  context: ProviderSettingsTabRendererContext,
  profile: () => string,
  workspace: HermesWorkspaceServices,
): void {
  const files = new AccessibleSetting(container)
    .setName(t('settings.hermes.files.name'))
    .setDesc(t('settings.hermes.files.desc'));
  const fileLabels = [
    ['soul', 'chat.bots.profile.menuSoul'],
    ['memory', 'chat.bots.profile.menuMemory'],
    ['user', 'chat.bots.profile.menuUser'],
  ] as const;
  for (const [file, label] of fileLabels) {
    files.addButton(button => button.setButtonText(t(label)).onClick(() => {
      const name = profile() || 'default';
      new TextFileEditorModal(context.plugin.app, {
        title: `${t(label)} · ${name}`,
        description: t('settings.hermes.files.editorDesc', { profile: name }),
        load: () => workspace.botProfiles.readFile(name, file),
        save: content => workspace.botProfiles.writeFile(name, file, content),
      }).open();
    }));
  }

}

function validateCLIPath(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const expandedPath = normalizeConfiguredCLIPath(trimmed);
  if (!path.posix.isAbsolute(expandedPath) && !path.win32.isAbsolute(expandedPath)) {
    return t('settings.cliPath.validation.mustBeAbsolute');
  }
  try {
    if (!fs.existsSync(expandedPath)) return t('settings.cliPath.validation.notExist');
    if (!fs.statSync(expandedPath).isFile()) return t('settings.cliPath.validation.notFile');
    if (process.platform !== 'win32') fs.accessSync(expandedPath, fs.constants.X_OK);
  } catch {
    return process.platform === 'win32'
      ? t('settings.cliPath.validation.notAccessible')
      : t('settings.cliPath.validation.notExecutable');
  }
  return null;
}

/** Read through the registry: the workspace module imports this renderer. */
function getHermesWorkspaceServices(): HermesWorkspaceServices {
  return ProviderWorkspaceRegistry.requireServices(HERMES_PROVIDER_ID) as HermesWorkspaceServices;
}
