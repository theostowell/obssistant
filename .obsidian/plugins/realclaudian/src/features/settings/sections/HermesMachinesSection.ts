import { Notice } from 'obsidian';

import type { BotProfileServer } from '@/core/providers/bots/ProviderBotProfiles';
import { resolveBotProfileProvider } from '@/features/chat/bots/botProfiles';
import { botsFrom, disconnectMachine } from '@/features/chat/bots/botRoster';
import { type BotSetupStart, openBotSetup } from '@/features/chat/bots/BotSetupModal';
import { t } from '@/i18n/i18n';
import { confirm } from '@/shared/modals/ConfirmModal';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { frameSettingsGroups } from '@/shared/settings/SettingsGroups';

import type { BotSettingsHost } from './BotSettingsSection';

/** Where the vault's Hermes bots run: the user's servers first, then this computer, each connected only by choice. */
export class HermesMachinesSection {
  #container: HTMLElement | null = null;
  #stopListening: (() => void) | null = null;

  constructor(private readonly host: BotSettingsHost) {}

  async render(container: HTMLElement): Promise<void> {
    this.#container = container;
    this.#stopListening ??= this.host.projects.onChanged(() => { void this.#rerender(); });
    await this.#rerender();
  }

  dispose(): void {
    this.#stopListening?.();
    this.#stopListening = null;
    this.#container = null;
  }

  async #rerender(): Promise<void> {
    const provider = await resolveBotProfileProvider(this.host.providerHost).catch(() => null);
    const container = this.#container;
    if (!container || !provider) return;
    container.empty();
    new AccessibleSetting(container).setName(t('settings.hermes.machines.heading')).setHeading();
    for (const server of provider.profiles.listServers()) this.#renderMachine(container, server);
    new AccessibleSetting(container)
      .setDesc(t('settings.hermes.machines.connectDesc'))
      .addButton(button => button.setButtonText(t('chat.bots.setup.connectServer')).setCta()
        .onClick(() => this.#connect('server')));
    this.#renderMachine(container, null);
    frameSettingsGroups(container);
  }

  /** One server, or this computer (null). */
  #renderMachine(container: HTMLElement, server: BotProfileServer | null): void {
    const name = server?.name ?? t('chat.bots.setup.thisComputer');
    const machine = server?.name ?? '';
    const count = botsFrom(this.host.projects, machine).length;
    const bots = t('settings.hermes.machines.bots', { count: String(count) });
    const row = new AccessibleSetting(container).setName(name);
    if (!server && count === 0) {
      row.setDesc(t('settings.hermes.machines.notUsed'))
        .addButton(button => button.setButtonText(t('settings.hermes.machines.use')).onClick(() => this.#connect('this-computer')));
      return;
    }
    row.setDesc(server ? `${server.folder} · ${bots}` : bots).addButton((button) => {
      button.setButtonText(t('settings.hermes.machines.disconnect')).onClick(() => { void this.#disconnect(machine, name); });
      button.buttonEl.setAttribute('aria-label', t('settings.hermes.machines.disconnectLabel', { machine: name }));
    });
  }

  #connect(start: BotSetupStart): void {
    openBotSetup(this.host, () => { this.#showBots(); }, start);
  }

  async #disconnect(machine: string, name: string): Promise<void> {
    if (!await confirm(
      this.host.app, t('settings.hermes.machines.disconnectConfirm', { machine: name }), t('settings.hermes.machines.disconnect'),
    )) return;
    try {
      await disconnectMachine(this.host, machine);
    } catch (error) {
      new Notice(error instanceof Error ? error.message : String(error));
    }
    this.#showBots();
  }

  /** A server without bots changes no Bot, so the rows are drawn again either way. */
  #showBots(): void {
    void this.#rerender();
    for (const view of this.host.getAllViews()) view.landOnBot();
  }
}
