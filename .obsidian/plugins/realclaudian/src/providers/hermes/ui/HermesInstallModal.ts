import { Notice } from 'obsidian';

import { t } from '../../../i18n/i18n';
import { AccessibleModal } from '../../../shared/modals/AccessibleModal';
import { HERMES_LEAN_INSTALL_COMMAND } from '../runtime/hermesServerSetup';

export const HERMES_MODEL_COMMAND = 'hermes model';
export const HERMES_DOCS_URL = 'https://hermes-agent.nousresearch.com/docs/getting-started/quickstart';

/**
 * Install instructions for a machine without Hermes. Obssistant cannot install it from inside Obsidian: the installer
 * runs in a terminal and owns the Python environment, so the dialog hands over the exact command to run.
 */
export class HermesInstallModal extends AccessibleModal {
  onOpen(): void {
    this.setTitle(t('settings.hermes.installModal.title'));
    this.modalEl.addClass('claudian-hermes-install-modal');
    const content = this.contentEl;

    content.createEl('p', { text: t('settings.hermes.installModal.intro') });
    this.renderCommand(content, t('settings.hermes.installModal.leanLabel'), HERMES_LEAN_INSTALL_COMMAND);
    content.createEl('p', {
      cls: 'setting-item-description',
      text: t('settings.hermes.installModal.leanNote'),
    });

    content.createEl('p', { text: t('settings.hermes.installModal.modelIntro') });
    this.renderCommand(content, null, HERMES_MODEL_COMMAND);

    content.createEl('p', { text: t('settings.hermes.installModal.finish') });
    const docs = content.createEl('p');
    docs.createEl('a', {
      attr: { href: HERMES_DOCS_URL, rel: 'noopener', target: '_blank' },
      text: t('settings.hermes.installModal.docs'),
    });
  }

  /** A labelled, copyable command block; the label is omitted for one-line follow-ups. */
  private renderCommand(container: HTMLElement, label: string | null, command: string): void {
    if (label) container.createEl('p', { cls: 'claudian-hermes-install-label', text: label });
    const block = container.createDiv({ cls: 'claudian-hermes-install-command' });
    block.createEl('code', { text: command });
    const copy = block.createEl('button', {
      attr: { 'aria-label': t('settings.hermes.installModal.copy'), type: 'button' },
      cls: 'claudian-hermes-install-copy',
      text: t('settings.hermes.installModal.copy'),
    });
    copy.addEventListener('click', () => { void copyCommand(command); });
  }
}

async function copyCommand(command: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(command);
    new Notice(t('settings.hermes.installModal.copied'));
  } catch {
    new Notice(t('settings.hermes.installModal.copyFailed'));
  }
}
