import type { Menu } from 'obsidian';
import { setIcon } from 'obsidian';

import { botAvatar, getBotAvatarVersion } from '@/core/bots/botAvatarImage';
import { botMachine, type BotRecord, isBotRecord, isProfileBot } from '@/core/bots/botChat';
import { presentBotStatus } from '@/features/chat/bots/botProfiles';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { orderProjects, savedProjectOrder } from '@/features/chat/projects/projectOrder';
import { showMenuAt } from '@/features/chat/session-manager/SessionSurfaceShared';
import { runSessionAction } from '@/features/chat/utils/runSessionAction';
import { t } from '@/i18n/i18n';
import { renderBotAvatar } from '@/shared/components/BotAvatar';

export interface BotBarDeps {
  plugin: Pick<ChatFeatureHost, 'projects' | 'settings' | 'botStatus'>;
  /** The Bot the view works under; its sessions are the ones the session list shows. */
  getCurrentBot(): BotRecord | null;
  openBot(bot: BotRecord): Promise<void>;
  botMenu(bot: BotRecord): Menu;
  setUpBot(): void;
}

/**
 * The view's top row: one mark per Bot, pinned first. Choosing one opens its Bot Chat, the root the view works from;
 * the session list below then shows only that Bot's sessions. Hidden Bots stay off the row unless one is current.
 */
export class BotBar {
  #el: HTMLElement | null = null;
  /** What the row last presented, so a refresh that changes nothing keeps the buttons (and keyboard focus). */
  #presented = '';

  constructor(private readonly deps: BotBarDeps) {}

  mount(parentEl: HTMLElement): void {
    this.#el = parentEl.createDiv({
      cls: 'claudian-bot-bar',
      attr: { role: 'toolbar', 'aria-label': t('chat.bots.header') },
    });
    this.render();
  }

  render(): void {
    const el = this.#el;
    if (!el) return;
    const { plugin } = this.deps;
    const current = this.deps.getCurrentBot();
    const bots = orderProjects(plugin.projects.list(), savedProjectOrder(plugin.settings))
      .filter((project): project is BotRecord => (
        isBotRecord(project) && !project.isArchived && (!project.bot.hidden || project.id === current?.id)
      ))
      .sort((left, right) => Number(right.isPinned) - Number(left.isPinned));
    // Grouped by the machine each profile lives on: this device first, then each remote as it first appears.
    const machines = [...new Set(['', ...bots.map(botMachine)])];
    const rows = machines.flatMap(machine => bots.filter(bot => botMachine(bot) === machine)).map(bot => {
      const status = isProfileBot(bot) ? presentBotStatus(plugin.botStatus.get(bot.id), bot.bot.profile.name) : null;
      return { bot, machine: botMachine(bot), status };
    });
    const grouped = new Set(rows.map(row => row.machine)).size > 1;
    const presented = JSON.stringify([
      current?.id ?? null,
      getBotAvatarVersion(),
      rows.map(({ bot, machine, status }) => [bot.id, bot.name, machine, status?.tone ?? null, status?.label ?? null]),
    ]);
    if (presented === this.#presented) return;
    this.#presented = presented;

    el.empty();
    // One outline per machine, only when the Bots live on more than one.
    const groups = new Map<string, HTMLElement>();
    const groupFor = (machine: string): HTMLElement => {
      if (!grouped) return el;
      let group = groups.get(machine);
      if (!group) {
        const label = machine || t('chat.bots.thisDevice');
        group = el.createDiv({ cls: 'claudian-bot-bar-group', attr: { role: 'group', 'aria-label': label, title: label } });
        groups.set(machine, group);
      }
      return group;
    };
    for (const { bot, machine, status } of rows) {
      const isCurrent = bot.id === current?.id;
      const button = groupFor(machine).createEl('button', {
        cls: [
          'claudian-bot-bar-item',
          isCurrent ? 'is-current' : '',
          status ? `claudian-session-bot-status--${status.tone}` : '',
        ].filter(Boolean).join(' '),
        attr: {
          type: 'button',
          'aria-label': [t('chat.bots.openChat', { name: bot.name }), status?.label].filter(Boolean).join(', '),
          'aria-pressed': isCurrent ? 'true' : 'false',
        },
      });
      renderBotAvatar(button, bot.name, 26, botAvatar(bot));
      if (status) button.createSpan({ cls: 'claudian-session-bot-status-dot claudian-bot-bar-status' });
      button.addEventListener('click', () => {
        runSessionAction(() => this.deps.openBot(bot), t('chat.bots.errors.open'));
      });
      button.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        showMenuAt(this.deps.botMenu(bot), button, event);
      });
    }
    const add = el.createEl('button', {
      cls: 'claudian-bot-bar-item claudian-bot-bar-add',
      attr: { type: 'button', 'aria-label': t(rows.length > 0 ? 'chat.bots.newBotAction' : 'chat.bots.setup.open') },
    });
    setIcon(add, 'plus');
    add.addEventListener('click', () => this.deps.setUpBot());
  }

  dispose(): void {
    this.#el = null;
    this.#presented = '';
  }
}
