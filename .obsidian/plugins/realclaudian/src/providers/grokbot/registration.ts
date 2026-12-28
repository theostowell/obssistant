import { NOOP_TASK_RESULT_INTERPRETER } from '@/core/providers/NoopTaskResultInterpreter';
import { getProviderConfig, setProviderConfig } from '@/core/providers/providerConfig';
import { hasStoredConfigNormalization } from '@/core/providers/settings/storedSettings';
import type { ProviderModule } from '@/core/providers/types';

import { getGrokBotWorkspaceServices, grokBotWorkspaceRegistration } from './app/GrokBotWorkspaceServices';
import { GrokBotExecutionBackend } from './execution/GrokBotExecutionBackend';
import { grokBotModelPolicy } from './grokBotModelPolicy';
import { GrokBotConversationHistoryService } from './history/GrokBotConversationHistoryService';
import { decodeGrokBotConfig, GROK_BOT_PROVIDER_ID } from './settings';

export const grokBotProviderRegistration: ProviderModule = {
  id: GROK_BOT_PROVIDER_ID,
  blankTabOrder: 0,
  capabilities: Object.freeze({
    providerId: GROK_BOT_PROVIDER_ID,
    supportsNativeHistory: true,
    supportsEphemeralSessions: false,
    supportsRewind: false,
    supportsFork: false,
    supportsProviderCommands: false,
    supportsImageAttachments: false,
    supportsTurnSteer: false,
    reasoningControl: 'none',
  }),
  chatUIConfig: grokBotModelPolicy,
  createExecutionBackend: () => new GrokBotExecutionBackend(getGrokBotWorkspaceServices().client),
  displayName: 'Grok Bot',
  historyService: new GrokBotConversationHistoryService(() => getGrokBotWorkspaceServices().client),
  // Enabled providers are offered for new chats, titles and inline edits. A Grok Bot is only ever reached through its
  // own chat, whatever the user's on/off setting (`GrokBotProviderSettings.enabled`) says.
  isEnabled: () => false,
  modelPolicy: grokBotModelPolicy,
  settingsReconciler: { reconcileModelWithEnvironment: () => ({ changed: false }) },
  settingsStorage: {
    normalizeStored(target, stored) {
      const config = getProviderConfig(stored, GROK_BOT_PROVIDER_ID);
      setProviderConfig(target, GROK_BOT_PROVIDER_ID, { ...decodeGrokBotConfig(config) });
      return hasStoredConfigNormalization(config, getProviderConfig(target, GROK_BOT_PROVIDER_ID));
    },
  },
  taskResultInterpreter: NOOP_TASK_RESULT_INTERPRETER,
  workspace: grokBotWorkspaceRegistration,
};
