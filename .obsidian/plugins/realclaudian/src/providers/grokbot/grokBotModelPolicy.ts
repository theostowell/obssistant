import type { ProviderChatUIConfig } from '@/core/providers/types';
import { GROK_BOT_ICON, GROK_PROVIDER_ICON } from '@/shared/icons';

const MODEL = 'grok-bot';

/** Grok picks each bot's model, so the chat's model menu holds one entry that says who is answering. */
export const grokBotModelPolicy: ProviderChatUIConfig = {
  getModelOptions: () => [{ label: 'Grok Bot', value: MODEL }],
  getDefaultModel: () => MODEL,
  ownsModel: model => model === MODEL,
  supportsReasoningEffort: () => false,
  getReasoningOptions: () => [],
  getDefaultReasoningValue: () => '',
  isDefaultModel: model => model === MODEL,
  applyModelDefaults: () => undefined,
  normalizeModelVariant: model => model,
  getProviderIcon: () => GROK_PROVIDER_ICON,
  getBotIcon: () => GROK_BOT_ICON,
};
