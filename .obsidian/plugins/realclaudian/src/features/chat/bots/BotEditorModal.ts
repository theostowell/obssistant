import { type App, Notice } from 'obsidian';

import { botAvatar } from '@/core/bots/botAvatarImage';
import { type BotRecord, defaultBotMemoryPath } from '@/core/bots/botChat';
import { type ProjectCreateInput, ProjectMemoryPathTakenError } from '@/core/types';
import { t } from '@/i18n/i18n';
import { renderBotAvatar } from '@/shared/components/BotAvatar';
import { AccessibleModal } from '@/shared/modals/AccessibleModal';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';

/** The soul a new Bot starts with; the user rewrites it to make a specialist. */
export const DEFAULT_BOT_SOUL = `You help the user think, write, find and organise things in their Obsidian vault.

- Be direct and warm. Skip filler and don't over-explain.
- Ground what you say in the vault: search and read notes before claiming what's in them, and point to notes as [[wikilinks]].
- Small, clearly requested edits are fine. Ask before large or destructive changes, like moving, deleting or rewriting many notes.
- The user has the final word on their writing. Suggest, and keep their voice rather than replacing it with yours.`;

export interface BotEditorOptions {
  /** The Bot being edited; null creates one. */
  bot: BotRecord | null;
  /** Persists the input; a rejection keeps the modal open. */
  save(input: ProjectCreateInput & { bot: NonNullable<ProjectCreateInput['bot']> }): Promise<void>;
  /** Opens the edited Bot's memory file. */
  openMemory?: () => void;
  /** False for a Bot whose soul its provider profile keeps; the dialog then edits only its name and persona. */
  editsSoul?: boolean;
}

/**
 * The New Agent quick path from Hermes Bot Mode: name, title and description, plus the Bot's soul. A new Bot's
 * memory file is placed under `.obssistant/bots/` from its name.
 */
export class BotEditorModal extends AccessibleModal {
  private nameInput!: HTMLInputElement;
  private titleInput!: HTMLInputElement;
  private descriptionInput!: HTMLInputElement;
  private soulArea!: HTMLTextAreaElement;
  private avatarSlot!: HTMLElement;
  private saveButton!: HTMLButtonElement;
  private saving = false;

  constructor(app: App, private readonly options: BotEditorOptions) {
    super(app);
  }

  onOpen(): void {
    const { bot } = this.options;
    this.setTitle(bot ? t('chat.bots.editor.titleEdit') : t('chat.bots.editor.titleNew'));
    this.modalEl.addClass('claudian-project-modal', 'claudian-bot-modal');

    this.avatarSlot = this.contentEl.createDiv({ cls: 'claudian-bot-modal-avatar' });
    this.renderAvatar(bot?.name ?? '');

    const submitOnEnter = (input: HTMLInputElement): void => {
      input.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' || event.isComposing) return;
        event.preventDefault();
        void this.save();
      });
    };

    new AccessibleSetting(this.contentEl)
      .setName(t('chat.bots.editor.name'))
      .setDesc(t('chat.bots.editor.nameDesc'))
      .addText((text) => {
        this.nameInput = text.inputEl;
        text.inputEl.setAttribute('aria-label', t('chat.bots.editor.name'));
        text.setValue(bot?.name ?? '').setPlaceholder(t('chat.bots.editor.namePlaceholder'))
          .onChange(name => this.renderAvatar(name));
        submitOnEnter(text.inputEl);
      });
    new AccessibleSetting(this.contentEl)
      .setName(t('chat.bots.editor.botTitle'))
      .setDesc(t('chat.bots.editor.botTitleDesc'))
      .addText((text) => {
        this.titleInput = text.inputEl;
        text.inputEl.setAttribute('aria-label', t('chat.bots.editor.botTitle'));
        text.setValue(bot?.bot.title ?? '').setPlaceholder(t('chat.bots.editor.botTitlePlaceholder'));
        submitOnEnter(text.inputEl);
      });
    new AccessibleSetting(this.contentEl)
      .setName(t('chat.bots.editor.description'))
      .setDesc(t('chat.bots.editor.descriptionDesc'))
      .addText((text) => {
        this.descriptionInput = text.inputEl;
        text.inputEl.setAttribute('aria-label', t('chat.bots.editor.description'));
        text.setValue(bot?.bot.description ?? '').setPlaceholder(t('chat.bots.editor.descriptionPlaceholder'));
        submitOnEnter(text.inputEl);
      });

    const editsSoul = this.options.editsSoul !== false;
    const soulSetting = editsSoul ? new AccessibleSetting(this.contentEl)
      .setName(t('chat.bots.editor.soul'))
      .setDesc(t('chat.bots.editor.soulDesc')) : null;
    const { openMemory } = this.options;
    if (soulSetting && bot && openMemory) {
      const openButton = soulSetting.controlEl.createEl('button', {
        cls: 'claudian-project-memory-open',
        text: t('chat.bots.editor.openMemory'),
        attr: { type: 'button' },
      });
      openButton.addEventListener('click', () => {
        this.close();
        openMemory();
      });
    }
    this.soulArea = this.contentEl.createEl('textarea', {
      cls: 'claudian-project-instructions',
      attr: { rows: '10', 'aria-label': t('chat.bots.editor.soul') },
    });
    this.soulArea.value = bot ? bot.instructions : DEFAULT_BOT_SOUL;
    this.soulArea.toggleClass('claudian-hidden', !editsSoul);

    const actions = this.contentEl.createDiv({ cls: 'claudian-project-modal-actions' });
    const cancelButton = actions.createEl('button', {
      cls: 'claudian-cancel-btn',
      text: t('common.cancel'),
      attr: { type: 'button' },
    });
    cancelButton.addEventListener('click', () => this.close());
    this.saveButton = actions.createEl('button', {
      cls: 'claudian-save-btn mod-cta',
      text: bot ? t('common.save') : t('chat.bots.editor.create'),
      attr: { type: 'button' },
    });
    this.saveButton.addEventListener('click', () => { void this.save(); });
    this.nameInput.focus();
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private renderAvatar(name: string): void {
    this.avatarSlot.empty();
    renderBotAvatar(this.avatarSlot, name, 64, botAvatar(this.options.bot));
  }

  private async save(): Promise<void> {
    if (this.saving) return;
    const name = this.nameInput.value.trim();
    if (!name) {
      new Notice(t('chat.bots.editor.nameRequired'));
      this.nameInput.focus();
      return;
    }
    const { bot } = this.options;
    this.setSaving(true);
    try {
      await this.options.save({
        name,
        instructions: this.soulArea.value,
        memoryPath: bot ? bot.memoryPath : defaultBotMemoryPath(name),
        bot: { title: this.titleInput.value, description: this.descriptionInput.value },
      });
      this.close();
    } catch (error) {
      this.setSaving(false);
      if (error instanceof ProjectMemoryPathTakenError) {
        new Notice(t('chat.bots.editor.nameTaken', { name }));
        this.nameInput.focus();
        return;
      }
      new Notice(bot ? t('chat.bots.errors.update') : t('chat.bots.errors.create'));
    }
  }

  private setSaving(saving: boolean): void {
    this.saving = saving;
    for (const input of [this.nameInput, this.titleInput, this.descriptionInput]) input.disabled = saving;
    this.soulArea.disabled = saving;
    this.saveButton.disabled = saving;
  }
}
