import { OBSSISTANT_GROK_BOT_PROVIDER_ID } from '@/core/obssistant/policy';
import type { ProviderChatOnlyBots } from '@/core/providers/bots/ProviderBotProfiles';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { t } from '@/i18n/i18n';
import { AccessibleModal } from '@/shared/modals/AccessibleModal';
import { confirm } from '@/shared/modals/ConfirmModal';

import { type BotRosterHost, removeProviderBots, syncProviderBots } from './botRoster';

const PROVIDER_ID = OBSSISTANT_GROK_BOT_PROVIDER_ID;

/** What the tab shows; a sign-in under way outlives the pane, so reopening settings finds it still waiting. */
interface ShownControls {
  readonly status: HTMLElement;
  readonly page: HTMLElement;
  readonly buttons: HTMLElement;
}

/**
 * Signing in to the user's Grok Bots, checking the connection, and signing out, as the Grok Bots settings tab and the
 * welcome's window show it. Signing in lists the bots next to the Hermes ones and shows one where a view has no Bot
 * yet; signing out takes them out of the vault again.
 */
export class GrokBotSignIn {
  #shown: ShownControls | null = null;
  #bots: ProviderChatOnlyBots | null = null;
  #status = '';
  #signIn: { readonly controller: AbortController; url: string } | null = null;
  #busy = false;

  constructor(
    private readonly host: BotRosterHost & Pick<ChatFeatureHost, 'getAllViews'>,
    /** Runs once the vault has the account's bots; not when it has none. */
    private readonly onConnected?: () => void,
  ) {}

  static isAvailable(): boolean {
    return ProviderWorkspaceRegistry.getChatOnlyBotProviderIds().includes(PROVIDER_ID);
  }

  async render(container: HTMLElement): Promise<void> {
    container.createEl('p', { cls: 'setting-item-description', text: t('settings.grokTab.intro') });
    const connection = container.createDiv({ cls: 'claudian-hermes-connection' });
    const shown = {
      status: connection.createDiv({ attr: { 'aria-live': 'polite', role: 'status' }, cls: 'claudian-hermes-status' }),
      page: connection.createDiv(),
      buttons: connection.createDiv({ cls: 'claudian-hermes-buttons' }),
    };
    this.#shown = shown;
    try {
      await ProviderWorkspaceRegistry.ensureInitialized(this.host.providerHost, PROVIDER_ID, 'settings-tab');
      this.#bots = ProviderWorkspaceRegistry.getServices(PROVIDER_ID)?.botChats ?? null;
    } catch (error) {
      shown.status.setText(messageOf(error));
      return;
    }
    if (this.#shown !== shown) return;
    if (this.#signIn || this.#busy) this.#update();
    else if (this.#bots?.signedInWith()) void this.#run(() => this.#check());
    else {
      this.#status = t('settings.grokTab.signedOut');
      this.#update();
    }
  }

  dispose(): void {
    this.#shown = null;
  }

  cancelSignIn(): void {
    this.#signIn?.controller.abort();
  }

  #update(): void {
    const { status, page, buttons } = this.#shown ?? {};
    const bots = this.#bots;
    if (!status || !page || !buttons || !bots) return;
    status.setText(this.#status);

    page.empty();
    // The browser may not have opened, or its tab may be closed.
    if (this.#signIn?.url) page.createEl('a', { attr: { href: this.#signIn.url }, text: t('settings.grokTab.openPage') });

    const hadFocus = buttons.contains(buttons.ownerDocument.activeElement);
    buttons.empty();
    const add = (text: string, onClick: () => void, isMain = false): void => {
      const button = buttons.createEl('button', { attr: { type: 'button' }, text, ...(isMain ? { cls: 'mod-cta' } : {}) });
      button.disabled = this.#busy;
      button.addEventListener('click', onClick);
    };
    if (this.#signIn) {
      add(t('common.cancel'), () => { this.#signIn?.controller.abort(); });
    } else if (bots.signedInWith()) {
      add(t('settings.grokTab.check'), () => { void this.#run(() => this.#check()); }, true);
      add(t('settings.grokTab.signInAgain'), () => { void this.#signInWithBrowser(); });
      add(t('settings.grokTab.signOut'), () => { void this.#signOut(); });
    } else {
      add(t('settings.grokTab.signIn'), () => { void this.#signInWithBrowser(); }, true);
      if (bots.canUseAppSignIn) {
        add(t('settings.grokTab.useApp'), () => {
          void this.#run(async () => {
            await bots.signInWithApp();
            await this.#check();
          });
        });
      }
    }
    if (hadFocus) buttons.querySelector('button')?.focus();
  }

  /** Runs one action with the buttons off; a failure's reason becomes the status. */
  async #run(action: () => Promise<void>): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    this.#status = t('settings.grokTab.checking');
    this.#update();
    try {
      await action();
    } catch (error) {
      this.#status = messageOf(error);
    } finally {
      this.#busy = false;
      this.#update();
    }
  }

  /** Tries the sign-in and adds bots made in the app since. */
  async #check(): Promise<void> {
    const found = await this.#bots!.check();
    const count = String(found);
    await syncProviderBots(this.host, PROVIDER_ID);
    this.#status = this.#bots!.signedInWith() === 'app'
      ? t('settings.grokTab.connectedApp', { count })
      : t('settings.grokTab.connected', { count });
    if (found === 0) return;
    for (const view of this.host.getAllViews()) view.landOnBot();
    this.onConnected?.();
  }

  async #signInWithBrowser(): Promise<void> {
    const bots = this.#bots;
    if (!bots || this.#signIn || this.#busy) return;
    const signIn = { controller: new AbortController(), url: '' };
    this.#signIn = signIn;
    this.#status = t('settings.grokTab.waiting');
    let failure: string | null = null;
    try {
      await bots.signInWithBrowser((url) => {
        signIn.url = url;
        window.open(url);
        this.#update();
      }, signIn.controller.signal);
    } catch (error) {
      failure = signIn.controller.signal.aborted ? t('settings.grokTab.cancelled') : messageOf(error);
    }
    this.#signIn = null;
    if (failure === null) {
      await this.#run(() => this.#check());
      return;
    }
    this.#status = failure;
    this.#update();
  }

  async #signOut(): Promise<void> {
    if (!await confirm(this.host.app, t('settings.grokTab.signOutConfirm'), t('settings.grokTab.signOut'))) return;
    await this.#run(async () => {
      await removeProviderBots(this.host, PROVIDER_ID);
      await this.#bots!.signOut();
      this.#status = t('settings.grokTab.signedOut');
    });
  }
}

/** Signs in to the user's Grok Bots from the welcome; it closes once they are in the vault, on the first one's chat. */
export class GrokBotSignInModal extends AccessibleModal {
  readonly #signIn: GrokBotSignIn;

  constructor(host: ConstructorParameters<typeof GrokBotSignIn>[0]) {
    super(host.app);
    this.#signIn = new GrokBotSignIn(host, () => this.close());
  }

  onOpen(): void {
    this.setTitle(t('chat.bots.setup.openGrok'));
    void this.#signIn.render(this.contentEl);
  }

  onClose(): void {
    this.#signIn.cancelSignIn();
    this.#signIn.dispose();
    this.contentEl.empty();
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
