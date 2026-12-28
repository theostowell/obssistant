export const GROK_BOT_PROVIDER_ID = 'grokbot' as const;

export interface GrokBotProviderSettings {
  /** Whether the user turned Grok Bots on. Off by default: turning it on reads the Grok Bot app's sign-in. */
  enabled: boolean;
}

export const DEFAULT_GROK_BOT_PROVIDER_SETTINGS: Readonly<GrokBotProviderSettings> = Object.freeze({ enabled: false });

export function decodeGrokBotConfig(config: Readonly<Record<string, unknown>>): GrokBotProviderSettings {
  return { enabled: config.enabled === true };
}
