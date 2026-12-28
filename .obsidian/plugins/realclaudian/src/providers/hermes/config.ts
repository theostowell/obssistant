import { getInstallationKey } from '@/core/device/InstallationKey';

import { replaceProviderConfig } from '../../core/providers/providerConfig';
import type { ProviderSelectionInputs } from '../../core/providers/ProviderRuntimeHost';
import { normalizeHostnameStringMap } from '../../core/providers/settings/HostnameStringMap';
import type { HostnameCLIPaths } from '../../core/types/settings';
import {
  decodeHermesModelId,
  type HermesModel,
  normalizeHermesModels,
} from './models';

export interface HermesCatalogSnapshot {
  defaultModelId: string | null;
  models: HermesModel[];
  refreshedAt: number;
}

export interface PersistedHermesProviderSettings {
  catalogsByHost: Record<string, HermesCatalogSnapshot>;
  cliPath: string;
  cliPathsByHost: HostnameCLIPaths;
  enabled: boolean;
  environmentHash: string;
  environmentVariables: string;
  preferredReasoningByModel: Record<string, string>;
  /** Hermes profile (`hermes -p <profile>`); empty means Hermes' active profile. */
  profile: string;
  /** Per-profile model catalogs on each host (`hostKey -> profile -> snapshot`). */
  profileCatalogsByHost: Record<string, Record<string, HermesCatalogSnapshot>>;
  /** Machines whose Hermes bots the vault can add: `<name> <ssh destination> <working folder>` per line. */
  remotes: string;
  visibleModels: string[] | null;
}

export interface HermesProviderSettings extends PersistedHermesProviderSettings {
  currentCatalog: HermesCatalogSnapshot | null;
  currentProfileCatalogs: Record<string, HermesCatalogSnapshot>;
}

/** Hermes needs its own install, so like the other non-Claude providers it starts disabled; every reported model is shown. */
export const DEFAULT_HERMES_PROVIDER_SETTINGS: Readonly<PersistedHermesProviderSettings> = Object.freeze({
  catalogsByHost: {},
  cliPath: '',
  cliPathsByHost: {},
  enabled: false,
  environmentHash: '',
  environmentVariables: '',
  preferredReasoningByModel: {},
  profile: '',
  profileCatalogsByHost: {},
  remotes: '',
  visibleModels: null,
});

/**
 * Profile names Hermes accepts for `-p`, and `<profile>@<remote>` for one on a server; anything else is ignored rather
 * than passed to the CLI.
 */
const PROFILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(@[A-Za-z0-9][A-Za-z0-9._-]{0,31})?$/;

export function normalizeHermesProfile(value: unknown): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return PROFILE_NAME_PATTERN.test(trimmed) ? trimmed : '';
}

/** Explicit selection order wins; an unset selection shows the catalog with its default first. */
export function getOrderedHermesVisibleModelIds(settings: HermesProviderSettings): string[] {
  if (settings.visibleModels !== null) return [...settings.visibleModels];
  const models = settings.currentCatalog?.models ?? [];
  const defaultModelId = settings.currentCatalog?.defaultModelId;
  if (!defaultModelId || !models.some(model => model.rawId === defaultModelId)) {
    return models.map(model => model.rawId);
  }
  return [defaultModelId, ...models.filter(model => model.rawId !== defaultModelId).map(model => model.rawId)];
}

export function decodeHermesConfig(
  config: Readonly<Record<string, unknown>>,
  selection: Pick<ProviderSelectionInputs, 'referencedModelIds'>,
): HermesProviderSettings {
  const hostKey = getInstallationKey();
  const catalogsByHost = normalizeCatalogsByHost(config.catalogsByHost ?? config.selectedModelsByHost);
  const profileCatalogsByHost = normalizeProfileCatalogsByHost(config.profileCatalogsByHost ?? config.profileModelsByHost);
  const currentCatalog = catalogsByHost[hostKey] ?? null;
  const currentProfileCatalogs = profileCatalogsByHost[hostKey] ?? {};
  const visibleModels = normalizeVisibleModels(config.visibleModels);
  const allowed = collectAllowedModelIds(currentCatalog, currentProfileCatalogs, visibleModels, selection);
  return {
    catalogsByHost,
    cliPath: readTrimmedString(config.cliPath),
    cliPathsByHost: normalizeHostnameStringMap(config.cliPathsByHost),
    currentCatalog,
    currentProfileCatalogs,
    enabled: typeof config.enabled === 'boolean' ? config.enabled : DEFAULT_HERMES_PROVIDER_SETTINGS.enabled,
    environmentHash: readTrimmedString(config.environmentHash),
    environmentVariables: typeof config.environmentVariables === 'string' ? config.environmentVariables : '',
    preferredReasoningByModel: normalizeModelStringMap(config.preferredReasoningByModel, allowed),
    profile: normalizeHermesProfile(config.profile),
    profileCatalogsByHost,
    remotes: typeof config.remotes === 'string' ? config.remotes : '',
    visibleModels,
  };
}

/** Applies updates to a stored configuration in place. */
export function updateHermesConfig(
  config: Record<string, unknown>,
  selection: Pick<ProviderSelectionInputs, 'referencedModelIds'>,
  updates: Partial<HermesProviderSettings>,
): HermesProviderSettings {
  const current = decodeHermesConfig(config, selection);
  const hostKey = getInstallationKey();
  let cliPathsByHost = updates.cliPathsByHost !== undefined
    ? normalizeHostnameStringMap(updates.cliPathsByHost)
    : { ...current.cliPathsByHost };
  let cliPath = current.cliPath;
  if ('cliPath' in updates && updates.cliPathsByHost === undefined) {
    const hostCliPath = readTrimmedString(updates.cliPath);
    cliPathsByHost = { ...cliPathsByHost };
    if (hostCliPath) cliPathsByHost[hostKey] = hostCliPath;
    else delete cliPathsByHost[hostKey];
    cliPath = '';
  } else if (updates.cliPathsByHost !== undefined) {
    cliPath = readTrimmedString(updates.cliPath);
  }
  const catalogsByHost = updates.catalogsByHost !== undefined
    ? normalizeCatalogsByHost(updates.catalogsByHost)
    : { ...current.catalogsByHost };
  const profileCatalogsByHost = updates.profileCatalogsByHost !== undefined
    ? normalizeProfileCatalogsByHost(updates.profileCatalogsByHost)
    : { ...current.profileCatalogsByHost };
  const currentCatalog = catalogsByHost[hostKey] ?? null;
  const currentProfileCatalogs = profileCatalogsByHost[hostKey] ?? {};
  const visibleModels = updates.visibleModels !== undefined
    ? normalizeVisibleModels(updates.visibleModels)
    : current.visibleModels;
  const allowed = collectAllowedModelIds(currentCatalog, currentProfileCatalogs, visibleModels, selection);
  const next: PersistedHermesProviderSettings = {
    catalogsByHost,
    cliPath,
    cliPathsByHost,
    enabled: updates.enabled ?? current.enabled,
    environmentHash: updates.environmentHash !== undefined
      ? readTrimmedString(updates.environmentHash)
      : current.environmentHash,
    environmentVariables: updates.environmentVariables ?? current.environmentVariables,
    preferredReasoningByModel: normalizeModelStringMap(
      updates.preferredReasoningByModel ?? current.preferredReasoningByModel,
      allowed,
    ),
    profile: updates.profile !== undefined ? normalizeHermesProfile(updates.profile) : current.profile,
    profileCatalogsByHost,
    remotes: updates.remotes ?? current.remotes,
    visibleModels,
  };
  replaceProviderConfig(config, next as unknown as Record<string, unknown>);
  return { ...next, currentCatalog, currentProfileCatalogs };
}

export function normalizeHermesCatalogSnapshot(value: unknown): HermesCatalogSnapshot | null {
  if (!isRecord(value)) return null;
  return {
    defaultModelId: normalizeRawModelId(value.defaultModelId),
    models: normalizeHermesModels(value.models),
    refreshedAt: typeof value.refreshedAt === 'number' && Number.isFinite(value.refreshedAt) && value.refreshedAt >= 0
      ? Math.floor(value.refreshedAt)
      : 0,
  };
}

function normalizeCatalogsByHost(value: unknown): Record<string, HermesCatalogSnapshot> {
  if (!isRecord(value)) return {};
  const catalogs: Record<string, HermesCatalogSnapshot> = {};
  for (const [hostKey, snapshot] of Object.entries(value)) {
    const key = hostKey.trim();
    const normalized = normalizeHermesCatalogSnapshot(snapshot);
    if (key && normalized) {
      Object.defineProperty(catalogs, key, { value: normalized, enumerable: true, writable: true, configurable: true });
    }
  }
  return catalogs;
}

function normalizeProfileCatalogsByHost(value: unknown): Record<string, Record<string, HermesCatalogSnapshot>> {
  if (!isRecord(value)) return {};
  const byHost: Record<string, Record<string, HermesCatalogSnapshot>> = {};
  for (const [hostKey, profiles] of Object.entries(value)) {
    const key = hostKey.trim();
    if (!key || !isRecord(profiles)) continue;
    const normalizedProfiles: Record<string, HermesCatalogSnapshot> = {};
    for (const [profile, snapshot] of Object.entries(profiles)) {
      const profileKey = normalizeHermesProfile(profile);
      const normalized = normalizeHermesCatalogSnapshot(snapshot);
      if (profileKey && normalized) {
        Object.defineProperty(normalizedProfiles, profileKey, {
          value: normalized,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    if (Object.keys(normalizedProfiles).length > 0) {
      Object.defineProperty(byHost, key, {
        value: normalizedProfiles,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return byHost;
}

function normalizeVisibleModels(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const ids: string[] = [];
  for (const entry of value) {
    const rawId = normalizeRawModelId(entry);
    if (rawId && !ids.includes(rawId)) ids.push(rawId);
  }
  return ids;
}

function collectAllowedModelIds(
  catalog: HermesCatalogSnapshot | null,
  profileCatalogs: Readonly<Record<string, HermesCatalogSnapshot>>,
  visibleModels: readonly string[] | null,
  selection: Pick<ProviderSelectionInputs, 'referencedModelIds'>,
): Set<string> | null {
  const catalogModels = [
    ...(catalog?.models ?? []),
    ...Object.values(profileCatalogs).flatMap(entry => entry.models),
  ];
  // Without a catalog, keep stored metadata until discovery can judge it.
  if (catalogModels.length === 0) return null;
  const allowed = new Set(catalogModels.map(model => model.rawId));
  for (const id of visibleModels ?? []) allowed.add(id);
  for (const id of selection.referencedModelIds) {
    const rawId = decodeHermesModelId(id);
    if (rawId) allowed.add(rawId);
  }
  return allowed;
}

function normalizeModelStringMap(value: unknown, allowed: ReadonlySet<string> | null): Record<string, string> {
  if (!isRecord(value)) return {};
  const normalized: Record<string, string> = {};
  for (const [modelId, entry] of Object.entries(value)) {
    const rawId = normalizeRawModelId(modelId);
    const text = readTrimmedString(entry);
    if (!rawId || !text || (allowed && !allowed.has(rawId))) continue;
    Object.defineProperty(normalized, rawId, { value: text, enumerable: true, writable: true, configurable: true });
  }
  return normalized;
}

function normalizeRawModelId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  if (!normalized) return null;
  return decodeHermesModelId(normalized) ?? normalized;
}

function readTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
