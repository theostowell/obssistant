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
  loadMetadata(signal?: AbortSignal): Promise<{ currentModelId: string | null; models: HermesModel[] }>;
}

/**
 * Hermes reports its models (every provider the profile is signed in to) in each session response. Live reports from
 * chat sessions and standalone discovery both write the same per-host catalog.
 */
export class HermesModelCatalog {
  private disposed = false;

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly discovery: HermesModelDiscovery,
  ) {}

  async refresh(signal: AbortSignal): Promise<ProviderModelCatalogRefreshResult> {
    if (this.disposed || signal.aborted || !decodeHermesConfig(this.host.config, this.host.selection).enabled) {
      return { changed: false };
    }
    const contextKey = this.#getContextKey();
    let metadata: Awaited<ReturnType<HermesModelDiscovery['loadMetadata']>>;
    try {
      metadata = await this.discovery.loadMetadata(signal);
    } catch (error) {
      return { changed: false, diagnostics: `Could not list Hermes models: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (signal.aborted) return { changed: false };
    if (metadata.models.length === 0) return { changed: false, diagnostics: 'Hermes reported no available models.' };
    return this.#persist(metadata.models, metadata.currentModelId, contextKey, signal);
  }

  mergeLiveModels(models: HermesModel[], defaultModelId: string | null): Promise<ProviderModelCatalogRefreshResult> {
    if (this.disposed || models.length === 0) return Promise.resolve({ changed: false });
    return this.#persist(models, defaultModelId, this.#getContextKey());
  }

  dispose(): void {
    this.disposed = true;
  }

  async #persist(
    models: HermesModel[],
    defaultModelId: string | null,
    contextKey: string,
    signal?: AbortSignal,
  ): Promise<ProviderModelCatalogRefreshResult> {
    let result: ProviderModelCatalogRefreshResult = { changed: false };
    await this.host.updateConfig((config, selection) => {
      const current = decodeHermesConfig(config, selection);
      // Reports from a superseded CLI, profile or environment must not overwrite the current catalog.
      if (this.disposed || signal?.aborted || this.#contextKeyOf(current) !== contextKey) return false;
      const previous = current.currentCatalog;
      const next: HermesCatalogSnapshot = {
        defaultModelId: defaultModelId ?? previous?.defaultModelId ?? null,
        models,
        refreshedAt: Date.now(),
      };
      const changed = JSON.stringify([previous?.defaultModelId, previous?.models]) !== JSON.stringify([next.defaultModelId, next.models]);
      if (!changed) return false;
      updateHermesConfig(config, selection, {
        catalogsByHost: { ...current.catalogsByHost, [getInstallationKey()]: next },
      });
      result = { changed: true, persistedSettingsChanged: true };
      return true;
    });
    if (result.changed) this.host.notifyChatOptionsChanged();
    return result;
  }

  #getContextKey(): string {
    return this.#contextKeyOf(decodeHermesConfig(this.host.config, this.host.selection));
  }

  #contextKeyOf(settings: HermesProviderSettings): string {
    return computeHermesRuntimeInputHash(settings, this.host.environmentText);
  }
}
