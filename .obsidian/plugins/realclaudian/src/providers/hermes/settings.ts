import { selectModelMetadata } from '../../core/providers/models/selectedModelMetadata';
import { getProviderConfig, getProviderSelectionInputs, setProviderConfig } from '../../core/providers/providerConfig';
import {
  decodeHermesConfig,
  type HermesProviderSettings,
  updateHermesConfig,
} from './config';

export const HERMES_PROVIDER_ID = 'hermes' as const;

/** Reads Hermes' configuration from the settings document. */
export function getHermesProviderSettings(settings: Record<string, unknown>): HermesProviderSettings {
  return decodeHermesConfig(
    getProviderConfig(settings, HERMES_PROVIDER_ID),
    getProviderSelectionInputs(settings, HERMES_PROVIDER_ID),
  );
}

/** Writes Hermes' configuration into the settings document. */
export function updateHermesProviderSettings(
  settings: Record<string, unknown>,
  updates: Partial<HermesProviderSettings>,
): HermesProviderSettings {
  const config = getProviderConfig(settings, HERMES_PROVIDER_ID);
  const next = updateHermesConfig(config, getProviderSelectionInputs(settings, HERMES_PROVIDER_ID), updates);
  setProviderConfig(settings, HERMES_PROVIDER_ID, config);
  return next;
}

/**
 * Durable projection: only selected models persist; full discovery catalogs stay runtime-only. An unset selection
 * (every model Hermes reports) keeps each catalog's models, since all of them are selected.
 */
export function projectHermesModelSettings(settings: Record<string, unknown>): Record<string, unknown> {
  const current = getHermesProviderSettings(settings);
  const isSelected = (rawId: string) => current.visibleModels === null || current.visibleModels.includes(rawId);
  const selectedModelsByHost = Object.fromEntries(Object.entries(current.catalogsByHost).map(([host, catalog]) => [host, {
    ...catalog,
    defaultModelId: catalog.defaultModelId && isSelected(catalog.defaultModelId) ? catalog.defaultModelId : null,
    models: catalog.models.filter(model => isSelected(model.rawId)),
  }]));
  const selected = new Set([
    ...Object.values(selectedModelsByHost).flatMap(catalog => catalog.models.map(model => model.rawId)),
    ...Object.values(current.profileCatalogsByHost).flatMap(profiles =>
      Object.values(profiles).flatMap(catalog => catalog.models.map(model => model.rawId))),
  ]);
  for (const rawId of current.visibleModels ?? []) selected.add(rawId);
  const config: Record<string, unknown> = {
    ...getProviderConfig(settings, HERMES_PROVIDER_ID),
    preferredReasoningByModel: selectModelMetadata(current.preferredReasoningByModel, selected),
    profileModelsByHost: current.profileCatalogsByHost,
    selectedModelsByHost,
    visibleModels: current.visibleModels,
  };
  delete config.catalogsByHost;
  delete config.profileCatalogsByHost;
  delete config.currentCatalog;
  delete config.currentProfileCatalogs;
  // Nicknames from earlier versions, which nothing shows any more.
  delete config.modelAliases;
  return config;
}
