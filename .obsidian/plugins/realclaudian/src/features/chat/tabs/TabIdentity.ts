import {
  findProviderModelOption,
  resolveNewConversationModel,
  resolveProviderDefaultModel,
} from '@/core/providers/conversationModel';
import { getProviderForModel } from '@/core/providers/modelRouting';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { DEFAULT_CHAT_PROVIDER_ID, type ProviderId } from '@/core/providers/types';
import type { ClaudianSettings, Conversation } from '@/core/types';
import type { ChatFeatureHost, TabId } from '@/features/chat/ChatFeatureHost';
import { getDraftBotProviderId, scopeSettingsToSessionBot } from '@/features/chat/sessions/sessionSettings';
import type { TabLifecycleState } from '@/features/chat/tabs/ChatTab';

/**
 * A tab's persisted identity: what a view restores before any runtime exists. A restored tab
 * holds it directly. Once assembled, `TabSession` owns the tab's ID, lifecycle and label, while
 * the attached session owns its conversation, provider and draft model.
 */
export interface TabIdentity {
  id: TabId;
  conversationId: string | null;
  draftModel: string | null;
  providerId: ProviderId | null;
  lifecycleState: TabLifecycleState;
  /** The user's name for the tab; it stays with the tab, not the conversation it shows. */
  label?: string;
}

/** A blank tab's provider and draft model. */
export interface BlankTabSelection {
  providerId: ProviderId | null;
  draftModel: string | null;
}

/** Generates a unique tab ID. */
export function generateTabId(): TabId {
  return `tab-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
}

/** Selects an identity without constructing a tab's UI, controllers, or provider resources. */
export function createTabIdentity(
  settings: ClaudianSettings,
  conversation: Pick<Conversation, 'id' | 'providerId'> | null | undefined,
  options: {
    tabId: string;
    draftModel?: string | null;
    providerId?: ProviderId | null;
    lifecycleState?: TabLifecycleState;
    label?: string;
  },
): TabIdentity {
  const isBound = !!conversation?.id;
  const restoredDraftModel = typeof options.draftModel === 'string'
    ? options.draftModel.trim()
    : '';
  const newConversationModel = !isBound && !restoredDraftModel
    ? resolveNewConversationModel(settings)
    : null;
  const draftModel = isBound
    ? null
    : (restoredDraftModel || newConversationModel?.model || null);
  const restoredProviderId = options.providerId === undefined
    ? (restoredDraftModel ? getProviderForModel(restoredDraftModel, settings) : null)
    : options.providerId;
  const initialProviderId = conversation?.providerId
    ?? newConversationModel?.providerId
    ?? (draftModel
      ? restoredProviderId && ProviderRegistry.getRegisteredProviderIds().includes(restoredProviderId)
        ? restoredProviderId : null
      : DEFAULT_CHAT_PROVIDER_ID);
  return {
    id: options.tabId,
    lifecycleState: options.lifecycleState ?? 'open',
    draftModel,
    providerId: initialProviderId,
    conversationId: conversation?.id ?? null,
    ...(options.label ? { label: options.label } : {}),
  };
}

function resolveBlankTabFallback(
  settings: Record<string, unknown>,
  enabledProviderIds: ProviderId[],
  preferredProviderId: ProviderId | null,
): { model: string; providerId: ProviderId } | null {
  const providerIds = [
    ...(preferredProviderId && enabledProviderIds.includes(preferredProviderId) ? [preferredProviderId] : []),
    ...ProviderRegistry.getBlankTabProviderIds(settings)
      .filter(providerId => providerId !== preferredProviderId),
  ];

  for (const providerId of providerIds) {
    const model = resolveProviderDefaultModel(providerId, settings);
    if (model) return { model, providerId };
  }

  return null;
}

/**
 * The available draft model and provider a blank tab should switch to after availability
 * or the draft's Bot changes; null for bound tabs or when the current selection stands. A profile
 * Bot's draft always runs on that Bot's provider, even before its models are known.
 */
export function resolveBlankTabReselection(
  tab: Parameters<typeof scopeSettingsToSessionBot>[0],
  plugin: ChatFeatureHost,
): BlankTabSelection | null {
  if (tab.conversationId !== null) return null;

  const botProviderId = getDraftBotProviderId(tab, plugin);
  let providerId = botProviderId ?? tab.providerId;
  let draftModel = providerId === tab.providerId ? tab.draftModel : null;
  const settingsSnapshot: Record<string, unknown> = providerId
    ? scopeSettingsToSessionBot(tab, plugin, providerId, plugin.settings)
    : plugin.settings;
  const enabledProviderIds = ProviderRegistry.getEnabledProviderIds(settingsSnapshot);

  if (draftModel) {
    // A disabled draft model yields to its provider's first enabled model; with none, it stays.
    const availableDraftModel = providerId && enabledProviderIds.includes(providerId)
      ? findProviderModelOption(providerId, draftModel, settingsSnapshot)
        ?? resolveProviderDefaultModel(providerId, settingsSnapshot)
      : null;
    if (availableDraftModel) draftModel = availableDraftModel;
  } else if (botProviderId) {
    draftModel = resolveProviderDefaultModel(botProviderId, settingsSnapshot);
  } else {
    const fallback = resolveBlankTabFallback(
      settingsSnapshot,
      enabledProviderIds,
      providerId,
    );
    if (fallback) {
      draftModel = fallback.model;
      providerId = fallback.providerId;
    }
  }

  return draftModel !== tab.draftModel || providerId !== tab.providerId
    ? { providerId, draftModel }
    : null;
}
