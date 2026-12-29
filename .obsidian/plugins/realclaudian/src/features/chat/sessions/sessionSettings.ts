import { isProfileBot, type ProfileBotRecord } from '@/core/bots/botChat';
import {
  findProviderModelOption,
  getProviderSettingsSnapshotWithModel,
  normalizeProviderModelSelection,
  resolveConversationModel,
  resolveProviderDefaultModel,
} from '@/core/providers/conversationModel';
import { withModelProfile } from '@/core/providers/models/modelScope';
import { resolvePermissionMode } from '@/core/providers/permissionModes';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import type { ProviderCapabilities, ProviderChatUIConfig, ProviderId } from '@/core/providers/types';
import type { ClaudianSettings, Conversation, ConversationSummary } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { type ChatSettings, getChatSettingsSnapshot } from '@/features/chat/ChatSettings';
import type { SessionIdentity } from '@/features/chat/sessions/ChatSessionRuntime';
import type { ChatSessionRuntime } from '@/features/chat/sessions/ChatSessionRuntime';
import { getSessionProviderId, requireSessionProviderId } from '@/features/chat/sessions/sessionProvider';

/** Presentation only: an unresolved tab owns no provider or execution capabilities. */
const UNRESOLVED_TAB_CAPABILITIES: ProviderCapabilities = {
  providerId: '',
  supportsNativeHistory: false,
  supportsEphemeralSessions: false,
  supportsRewind: false,
  supportsFork: false,
  supportsProviderCommands: false,
  supportsImageAttachments: false,
  reasoningControl: 'none',
};

const UNRESOLVED_TAB_UI: ProviderChatUIConfig = {
  getModelOptions: () => [],
  ownsModel: () => false,
  supportsReasoningEffort: () => false,
  getReasoningOptions: () => [],
  getDefaultReasoningValue: () => 'off',
  isDefaultModel: () => false,
  applyModelDefaults: () => {},
  normalizeModelVariant: model => model,
};

/** A session whose draft may belong to a project (a blank tab has no conversation to read it from). */
type SessionProjectOwner = Readonly<SessionIdentity> & { readonly peekModel?: { readonly conversationController: { readonly project: { readonly projectId: string | undefined } } } | null };

export type SessionSettingsSnapshot = Record<string, unknown> & {
  model: string;
  effortLevel: string;
  serviceTier: string;
  permissionMode: string;
};

export function getSessionCapabilities(
  tab: Readonly<SessionIdentity>,
  plugin: ChatFeatureHost,
  conversation?: Conversation | null,
): ProviderCapabilities {
  const providerId = getSessionProviderId(tab, plugin, conversation);
  return providerId && ProviderRegistry.getRegisteredProviderIds().includes(providerId)
    ? ProviderRegistry.getCapabilities(providerId)
    : UNRESOLVED_TAB_CAPABILITIES;
}

export function getSessionChatUIConfig(
  tab: Readonly<SessionIdentity>,
  plugin: ChatFeatureHost,
  conversation?: Conversation | null,
): ProviderChatUIConfig {
  const providerId = getSessionProviderId(tab, plugin, conversation);
  return providerId ? ProviderRegistry.getChatUIConfig(providerId) : UNRESOLVED_TAB_UI;
}

function readProviderServiceTierIntent(
  settings: Readonly<ClaudianSettings>,
  providerId: ProviderId,
  fallback: string,
): string {
  if (!ProviderRegistry.getModelPolicy(providerId).getServiceTierPolicy) {
    return 'default';
  }
  const providerSnapshot = ProviderSettingsCoordinator.getProviderSettingsSnapshot(settings, providerId);
  return typeof providerSnapshot.serviceTier === 'string'
    ? providerSnapshot.serviceTier
    : fallback;
}

function getSessionProfileBot(
  tab: SessionProjectOwner,
  plugin: ChatFeatureHost,
  conversation: ConversationSummary | null,
): ProfileBotRecord | null {
  const projectId = conversation?.projectId ?? tab.peekModel?.conversationController.project.projectId;
  const project = projectId ? plugin.projects?.get(projectId) : null;
  return isProfileBot(project) ? project : null;
}

/** The enabled provider a blank draft's Bot runs on; its chats can run nowhere else. Null without a profile Bot. */
export function getDraftBotProviderId(tab: SessionProjectOwner, plugin: ChatFeatureHost): ProviderId | null {
  const providerId = getSessionProfileBot(tab, plugin, null)?.bot.profile.providerId;
  return providerId && ProviderRegistry.getEnabledProviderIds(plugin.settings).includes(providerId) ? providerId : null;
}

/** The active Bot's provider profile name when the tab belongs to a profile Bot of `providerId`. */
export function getSessionBotProfile(
  tab: SessionProjectOwner,
  plugin: ChatFeatureHost,
  providerId: ProviderId,
  conversation: ConversationSummary | null = tab.conversationId ? plugin.getConversationSummary(tab.conversationId) : null,
): string | undefined {
  const profile = getSessionProfileBot(tab, plugin, conversation)?.bot.profile;
  return profile?.providerId === providerId ? profile.name : undefined;
}

/** `settings` as the session's Bot sees them: model lists and defaults come from the Bot's own profile. */
export function scopeSettingsToSessionBot<T extends Record<string, unknown>>(
  tab: SessionProjectOwner,
  plugin: ChatFeatureHost,
  providerId: ProviderId,
  settings: T,
  conversation?: ConversationSummary | null,
): T {
  return withModelProfile(settings, getSessionBotProfile(tab, plugin, providerId, conversation));
}

export function getSessionSettingsSnapshot(
  tab: SessionProjectOwner & Pick<ChatSessionRuntime, 'reasoningSelections' | 'providerSelections' | 'identityRevision' | 'admitsConversationOperations'>,
  plugin: ChatFeatureHost,
  conversation: ConversationSummary | null = tab.conversationId ? plugin.getConversationSummary(tab.conversationId) : null,
): SessionSettingsSnapshot & ChatSettings {
  const settings = plugin.getCommittedSettings();
  const providerId = conversation?.providerId ?? tab.providerId;
  if (!providerId) return { ...settings, model: tab.draftModel ?? '', reasoning: null };
  const { model, followsBotModel } = resolveSessionModel(tab, plugin, settings, conversation);
  const snapshot: SessionSettingsSnapshot & ChatSettings & ClaudianSettings = {
    ...getChatSettingsSnapshot(scopeSettingsToSessionBot(tab, plugin, providerId, settings, conversation), providerId, model),
    ...(followsBotModel ? { followsBotModel } : {}),
  };
  // Until a Bot's models are known, the saved fallback may be another provider's model; it must not be shown or sent.
  if (
    getSessionBotProfile(tab, plugin, providerId, conversation) !== undefined
    && !ProviderRegistry.getModelPolicy(providerId).ownsModel(snapshot.model, snapshot)
  ) snapshot.model = '';
  let selections = tab.providerSelections.get(providerId);
  if (!selections) {
    // Providers with a service-tier policy seed raw provider intent before model-specific clamping
    // so opening on a model with different tiers neither overwrites saved intent nor turns an
    // unset/legacy tier into an explicit Standard ('default') override.
    selections = {
      permissionMode: snapshot.permissionMode,
      serviceTier: readProviderServiceTierIntent(settings, providerId, snapshot.serviceTier),
    };
    tab.providerSelections.set(providerId, selections);
  }
  Object.assign(snapshot, selections);
  // A session selection is applied as its provider would run it: unknown modes fail closed.
  snapshot.permissionMode = resolvePermissionMode(
    ProviderRegistry.getModelPolicy(providerId).permissionModes,
    snapshot.permissionMode,
  );
  if (snapshot.reasoning !== null) {
    const key = reasoningSelectionKey(providerId, snapshot.model);
    const uiConfig = ProviderRegistry.getChatUIConfig(providerId);
    const selected = tab.reasoningSelections.get(key) ?? snapshot.reasoning;
    const reasoning = uiConfig.getReasoningOptions(snapshot.model, snapshot)
      .some(option => option.value === selected)
      ? selected
      : uiConfig.getDefaultReasoningValue(snapshot.model, snapshot);
    tab.reasoningSelections.set(key, reasoning);
    snapshot.reasoning = reasoning;
    snapshot.effortLevel = reasoning;
  }
  return snapshot;
}

export async function updateSessionReasoning(
  tab: ChatSessionRuntime,
  plugin: ChatFeatureHost,
  reasoning: string,
): Promise<void> {
  const providerId = requireSessionProviderId(tab, plugin);
  const model = getSessionSettingsSnapshot(tab, plugin).model;
  const uiConfig = ProviderRegistry.getChatUIConfig(providerId);
  const committed = await updateSessionProviderSettings(tab, plugin, snapshot => {
    snapshot.effortLevel = reasoning;
    uiConfig.applyReasoningSelection?.(model, reasoning, snapshot);
  });
  if (committed) tab.reasoningSelections.set(reasoningSelectionKey(providerId, model), reasoning);
}

/** Selects a session's reasoning for one model without changing the saved preference. */
export function setSessionReasoningSelection(
  tab: Pick<ChatSessionRuntime, 'reasoningSelections'>,
  providerId: string,
  model: string,
  reasoning: string,
): void {
  tab.reasoningSelections.set(reasoningSelectionKey(providerId, model), reasoning);
}

function reasoningSelectionKey(providerId: string, model: string): string {
  return `${providerId}:${model}`;
}

export function getSessionSelectedModel(
  tab: SessionProjectOwner,
  plugin: ChatFeatureHost,
  settings: Readonly<ClaudianSettings> = plugin.settings,
  conversation: ConversationSummary | null = tab.conversationId ? plugin.getConversationSummary(tab.conversationId) : null,
): string | null {
  return resolveSessionModel(tab, plugin, settings, conversation).model;
}

function resolveSessionModel(
  tab: SessionProjectOwner,
  plugin: ChatFeatureHost,
  settings: Readonly<ClaudianSettings>,
  conversation: ConversationSummary | null,
): { model: string | null; followsBotModel: boolean } {
  const providerId = conversation?.providerId ?? tab.providerId;
  if (!providerId) return { model: tab.draftModel, followsBotModel: false };
  const scopedSettings = scopeSettingsToSessionBot(tab, plugin, providerId, settings, conversation);
  let model: string | null = null;
  if (tab.conversationId === null) {
    model = normalizeProviderModelSelection(providerId, scopedSettings, tab.draftModel) ?? tab.draftModel;
  } else if (conversation) {
    model = resolveConversationModel(scopedSettings, providerId, conversation).model;
  }
  // New chats are seeded with the connected profile's model, which another Bot's profile may not offer.
  if (
    model && scopedSettings !== settings
    && !findProviderModelOption(providerId, model, scopedSettings)
    && findProviderModelOption(providerId, model, settings)
  ) {
    const botModel = resolveProviderDefaultModel(providerId, scopedSettings);
    if (botModel) return { model: botModel, followsBotModel: conversation !== null };
  }
  return { model, followsBotModel: false };
}

/** `update` must be a pure projection: it applies the same intent to the saved settings and to this session's view. */
export async function updateSessionProviderSettings(
  tab: SessionProjectOwner & Pick<ChatSessionRuntime, 'reasoningSelections' | 'providerSelections' | 'identityRevision' | 'admitsConversationOperations'>,
  plugin: ChatFeatureHost,
  update: (settings: SessionSettingsSnapshot) => void,
): Promise<SessionSettingsSnapshot | null> {
  const providerId = requireSessionProviderId(tab, plugin);
  const conversationId = tab.conversationId;
  const revision = tab.identityRevision;
  const model = getSessionSelectedModel(tab, plugin);
  let snapshot: SessionSettingsSnapshot | null = null;
  await plugin.mutateSettings((settings) => {
    if (!tab.admitsConversationOperations || tab.identityRevision !== revision
      || tab.conversationId !== conversationId
      || getSessionProviderId(tab, plugin) !== providerId
      || getSessionSelectedModel(tab, plugin) !== model) return;
    const scope = (snapshotSettings: SessionSettingsSnapshot): SessionSettingsSnapshot =>
      scopeSettingsToSessionBot(tab, plugin, providerId, snapshotSettings);
    const before = getProviderSettingsSnapshotWithModel(
      scopeSettingsToSessionBot(tab, plugin, providerId, settings), providerId, model,
    );
    before.serviceTier = readProviderServiceTierIntent(settings, providerId, before.serviceTier);
    // The saved preference receives only what this update writes; untouched session selections stay local.
    // Cloning drops the Bot scope, so it is applied again.
    const saved = scope(structuredClone(before));
    update(saved);
    ProviderSettingsCoordinator.commitProviderSettingsChange(settings, providerId, before, saved);
    const selected: SessionSettingsSnapshot = scope({ ...structuredClone(before), ...tab.providerSelections.get(providerId) });
    update(selected);
    snapshot = selected;
  });
  if (snapshot) {
    const selected: SessionSettingsSnapshot = snapshot;
    tab.providerSelections.set(providerId, { permissionMode: selected.permissionMode, serviceTier: selected.serviceTier });
  }
  return snapshot;
}
