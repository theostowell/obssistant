import { getInstallationKey } from '@/core/device/InstallationKey';

import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import type { ProviderModelCatalogRefreshResult } from '../../../core/providers/types';
import {
  decodeHermesConfig,
  type HermesCatalogSnapshot,
  type HermesProviderSettings,
  updateHermesConfig,
} from '../config';
import type { HermesModel } from '../models';
import { computeHermesRuntimeInputHash } from './HermesRuntimeEnvironment';

export interface HermesModelDiscovery {
  loadMetadata(signal?: AbortSignal, profile?: string): Promise<{ currentModelId: string | null; models: HermesModel[] }>;
  loadModels?(signal?: AbortSignal, profile?: string): Promise<{ currentModelId: string | null; models: HermesModel[] }>;
}

const FAILURE_RETRY_MS = 30_000;
const EMPTY_RETRY_MS = 60_000;

/**
 * Hermes reports its models (every provider the profile is signed in to) in each session response. Live reports from
 * chat sessions and standalone discovery both write the same per-host catalog, scoped by profile so each Bot sees and
 * switches its own profile's models.
 */
export class HermesModelCatalog {
  private disposed = false;
  private readonly disposeController = new AbortController();
  private readonly inflight = new Map<string, Promise<ProviderModelCatalogRefreshResult>>();
  private readonly lastAttempt = new Map<string, { contextKey: string; at: number; ok: boolean }>();

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly discovery: HermesModelDiscovery,
  ) {}

  async refresh(signal: AbortSignal, profile?: string): Promise<ProviderModelCatalogRefreshResult> {
    const normalizedProfile = profile?.trim() || undefined;
    if (this.disposed || signal.aborted || !decodeHermesConfig(this.host.config, this.host.selection).enabled) {
      return { changed: false };
    }
    const key = normalizedProfile ?? '';
    const contextKey = this.#getContextKey(normalizedProfile);
    let metadata: Awaited<ReturnType<HermesModelDiscovery['loadMetadata']>>;
    try {
      metadata = this.discovery.loadModels
        ? await this.discovery.loadModels(signal, normalizedProfile)
        : await this.discovery.loadMetadata(signal, normalizedProfile);
    } catch (error) {
      this.lastAttempt.set(key, { contextKey, at: Date.now(), ok: false });
      return { changed: false, diagnostics: `Could not list Hermes models: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (signal.aborted) return { changed: false };
    if (metadata.models.length === 0) {
      this.lastAttempt.set(key, { contextKey, at: Date.now(), ok: true });
      return { changed: false, diagnostics: 'Hermes reported no available models.' };
    }
    this.lastAttempt.set(key, { contextKey, at: Date.now(), ok: true });
    return this.#persist(metadata.models, metadata.currentModelId, normalizedProfile, contextKey, signal);
  }

  /** On-demand discovery for one profile (deduplicated per profile, with cooldown after empty or failed attempts). */
  refreshProfile(profile: string, options?: { force?: boolean }): Promise<ProviderModelCatalogRefreshResult> {
    const normalizedProfile = profile.trim() || undefined;
    if (this.disposed || !decodeHermesConfig(this.host.config, this.host.selection).enabled) {
      return Promise.resolve({ changed: false });
    }
    const key = normalizedProfile ?? '';
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const contextKey = this.#getContextKey(normalizedProfile);
    const previous = this.lastAttempt.get(key);
    if (!options?.force && previous && previous.contextKey === contextKey) {
      const cooldown = previous.ok ? EMPTY_RETRY_MS : FAILURE_RETRY_MS;
      if (Date.now() - previous.at < cooldown) return Promise.resolve({ changed: false });
    }
    const flight = this.refresh(this.disposeController.signal, normalizedProfile)
      .finally(() => { if (this.inflight.get(key) === flight) this.inflight.delete(key); });
    this.inflight.set(key, flight);
    return flight;
  }

  mergeLiveModels(models: HermesModel[], defaultModelId: string | null, profile?: string): Promise<ProviderModelCatalogRefreshResult> {
    if (this.disposed || models.length === 0) return Promise.resolve({ changed: false });
    const normalizedProfile = profile?.trim() || undefined;
    return this.#persist(models, defaultModelId, normalizedProfile, this.#getContextKey(normalizedProfile));
  }

  dispose(): void {
    this.disposed = true;
    this.disposeController.abort();
  }

  async #persist(
    models: HermesModel[],
    defaultModelId: string | null,
    profile: string | undefined,
    contextKey: string,
    signal?: AbortSignal,
  ): Promise<ProviderModelCatalogRefreshResult> {
    let result: ProviderModelCatalogRefreshResult = { changed: false };
    await this.host.updateConfig((config, selection) => {
      const current = decodeHermesConfig(config, selection);
      // Reports from a superseded CLI, profile or environment must not overwrite the current catalog.
      if (this.disposed || signal?.aborted || this.#contextKeyOf(current, profile) !== contextKey) return false;
      const hostKey = getInstallationKey();
      const effectiveProfile = profile ?? current.profile;
      const updatesConnected = !profile || (current.profile !== '' && profile === current.profile);
      const previous = updatesConnected
        ? current.currentCatalog
        : (effectiveProfile ? current.currentProfileCatalogs[effectiveProfile] ?? null : null);
      const next: HermesCatalogSnapshot = {
        defaultModelId: defaultModelId ?? previous?.defaultModelId ?? null,
        models,
        refreshedAt: Date.now(),
      };
      const snapshotEqual = (snapshot: HermesCatalogSnapshot | null | undefined) => (
        JSON.stringify([snapshot?.defaultModelId, snapshot?.models]) === JSON.stringify([next.defaultModelId, next.models])
      );
      const connectedChanged = updatesConnected && !snapshotEqual(current.currentCatalog);
      const profileChanged = Boolean(effectiveProfile) && !snapshotEqual(current.currentProfileCatalogs[effectiveProfile]);
      if (!connectedChanged && !profileChanged) return false;
      updateHermesConfig(config, selection, {
        ...(connectedChanged ? { catalogsByHost: { ...current.catalogsByHost, [hostKey]: next } } : {}),
        ...(profileChanged ? {
          profileCatalogsByHost: {
            ...current.profileCatalogsByHost,
            [hostKey]: {
              ...current.currentProfileCatalogs,
              [effectiveProfile]: next,
            },
          },
        } : {}),
      });
      result = { changed: true, persistedSettingsChanged: true };
      return true;
    });
    if (result.changed) this.host.notifyChatOptionsChanged();
    return result;
  }

  #getContextKey(profile?: string): string {
    return this.#contextKeyOf(decodeHermesConfig(this.host.config, this.host.selection), profile);
  }

  #contextKeyOf(settings: HermesProviderSettings, profile?: string): string {
    return computeHermesRuntimeInputHash(profile ? { ...settings, profile } : settings, this.host.environmentText);
  }
}
