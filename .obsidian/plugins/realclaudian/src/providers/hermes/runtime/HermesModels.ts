import { createConfigCatalogStore, type ProviderModelCatalog, ProviderModelCatalogController } from '../../../core/providers/models/ProviderModelCatalog';
import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import { decodeHermesConfig, getOrderedHermesVisibleModelIds, updateHermesConfig } from '../config';
import type { HermesModelCatalog } from './HermesModelCatalog';

export function createHermesModels(
  host: ProviderRuntimeHost,
  catalog: Pick<HermesModelCatalog, 'refresh' | 'refreshProfile'>,
): ProviderModelCatalogController & Pick<ProviderModelCatalog, 'refreshProfile'> {
  const controller = new ProviderModelCatalogController({
    providerName: 'Hermes',
    store: createConfigCatalogStore(host, {
      update: updateHermesConfig,
      read: (config, selection) => {
        const current = decodeHermesConfig(config, selection);
        return {
          // Models go by the name Hermes gives them.
          aliases: {},
          enabled: current.enabled,
          models: (current.currentCatalog?.models ?? []).map(model => ({ id: model.rawId, name: model.displayName })),
          selectedIds: getOrderedHermesVisibleModelIds(current),
        };
      },
    }),
    discover: signal => catalog.refresh(signal),
  });
  return Object.assign(controller, {
    refreshProfile: (profile: string, options?: { force?: boolean }) => catalog.refreshProfile(profile, options),
  });
}
