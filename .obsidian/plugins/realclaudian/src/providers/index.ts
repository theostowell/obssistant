import { registerProviderModules } from '../core/providers/registerProviderModules';
import { antigravityProviderRegistration } from './antigravity/registration';
import { claudeProviderRegistration } from './claude/registration';
import { codexProviderRegistration } from './codex/registration';
import { deepseekProviderRegistration } from './deepseek/registration';
import { grokProviderRegistration } from './grok/registration';
import { grokBotProviderRegistration } from './grokbot/registration';
import { hermesProviderRegistration } from './hermes/registration';
import { opencodeProviderRegistration } from './opencode/registration';
import { piProviderRegistration } from './pi/registration';

export const BUILT_IN_PROVIDER_MODULES = [
  antigravityProviderRegistration,
  claudeProviderRegistration,
  codexProviderRegistration,
  deepseekProviderRegistration,
  grokProviderRegistration,
  grokBotProviderRegistration,
  hermesProviderRegistration,
  opencodeProviderRegistration,
  piProviderRegistration,
] as const;

registerProviderModules(BUILT_IN_PROVIDER_MODULES);
