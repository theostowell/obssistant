import { Notice } from 'obsidian';

import { buildNavMappingText, parseNavMappings } from '@/features/settings/keyboardNavigation';
import { t } from '@/i18n/i18n';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { bindCommittedControl } from '@/shared/settings/CommittedControl';
import { renderEnvironmentSettingsSection } from '@/shared/settings/EnvironmentSettingsSection';

import type { SettingsSectionContext } from './SettingsSectionContext';

/** Fine-tuning most people never change: how replies render, keys, environment and plugin access. */

/** How streamed replies render: flavor texts, math, file edits and plugin-rendered code fences. */
export function renderReplyRenderingSettings(context: SettingsSectionContext, container: HTMLElement): void {
  const { host, textEdits } = context;
  const textDraft = textEdits.projectDraft(host.settings);
  new AccessibleSetting(container)
    .setName(t('settings.enableFlavorTexts.name'))
    .setDesc(t('settings.enableFlavorTexts.desc'))
    .addToggle((toggle) => {
      bindCommittedControl(toggle, () => host.settings.enableFlavorTexts ?? true, async value => {
        await host.mutateSettings(settings => { settings.enableFlavorTexts = value; });
      });
    });

  new AccessibleSetting(container)
    .setName(t('settings.deferMathRenderingDuringStreaming.name'))
    .setDesc(t('settings.deferMathRenderingDuringStreaming.desc'))
    .addToggle((toggle) => {
      bindCommittedControl(toggle, () => host.settings.deferMathRenderingDuringStreaming ?? true, async value => {
        await host.mutateSettings(settings => { settings.deferMathRenderingDuringStreaming = value; });
      });
    });

  new AccessibleSetting(container)
    .setName(t('settings.expandFileEditsByDefault.name'))
    .setDesc(t('settings.expandFileEditsByDefault.desc'))
    .addToggle((toggle) => {
      bindCommittedControl(toggle, () => host.settings.expandFileEditsByDefault ?? false, async value => {
        await host.mutateSettings(settings => { settings.expandFileEditsByDefault = value; });
      });
    });

  new AccessibleSetting(container)
    .setName(t('settings.pluginRenderedFenceLanguages.name'))
    .setDesc(t('settings.pluginRenderedFenceLanguages.desc'))
    .setClass('claudian-settings-textarea')
    .addTextArea((text) => {
      text
        .setValue(textDraft.pluginRenderedFenceLanguages.join('\n'))
        .onChange((value) => {
          textEdits.schedule('pluginRenderedFenceLanguages', (settings) => {
            settings.pluginRenderedFenceLanguages = value
              .split(/\r?\n/)
              .map((entry) => entry.trim())
              .filter((entry) => entry.length > 0);
          });
        });
      text.inputEl.addEventListener('blur', () => { void textEdits.flush(); });
      text.inputEl.rows = 3;
      text.inputEl.cols = 30;
    });
}

/** Where `![[image.jpg]]` embeds are looked up when a reply shows them. */
export function renderMediaFolderSetting(context: SettingsSectionContext, container: HTMLElement): void {
  const { textEdits } = context;
  const textDraft = textEdits.projectDraft(context.host.settings);
  new AccessibleSetting(container)
    .setName(t('settings.mediaFolder.name'))
    .setDesc(t('settings.mediaFolder.desc'))
    .addText((text) => {
      text
        .setPlaceholder('Attachments')
        .setValue(textDraft.mediaFolder)
        .onChange((value) => {
          textEdits.schedule('mediaFolder', (settings) => {
            settings.mediaFolder = value.trim();
          });
        });
      text.inputEl.addClass('claudian-settings-media-input');
      text.inputEl.addEventListener('blur', () => {
        void textEdits.flush();
      });
    });
}

export function renderNavigationKeysSetting(context: SettingsSectionContext, container: HTMLElement): void {
  const { host } = context;
  new AccessibleSetting(container)
    .setName(t('settings.navMappings.name'))
    .setDesc(t('settings.navMappings.desc'))
    .setClass('claudian-settings-textarea')
    .addTextArea((text) => {
      let pendingValue = buildNavMappingText(host.settings.keyboardNavigation);
      let saveTimeout: number | null = null;

      const commitValue = async (showError: boolean): Promise<void> => {
        if (saveTimeout !== null) {
          window.clearTimeout(saveTimeout);
          saveTimeout = null;
        }

        const submittedValue = pendingValue;
        const result = parseNavMappings(submittedValue);
        if (!result.settings) {
          if (showError) {
            new Notice(`${t('common.error')}: ${result.error}`);
            pendingValue = buildNavMappingText(host.settings.keyboardNavigation);
            text.setValue(pendingValue);
          }
          return;
        }

        await host.mutateSettings((settings) => {
          settings.keyboardNavigation.scrollUpKey = result.settings!.scrollUp;
          settings.keyboardNavigation.scrollDownKey = result.settings!.scrollDown;
          settings.keyboardNavigation.focusInputKey = result.settings!.focusInput;
        });
        if (pendingValue !== submittedValue) return;
        pendingValue = buildNavMappingText(host.settings.keyboardNavigation);
        text.setValue(pendingValue);
      };

      const scheduleSave = (): void => {
        if (saveTimeout !== null) {
          window.clearTimeout(saveTimeout);
        }
        saveTimeout = window.setTimeout(() => {
          void commitValue(false);
        }, 500);
      };

      text
        .setPlaceholder(pendingValue)
        .setValue(pendingValue)
        .onChange((value) => {
          pendingValue = value;
          scheduleSave();
        });

      text.inputEl.rows = 3;
      text.inputEl.addEventListener('blur', () => {
        void commitValue(true);
      });
    });
}

/** Variables every provider receives. `heading` is omitted when the box sits under another section's heading. */
export function renderSharedEnvironmentSetting(
  context: SettingsSectionContext,
  container: HTMLElement,
  heading?: string,
): void {
  renderEnvironmentSettingsSection({
    container,
    plugin: context.host.providerHost,
    scope: 'shared',
    heading,
    name: t('settings.sharedEnvironment.name'),
    desc: t('settings.sharedEnvironment.desc'),
    placeholder: 'PATH=/opt/homebrew/bin:/usr/local/bin\nHTTPS_PROXY=http://proxy.example.com:8080\nSSL_CERT_FILE=/path/to/cert.pem',
  });
}

export function renderPluginApiSetting(context: SettingsSectionContext, container: HTMLElement): void {
  const { host } = context;
  new AccessibleSetting(container)
    .setName(t('settings.allowPluginAPIActions.name'))
    .setDesc(t('settings.allowPluginAPIActions.desc'))
    .addToggle((toggle) => {
      bindCommittedControl(toggle, () => host.settings.allowPluginAPIActions, async value => {
        await host.mutateSettings(settings => { settings.allowPluginAPIActions = value; });
      });
    });
}
