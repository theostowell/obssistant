import { Notice } from 'obsidian';

import { isChatOnlyBot, isProfileBot, type ProfileBotRecord } from '@/core/bots/botChat';
import type {
  BotProfileSettingChange,
  BotProfileSettings,
  ProviderBotProfiles,
} from '@/core/providers/bots/ProviderBotProfiles';
import { editBot } from '@/features/chat/bots/botActions';
import {
  editBotProfileFile,
  getBotProfiles,
  openBotModel,
  presentBotStatus,
  setUpBotModelInTerminal,
} from '@/features/chat/bots/botProfiles';
import {
  type BotRosterHost,
  deleteBotWithProfile,
  duplicateBot,
  syncProfileBots,
} from '@/features/chat/bots/botRoster';
import { openBotSetup } from '@/features/chat/bots/BotSetupModal';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { t } from '@/i18n/i18n';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { bindCommittedControl } from '@/shared/settings/CommittedControl';
import { frameSettingsGroups } from '@/shared/settings/SettingsGroups';

/** What the Bots and Grok Bots tabs need: the Bots, their status, the chat views, and what the roster's actions need. */
export type BotSettingsHost = BotRosterHost & Pick<ChatFeatureHost, 'botStatus' | 'getAllViews'>;

const PROFILE_FILES = [
  ['soul', 'chat.bots.profile.menuSoul'],
  ['memory', 'chat.bots.profile.menuMemory'],
  ['user', 'chat.bots.profile.menuUser'],
] as const;

const BEHAVIOUR_TOGGLES = [
  ['showReasoning', 'settings.botsTab.reasoning'],
  ['memory', 'settings.botsTab.memory'],
  ['learnsAboutUser', 'settings.botsTab.userProfile'],
  ['autoCompress', 'settings.botsTab.compression'],
] as const;

/**
 * The Bots tab, as Hermes Desktop's agent settings: every Bot with its status, and a page per Bot for its model,
 * behaviour, files and roster actions. A Bot's settings live in its Hermes profile, so Hermes Desktop and the CLI see
 * every change. The shown page survives the pane re-rendering, and follows the Bots as they change.
 */
export class BotSettingsSection {
  #selectedBotId: string | null = null;
  #returnFocusTo: string | null = null;
  #container: HTMLElement | null = null;
  #stopListening: (() => void) | null = null;
  /** Bumped by every render, so a slow read never fills a page that is gone. */
  #generation = 0;
  #synced = false;

  constructor(private readonly host: BotSettingsHost) {}

  render(container: HTMLElement): void {
    this.#container = container;
    this.#stopListening ??= this.host.projects.onChanged(() => this.#rerender());
    this.#rerender();
  }

  dispose(): void {
    this.#stopListening?.();
    this.#stopListening = null;
    this.#container = null;
    this.#generation += 1;
  }

  #rerender(): void {
    const container = this.#container;
    if (!container) return;
    const generation = ++this.#generation;
    container.empty();
    const bot = this.#selectedBotId ? this.host.projects.get(this.#selectedBotId) : null;
    if (bot && isProfileBot(bot)) this.#renderBotPage(container, bot, generation);
    else {
      this.#selectedBotId = null;
      this.#renderList(container, generation);
    }
    frameSettingsGroups(container);
  }

  /** Shows a Bot's page, or the list (focused on the Bot whose page was shown). */
  #open(botId: string | null): void {
    this.#returnFocusTo = this.#selectedBotId;
    this.#selectedBotId = botId;
    this.#rerender();
    this.#container?.querySelector<HTMLElement>('.claudian-bot-settings-focus')?.focus();
  }

  #isCurrent(generation: number): boolean {
    return generation === this.#generation && this.#container !== null;
  }

  #renderList(container: HTMLElement, generation: number): void {
    // Once per Bots tab: profiles added in Hermes, or on a remote just set up, get their Bots.
    if (!this.#synced) {
      this.#synced = true;
      void syncProfileBots(this.host)
        .then((added) => { if (added > 0 && this.#isCurrent(generation)) this.#rerender(); })
        .catch(() => undefined);
    }
    container.createEl('p', { cls: 'setting-item-description', text: t('settings.botsTab.intro') });
    const bots = this.host.projects.list().filter(isProfileBot).sort((a, b) => (
      Number(a.bot.hidden === true) - Number(b.bot.hidden === true)
      || Number(b.isPinned === true) - Number(a.isPinned === true)
      || a.name.localeCompare(b.name)
    ));

    new AccessibleSetting(container).setName(t('settings.tabs.bots')).setHeading();
    if (bots.length === 0) {
      new AccessibleSetting(container).setName(t('settings.botsTab.empty'));
    }
    for (const bot of bots) {
      const marks = [
        ...(bot.isPinned ? [t('chat.bots.roster.pinned')] : []),
        ...(bot.bot.hidden ? [t('chat.bots.roster.hidden')] : []),
      ];
      const row = new AccessibleSetting(container)
        .setName(marks.length > 0 ? `${bot.name} (${marks.join(', ')})` : bot.name)
        .addButton(button => {
          button.setButtonText(t('settings.botsTab.open'))
            .onClick(() => this.#open(bot.id));
          button.buttonEl.setAttribute('aria-label', t('settings.botsTab.openLabel', { name: bot.name }));
          if (bot.id === this.#returnFocusTo) button.buttonEl.addClass('claudian-bot-settings-focus');
        });
      if (bot.bot.hidden) row.settingEl.addClass('claudian-bot-settings-row--hidden');
      this.#showStatus(row, bot, generation);
    }

    new AccessibleSetting(container)
      .addButton(button => button.setButtonText(t('settings.botsTab.new')).setCta().onClick(() => {
        openBotSetup(this.host, created => { this.#open(created.id); });
      }));
  }

  /** The Bot's status line; a Bot not checked since the plugin started is checked now. */
  #showStatus(setting: AccessibleSetting, bot: ProfileBotRecord, generation: number): void {
    const show = (): boolean => {
      const status = presentBotStatus(this.host.botStatus.get(bot.id), bot.bot.profile.name);
      setting.setDesc(status?.label ?? t('settings.botsTab.checking'));
      setting.descEl.dataset.tone = status?.tone ?? 'muted';
      return status !== null;
    };
    if (show()) return;
    void this.host.botStatus.check(bot.id).then(() => { if (this.#isCurrent(generation)) show(); });
  }

  #renderBotPage(container: HTMLElement, bot: ProfileBotRecord, generation: number): void {
    const back = container.createEl('button', {
      attr: { type: 'button' },
      cls: 'claudian-bot-settings-back claudian-bot-settings-focus',
      text: `‹ ${t('settings.botsTab.back')}`,
    });
    back.addEventListener('click', () => this.#open(null));

    new AccessibleSetting(container).setName(bot.name).setHeading();
    const status = new AccessibleSetting(container)
      .setName(t('settings.botsTab.status'))
      .addButton(button => button.setButtonText(t('chat.bots.status.check')).onClick(async () => {
        status.setDesc(t('settings.botsTab.checking'));
        await this.host.botStatus.check(bot.id);
        if (this.#isCurrent(generation)) this.#rerender();
      }));
    this.#showStatus(status, bot, generation);

    if (isChatOnlyBot(bot)) {
      this.#renderRosterActions(container, bot);
      return;
    }

    const presented = presentBotStatus(this.host.botStatus.get(bot.id), bot.bot.profile.name);
    const health = this.host.botStatus.get(bot.id).profile;
    const model = new AccessibleSetting(container)
      .setName(t('settings.botsTab.model'))
      .setDesc(health && 'model' in health && health.model ? health.model : t('chat.bots.model.unset'))
      .addButton(button => button.setButtonText(t('chat.bots.model.menu')).onClick(() => openBotModel(this.host, bot)));
    if (presented?.fixWithModelSetup) {
      model.addButton(button => button.setButtonText(t('chat.bots.model.setupInTerminal'))
        .onClick(() => setUpBotModelInTerminal(this.host, bot)));
    }

    new AccessibleSetting(container).setName(t('settings.botsTab.behaviour')).setHeading();
    const behaviour = container.createDiv({ cls: 'claudian-bot-settings-behaviour' });
    behaviour.createEl('p', { cls: 'setting-item-description', text: t('settings.botsTab.loading') });
    void this.#loadBehaviour(behaviour, bot, generation);

    new AccessibleSetting(container).setName(t('settings.botsTab.files')).setHeading();
    const files = new AccessibleSetting(container).setDesc(t('settings.botsTab.filesDesc'));
    for (const [file, label] of PROFILE_FILES) {
      files.addButton(button => button.setButtonText(t(label)).onClick(() => editBotProfileFile(this.host, bot, file)));
    }

    this.#renderRosterActions(container, bot)
      .addButton(button => button.setButtonText(t('chat.bots.duplicate.menu')).onClick(() => {
        void duplicateBot(this.host, bot).catch(reportFailure('chat.bots.duplicate.failed'));
      }))
      .addButton(button => button.setButtonText(t('chat.bots.delete.menu')).setDestructive().onClick(() => {
        void deleteBotWithProfile(this.host, bot).catch(reportFailure('chat.bots.delete.failed'));
      }));
  }

  /** What every Bot has, wherever it lives: pin, hide and edit. */
  #renderRosterActions(container: HTMLElement, bot: ProfileBotRecord): AccessibleSetting {
    new AccessibleSetting(container).setName(t('settings.botsTab.manage')).setHeading();
    return new AccessibleSetting(container)
      .addButton(button => button.setButtonText(t(bot.isPinned ? 'chat.bots.roster.unpin' : 'chat.bots.roster.pin'))
        .onClick(() => this.#change(() => this.host.projects.setPinned(bot.id, !bot.isPinned))))
      .addButton(button => button.setButtonText(t(bot.bot.hidden ? 'chat.bots.roster.show' : 'chat.bots.roster.hide'))
        .onClick(() => this.#change(() => this.host.projects.setBotHidden(bot.id, !bot.bot.hidden))))
      .addButton(button => button.setButtonText(t('settings.botsTab.edit')).onClick(() => editBot(this.host, bot)));
  }

  #change(run: () => Promise<unknown>): void {
    void run().catch(() => { new Notice(t('chat.bots.roster.failed')); });
  }

  async #loadBehaviour(container: HTMLElement, bot: ProfileBotRecord, generation: number): Promise<void> {
    const profile = bot.bot.profile.name;
    let profiles: ProviderBotProfiles;
    let current: BotProfileSettings;
    try {
      profiles = await getBotProfiles(this.host.providerHost, bot);
      current = await profiles.readSettings(profile);
    } catch (error) {
      if (!this.#isCurrent(generation)) return;
      container.empty();
      container.createEl('p', {
        cls: 'claudian-setting-validation claudian-setting-validation-error',
        text: t('settings.botsTab.loadFailed', { message: messageOf(error) }),
      });
      return;
    }
    if (!this.#isCurrent(generation)) return;
    container.empty();

    // Hermes answers each change with the settings as they now are; a refused change shows its reason and the
    // control returns to what Hermes kept.
    const save = async (change: BotProfileSettingChange): Promise<void> => {
      try {
        current = await profiles.writeSetting(profile, change);
      } catch (error) {
        new Notice(t('settings.botsTab.saveFailed', { message: messageOf(error) }), 10_000);
      }
    };

    const personality = new AccessibleSetting(container)
      .setName(t('settings.botsTab.personality.name'))
      .setDesc(t('settings.botsTab.personality.desc'));
    personality.addDropdown(dropdown => {
      dropdown.addOption('', t('settings.botsTab.personality.none'));
      for (const option of current.personalities) dropdown.addOption(option.name, option.name);
      bindCommittedControl(dropdown, () => current.personality, value => save({ key: 'personality', value }));
    });

    for (const [key, label] of BEHAVIOUR_TOGGLES) {
      new AccessibleSetting(container)
        .setName(t(`${label}.name`))
        .setDesc(t(`${label}.desc`))
        .addToggle(toggle => {
          bindCommittedControl(toggle, () => current[key], value => save({ key, value }));
        });
    }

    const maxSteps = new AccessibleSetting(container)
      .setName(t('settings.botsTab.maxSteps.name'))
      .setDesc(t('settings.botsTab.maxSteps.desc'));
    maxSteps.addText(text => {
      text.inputEl.inputMode = 'numeric';
      text.setPlaceholder(t('settings.botsTab.maxSteps.placeholder'));
      const shown = (): string => (current.maxSteps === null ? '' : String(current.maxSteps));
      text.setValue(shown());
      const commit = async (): Promise<void> => {
        const raw = text.getValue().trim();
        const value = raw === '' ? null : Number(raw);
        if (value !== null && (!Number.isInteger(value) || value < 1)) {
          new Notice(t('settings.botsTab.maxSteps.invalid'));
        } else if (value !== current.maxSteps) {
          await save({ key: 'maxSteps', value });
        }
        text.setValue(shown());
      };
      text.inputEl.addEventListener('blur', () => { void commit(); });
      text.inputEl.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.isComposing) {
          event.preventDefault();
          void commit();
        }
      });
    });

    this.#renderWorkingFolder(container, () => current, save);
  }

  /** Where the Bot's tools run: the vault, unless it was pointed elsewhere (in Hermes Desktop, say). */
  #renderWorkingFolder(
    container: HTMLElement,
    current: () => BotProfileSettings,
    save: (change: BotProfileSettingChange) => Promise<void>,
  ): void {
    const vault = this.host.providerHost.workingDirectory;
    const setting = new AccessibleSetting(container).setName(t('settings.botsTab.workingFolder.name'));
    const show = (): void => {
      const folder = current().workingDirectory;
      const inVault = vault !== null && folder === vault;
      setting.setDesc(inVault
        ? t('settings.botsTab.workingFolder.vault')
        : folder && folder !== '.'
          ? t('settings.botsTab.workingFolder.other', { path: folder })
          : t('settings.botsTab.workingFolder.unset'));
      setting.controlEl.toggleClass('claudian-hidden', inVault || vault === null);
    };
    if (vault !== null) {
      setting.addButton(button => button.setButtonText(t('settings.botsTab.workingFolder.reset')).onClick(async () => {
        await save({ key: 'workingDirectory', value: vault });
        show();
      }));
    }
    show();
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Hermes' own message says why a profile could not be copied or deleted. */
function reportFailure(key: 'chat.bots.duplicate.failed' | 'chat.bots.delete.failed') {
  return (error: unknown) => {
    new Notice(`${t(key)} ${messageOf(error)}`, 10_000);
  };
}
