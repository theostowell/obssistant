import { SINGLE_CONVERSATION_VIEW } from '@/core/obssistant/policy';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import type { ProviderId } from '@/core/providers/types';
import type { ChatViewPlacement, DualPaneSide, SessionAutoArchiveAfter } from '@/core/types/settings';
import { getAvailableLocales, getLocaleDisplayName, setLocale, t } from '@/i18n/i18n';
import type { Locale } from '@/i18n/types';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { bindCommittedControl } from '@/shared/settings/CommittedControl';

import type { SettingsSectionContext } from './SettingsSectionContext';

/** How chat looks and behaves in Obsidian: the controls both settings layouts share. */

export function renderLanguageSetting(context: SettingsSectionContext, container: HTMLElement): void {
  const { host } = context;
  new AccessibleSetting(container)
    .setName(t('settings.language.name'))
    .setDesc(t('settings.language.desc'))
    .addDropdown((dropdown) => {
      for (const locale of getAvailableLocales()) {
        dropdown.addOption(locale, getLocaleDisplayName(locale));
      }
      dropdown
        .setValue(host.settings.locale)
        .onChange(async (value) => {
          const locale = value as Locale;
          if (!setLocale(locale)) {
            dropdown.setValue(host.settings.locale);
            return;
          }
          try {
            await host.mutateSettings((settings) => {
              settings.locale = locale;
            });
          } finally {
            const committedLocale = host.settings.locale;
            setLocale(committedLocale as Locale);
            dropdown.setValue(committedLocale);
          }
          context.rerender();
        });
    });
}

/**
 * Bots and their one ongoing Bot Chat come first, so Sessions are opt-in. `/new` and `/compress` compact a Bot Chat to
 * mark progress, as a Hermes gateway does. `onChanged` runs after the Sessions choice commits.
 */
export function renderSessionsSettings(
  context: SettingsSectionContext,
  container: HTMLElement,
  onChanged?: () => void,
): void {
  const { host } = context;
  new AccessibleSetting(container)
    .setName(t('settings.bots.sessions.name'))
    .setDesc(t('settings.bots.sessions.desc'))
    .addToggle((toggle) => {
      bindCommittedControl(toggle, () => host.settings.enableSessions, async value => {
        await host.mutateSettings(settings => { settings.enableSessions = value; });
      }, onChanged);
    });

  new AccessibleSetting(container)
    .setName(t('settings.bots.progress.name'))
    .setDesc(t('settings.bots.progress.desc'));
}

/** Where the chat opens and how it is laid out. */
export function renderChatDisplaySettings(context: SettingsSectionContext, container: HTMLElement): void {
  const { host } = context;
  new AccessibleSetting(container)
    .setName(t('settings.chatViewPlacement.name'))
    .setDesc(t('settings.chatViewPlacement.desc'))
    .addDropdown((dropdown) => {
      dropdown
        .addOption('right-sidebar', t('settings.chatViewPlacement.rightSidebar'))
        .addOption('left-sidebar', t('settings.chatViewPlacement.leftSidebar'))
        .addOption('main-tab', t('settings.chatViewPlacement.mainTab'));
      bindCommittedControl(dropdown, () => host.settings.chatViewPlacement, async value => {
        await host.mutateSettings(settings => { settings.chatViewPlacement = value as ChatViewPlacement; });
      });
    });

  new AccessibleSetting(container)
    .setName(t('settings.chatFontScale.name'))
    .setDesc(t('settings.chatFontScale.desc'))
    .addSlider((slider) => {
      // Percentages of the note font size; the slider commits on release.
      slider.setLimits(80, 120, 5).setDynamicTooltip();
      bindCommittedControl(slider, () => host.settings.chatFontScale, async value => {
        await host.mutateSettings(settings => { settings.chatFontScale = value; });
      });
    });

  new AccessibleSetting(container)
    .setName(t('settings.enableZenMode.name'))
    .setDesc(t('settings.enableZenMode.desc'))
    .addToggle((toggle) => {
      bindCommittedControl(toggle, () => host.settings.enableZenMode, async value => {
        await host.mutateSettings(settings => { settings.enableZenMode = value; });
      });
    });

  new AccessibleSetting(container)
    .setName(t('settings.enableDualPane.name'))
    .setDesc(t('settings.enableDualPane.desc'))
    .addToggle((toggle) => {
      bindCommittedControl(toggle, () => host.settings.enableDualPane ?? true, async value => {
        await host.mutateSettings(settings => { settings.enableDualPane = value; });
      }, () => context.rerender());
    });

  if (host.settings.enableDualPane ?? true) {
    new AccessibleSetting(container)
      .setName(t('settings.dualPaneSide.name'))
      .setDesc(t('settings.dualPaneSide.desc'))
      .addDropdown((dropdown) => {
        dropdown
          .addOption('left', t('settings.dualPaneSide.left'))
          .addOption('right', t('settings.dualPaneSide.right'));
        bindCommittedControl(dropdown, () => host.settings.dualPaneSide ?? 'right', async value => {
          await host.mutateSettings(settings => { settings.dualPaneSide = value as DualPaneSide; });
        });
      });
  }

  // One conversation per view: the tab options have nothing to act on.
  if (!SINGLE_CONVERSATION_VIEW) renderTabSettings(context, container);

  new AccessibleSetting(container)
    .setName(t('settings.enableAutoScroll.name'))
    .setDesc(t('settings.enableAutoScroll.desc'))
    .addToggle((toggle) => {
      bindCommittedControl(toggle, () => host.settings.enableAutoScroll ?? true, async value => {
        await host.mutateSettings(settings => { settings.enableAutoScroll = value; });
      });
    });
}

function renderTabSettings(context: SettingsSectionContext, container: HTMLElement): void {
  const { host } = context;
  new AccessibleSetting(container)
    .setName(t('settings.restoreTabsOnStartup.name'))
    .setDesc(t('settings.restoreTabsOnStartup.desc'))
    .addToggle((toggle) => {
      bindCommittedControl(toggle, () => host.settings.restoreTabsOnStartup, async value => {
        await host.mutateSettings(settings => { settings.restoreTabsOnStartup = value; });
      });
    });

  new AccessibleSetting(container)
    .setName(t('settings.showTabTitlesByDefault.name'))
    .setDesc(t('settings.showTabTitlesByDefault.desc'))
    .addToggle((toggle) => {
      bindCommittedControl(toggle, () => host.settings.showTabTitlesByDefault, async value => {
        await host.mutateSettings(settings => { settings.showTabTitlesByDefault = value; });
      });
    });
}

/** Automatic titles, their language and the model that writes them. */
export function renderTitleSettings(context: SettingsSectionContext, container: HTMLElement): void {
  const { host } = context;
  new AccessibleSetting(container)
    .setName(t('settings.autoTitle.name'))
    .setDesc(t('settings.autoTitle.desc'))
    .addToggle((toggle) => {
      bindCommittedControl(toggle, () => host.settings.enableAutoTitleGeneration, async value => {
        await host.mutateSettings(settings => { settings.enableAutoTitleGeneration = value; });
      }, () => context.rerender());
    });

  if (!host.settings.enableAutoTitleGeneration) return;

  new AccessibleSetting(container)
    .setName(t('settings.titleLanguage.name'))
    .setDesc(t('settings.titleLanguage.desc'))
    .addDropdown((dropdown) => {
      dropdown.addOption('', t('settings.titleLanguage.followInterface'));
      for (const locale of getAvailableLocales()) {
        dropdown.addOption(locale, getLocaleDisplayName(locale));
      }
      bindCommittedControl(dropdown, () => host.settings.titleGenerationLocale || '', async value => {
        await host.mutateSettings(settings => { settings.titleGenerationLocale = value; });
      });
    });

  new AccessibleSetting(container)
    .setName(t('settings.titleModel.name'))
    .setDesc(t('settings.titleModel.desc'))
    .addDropdown((dropdown) => {
      dropdown.selectEl.setAttribute('aria-label', t('settings.titleModel.name'));
      const warning = dropdown.selectEl.parentElement!.createDiv();
      warning.className = 'claudian-setting-validation claudian-setting-validation-warning';
      warning.setAttribute('role', 'status');
      warning.setAttribute('aria-live', 'polite');
      warning.textContent = t('settings.titleModel.unavailableWarning');
      dropdown.selectEl.insertAdjacentElement('afterend', warning);
      const refreshOptions = (): void => {
        dropdown.selectEl.replaceChildren();
        dropdown.addOption('', t('settings.titleModel.select'));
        dropdown.selectEl.options[0].disabled = true;
        dropdown.selectEl.required = true;

        const settingsBag = host.settings as unknown as Record<string, unknown>;
        warning.hidden = ProviderRegistry.resolveTitleGenerationSelection(settingsBag) !== null;
        for (const model of ProviderRegistry.getTitleGenerationModelOptions(settingsBag)) {
          dropdown.addOption(model.value, model.label);
        }
        const selected = host.settings.titleGenerationModel;
        if (selected && !Array.from(dropdown.selectEl.options).some(option => option.value === selected)) {
          dropdown.addOption(selected, `Unavailable: ${selected}`);
          dropdown.selectEl.options[dropdown.selectEl.options.length - 1].disabled = true;
        }
        dropdown.setValue(host.settings.titleGenerationModel || '');
      };

      context.setTitleModelRefresher(refreshOptions);
      refreshOptions();
      bindCommittedControl(dropdown, () => host.settings.titleGenerationModel || '', async value => {
        await host.mutateSettings(settings => {
          ProviderSettingsCoordinator.applyTitleGenerationModelSelection(settings, value);
        });
      }, refreshOptions);
    });
}

/**
 * The approval mode new chats with the provider start in: the saved choice the chat toolbar also writes. A chat
 * already open keeps its own until its toolbar changes it.
 */
export function renderApprovalModeSetting(
  context: SettingsSectionContext,
  container: HTMLElement,
  providerId: ProviderId,
): void {
  const { host } = context;
  const bag = (): Record<string, unknown> => host.settings;
  const options = ProviderRegistry.getChatUIConfig(providerId).getPermissionModeOptions?.(bag()) ?? [];
  if (options.length === 0) return;
  const current = (): string => {
    const mode = ProviderSettingsCoordinator.getProviderSettingsSnapshot(bag(), providerId).permissionMode;
    return typeof mode === 'string' ? mode : '';
  };
  new AccessibleSetting(container)
    .setName(t('settings.approvalMode.name'))
    .setDesc(t('settings.approvalMode.desc'))
    .addDropdown((dropdown) => {
      for (const option of options) dropdown.addOption(option.value, option.label);
      bindCommittedControl(dropdown, current, async value => {
        await host.mutateSettings(settings => {
          const draft = settings as unknown as Record<string, unknown>;
          const before = ProviderSettingsCoordinator.getProviderSettingsSnapshot(draft, providerId);
          ProviderSettingsCoordinator.commitProviderSettingsChange(draft, providerId, before, { ...before, permissionMode: value });
        });
      });
    });
}

export function renderAutoArchiveSetting(context: SettingsSectionContext, container: HTMLElement): void {
  const { host } = context;
  new AccessibleSetting(container)
    .setName(t('settings.sessionAutoArchiveAfter.name'))
    .setDesc(createFragment((fragment) => {
      fragment.append(
        t('settings.sessionAutoArchiveAfter.desc'),
        createEl('br'),
        t('settings.sessionAutoArchiveAfter.multiSelectHint'),
      );
    }))
    .addDropdown((dropdown) => {
      dropdown
        .addOption('off', t('settings.sessionAutoArchiveAfter.off'))
        .addOption('7d', t('settings.sessionAutoArchiveAfter.days7'))
        .addOption('14d', t('settings.sessionAutoArchiveAfter.days14'))
        .addOption('30d', t('settings.sessionAutoArchiveAfter.days30'));
      bindCommittedControl(dropdown, () => host.settings.sessionAutoArchiveAfter ?? 'off', async value => {
        await host.mutateSettings(settings => { settings.sessionAutoArchiveAfter = value as SessionAutoArchiveAfter; });
      });
    });
}

/** Claudian's own system prompt additions. Hermes never receives them, so the Obssistant layout leaves them out. */
export function renderPromptSettings(context: SettingsSectionContext, container: HTMLElement): void {
  const { textEdits } = context;
  const textDraft = textEdits.projectDraft(context.host.settings);
  new AccessibleSetting(container)
    .setName(t('settings.userName.name'))
    .setDesc(t('settings.userName.desc'))
    .addText((text) => {
      text
        .setPlaceholder(t('settings.userName.name'))
        .setValue(textDraft.userName)
        .onChange((value) => {
          textEdits.schedule('userName', (settings) => {
            settings.userName = value;
          });
        });
      text.inputEl.addEventListener('blur', () => {
        void textEdits.flush();
      });
    });

  new AccessibleSetting(container)
    .setName(t('settings.systemPrompt.name'))
    .setDesc(t('settings.systemPrompt.desc'))
    .setClass('claudian-settings-textarea')
    .addTextArea((text) => {
      text
        .setPlaceholder(t('settings.systemPrompt.name'))
        .setValue(textDraft.systemPrompt)
        .onChange((value) => {
          textEdits.schedule('systemPrompt', (settings) => {
            settings.systemPrompt = value;
          });
        });
      text.inputEl.rows = 6;
      text.inputEl.cols = 50;
      text.inputEl.addEventListener('blur', () => {
        void textEdits.flush();
      });
    });
}

/** Notes with these tags are never attached to a message as context. */
export function renderExcludedTagsSetting(context: SettingsSectionContext, container: HTMLElement): void {
  const { textEdits } = context;
  const textDraft = textEdits.projectDraft(context.host.settings);
  new AccessibleSetting(container)
    .setName(t('settings.excludedTags.name'))
    .setDesc(t('settings.excludedTags.desc'))
    .setClass('claudian-settings-textarea')
    .addTextArea((text) => {
      text
        .setPlaceholder('System\nprivate\ndraft')
        .setValue(textDraft.excludedTags.join('\n'))
        .onChange((value) => {
          textEdits.schedule('excludedTags', (settings) => {
            settings.excludedTags = value
              .split(/\r?\n/)
              .map((entry) => entry.trim().replace(/^#/, ''))
              .filter((entry) => entry.length > 0);
          });
        });
      text.inputEl.addEventListener('blur', () => { void textEdits.flush(); });
      text.inputEl.rows = 4;
      text.inputEl.cols = 30;
    });
}

export function renderSendKeySetting(context: SettingsSectionContext, container: HTMLElement): void {
  const { host } = context;
  const sendKeySetting = new AccessibleSetting(container)
    .setName(t('settings.requireCommandOrControlEnterToSend.name'));
  // The description lists the committed mode's keys; steer is always the send key plus one modifier.
  const renderSendKeyDesc = (): void => {
    sendKeySetting.setDesc(t(host.settings.requireCommandOrControlEnterToSend
      ? 'settings.requireCommandOrControlEnterToSend.descWhenRequired'
      : 'settings.requireCommandOrControlEnterToSend.descByDefault'));
  };
  renderSendKeyDesc();
  sendKeySetting.addToggle((toggle) => {
    bindCommittedControl(toggle, () => host.settings.requireCommandOrControlEnterToSend ?? false, async value => {
      await host.mutateSettings(settings => { settings.requireCommandOrControlEnterToSend = value; });
    }, renderSendKeyDesc);
  });
}
