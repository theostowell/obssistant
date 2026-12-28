import type {
  ProviderModelPolicy,
  ProviderUIOption,
} from '../../core/providers/types';
import { getOrderedHermesVisibleModelIds } from './config';
import {
  decodeHermesModelId,
  encodeHermesModelId,
  findHermesModel,
  type HermesModel,
  isHermesModelSelectionId,
  resolveHermesDefaultReasoning,
} from './models';
import { HERMES_PERMISSION_MODE_POLICY } from './permissionModes';
import {
  getHermesProviderSettings,
  HERMES_PROVIDER_ID,
  updateHermesProviderSettings,
} from './settings';

export const hermesModelPolicy: ProviderModelPolicy = {
  permissionModes: HERMES_PERMISSION_MODE_POLICY,

  getModelOptions(settings): ProviderUIOption[] {
    const current = getHermesProviderSettings(settings);
    const catalogModels = current.currentCatalog?.models ?? [];
    const options: ProviderUIOption[] = [];
    for (const rawId of getOrderedHermesVisibleModelIds(current)) {
      const model = catalogModels.find(entry => entry.rawId === rawId);
      const value = encodeHermesModelId(rawId);
      if (!model || options.some(option => option.value === value)) continue;
      options.push({
        label: model.displayName,
        value,
      });
    }
    return options;
  },

  getDefaultModel(settings): string | null {
    const current = getHermesProviderSettings(settings);
    const rawId = getOrderedHermesVisibleModelIds(current)
      .find(id => current.currentCatalog?.models.some(model => model.rawId === id));
    return rawId ? encodeHermesModelId(rawId) : null;
  },

  ownsModel(model): boolean {
    return isHermesModelSelectionId(model);
  },

  supportsReasoningEffort(model, settings): boolean {
    return (getSelectedModel(model, settings)?.reasoningEfforts.length ?? 0) > 0;
  },

  getReasoningOptions(model, settings): ProviderUIOption[] {
    return (getSelectedModel(model, settings)?.reasoningEfforts ?? [])
      .map(effort => ({ label: effort.label, value: effort.value }));
  },

  getDefaultReasoningValue(model, settings): string {
    const rawId = decodeHermesModelId(model);
    const selected = getSelectedModel(model, settings);
    if (!rawId || !selected) return '';
    const preferred = getHermesProviderSettings(settings).preferredReasoningByModel;
    return resolveHermesDefaultReasoning(selected, Object.hasOwn(preferred, rawId) ? preferred[rawId] : undefined);
  },

  isDefaultModel(): boolean {
    return false;
  },

  applyModelDefaults(model, settings): void {
    if (!isRecord(settings)) return;
    const normalized = normalizeSelection(model);
    if (!isHermesModelSelectionId(normalized)) return;
    clearSavedEffortProjection(settings);
    settings.model = normalized;
    settings.effortLevel = this.getDefaultReasoningValue(normalized, settings);
  },

  applyModelProjectionDefaults(model, settings): void {
    if (!isRecord(settings)) return;
    clearSavedEffortProjection(settings);
    if (!decodeHermesModelId(model)) {
      delete settings.effortLevel;
      return;
    }
    settings.effortLevel = this.getDefaultReasoningValue(model, settings);
  },

  applyReasoningSelection(model, value, settings): void {
    if (!isRecord(settings)) return;
    const rawId = decodeHermesModelId(model);
    if (!rawId) {
      clearSavedEffortProjection(settings);
      delete settings.effortLevel;
      return;
    }
    const supported = new Set(getSelectedModel(model, settings)?.reasoningEfforts.map(effort => effort.value) ?? []);
    const preferredReasoningByModel = { ...getHermesProviderSettings(settings).preferredReasoningByModel };
    if (supported.has(value)) {
      Object.defineProperty(preferredReasoningByModel, rawId, { value, enumerable: true, writable: true, configurable: true });
    } else {
      delete preferredReasoningByModel[rawId];
    }
    updateHermesProviderSettings(settings, { preferredReasoningByModel });
  },

  normalizeModelVariant(model): string {
    return normalizeSelection(model);
  },
};

/** Only enabled models resolve; a selection missing from the catalog has no reasoning options. */
function getSelectedModel(model: string, settings: Record<string, unknown>): HermesModel | null {
  const rawId = decodeHermesModelId(model);
  if (!rawId) return null;
  const current = getHermesProviderSettings(settings);
  const catalogModels = current.currentCatalog?.models ?? [];
  const visible = current.visibleModels ?? catalogModels.map(entry => entry.rawId);
  if (!visible.includes(rawId)) return null;
  return findHermesModel(catalogModels, rawId) ?? { displayName: rawId, rawId, reasoningEfforts: [] };
}

function normalizeSelection(model: string): string {
  const rawId = decodeHermesModelId(model);
  return rawId ? encodeHermesModelId(rawId) : model;
}

function clearSavedEffortProjection(settings: Record<string, unknown>): void {
  if (isRecord(settings.savedProviderEffort)) delete settings.savedProviderEffort[HERMES_PROVIDER_ID];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
