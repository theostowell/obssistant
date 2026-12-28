import { Notice } from 'obsidian';

import { botMachine, isProfileBot, type ProfileBotRecord } from '@/core/bots/botChat';
import { BOT_PROFILE_NAME_PATTERN, botProfileNameFrom, type BotProfileServer } from '@/core/providers/bots/ProviderBotProfiles';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { t } from '@/i18n/i18n';
import { renderBotAvatar } from '@/shared/components/BotAvatar';
import { AccessibleModal } from '@/shared/modals/AccessibleModal';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';

import { DEFAULT_BOT_SOUL } from './BotEditorModal';
import { type BotProfileProvider, resolveBotProfileProvider } from './botProfiles';
import { type BotRosterHost, hasBotsFrom, profileBotNotePath, syncProviderBots } from './botRoster';

export type BotSetupHost = Pick<BotRosterHost, 'app' | 'projects' | 'providerHost'>;

/** Where the user chose to have Hermes; undefined: the machines the vault already uses, or a server when there are none. */
export type BotSetupStart = 'server' | 'this-computer' | undefined;

/** One owner for the dialog's lifecycle: what the Hermes check found, and whether a bot is being created. */
type SetupPhase =
  | { readonly kind: 'checking' }
  | { readonly kind: 'no-provider' }
  /** Asking for the user's server. */
  | { readonly kind: 'server'; readonly provider: BotProfileProvider }
  | { readonly kind: 'not-installed'; readonly provider: BotProfileProvider }
  | { readonly kind: 'unavailable'; readonly provider: BotProfileProvider }
  | { readonly kind: 'connecting'; readonly provider: BotProfileProvider }
  | { readonly kind: 'ready'; readonly provider: BotProfileProvider }
  | { readonly kind: 'creating'; readonly provider: BotProfileProvider };

const DEFAULT_BOT_NAME = 'Obssistant';

/**
 * Sets up the vault's Bot from zero. It asks for the user's server first, or takes this computer when the user chooses
 * it, even if Hermes is installed here: nothing is picked for them. The bots there join the vault at once, and a server
 * that isn't ready is set up by one command in a terminal. On a machine the vault already uses it creates a profile, as Hermes Bot Mode's "New Agent", rooted at the vault
 * and with the name, description and soul the user gives it. The Bot is that profile; Hermes owns its soul, memory and
 * sessions.
 */
export class BotSetupModal extends AccessibleModal {
  private phase: SetupPhase = { kind: 'checking' };
  private statusEl!: HTMLElement;
  private statusActionsEl!: HTMLElement;
  private formEl!: HTMLElement;
  private avatarSlot!: HTMLElement;
  private nameInput!: HTMLInputElement;
  private profileInput!: HTMLInputElement;
  private titleInput!: HTMLInputElement;
  private descriptionInput!: HTMLInputElement;
  private soulArea!: HTMLTextAreaElement;
  private createButton!: HTMLButtonElement;
  /** The profile id follows the name until the user edits it. */
  private profileEdited = false;
  private closed = false;
  private locationEl!: HTMLElement;
  private folderEl!: HTMLElement;
  /** Where a new bot can live; null: this computer. */
  private locations: readonly (BotProfileServer | null)[] = [];
  private location: BotProfileServer | null = null;
  /** What was typed to connect a server, and why it failed; null while its fields are not shown. */
  private serverDraft: { ssh: string; folder: string; error: string } | null = null;

  constructor(
    private readonly host: BotSetupHost,
    private readonly onCreated: (bot: ProfileBotRecord) => void | Promise<void>,
    private start: BotSetupStart,
  ) {
    super(host.app);
  }

  onOpen(): void {
    this.setTitle(t('chat.bots.setup.title'));
    this.modalEl.addClass('claudian-project-modal', 'claudian-bot-modal', 'claudian-bot-setup-modal');
    this.contentEl.createEl('p', { cls: 'setting-item-description', text: t('chat.bots.setup.intro') });

    const step1 = this.contentEl.createDiv({ cls: 'claudian-bot-setup-step' });
    step1.createEl('h3', { text: t('chat.bots.setup.step1') });
    this.statusEl = step1.createDiv({ cls: 'claudian-bot-setup-status', attr: { role: 'status', 'aria-live': 'polite' } });
    this.statusActionsEl = step1.createDiv({ cls: 'claudian-bot-setup-status-actions' });

    this.formEl = this.contentEl.createDiv({ cls: 'claudian-bot-setup-step' });
    this.formEl.createEl('h3', { text: t('chat.bots.setup.step2') });
    this.renderForm(this.formEl);

    this.render();
    void this.check();
  }

  onClose(): void {
    this.closed = true;
    this.contentEl.empty();
  }

  private renderForm(container: HTMLElement): void {
    this.locationEl = container.createDiv();
    this.avatarSlot = container.createDiv({ cls: 'claudian-bot-modal-avatar' });
    const icon = ProviderWorkspaceRegistry.getBotProfileProviderIds().map(id => ProviderRegistry.getBotIcon(id))[0];
    renderBotAvatar(this.avatarSlot, DEFAULT_BOT_NAME, 64, { icon });

    new AccessibleSetting(container)
      .setName(t('chat.bots.editor.name'))
      .setDesc(t('chat.bots.editor.nameDesc'))
      .addText((text) => {
        this.nameInput = text.inputEl;
        text.inputEl.setAttribute('aria-label', t('chat.bots.editor.name'));
        text.setValue(DEFAULT_BOT_NAME).setPlaceholder(t('chat.bots.editor.namePlaceholder')).onChange((name) => {
          this.avatarSlot.empty();
          renderBotAvatar(this.avatarSlot, name, 64, { icon });
          if (!this.profileEdited) this.profileInput.value = botProfileNameFrom(name);
        });
      });
    new AccessibleSetting(container)
      .setName(t('chat.bots.setup.profile'))
      .setDesc(t('chat.bots.setup.profileDesc'))
      .addText((text) => {
        this.profileInput = text.inputEl;
        text.inputEl.setAttribute('aria-label', t('chat.bots.setup.profile'));
        text.setValue(botProfileNameFrom(DEFAULT_BOT_NAME)).onChange(() => { this.profileEdited = true; });
      });
    new AccessibleSetting(container)
      .setName(t('chat.bots.editor.botTitle'))
      .setDesc(t('chat.bots.editor.botTitleDesc'))
      .addText((text) => {
        this.titleInput = text.inputEl;
        text.inputEl.setAttribute('aria-label', t('chat.bots.editor.botTitle'));
        text.setPlaceholder(t('chat.bots.editor.botTitlePlaceholder'));
      });
    new AccessibleSetting(container)
      .setName(t('chat.bots.editor.description'))
      .setDesc(t('chat.bots.editor.descriptionDesc'))
      .addText((text) => {
        this.descriptionInput = text.inputEl;
        text.inputEl.setAttribute('aria-label', t('chat.bots.editor.description'));
        text.setPlaceholder(t('chat.bots.editor.descriptionPlaceholder'));
      });
    new AccessibleSetting(container)
      .setName(t('chat.bots.editor.soul'))
      .setDesc(t('chat.bots.setup.soulDesc'));
    this.soulArea = container.createEl('textarea', {
      cls: 'claudian-project-instructions',
      attr: { rows: '9', 'aria-label': t('chat.bots.editor.soul') },
    });
    this.soulArea.value = DEFAULT_BOT_SOUL;
    this.folderEl = container.createEl('p', { cls: 'setting-item-description claudian-bot-setup-folder' });

    const actions = container.createDiv({ cls: 'claudian-project-modal-actions' });
    const cancel = actions.createEl('button', {
      cls: 'claudian-cancel-btn',
      text: t('common.cancel'),
      attr: { type: 'button' },
    });
    cancel.addEventListener('click', () => this.close());
    this.createButton = actions.createEl('button', {
      cls: 'claudian-save-btn mod-cta',
      text: t('chat.bots.setup.create'),
      attr: { type: 'button' },
    });
    this.createButton.addEventListener('click', () => { void this.create(); });
  }

  private setPhase(phase: SetupPhase): void {
    if (this.closed) return;
    this.phase = phase;
    this.render();
  }

  /** Redraws the Hermes status and enables the form only once Hermes is ready. */
  private render(): void {
    const { phase } = this;
    this.statusEl.setText(phase.kind === 'ready' && this.location
      ? t('chat.bots.setup.serverReady', { server: this.location.name })
      : t(STATUS_TEXT[phase.kind]));
    this.folderEl.setText(t('chat.bots.setup.folder', {
      path: this.location?.folder ?? this.host.providerHost.workingDirectory ?? '',
    }));
    this.statusActionsEl.empty();
    if (phase.kind === 'not-installed') this.renderInstall(phase.provider);
    if (phase.kind === 'not-installed' || phase.kind === 'unavailable' || phase.kind === 'no-provider') {
      this.addStatusButton(t('chat.bots.setup.checkAgain'), () => { void this.check(); });
    }
    if (phase.kind === 'server' || phase.kind === 'not-installed' || phase.kind === 'unavailable' || phase.kind === 'ready') {
      this.renderServer(phase.provider, phase.kind);
    }
    this.renderLocation(phase.kind === 'ready');
    const formEnabled = phase.kind === 'ready';
    // Connecting a server brings its bot along, so there is nothing to fill in until Hermes is there.
    this.formEl.toggleClass('claudian-hidden', !formEnabled && phase.kind !== 'creating');
    for (const input of [this.nameInput, this.profileInput, this.titleInput, this.descriptionInput]) {
      input.disabled = !formEnabled;
    }
    this.soulArea.disabled = !formEnabled;
    this.createButton.disabled = !formEnabled;
    this.createButton.setText(phase.kind === 'creating' ? t('chat.bots.setup.creating') : t('chat.bots.setup.create'));
  }

  /** The other way to have Hermes: a server that already runs it. */
  private renderServer(provider: BotProfileProvider, status: 'server' | 'not-installed' | 'unavailable' | 'ready'): void {
    const draft = this.serverDraft;
    if (!draft) {
      this.addStatusButton(t('chat.bots.setup.connectServer'), () => {
        this.openServerDraft();
        if (status === 'ready') this.render();
        else this.setPhase({ kind: 'server', provider });
        this.statusActionsEl.querySelector('input')?.focus();
      }, status === 'not-installed' && process.platform !== 'darwin');
      return;
    }
    const form = this.statusActionsEl.createDiv({ cls: 'claudian-bot-setup-server' });
    if (status === 'ready') {
      form.createEl('p', { cls: 'setting-item-description', text: t('chat.bots.setup.serverDesc') });
    }
    const fields = [
      ['ssh', 'chat.bots.setup.serverAddress', 'root@203.0.113.7'],
      ['folder', 'chat.bots.setup.serverFolder', '~/vault'],
    ] as const;
    for (const [key, label, placeholder] of fields) {
      new AccessibleSetting(form).setName(t(label)).addText((text) => {
        text.inputEl.setAttribute('aria-label', t(label));
        text.setPlaceholder(placeholder).setValue(draft[key]).onChange((value) => { draft[key] = value; });
      });
    }
    form.createEl('p', { cls: 'setting-item-description', text: t('chat.bots.setup.serverFolderNote') });
    if (draft.error) {
      form.createEl('p', { cls: 'claudian-bot-setup-error', text: draft.error, attr: { role: 'alert' } });
      form.createEl('p', { cls: 'setting-item-description', text: t('chat.bots.setup.serverSetupNote') });
    }
    this.addStatusButton(t('chat.bots.setup.connect'), () => { void this.connect(provider); }, true);
    if (draft.error) this.renderServerSetup(provider, draft);
    if (status === 'server') {
      this.addStatusButton(t('chat.bots.setup.useThisComputer'), () => {
        this.serverDraft = null;
        this.start = 'this-computer';
        void this.check();
      });
    }
  }

  /** What a server that didn't connect may be missing, all handled by one command the user runs in a terminal. */
  private renderServerSetup({ profiles }: BotProfileProvider, draft: { ssh: string; folder: string }): void {
    if (process.platform === 'darwin') {
      this.addStatusButton(t('chat.bots.setup.serverSetupRun'), () => {
        void profiles.runServerSetupInTerminal(draft.ssh, draft.folder).catch(noticeError);
      });
    }
    this.addStatusButton(t('chat.bots.setup.serverSetupCopy'), () => {
      try {
        copyCommand(profiles.serverSetupCommand(draft.ssh, draft.folder));
      } catch (error) {
        noticeError(error);
      }
    });
  }

  private openServerDraft(): void {
    const vault = (this.host.providerHost.workingDirectory ?? '').split(/[\\/]/).pop() ?? '';
    const folder = vault.replace(/[^\w.-]+/g, '-').replace(/^[-.]+|-+$/g, '') || 'vault';
    this.serverDraft = { error: '', folder: `~/${folder}`, ssh: '' };
  }

  private async connect(provider: BotProfileProvider): Promise<void> {
    const draft = this.serverDraft;
    const { phase } = this;
    if (!draft || phase.kind === 'connecting') return;
    this.setPhase({ kind: 'connecting', provider });
    try {
      const server = await provider.profiles.connectServer(draft.ssh, draft.folder);
      await syncProviderBots(this.host, provider.providerId);
      if (this.closed) return;
      this.serverDraft = null;
      this.start = undefined;
      if (await this.openBotFrom(provider, server.name)) {
        if (server.isFolderEmpty) new Notice(t('chat.bots.setup.serverFolderEmpty', { path: server.folder }), 0);
        return;
      }
      this.location = server;
      await this.check();
    } catch (error) {
      draft.error = error instanceof Error ? error.message : String(error);
      this.setPhase(phase);
    }
  }

  /** Closes on a machine's main bot (Hermes' default one, else the first) once its bots are in the vault; false: it has none. */
  private async openBotFrom(provider: BotProfileProvider, machine: string): Promise<boolean> {
    const bots = this.host.projects.list().filter(isProfileBot)
      .filter(bot => bot.bot.profile.providerId === provider.providerId && botMachine(bot) === machine);
    const first = bots.find(({ bot }) => bot.profile.name.split('@')[0] === 'default') ?? bots[0];
    if (!first) return false;
    new Notice(t('chat.bots.setup.serverConnected', {
      server: machine || t('chat.bots.setup.thisComputer'), count: String(bots.length),
    }));
    this.close();
    await this.onCreated(first);
    return true;
  }

  /** Asked only when there is a choice. */
  private renderLocation(enabled: boolean): void {
    this.locationEl.empty();
    if (this.locations.length < 2) return;
    new AccessibleSetting(this.locationEl).setName(t('chat.bots.setup.runsOn')).addDropdown((dropdown) => {
      for (const location of this.locations) {
        dropdown.addOption(location?.name ?? '', location?.name ?? t('chat.bots.setup.thisComputer'));
      }
      dropdown.setValue(this.location?.name ?? '').onChange((name) => {
        this.location = this.locations.find(location => location?.name === name) ?? null;
        this.render();
      });
      dropdown.selectEl.setAttribute('aria-label', t('chat.bots.setup.runsOn'));
      dropdown.setDisabled(!enabled);
    });
  }

  private renderInstall(provider: BotProfileProvider): void {
    const command = provider.profiles.installCommand;
    const block = this.statusActionsEl.createDiv({ cls: 'claudian-hermes-install-command' });
    block.createEl('code', { text: command });
    this.statusActionsEl.createEl('p', { cls: 'setting-item-description', text: t('chat.bots.setup.installNote') });
    if (process.platform === 'darwin') {
      this.addStatusButton(t('chat.bots.setup.runInstaller'), () => {
        void provider.profiles.runInstallerInTerminal().catch(noticeError);
      }, true);
    }
    this.addStatusButton(t('settings.hermes.installModal.copy'), () => copyCommand(command));
  }

  private addStatusButton(label: string, onClick: () => void, primary = false): void {
    const button = this.statusActionsEl.createEl('button', {
      cls: primary ? 'mod-cta' : '',
      text: label,
      attr: { type: 'button' },
    });
    button.addEventListener('click', onClick);
  }

  private async check(): Promise<void> {
    this.setPhase({ kind: 'checking' });
    try {
      const provider = await resolveBotProfileProvider(this.host.providerHost);
      if (!provider) {
        this.setPhase({ kind: 'no-provider' });
        return;
      }
      const servers = provider.profiles.listServers();
      const takesThisComputer = this.start === 'this-computer';
      const usesThisComputer = takesThisComputer || hasBotsFrom(this.host.projects, '');
      if (this.start === 'server' || (!usesThisComputer && servers.length === 0)) {
        if (!this.serverDraft) this.openServerDraft();
        this.setPhase({ kind: 'server', provider });
        return;
      }
      const status = usesThisComputer ? (await provider.profiles.checkInstallation()).status : 'not-installed';
      if (this.closed) return;
      if (takesThisComputer && status === 'ready') {
        await provider.profiles.connectThisComputer();
        await syncProviderBots(this.host, provider.providerId, { addThisComputer: true });
        if (this.closed || await this.openBotFrom(provider, '')) return;
      }
      this.locations = [...(status === 'ready' ? [null] : []), ...servers];
      const chosen = this.locations.find(location => location?.name === this.location?.name);
      this.location = chosen ?? this.locations[0] ?? null;
      this.setPhase({ kind: takesThisComputer || servers.length === 0 ? status : 'ready', provider });
    } catch {
      this.setPhase({ kind: 'no-provider' });
    }
  }

  private async create(): Promise<void> {
    const { phase } = this;
    if (phase.kind !== 'ready') return;
    const name = this.nameInput.value.trim();
    const id = this.profileInput.value.trim();
    if (!name) {
      new Notice(t('chat.bots.editor.nameRequired'));
      this.nameInput.focus();
      return;
    }
    if (!BOT_PROFILE_NAME_PATTERN.test(id)) {
      new Notice(t('chat.bots.setup.profileInvalid'));
      this.profileInput.focus();
      return;
    }
    const profile = this.location ? `${id}@${this.location.name}` : id;
    const workingDirectory = this.location?.folder ?? this.host.providerHost.workingDirectory;
    if (!workingDirectory) {
      new Notice(t('chat.bots.setup.noFolder'));
      return;
    }
    const { provider } = phase;
    const description = this.descriptionInput.value.trim();
    this.setPhase({ kind: 'creating', provider });
    try {
      await provider.profiles.createProfile({ name: profile, description, soul: this.soulArea.value, workingDirectory });
      const record = await this.host.projects.create({
        name,
        instructions: '',
        memoryPath: profileBotNotePath(profile),
        bot: { title: this.titleInput.value, description, profile: { providerId: provider.providerId, name: profile } },
      });
      if (!isProfileBot(record)) throw new Error(t('chat.bots.errors.create'));
      new Notice(t('chat.bots.setup.created', { name }));
      this.close();
      await this.onCreated(record);
    } catch (error) {
      new Notice(error instanceof Error ? error.message : t('chat.bots.errors.create'), 10_000);
      this.setPhase({ kind: 'ready', provider });
    }
  }
}

function noticeError(error: unknown): void {
  new Notice(error instanceof Error ? error.message : String(error));
}

function copyCommand(command: string): void {
  void navigator.clipboard.writeText(command).then(
    () => new Notice(t('settings.hermes.installModal.copied')),
    () => new Notice(t('settings.hermes.installModal.copyFailed')),
  );
}

const STATUS_TEXT = {
  'checking': 'chat.bots.setup.checking',
  'no-provider': 'chat.bots.setup.noProvider',
  'server': 'chat.bots.setup.serverDesc',
  'not-installed': 'chat.bots.setup.notInstalled',
  'unavailable': 'chat.bots.setup.unavailable',
  'connecting': 'chat.bots.setup.connecting',
  'ready': 'chat.bots.setup.ready',
  'creating': 'chat.bots.setup.ready',
} as const satisfies Record<SetupPhase['kind'], string>;

/** Opens the Bot setup; `onCreated` runs with the new Bot after the dialog closes, such as to open its Bot Chat. */
export function openBotSetup(
  host: BotSetupHost,
  onCreated: (bot: ProfileBotRecord) => void | Promise<void>,
  start?: BotSetupStart,
): void {
  new BotSetupModal(host, onCreated, start).open();
}
