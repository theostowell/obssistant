import { createConfigCatalogStore, ProviderModelCatalogController } from '../../../core/providers/models/ProviderModelCatalog';
import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import { decodeHermesConfig, getOrderedHermesVisibleModelIds, updateHermesConfig } from '../config';
import type { HermesModelCatalog } from './HermesModelCatalog';

export function createHermesModels(
  host: ProviderRuntimeHost,
  catalog: Pick<HermesModelCatalog, 'refresh'>,
): ProviderModelCatalogController {
  return new ProviderModelCatalogController({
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
}
