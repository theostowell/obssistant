import { type App, Notice } from 'obsidian';

import { t } from '@/i18n/i18n';

import { AccessibleModal } from './AccessibleModal';

export interface TextFileEditorOptions {
  readonly title: string;
  readonly description: string;
  load(): Promise<string>;
  save(content: string): Promise<void>;
}

/**
 * Edits one text file that lives outside the vault, such as a Hermes profile's `SOUL.md`. The file is read when the
 * dialog opens and written only on Save; a failed save keeps the dialog and the edit.
 */
export class TextFileEditorModal extends AccessibleModal {
  private area!: HTMLTextAreaElement;
  private saveButton!: HTMLButtonElement;
  private loaded = false;
  private saving = false;

  constructor(app: App, private readonly options: TextFileEditorOptions) {
    super(app);
  }

  onOpen(): void {
    this.setTitle(this.options.title);
    this.modalEl.addClass('claudian-project-modal', 'claudian-text-file-modal');
    this.contentEl.createEl('p', { cls: 'setting-item-description', text: this.options.description });
    this.area = this.contentEl.createEl('textarea', {
      cls: 'claudian-project-instructions claudian-text-file-area',
      attr: { rows: '18', 'aria-label': this.options.title, placeholder: t('common.loading') },
    });
    this.area.disabled = true;

    const actions = this.contentEl.createDiv({ cls: 'claudian-project-modal-actions' });
    const cancel = actions.createEl('button', {
      cls: 'claudian-cancel-btn',
      text: t('common.cancel'),
      attr: { type: 'button' },
    });
    cancel.addEventListener('click', () => this.close());
    this.saveButton = actions.createEl('button', {
      cls: 'claudian-save-btn mod-cta',
      text: t('common.save'),
      attr: { type: 'button' },
    });
    this.saveButton.disabled = true;
    this.saveButton.addEventListener('click', () => { void this.save(); });

    void this.options.load().then((content) => {
      this.area.value = content;
      this.area.placeholder = '';
      this.area.disabled = false;
      this.saveButton.disabled = false;
      this.loaded = true;
      this.area.focus();
    }, (error: unknown) => {
      this.area.placeholder = '';
      new Notice(error instanceof Error ? error.message : String(error));
      this.close();
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private async save(): Promise<void> {
    if (!this.loaded || this.saving) return;
    this.saving = true;
    this.saveButton.disabled = true;
    this.area.disabled = true;
    try {
      await this.options.save(this.area.value);
      this.close();
    } catch (error) {
      new Notice(error instanceof Error ? error.message : String(error));
      this.saving = false;
      this.saveButton.disabled = false;
      this.area.disabled = false;
    }
  }
}
