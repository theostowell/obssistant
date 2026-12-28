/**
 * Ephemeral profile scope carried on a settings snapshot so a provider with per-profile model catalogs
 * (such as Hermes Bots) returns the active Bot's models without persisting the scope into settings JSON.
 */
const MODEL_PROFILE_SYMBOL = Symbol.for('obssistant.modelProfile');

type ScopedSettings<T extends Record<string, unknown>> = T & {
  [MODEL_PROFILE_SYMBOL]?: string;
};

export function withModelProfile<T extends Record<string, unknown>>(
  settings: T,
  profile: string | undefined,
): T {
  const normalized = profile?.trim();
  if (!normalized) return settings;
  const scoped: ScopedSettings<T> = { ...settings };
  Object.defineProperty(scoped, MODEL_PROFILE_SYMBOL, {
    value: normalized,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return scoped;
}

export function getModelProfile(settings: Readonly<Record<string, unknown>>): string | undefined {
  const value = (settings as ScopedSettings<Record<string, unknown>>)[MODEL_PROFILE_SYMBOL];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
