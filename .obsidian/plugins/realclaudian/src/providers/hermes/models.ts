import {
  DEFAULT_REASONING_VALUE,
  formatReasoningValueLabel,
} from '../../core/providers/reasoning';
import type { ACPSessionConfigOption, ACPSessionConfigSelectOption } from '../acp';

export interface HermesReasoningEffort {
  label: string;
  value: string;
}

export interface HermesModel {
  displayName: string;
  /** Hermes' own `<provider>:<model>` id, such as `anthropic:claude-sonnet-5-5`. */
  rawId: string;
  reasoningEfforts: HermesReasoningEffort[];
}

export const HERMES_MODEL_PREFIX = 'hermes/';
export const HERMES_MODEL_CONFIG_ID = 'model';
export const HERMES_REASONING_CONFIG_ID = 'reasoning_effort';
/** Hermes' edit approval policy, its only ACP permission control. */
export const HERMES_EDIT_POLICY_CONFIG_ID = 'edit_approval_policy';

export function encodeHermesModelId(rawModelId: string): string {
  const normalized = rawModelId.trim();
  if (!normalized || normalized === HERMES_MODEL_PREFIX) return '';
  return normalized.startsWith(HERMES_MODEL_PREFIX)
    ? normalized
    : `${HERMES_MODEL_PREFIX}${normalized}`;
}

export function decodeHermesModelId(model: string): string | null {
  const normalized = model.trim();
  if (!normalized.startsWith(HERMES_MODEL_PREFIX)) return null;
  return normalized.slice(HERMES_MODEL_PREFIX.length).trim() || null;
}

export function isHermesModelSelectionId(model: string): boolean {
  return decodeHermesModelId(model) !== null;
}

export function findHermesModel(
  models: readonly HermesModel[],
  modelId: string,
): HermesModel | null {
  const rawId = decodeHermesModelId(modelId) ?? modelId.trim();
  return rawId ? models.find(model => model.rawId === rawId) ?? null : null;
}

export function resolveHermesDefaultReasoning(
  model: HermesModel | null | undefined,
  preferred?: string,
): string {
  const values = model?.reasoningEfforts.map(effort => effort.value) ?? [];
  const normalized = preferred?.trim();
  if (normalized && values.includes(normalized)) return normalized;
  return values.includes(DEFAULT_REASONING_VALUE) ? DEFAULT_REASONING_VALUE : values[values.length - 1] ?? '';
}

/**
 * The session's `model` select option is Hermes' authoritative model list (every provider the profile is signed in
 * to) and names the current model. Hermes' `reasoning_effort` is one session-wide setting rather than a per-model list,
 * so every model offers the same levels.
 */
export function readHermesSessionModels(
  configOptions: readonly ACPSessionConfigOption[] | null | undefined,
): { currentModelId: string | null; models: HermesModel[] } {
  const modelOption = findSelectOption(configOptions, HERMES_MODEL_CONFIG_ID);
  if (!modelOption) return { currentModelId: null, models: [] };
  const levels = readHermesReasoningLevels(configOptions);
  return {
    currentModelId: modelOption.currentValue || null,
    models: normalizeHermesModels(flattenSelectOptions(modelOption.options).map(option => ({
      displayName: option.name,
      rawId: option.value,
      reasoningEfforts: levels,
    }))),
  };
}

/** Reasoning levels the session offers; Hermes' `none` turns reasoning off and stays selectable. */
export function readHermesReasoningLevels(
  configOptions: readonly ACPSessionConfigOption[] | null | undefined,
): HermesReasoningEffort[] {
  return flattenSelectOptions(findSelectOption(configOptions, HERMES_REASONING_CONFIG_ID)?.options)
    .map(option => ({ label: formatReasoningValueLabel(option.value), value: option.value }));
}

export function readHermesConfigValue(
  configOptions: readonly ACPSessionConfigOption[] | null | undefined,
  configId: string,
): string | null {
  return findSelectOption(configOptions, configId)?.currentValue ?? null;
}

/** Returns a copy with `configId` set to `value`; Hermes' gateway answers a config change with no options. */
export function withHermesConfigValue(
  configOptions: readonly ACPSessionConfigOption[],
  configId: string,
  value: string,
): ACPSessionConfigOption[] {
  return configOptions.map(option => (option.id === configId && option.type === 'select'
    ? { ...option, currentValue: value }
    : option));
}

export function normalizeHermesModels(value: unknown): HermesModel[] {
  if (!Array.isArray(value)) return [];
  const byId = new Map<string, HermesModel>();
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const rawId = readTrimmedString(entry.rawId);
    if (!rawId || byId.has(rawId)) continue;
    byId.set(rawId, {
      displayName: readTrimmedString(entry.displayName) || rawId,
      rawId,
      reasoningEfforts: normalizeEfforts(entry.reasoningEfforts),
    });
  }
  return [...byId.values()];
}

function normalizeEfforts(value: unknown): HermesReasoningEffort[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const efforts: HermesReasoningEffort[] = [];
  for (const entry of value) {
    const effort = isRecord(entry) ? readTrimmedString(entry.value) : '';
    if (!effort || seen.has(effort)) continue;
    seen.add(effort);
    efforts.push({
      label: (isRecord(entry) && readTrimmedString(entry.label)) || formatReasoningValueLabel(effort),
      value: effort,
    });
  }
  return efforts;
}

function findSelectOption(
  configOptions: readonly ACPSessionConfigOption[] | null | undefined,
  configId: string,
): Extract<ACPSessionConfigOption, { type: 'select' }> | null {
  const option = configOptions?.find(entry => entry.id === configId);
  return option?.type === 'select' ? option : null;
}

function flattenSelectOptions(
  options: Extract<ACPSessionConfigOption, { type: 'select' }>['options'] | undefined,
): ACPSessionConfigSelectOption[] {
  return (options ?? []).flatMap(option => ('options' in option ? option.options : [option]));
}

function readTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
