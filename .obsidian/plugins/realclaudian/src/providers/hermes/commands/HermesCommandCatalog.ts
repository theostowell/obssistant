import type { ProviderCommandEntry } from '@/core/providers/commands/ProviderCommandEntry';
import { RuntimeCommandCatalog } from '@/core/providers/commands/RuntimeCommandCatalog';
import type { SlashCommand } from '@/core/types';

/**
 * Hermes commands Claudian already provides or that would fight it: `reset`/`new` would start a scratch session
 * behind the chat (Claudian's `/new` and `/compact` own that), `model` bypasses the model picker, and `steer`/`queue`
 * act on a turn Claudian is tracking. `/compact` is sent to Hermes as `/compress`.
 */
export const HERMES_HIDDEN_COMMANDS: ReadonlySet<string> = new Set(['clear', 'model', 'new', 'queue', 'reset', 'steer']);

export function filterHermesCommands(commands: readonly SlashCommand[]): SlashCommand[] {
  return commands.filter(command => !HERMES_HIDDEN_COMMANDS.has(command.name.toLowerCase()));
}

function slashCommandToEntry(command: SlashCommand): ProviderCommandEntry {
  return {
    agent: command.agent,
    allowedTools: command.allowedTools,
    argumentHint: command.argumentHint,
    content: command.content,
    context: command.context,
    description: command.description,
    disableModelInvocation: command.disableModelInvocation,
    displayPrefix: '/',
    hooks: command.hooks,
    id: command.id,
    insertPrefix: '/',
    isDeletable: false,
    isEditable: false,
    kind: command.kind ?? 'command',
    model: command.model,
    name: command.name,
    providerId: 'hermes',
    scope: 'runtime',
    source: command.source ?? 'sdk',
    userInvocable: command.userInvocable,
  };
}

export class HermesCommandCatalog extends RuntimeCommandCatalog {
  constructor() {
    super({
      dropdownConfig: {
        builtInPrefix: '/',
        commandPrefix: '/',
        providerId: 'hermes',
        skillPrefix: '/',
        triggerChars: ['/'],
      },
      projectEntry: slashCommandToEntry,
    });
  }
}
