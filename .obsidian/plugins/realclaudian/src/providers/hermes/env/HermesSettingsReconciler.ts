import { getRuntimeEnvironmentText } from '../../../core/providers/providerEnvironment';
import type { ProviderSettingsReconciler } from '../../../core/providers/types';
import { decodeHermesModelId, encodeHermesModelId } from '../models';
import { computeHermesRuntimeInputHash } from '../runtime/HermesRuntimeEnvironment';
import {
  getHermesProviderSettings,
  HERMES_PROVIDER_ID,
  updateHermesProviderSettings,
} from '../settings';

export const hermesSettingsReconciler: ProviderSettingsReconciler = {
  reconcileModelWithEnvironment(settings) {
    const current = getHermesProviderSettings(settings);
    if (!current.enabled) return { changed: false };
    const environmentHash = computeHermesRuntimeInputHash(current, getRuntimeEnvironmentText(settings, HERMES_PROVIDER_ID));
    if (current.environmentHash === environmentHash) return { changed: false };
    updateHermesProviderSettings(settings, { environmentHash });
    return { changed: true };
  },

  normalizeModelVariantSettings(settings): boolean {
    let changed = normalizeSelectionAt(settings, 'model');
    changed = normalizeSelectionAt(settings, 'titleGenerationModel') || changed;
    const saved = settings.savedProviderModel;
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      changed = normalizeSelectionAt(saved as Record<string, unknown>, HERMES_PROVIDER_ID) || changed;
    }
    return changed;
  },
};

function normalizeSelectionAt(settings: Record<string, unknown>, key: string): boolean {
  const current = settings[key];
  if (typeof current !== 'string') return false;
  const rawId = decodeHermesModelId(current);
  const normalized = rawId ? encodeHermesModelId(rawId) : null;
  if (normalized === null || normalized === current) return false;
  settings[key] = normalized;
  return true;
}
