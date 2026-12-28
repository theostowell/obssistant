import { type App, Notice } from 'obsidian';

import type { BotProfileModels } from '@/core/providers/bots/ProviderBotProfiles';
import { t } from '@/i18n/i18n';
import { AccessibleModal } from '@/shared/modals/AccessibleModal';

export interface BotModelModalOptions {
  readonly botName: string;
  readonly profile: string;
  load(): Promise<BotProfileModels>;
  save(provider: string, model: string): Promise<void>;
  /** Opens the provider's own setup, for a provider the profile is not signed in to yet. */
  setUpInTerminal(): void;
}

/**
 * Picks a Bot's model, as Hermes Desktop's provider and model dropdowns do: the providers its profile is signed in
 * to, and their models. Signing in to another provider is Hermes' own interactive setup, opened in a terminal.
 */
export class BotModelModal extends AccessibleModal {
  private providerSelect!: HTMLSelectElement;
  private modelSelect!: HTMLSelectElement;
  private saveButton!: HTMLButtonElement;
  private status!: HTMLElement;
  private models: BotProfileModels | null = null;
  private saving = false;

  constructor(app: App, private readonly options: BotModelModalOptions) {
    super(app);
  }

  onOpen(): void {
    this.setTitle(t('chat.bots.model.title', { name: this.options.botName }));
    this.modalEl.addClass('claudian-project-modal', 'claudian-bot-model-modal');
    this.contentEl.createEl('p', {
      cls: 'setting-item-description',
      text: t('chat.bots.model.desc', { profile: this.options.profile }),
    });
    this.status = this.contentEl.createEl('p', {
      cls: 'setting-item-description', text: t('chat.bots.model.loading'), attr: { role: 'status' },
    });

    this.providerSelect = this.#field('provider', t('chat.bots.model.provider'));
    this.modelSelect = this.#field('model', t('chat.bots.model.model'));
    this.providerSelect.addEventListener('change', () => this.#fillModels(this.providerSelect.value, null));
    this.modelSelect.addEventListener('change', () => this.#updateSave());

    const setUp = this.contentEl.createEl('button', {
      cls: 'claudian-bot-model-setup', text: t('chat.bots.model.setupInTerminal'), attr: { type: 'button' },
    });
    setUp.addEventListener('click', () => {
      this.options.setUpInTerminal();
      this.close();
    });

    const actions = this.contentEl.createDiv({ cls: 'claudian-project-modal-actions' });
    const cancel = actions.createEl('button', { cls: 'claudian-cancel-btn', text: t('common.cancel'), attr: { type: 'button' } });
    cancel.addEventListener('click', () => this.close());
    this.saveButton = actions.createEl('button', {
      cls: 'claudian-save-btn mod-cta', text: t('common.save'), attr: { type: 'button' },
    });
    this.saveButton.addEventListener('click', () => { void this.#save(); });
    this.#updateSave();

    void this.options.load().then((models) => {
      this.models = models;
      if (models.providers.length === 0) {
        this.status.setText(t('chat.bots.model.none'));
        return;
      }
      this.status.setText(models.model
        ? t('chat.bots.model.current', { model: models.model })
        : t('chat.bots.model.unset'));
      for (const provider of models.providers) {
        this.providerSelect.createEl('option', {
          value: provider.id,
          text: provider.signedIn ? provider.name : t('chat.bots.model.signedOut', { provider: provider.name }),
        });
      }
      const current = models.providers.find(provider => provider.id === models.provider)
        ?? models.providers.find(provider => provider.signedIn)
        ?? models.providers[0];
      this.providerSelect.value = current.id;
      this.providerSelect.disabled = false;
      this.#fillModels(current.id, current.id === models.provider ? models.model : null);
      this.providerSelect.focus();
    }, (error: unknown) => {
      new Notice(error instanceof Error ? error.message : String(error));
      this.close();
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }

  #field(key: string, label: string): HTMLSelectElement {
    const row = this.contentEl.createDiv({ cls: 'setting-item' });
    const info = row.createDiv({ cls: 'setting-item-info' });
    const name = info.createDiv({ cls: 'setting-item-name', text: label });
    const select = row.createDiv({ cls: 'setting-item-control' }).createEl('select', { cls: 'dropdown' });
    name.id = `claudian-bot-model-${key}`;
    select.setAttribute('aria-labelledby', name.id);
    select.disabled = true;
    return select;
  }

  #fillModels(providerId: string, selected: string | null): void {
    const provider = this.models?.providers.find(candidate => candidate.id === providerId);
    this.modelSelect.empty();
    for (const model of provider?.models ?? []) this.modelSelect.createEl('option', { value: model, text: model });
    // Keep a current model Hermes no longer lists, rather than silently replacing it.
    if (selected && !provider?.models.includes(selected)) {
      this.modelSelect.createEl('option', { value: selected, text: selected });
    }
    if (selected) this.modelSelect.value = selected;
    this.modelSelect.disabled = this.modelSelect.options.length === 0;
    this.#updateSave();
  }

  #updateSave(): void {
    const models = this.models;
    const provider = this.providerSelect.value;
    const model = this.modelSelect.value;
    const changed = !!models && !!model && (provider !== models.provider || model !== models.model);
    this.saveButton.disabled = this.saving || !changed;
  }

  async #save(): Promise<void> {
    if (this.saving) return;
    const provider = this.providerSelect.value;
    const model = this.modelSelect.value;
    this.saving = true;
    this.#updateSave();
    try {
      await this.options.save(provider, model);
      new Notice(t('chat.bots.model.saved', { name: this.options.botName, model }));
      this.close();
    } catch (error) {
      new Notice(`${t('chat.bots.model.failed')} ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.saving = false;
      if (this.saveButton.isConnected) this.#updateSave();
    }
  }
}
