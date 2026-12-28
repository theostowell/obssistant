import type { ProviderConfigMap } from '../core/types/settings';
import { DEFAULT_ANTIGRAVITY_PROVIDER_SETTINGS } from './antigravity/config';
import { DEFAULT_CLAUDE_PROVIDER_SETTINGS } from './claude/config';
import { DEFAULT_CODEX_PROVIDER_CONFIG } from './codex/config';
import { DEFAULT_DEEPSEEK_PROVIDER_SETTINGS } from './deepseek/config';
import { DEFAULT_GROK_PROVIDER_SETTINGS } from './grok/config';
import { DEFAULT_GROK_BOT_PROVIDER_SETTINGS } from './grokbot/settings';
import { DEFAULT_HERMES_PROVIDER_SETTINGS } from './hermes/config';
import { DEFAULT_OPENCODE_PROVIDER_SETTINGS } from './opencode/config';
import { DEFAULT_PI_PROVIDER_SETTINGS } from './pi/config';

export function getBuiltInProviderDefaultConfigs(): ProviderConfigMap {
  return {
    antigravity: { ...DEFAULT_ANTIGRAVITY_PROVIDER_SETTINGS },
    claude: { ...DEFAULT_CLAUDE_PROVIDER_SETTINGS },
    codex: { ...DEFAULT_CODEX_PROVIDER_CONFIG },
    deepseek: { ...DEFAULT_DEEPSEEK_PROVIDER_SETTINGS },
    grok: { ...DEFAULT_GROK_PROVIDER_SETTINGS },
    grokbot: { ...DEFAULT_GROK_BOT_PROVIDER_SETTINGS },
    hermes: { ...DEFAULT_HERMES_PROVIDER_SETTINGS },
    opencode: { ...DEFAULT_OPENCODE_PROVIDER_SETTINGS },
    pi: { ...DEFAULT_PI_PROVIDER_SETTINGS },
  };
}
