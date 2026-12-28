import type { App, Plugin, SettingDefinitionItem } from 'obsidian';
import { Notice, PluginSettingTab } from 'obsidian';

import { OBSSISTANT_AGENT_PROVIDER_ID, OBSSISTANT_SETTINGS_LAYOUT } from '@/core/obssistant/policy';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type {
  ProviderId,
  ProviderSettingsPart,
  ProviderSettingsTabRenderHandle,
} from '@/core/providers/types';
import type { ClaudianSettings } from '@/core/types/settings';
import { type SkillsSettingsHost, SkillsSettingsTab } from '@/features/agent-skills/SkillsSettingsTab';
import { GrokBotSignIn } from '@/features/chat/bots/GrokBotSignIn';
import type { FeatureHost } from '@/features/FeatureHost';
import {
  renderMediaFolderSetting,
  renderNavigationKeysSetting,
  renderPluginApiSetting,
  renderReplyRenderingSettings,
  renderSharedEnvironmentSetting,
} from '@/features/settings/sections/advancedSection';
import { type BotSettingsHost, BotSettingsSection } from '@/features/settings/sections/BotSettingsSection';
import {
  renderApprovalModeSetting,
  renderAutoArchiveSetting,
  renderChatDisplaySettings,
  renderExcludedTagsSetting,
  renderLanguageSetting,
  renderPromptSettings,
  renderSendKeySetting,
  renderSessionsSettings,
  renderTitleSettings,
} from '@/features/settings/sections/generalSection';
import { HermesMachinesSection } from '@/features/settings/sections/HermesMachinesSection';
import type { SettingsSectionContext } from '@/features/settings/sections/SettingsSectionContext';
import { setLocale, t } from '@/i18n/i18n';
import type { Locale } from '@/i18n/types';
import { createProviderIconSvg } from '@/shared/icons';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { DebouncedSettingsWriter } from '@/shared/settings/DebouncedSettingsWriter';
import { frameSettingsGroups } from '@/shared/settings/SettingsGroups';

type SettingsTabId = 'general' | 'providers' | 'skills' | 'bots' | 'hermes' | 'grok' | 'advanced';

/** Obssistant shows its Bots and its one agent; Claudian lists every provider and its skills. */
const OBSSISTANT_TABS: readonly SettingsTabId[] = ['general', 'bots', 'hermes', 'grok', 'advanced'];
const CLAUDIAN_TABS: readonly SettingsTabId[] = ['general', 'providers', 'skills'];

/** The shared host plus the capabilities of panels this tab renders. */
export type SettingsFeatureHost = FeatureHost & SkillsSettingsHost;

export class ClaudianSettingTab extends PluginSettingTab {
  private readonly host: SettingsFeatureHost;
  private activeTab: SettingsTabId = 'general';
  private activeProviderTab: ProviderId | null = null;
  private refreshTitleModelOptions: (() => void) | null = null;
  private syncProviderEnablement: ((providerId: ProviderId) => void) | null = null;
  private renderGeneration = 0;
  private readonly providerSettingsRenders = new Set<ProviderSettingsTabRenderHandle>();
  private skillsTab: SkillsSettingsTab | null = null;
  private readonly textEdits: DebouncedSettingsWriter<ClaudianSettings>;
  private readonly botSettings: BotSettingsSection | null;
  private readonly grokBotSettings: GrokBotSignIn | null;
  private readonly machines: HermesMachinesSection | null;

  /** `bots` is absent where no Bots are loaded; the Bots and Grok Bots tabs are left out then. */
  constructor(app: App, plugin: Plugin, host: SettingsFeatureHost, bots: BotSettingsHost | null = null) {
    super(app, plugin);
    this.host = host;
    this.botSettings = bots ? new BotSettingsSection(bots) : null;
    this.machines = bots ? new HermesMachinesSection(bots) : null;
    this.grokBotSettings = bots && GrokBotSignIn.isAvailable() ? new GrokBotSignIn(bots) : null;
    this.textEdits = new DebouncedSettingsWriter(async (mutation) => {
      let promptChanged = false;
      // Compare inside the serialized transaction, then restart only after a changed prompt commits.
      await host.mutateSettings((settings) => {
        const { userName, systemPrompt, mediaFolder } = settings;
        mutation(settings);
        promptChanged = settings.userName !== userName
          || settings.systemPrompt !== systemPrompt
          || settings.mediaFolder !== mediaFolder;
      });
      if (promptChanged) await this.restartServiceForPromptChange();
    }, () => { new Notice('Failed to save settings'); });
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return [{
      name: 'Obssistant',
      searchable: false,
      render: setting => this.renderSettings(setting.settingEl),
    }];
  }

  private renderSettings(containerEl: HTMLElement): () => void {
    void this.textEdits.flush();
    this.disposeProviderSettingsRenders();
    this.disposeSkillsTab();
    this.botSettings?.dispose();
    this.machines?.dispose();
    this.grokBotSettings?.dispose();
    const renderGeneration = ++this.renderGeneration;
    containerEl.empty();
    containerEl.addClass('claudian-settings');
    const settingItems = containerEl.parentElement;
    if (settingItems?.classList.contains('setting-items')) {
      settingItems.classList.add('claudian-settings-items');
    }
    this.refreshTitleModelOptions = null;
    this.syncProviderEnablement = null;

    setLocale(this.host.settings.locale as Locale);

    const tabIds = OBSSISTANT_SETTINGS_LAYOUT
      ? OBSSISTANT_TABS.filter(id => (id !== 'bots' || this.botSettings) && (id !== 'grok' || this.grokBotSettings))
      : CLAUDIAN_TABS;
    if (!tabIds.includes(this.activeTab)) this.activeTab = 'general';
    const tabBar = containerEl.createDiv({ cls: 'claudian-settings-tabs' });
    const tabButtons = new Map<SettingsTabId, HTMLButtonElement>();
    const tabContents = new Map<SettingsTabId, HTMLDivElement>();
    const renderedParts = new Set<HTMLElement>();
    const providerContents = new Map<ProviderId, HTMLDivElement>();
    // Disabled providers keep only their installation card; later sections collapse until enabled.
    const syncProviderEnablement = (providerId: ProviderId): void => {
      providerContents.get(providerId)?.toggleClass(
        'claudian-settings-provider-content--disabled',
        !ProviderRegistry.isEnabled(providerId, this.host.settings),
      );
    };
    this.syncProviderEnablement = syncProviderEnablement;

    /** Initializes the provider on first use, then renders its panel (or one part of it) into `content`. */
    const renderProviderPanel = async (
      providerId: ProviderId,
      content: HTMLElement,
      part?: ProviderSettingsPart,
    ): Promise<void> => {
      if (renderedParts.has(content)) return;
      renderedParts.add(content);
      content.empty();
      content.createDiv({
        cls: 'claudian-settings-provider-loading',
        text: `Loading ${ProviderRegistry.getProviderDisplayName(providerId)} settings...`,
      });

      try {
        await ProviderWorkspaceRegistry.ensureInitialized(
          this.host.providerHost,
          providerId,
          'settings-tab',
        );
        if (renderGeneration !== this.renderGeneration) return;
        content.empty();
        const renderer = ProviderWorkspaceRegistry.getSettingsTabRenderer(providerId);
        if (!renderer) {
          content.createDiv({ text: t('settings.providerSettings.unavailable') });
          return;
        }
        const handle = renderer.render(content, {
          plugin: this.host.providerHost,
          notifyProviderModelOptionsChanged: (changedProviderId) => {
            this.notifyProviderModelOptionsChanged(changedProviderId);
          },
          ...(part ? { part } : {}),
        });
        if (handle) this.providerSettingsRenders.add(handle);
        frameSettingsGroups(content);
        if (!part) syncProviderEnablement(providerId);
      } catch (error) {
        if (renderGeneration !== this.renderGeneration) return;
        renderedParts.delete(content);
        content.empty();
        const message = error instanceof Error ? error.message : 'Unknown error';
        content.createDiv({
          cls: 'claudian-setting-validation claudian-setting-validation-error',
          text: t('settings.providerSettings.loadFailed', { message }),
        });
      }
    };

    for (const id of tabIds) {
      const button = tabBar.createEl('button', {
        cls: `claudian-settings-tab${id === this.activeTab ? ' claudian-settings-tab--active' : ''}`,
        text: t(`settings.tabs.${id}`),
      });
      button.addEventListener('click', () => {
        void this.textEdits.flush();
        this.skillsTab?.flush();
        this.activeTab = id;
        for (const tabId of tabIds) {
          tabButtons.get(tabId)?.toggleClass('claudian-settings-tab--active', tabId === id);
          tabContents.get(tabId)?.toggleClass('claudian-settings-tab-content--active', tabId === id);
        }
        activate(id);
      });
      tabButtons.set(id, button);
      tabContents.set(id, containerEl.createDiv({
        cls: `claudian-settings-tab-content claudian-settings-${id}${id === this.activeTab ? ' claudian-settings-tab-content--active' : ''}`,
      }));
    }
    // Panels that start a provider or read skill folders render on first activation, so opening settings is free.
    const lazyPanels = new Map<SettingsTabId, () => void>();

    if (OBSSISTANT_SETTINGS_LAYOUT) {
      const agent = OBSSISTANT_AGENT_PROVIDER_ID;
      const general = tabContents.get('general')!;
      this.renderObssistantGeneralTab(general);
      frameSettingsGroups(general);

      const bots = tabContents.get('bots');
      if (bots && this.botSettings) {
        const botSettings = this.botSettings;
        lazyPanels.set('bots', () => { if (!bots.hasChildNodes()) botSettings.render(bots); });
      }

      const machines = tabContents.get('hermes')!.createDiv();
      const connection = tabContents.get('hermes')!.createDiv({ cls: 'claudian-settings-agent-connection' });
      lazyPanels.set('hermes', () => {
        if (!machines.hasChildNodes()) void this.machines?.render(machines);
        void renderProviderPanel(agent, connection, 'connection');
      });

      const grok = tabContents.get('grok');
      if (grok) lazyPanels.set('grok', () => { if (!grok.hasChildNodes()) void this.grokBotSettings?.render(grok); });

      const advanced = tabContents.get('advanced')!;
      const agentAdvanced = advanced.createDiv({ cls: 'claudian-settings-agent-advanced' });
      this.renderObssistantAdvancedTab(advanced);
      frameSettingsGroups(advanced);
      lazyPanels.set('advanced', () => { void renderProviderPanel(agent, agentAdvanced, 'advanced'); });
    } else {
      this.renderGeneralTab(tabContents.get('general')!);
      frameSettingsGroups(tabContents.get('general')!);
      lazyPanels.set('skills', () => {
        if (this.skillsTab) return;
        this.skillsTab = new SkillsSettingsTab(
          tabContents.get('skills')!,
          this.app,
          this.host.storage.getAdapter(),
          this.host,
          this.textEdits,
        );
      });
      const renderActiveProvider = this.renderProvidersTab(tabContents.get('providers')!, providerContents, renderProviderPanel);
      lazyPanels.set('providers', renderActiveProvider);
    }

    const activate = (id: SettingsTabId): void => { lazyPanels.get(id)?.(); };
    activate(this.activeTab);

    return () => {
      if (renderGeneration !== this.renderGeneration) return;
      void this.textEdits.flush();
      settingItems?.classList.remove('claudian-settings-items');
      this.renderGeneration += 1;
      this.disposeProviderSettingsRenders();
      this.disposeSkillsTab();
      this.botSettings?.dispose();
      this.machines?.dispose();
      this.grokBotSettings?.dispose();
      this.refreshTitleModelOptions = null;
      this.syncProviderEnablement = null;
    };
  }

  private sectionContext(): SettingsSectionContext {
    return {
      host: this.host,
      textEdits: this.textEdits,
      rerender: () => this.update(),
      setTitleModelRefresher: (refresh) => { this.refreshTitleModelOptions = refresh; },
    };
  }

  /** Claudian's Providers tab: one sub-tab per registered provider. Returns the activation that renders the shown one. */
  private renderProvidersTab(
    providersContent: HTMLElement,
    providerContents: Map<ProviderId, HTMLDivElement>,
    renderProviderPanel: (providerId: ProviderId, content: HTMLElement) => Promise<void>,
  ): () => void {
    const providerTabs = ProviderRegistry.getRegisteredProviderIds();
    const preferredProvider = providerTabs.includes(this.host.settings.settingsProvider)
      ? this.host.settings.settingsProvider
      : providerTabs[0] ?? null;
    if (!this.activeProviderTab || !providerTabs.includes(this.activeProviderTab)) {
      this.activeProviderTab = preferredProvider;
    }
    const providerTabBar = providersContent.createDiv({ cls: 'claudian-settings-provider-tabs' });
    const providerContentHost = providersContent.createDiv({ cls: 'claudian-settings-provider-content-host' });
    const providerButtons = new Map<ProviderId, HTMLButtonElement>();
    const renderProvider = (providerId: ProviderId): void => {
      const content = providerContents.get(providerId);
      if (content) void renderProviderPanel(providerId, content);
    };

    for (const providerId of providerTabs) {
      const content = providerContentHost.createDiv({
        cls: `claudian-settings-provider-content${providerId === this.activeProviderTab ? ' claudian-settings-provider-content--active' : ''}`,
      });
      providerContents.set(providerId, content);
      const providerName = ProviderRegistry.getProviderDisplayName(providerId);
      const providerIcon = ProviderRegistry.getChatUIConfig(providerId).getProviderIcon?.();
      // A tab shows its provider's icon; the name stays its accessible name and hover tooltip.
      const button = providerTabBar.createEl('button', {
        attr: { 'aria-label': providerName, 'data-provider': providerId, type: 'button' },
        cls: `claudian-settings-provider-tab${providerIcon ? ' claudian-settings-provider-tab--icon' : ''}${providerId === this.activeProviderTab ? ' claudian-settings-provider-tab--active' : ''}`,
        ...(providerIcon ? {} : { text: providerName }),
      });
      if (providerIcon) {
        createProviderIconSvg(providerIcon, { className: 'claudian-settings-provider-icon', dataProvider: providerId, parent: button });
      }
      button.addEventListener('click', () => {
        this.activeProviderTab = providerId;
        for (const candidate of providerTabs) {
          providerButtons.get(candidate)?.toggleClass(
            'claudian-settings-provider-tab--active',
            candidate === providerId,
          );
          providerContents.get(candidate)?.toggleClass(
            'claudian-settings-provider-content--active',
            candidate === providerId,
          );
        }
        renderProvider(providerId);
      });
      providerButtons.set(providerId, button);
    }

    return () => { if (this.activeProviderTab) renderProvider(this.activeProviderTab); };
  }

  /** Obssistant's General tab: how chatting with Bots works in Obsidian. */
  private renderObssistantGeneralTab(container: HTMLElement): void {
    const context = this.sectionContext();
    renderLanguageSetting(context, container);

    new AccessibleSetting(container).setName(t('settings.conversations')).setHeading();
    // Auto-archive acts on the Sessions list, so it shows only while Sessions are on.
    renderSessionsSettings(context, container, () => this.update());
    renderApprovalModeSetting(context, container, OBSSISTANT_AGENT_PROVIDER_ID);
    renderTitleSettings(context, container);
    if (this.host.settings.enableSessions) renderAutoArchiveSetting(context, container);
    renderExcludedTagsSetting(context, container);

    new AccessibleSetting(container).setName(t('settings.display')).setHeading();
    renderChatDisplaySettings(context, container);

    new AccessibleSetting(container).setName(t('settings.input')).setHeading();
    renderSendKeySetting(context, container);
  }

  /**
   * Obssistant's Advanced tab. Hermes' own advanced part (its default profile and environment) renders first, into the
   * container's first child, when the tab is first shown.
   */
  private renderObssistantAdvancedTab(container: HTMLElement): void {
    const context = this.sectionContext();
    // Kept visible while it holds anything, since Hermes still receives it.
    if (this.host.providerHost.getEnvironmentVariablesForScope('shared').trim()) {
      renderSharedEnvironmentSetting(context, container);
    }

    new AccessibleSetting(container).setName(t('settings.display')).setHeading();
    renderReplyRenderingSettings(context, container);
    renderMediaFolderSetting(context, container);

    new AccessibleSetting(container).setName(t('settings.input')).setHeading();
    renderNavigationKeysSetting(context, container);

    new AccessibleSetting(container).setName(t('settings.otherPlugins')).setHeading();
    renderPluginApiSetting(context, container);
  }

  /** Claudian's General tab, in its upstream order. */
  private renderGeneralTab(container: HTMLElement): void {
    const context = this.sectionContext();
    renderLanguageSetting(context, container);

    new AccessibleSetting(container).setName(t('settings.bots.heading')).setHeading();
    renderSessionsSettings(context, container);

    new AccessibleSetting(container).setName(t('settings.display')).setHeading();
    renderChatDisplaySettings(context, container);
    renderReplyRenderingSettings(context, container);

    new AccessibleSetting(container).setName(t('settings.conversations')).setHeading();
    renderTitleSettings(context, container);
    renderAutoArchiveSetting(context, container);

    new AccessibleSetting(container).setName(t('settings.content')).setHeading();
    renderPromptSettings(context, container);
    renderExcludedTagsSetting(context, container);
    renderMediaFolderSetting(context, container);

    new AccessibleSetting(container).setName(t('settings.input')).setHeading();
    renderSendKeySetting(context, container);
    renderNavigationKeysSetting(context, container);

    renderSharedEnvironmentSetting(context, container, t('settings.environment'));

    new AccessibleSetting(container).setName(t('settings.advanced')).setHeading();
    renderPluginApiSetting(context, container);
  }

  private disposeProviderSettingsRenders(): void {
    for (const handle of this.providerSettingsRenders.values()) handle.dispose();
    this.providerSettingsRenders.clear();
  }

  private disposeSkillsTab(): void {
    this.skillsTab?.dispose();
    this.skillsTab = null;
  }

  refreshModelOptions(): void {
    for (const handle of this.providerSettingsRenders.values()) handle.refresh();
    this.refreshTitleModelOptions?.();
  }

  private notifyProviderModelOptionsChanged(providerId: ProviderId): void {
    this.host.notifyProviderChatOptionsChanged(providerId);
    this.syncProviderEnablement?.(providerId);
    this.refreshTitleModelOptions?.();
  }

  private async restartServiceForPromptChange(): Promise<void> {
    try {
      await this.host.providerHost.runProviderExecutionTransition(
        ProviderRegistry.getRegisteredProviderIds(),
        async () => undefined,
      );
    } catch {
      // Changes will apply when the next provider execution starts.
    }
  }
}
