import {
  App,
  FileSystemAdapter,
  FuzzyMatch,
  FuzzySuggestModal,
  ItemView,
  Menu,
  MarkdownRenderer,
  MarkdownView,
  Modal,
  Notice,
  Platform,
  Plugin,
  PluginSettingTab,
  RequestUrlParam,
  Setting,
  TFile,
  ViewStateResult,
  WorkspaceLeaf,
  requestUrl,
  setIcon
} from "obsidian";

const VIEW_TYPE_OBSSISTANT = "obssistant-agent-view";
const VIEW_TYPE_OBSSISTANT_SESSIONS = "obssistant-sessions-view";
const OBSSISTANT_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" aria-hidden="true" focusable="false"><defs><radialGradient id="obssistant-icon-cone" cx="36%" cy="30%" r="92%"><stop offset="0%" stop-color="#b89bff"/><stop offset="40%" stop-color="#8758ff"/><stop offset="78%" stop-color="#6c3dff"/><stop offset="100%" stop-color="#5429cc"/></radialGradient><linearGradient id="obssistant-icon-sheen" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#ffffff" stop-opacity="0.18"/><stop offset="100%" stop-color="#ffffff" stop-opacity="0"/></linearGradient></defs><rect width="100" height="100" rx="22" fill="url(#obssistant-icon-cone)"/><rect width="100" height="100" rx="22" fill="url(#obssistant-icon-sheen)"/></svg>`;

type ChildProcessWithoutNullStreams = import("child_process").ChildProcessWithoutNullStreams;
type NodePath = typeof import("path");
type NodeFsPromises = typeof import("fs").promises;
type NodeSpawn = typeof import("child_process").spawn;

interface NodeRuntime {
  fs: NodeFsPromises;
  os: typeof import("os");
  path: NodePath;
  spawn: NodeSpawn;
  env: Record<string, string | undefined>;
}

function isAcpAvailable(): boolean {
  return Platform.isDesktop && typeof getNodeRequire() === "function";
}

function getNodeRuntime(): NodeRuntime {
  const nodeRequire = getNodeRequire();

  if (!Platform.isDesktop || !nodeRequire) {
    throw new Error("Local ACP agents require Obsidian desktop.");
  }

  return {
    fs: nodeRequire("fs").promises,
    os: nodeRequire("os"),
    path: nodeRequire("path"),
    spawn: nodeRequire("child_process").spawn,
    env: nodeRequire("process").env ?? {}
  };
}

function getNodeRequire(): ((id: string) => any) | undefined {
  const commonJsRequire = typeof require === "function" ? require : undefined;
  const globalRequire = (globalThis as { require?: (id: string) => any }).require;
  const windowRequire = (window as unknown as { require?: (id: string) => any }).require;
  return commonJsRequire ?? globalRequire ?? windowRequire;
}

type BackendMode = "acp" | "openai-compatible";
type AgentPreset = "claude" | "codex" | "custom";
type ToolUpdateMode = "compact" | "hidden" | "inline";

interface ObssistantSettings {
  backendMode: BackendMode;
  agentPreset: AgentPreset;
  acpModel: string;
  toolUpdateMode: ToolUpdateMode;
  userBubbleColor: string;
  launchWithShell: boolean;
  shellCommand: string;
  agentCommand: string;
  agentArgs: string;
  agentEnv: string;
  endpoint: string;
  apiKey: string;
  model: string;
  systemPrompt: string;
  includeActiveNote: boolean;
  relevantNoteCount: number;
  maxNoteChars: number;
  temperature: number;
}

interface ObssistantData {
  settings?: Partial<ObssistantSettings>;
  chats?: SavedObssistantChat[];
  activeChatId?: string;
  projects?: ObssistantProject[];
}

interface ObssistantChatBackupData {
  chats?: SavedObssistantChat[];
  activeChatId?: string;
  savedAt?: number;
}

interface ChatMessage {
  role: "user" | "assistant" | "system" | "tool" | "permission";
  content: string;
  permissionId?: number;
  permissionTitle?: string;
  permissionStatus?: "pending" | "approved" | "denied";
}

interface PermissionOption {
  optionId: string;
  name: string;
  kind?: string;
}

type PermissionDecision =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };

interface ObssistantChat {
  id: string;
  title: string;
  messages: ChatMessage[];
  contextSnapshots: SavedChatContext[];
  archivedAt?: number;
  acpClient: AcpClient | null;
  status: string;
  toolUpdateCount: number;
  latestToolUpdate: string;
  activeAcpAssistantMessage: ChatMessage | null;
  isSending: boolean;
}

type ObssistantSession = ObssistantChat;

interface ObssistantProject {
  id: string;
  title: string;
  sessions: SavedObssistantSession[];
  createdAt: number;
  updatedAt: number;
}

interface SavedObssistantSession {
  id: string;
  title: string;
  messages: ChatMessage[];
  contextSnapshots: SavedChatContext[];
  createdAt: number;
  updatedAt: number;
}

interface SavedObssistantChat {
  id: string;
  title: string;
  messages: ChatMessage[];
  contextSnapshots: SavedChatContext[];
  archivedAt?: number;
  createdAt: number;
  updatedAt: number;
}

interface SavedChatContext {
  id: string;
  createdAt: number;
  userMessage: string;
  text: string;
}

const DEFAULT_SETTINGS: ObssistantSettings = {
  backendMode: "acp",
  agentPreset: "claude",
  acpModel: "claude-opus-4-8",
  toolUpdateMode: "compact",
  userBubbleColor: "",
  launchWithShell: true,
  shellCommand: "/bin/zsh",
  agentCommand: "npx",
  agentArgs: "--yes @agentclientprotocol/claude-agent-acp@latest",
  agentEnv: "",
  endpoint: "https://api.openai.com/v1/chat/completions",
  apiKey: "",
  model: "gpt-4.1-mini",
  systemPrompt:
    "You are Obssistant, a careful, practical agent inside Obsidian. Help the user reason about their notes. Cite note filenames when vault context is provided, avoid inventing facts, and ask a brief clarifying question when needed.",
  includeActiveNote: true,
  relevantNoteCount: 5,
  maxNoteChars: 4000,
  temperature: 0.3
};

export default class ObssistantPlugin extends Plugin {
  declare settings: ObssistantSettings;
  chats: SavedObssistantChat[] = [];
  activeChatId = "";
  activeChatView: ObssistantView | null = null;
  private sessionViews = new Set<ObssistantSessionsView>();
  private runningChatIds = new Set<string>();
  private saveQueue: Promise<void> = Promise.resolve();

  async onload() {
    await this.loadSettings();

    this.registerView(
      VIEW_TYPE_OBSSISTANT,
      (leaf) => new ObssistantView(leaf, this)
    );
    this.registerView(
      VIEW_TYPE_OBSSISTANT_SESSIONS,
      (leaf) => new ObssistantSessionsView(leaf, this)
    );

    this.addRibbonIcon("sparkles", "Open Obssistant", () => {
      void this.activateView();
    });

    this.addCommand({
      id: "open-obssistant",
      name: "Open Obssistant",
      callback: () => {
        void this.activateView();
      }
    });

    this.addCommand({
      id: "ask-about-active-note",
      name: "Ask about active note",
      checkCallback: (checking) => {
        const activeFile = this.app.workspace.getActiveFile();
        if (!activeFile) {
          return false;
        }

        if (!checking) {
          void this.activateView(`Help me understand [[${activeFile.basename}]].`);
        }

        return true;
      }
    });

    this.addSettingTab(new ObssistantSettingTab(this.app, this));
  }

  async onunload() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_OBSSISTANT)) {
      const view = leaf.view;
      if (view instanceof ObssistantView) {
        view.saveCurrentChat();
      }
    }

    await this.saveWorkspaceState();
    await this.saveQueue;
    this.app.workspace.detachLeavesOfType(VIEW_TYPE_OBSSISTANT);
    this.app.workspace.detachLeavesOfType(VIEW_TYPE_OBSSISTANT_SESSIONS);
  }

  async activateView(seedPrompt?: string, openInActiveTab = false) {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_OBSSISTANT);
    let leaf: WorkspaceLeaf | null = openInActiveTab ? null : leaves[0] ?? null;

    if (!leaf) {
      leaf = openInActiveTab ? this.app.workspace.getLeaf(false) : this.app.workspace.getLeaf("tab");
      if (!leaf) {
        new Notice("Could not open the Obssistant view.");
        return;
      }
      await leaf.setViewState({ type: VIEW_TYPE_OBSSISTANT, active: true });
    }

    this.app.workspace.revealLeaf(leaf);

    if (seedPrompt) {
      const view = leaf.view;
      if (view instanceof ObssistantView) {
        view.setDraft(seedPrompt);
      }
    }

    await this.activateSessionsView();
  }

  async activateSessionsView() {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_OBSSISTANT_SESSIONS);
    let leaf: WorkspaceLeaf | null = leaves[0] ?? null;

    if (!leaf) {
      leaf = this.app.workspace.getLeftLeaf(false);
      if (!leaf) {
        new Notice("Could not open the Obssistant sessions view.");
        return;
      }
      await leaf.setViewState({ type: VIEW_TYPE_OBSSISTANT_SESSIONS, active: true });
    }
  }

  registerSessionView(view: ObssistantSessionsView) {
    this.sessionViews.add(view);
    view.renderSessions();
  }

  unregisterSessionView(view: ObssistantSessionsView) {
    this.sessionViews.delete(view);
  }

  refreshSessionViews() {
    for (const view of this.sessionViews) {
      view.renderSessions();
    }
  }

  tryStartChatRun(chatId: string): boolean {
    if (this.runningChatIds.has(chatId)) {
      return false;
    }

    this.runningChatIds.add(chatId);
    return true;
  }

  finishChatRun(chatId: string) {
    this.runningChatIds.delete(chatId);
  }

  async loadSettings() {
    const data = await this.loadObssistantData();
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data.settings);
    this.chats = normalizeChats(data);
    this.activeChatId = getExistingChatId(this.chats, data.activeChatId);
    this.settings.acpModel = normalizeAcpModel(this.settings.acpModel);
    if (!ACP_MODEL_OPTIONS.some((option) => option.value === this.settings.acpModel)) {
      this.settings.acpModel = ACP_MODEL_OPTIONS[0].value;
    }
    if (this.settings.agentPreset !== "custom") {
      this.applyAgentPreset(getAgentPresetForModel(this.settings.acpModel));
    }

    if (!isAcpAvailable() && this.settings.backendMode === "acp") {
      this.settings.backendMode = "openai-compatible";
    }
  }

  async saveSettings() {
    await this.saveObssistantData();
  }

  async saveWorkspaceState() {
    this.compactChats(this.activeChatId);
    this.pruneEmptyPlaceholderChats(this.activeChatId);
    await this.saveObssistantData();
    this.refreshSessionViews();
  }

  getActiveChat(): SavedObssistantChat {
    const chat = this.chats.find((entry) => entry.id === this.activeChatId);
    if (chat) {
      return chat;
    }

    const fallback = this.chats.find((entry) => entry.archivedAt === undefined) ?? this.chats[0] ?? createSavedChat("Untitled");
    if (!this.chats.includes(fallback)) {
      this.chats.push(fallback);
    }
    this.activeChatId = fallback.id;
    return fallback;
  }

  createChat(title?: string): SavedObssistantChat {
    if (!title || isUntitledChatTitle(title)) {
      const emptyChat = this.chats.find((chat) => chat.archivedAt === undefined && isEmptyPlaceholderChat(chat));
      if (emptyChat) {
        this.activeChatId = emptyChat.id;
        void this.saveWorkspaceState();
        this.activeChatView?.loadActiveChat();
        return emptyChat;
      }
    }

    const chat = createSavedChat(getAvailableChatTitle(this.chats, title ?? "Untitled"));
    this.chats.push(chat);
    this.activeChatId = chat.id;
    void this.saveWorkspaceState();
    this.activeChatView?.loadActiveChat();
    return chat;
  }

  getChat(chatId: string): SavedObssistantChat | undefined {
    return this.chats.find((chat) => chat.id === chatId);
  }

  async openChat(chatId: string, openInNewTab = false) {
    if (!this.chats.some((chat) => chat.id === chatId)) {
      return;
    }

    this.pruneEmptyPlaceholderChats(chatId);
    this.activeChatId = chatId;
    await this.saveWorkspaceState();

    const leaf = openInNewTab
      ? this.app.workspace.getLeaf("tab")
      : this.getOpenChatLeaf(chatId) ?? this.activeChatView?.leaf ?? this.app.workspace.getLeavesOfType(VIEW_TYPE_OBSSISTANT)[0] ?? this.app.workspace.getLeaf("tab");
    if (!leaf) {
      new Notice("Could not open the Obssistant chat.");
      return;
    }

    await leaf.setViewState({
      type: VIEW_TYPE_OBSSISTANT,
      active: true,
      state: { chatId }
    });
    this.app.workspace.revealLeaf(leaf);

    const view = leaf.view;
    if (view instanceof ObssistantView) {
      view.loadChat(chatId);
    }

    await this.activateSessionsView();
  }

  private getOpenChatLeaf(chatId: string): WorkspaceLeaf | null {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_OBSSISTANT)) {
      const view = leaf.view;
      if (view instanceof ObssistantView && getStateChatId(view.getState()) === chatId) {
        return leaf;
      }
    }

    return null;
  }

  archiveChat(chatId: string) {
    const chat = this.chats.find((entry) => entry.id === chatId);
    if (!chat) {
      return;
    }

    chat.archivedAt = Date.now();
    chat.updatedAt = chat.archivedAt;
    if (this.activeChatId === chatId) {
      const nextChat = this.chats.find((entry) => entry.archivedAt === undefined) ?? this.createChat("Untitled");
      this.activeChatId = nextChat.id;
      this.activeChatView?.loadActiveChat();
    }
    void this.saveWorkspaceState();
  }

  deleteChat(chatId: string) {
    const chatIndex = this.chats.findIndex((entry) => entry.id === chatId);
    if (chatIndex === -1) {
      return;
    }

    const wasActive = this.activeChatId === chatId;
    this.chats.splice(chatIndex, 1);

    if (this.chats.length === 0) {
      this.chats.push(createSavedChat("New chat"));
    }

    if (wasActive) {
      this.activeChatId = this.chats.find((entry) => entry.archivedAt === undefined)?.id ?? this.chats[0].id;
      this.activeChatView?.loadActiveChat();
    }

    void this.saveWorkspaceState();
  }

  private pruneEmptyPlaceholderChats(keepChatId?: string) {
    const realChats = this.chats.filter((chat) => !isEmptyPlaceholderChat(chat));
    if (realChats.length === 0) {
      this.keepSingleEmptyPlaceholderChat(keepChatId);
      return;
    }

    const prunedChats = this.chats.filter((chat) => chat.id === keepChatId || !isEmptyPlaceholderChat(chat));
    if (prunedChats.length === this.chats.length) {
      return;
    }

    this.chats = prunedChats;
    if (!this.chats.some((chat) => chat.id === this.activeChatId)) {
      this.activeChatId = this.chats.find((chat) => chat.archivedAt === undefined)?.id ?? this.chats[0]?.id ?? "";
    }
  }

  private compactChats(preferredChatId?: string) {
    const compactedChats: SavedObssistantChat[] = [];
    const signatureToIndex = new Map<string, number>();
    const replacedIds = new Map<string, string>();

    for (const chat of this.chats) {
      const signature = getDuplicateChatSignature(chat);
      if (!signature) {
        compactedChats.push(chat);
        continue;
      }

      const existingIndex = signatureToIndex.get(signature);
      if (existingIndex === undefined) {
        signatureToIndex.set(signature, compactedChats.length);
        compactedChats.push(chat);
        continue;
      }

      const existingChat = compactedChats[existingIndex];
      const shouldReplace =
        chat.id === preferredChatId ||
        (existingChat.id !== preferredChatId && chat.updatedAt > existingChat.updatedAt);
      const keptChat = shouldReplace ? chat : existingChat;
      const droppedChat = shouldReplace ? existingChat : chat;

      keptChat.createdAt = Math.min(existingChat.createdAt, chat.createdAt);
      keptChat.updatedAt = Math.max(existingChat.updatedAt, chat.updatedAt);
      keptChat.archivedAt = existingChat.archivedAt === undefined || chat.archivedAt === undefined
        ? undefined
        : Math.max(existingChat.archivedAt, chat.archivedAt);

      compactedChats[existingIndex] = keptChat;
      replacedIds.set(droppedChat.id, keptChat.id);
      signatureToIndex.set(signature, existingIndex);
    }

    if (compactedChats.length !== this.chats.length) {
      this.chats = compactedChats;
      this.activeChatId = replacedIds.get(this.activeChatId) ?? this.activeChatId;
    }
  }

  private keepSingleEmptyPlaceholderChat(preferredChatId?: string) {
    if (this.chats.length <= 1) {
      return;
    }

    const preferredChat = preferredChatId ? this.chats.find((chat) => chat.id === preferredChatId) : undefined;
    const fallbackChat = this.chats
      .filter((chat) => chat.archivedAt === undefined)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? this.chats[0];
    const keptChat = preferredChat ?? fallbackChat;

    this.chats = [keptChat];
    this.activeChatId = keptChat.id;
  }

  restoreChat(chatId: string) {
    const chat = this.chats.find((entry) => entry.id === chatId);
    if (!chat) {
      return;
    }

    chat.archivedAt = undefined;
    chat.updatedAt = Date.now();
    void this.saveWorkspaceState();
  }

  renameChat(chatId: string, title: string): SavedObssistantChat | undefined {
    const chat = this.chats.find((entry) => entry.id === chatId);
    if (!chat) {
      return undefined;
    }

    chat.title = getAvailableChatTitle(this.chats, title, chatId);
    chat.updatedAt = Date.now();
    if (this.activeChatId === chatId) {
      this.activeChatView?.setChatTitle(chat.title);
    }
    void this.saveWorkspaceState();
    return chat;
  }

  getChatSummaries(): Array<{ id: string; title: string; messageCount: number; isActive: boolean }> {
    return this.chats
      .filter((chat) => chat.archivedAt === undefined)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((chat) => ({
        id: chat.id,
        title: chat.title,
        messageCount: chat.messages.length,
        isActive: chat.id === this.activeChatId
      }));
  }

  getArchivedChatSummaries(): Array<{ id: string; title: string; messageCount: number; isActive: boolean }> {
    return this.chats
      .filter((chat) => chat.archivedAt !== undefined)
      .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))
      .map((chat) => ({
        id: chat.id,
        title: chat.title,
        messageCount: chat.messages.length,
        isActive: chat.id === this.activeChatId
      }));
  }

  private async loadObssistantData(): Promise<ObssistantData> {
    const rawData = await this.loadData();
    const data = normalizeLoadedObssistantData(rawData);
    const backupData = await this.loadChatBackupData();
    if (backupData && shouldUseChatBackup(data, backupData)) {
      return {
        ...data,
        chats: backupData.chats,
        activeChatId: backupData.activeChatId ?? data.activeChatId
      };
    }

    return data;
  }

  private async saveObssistantData() {
    const data = this.createObssistantDataSnapshot();
    const previousSave = this.saveQueue.catch(() => undefined);
    this.saveQueue = previousSave.then(async () => {
      await this.saveData(data);
      await this.saveChatBackupData(data);
    });
    await this.saveQueue;
  }

  private createObssistantDataSnapshot(): ObssistantData {
    return {
      settings: { ...this.settings },
      chats: cloneSavedChats(this.chats),
      activeChatId: this.activeChatId
    };
  }

  private async loadChatBackupData(): Promise<ObssistantChatBackupData | undefined> {
    const backupPath = this.getChatBackupPath();
    if (!backupPath) {
      return undefined;
    }

    try {
      if (!await this.app.vault.adapter.exists(backupPath)) {
        return undefined;
      }

      const rawBackup = JSON.parse(await this.app.vault.adapter.read(backupPath));
      if (!rawBackup || typeof rawBackup !== "object") {
        return undefined;
      }

      return rawBackup as ObssistantChatBackupData;
    } catch (error) {
      console.warn("Obssistant could not read chat backup data.", error);
      return undefined;
    }
  }

  private async saveChatBackupData(data: ObssistantData) {
    const backupPath = this.getChatBackupPath();
    if (!backupPath) {
      return;
    }

    const backupData: ObssistantChatBackupData = {
      chats: cloneSavedChats(data.chats ?? []),
      activeChatId: data.activeChatId,
      savedAt: Date.now()
    };

    try {
      await this.app.vault.adapter.write(backupPath, JSON.stringify(backupData, null, 2));
    } catch (error) {
      console.warn("Obssistant could not write chat backup data.", error);
    }
  }

  private getChatBackupPath(): string | undefined {
    return this.manifest.dir ? `${this.manifest.dir}/chats.json` : undefined;
  }

  applyAgentPreset(preset: AgentPreset) {
    this.settings.agentPreset = preset;

    if (preset === "claude") {
      this.settings.agentCommand = "npx";
      this.settings.agentArgs = "--yes @agentclientprotocol/claude-agent-acp@latest";
    }

    if (preset === "codex") {
      this.settings.agentCommand = "npx";
      this.settings.agentArgs = "--yes @agentclientprotocol/codex-acp@latest";
    }
  }
}

const ACP_MODEL_OPTIONS = [
  { value: "claude-opus-4-8", label: "Opus 4.8" },
  { value: "claude-opus-4-7", label: "Opus 4.7" },
  { value: "gpt-5.5", label: "GPT 5.5" },
  { value: "gpt-5.4", label: "GPT 5.4" }
];

function normalizeAcpModel(model: string): string {
  const trimmedModel = model.trim();
  if (trimmedModel === "claude-opus-4.8") {
    return "claude-opus-4-8";
  }

  if (trimmedModel === "claude-opus-4.7") {
    return "claude-opus-4-7";
  }

  return trimmedModel;
}

function getAgentPresetForModel(model: string): AgentPreset {
  if (model.toLowerCase().startsWith("gpt")) {
    return "codex";
  }

  return "claude";
}

function normalizeLoadedObssistantData(rawData: unknown): ObssistantData {
  if (!rawData || typeof rawData !== "object") {
    return {};
  }

  if ("settings" in rawData || "projects" in rawData || "chats" in rawData) {
    return rawData as ObssistantData;
  }

  return { settings: rawData as Partial<ObssistantSettings> };
}

function shouldUseChatBackup(data: ObssistantData, backupData: ObssistantChatBackupData): boolean {
  const backupChats = Array.isArray(backupData.chats) ? backupData.chats : [];
  if (backupChats.length === 0) {
    return false;
  }

  const dataChats = Array.isArray(data.chats) ? data.chats : [];
  const dataRealChats = countRealSavedChats(dataChats);
  const backupRealChats = countRealSavedChats(backupChats);

  if (dataRealChats === 0 && backupRealChats > 0) {
    return true;
  }

  return backupRealChats > dataRealChats && backupRealChats > 0;
}

function countRealSavedChats(chats: SavedObssistantChat[]): number {
  return chats.filter((chat) => !isEmptyPlaceholderChat(normalizeSavedChat(chat, 0))).length;
}

function cloneSavedChats(chats: SavedObssistantChat[]): SavedObssistantChat[] {
  return chats.map((chat) => ({
    ...chat,
    messages: chat.messages.map((message) => ({ ...message })),
    contextSnapshots: chat.contextSnapshots.map((snapshot) => ({ ...snapshot }))
  }));
}

function createId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function createSavedChat(title: string): SavedObssistantChat {
  const now = Date.now();
  return {
    id: createId("chat"),
    title,
    messages: [],
    contextSnapshots: [],
    createdAt: now,
    updatedAt: now
  };
}

function normalizeChats(data: ObssistantData): SavedObssistantChat[] {
  const normalizedChats = Array.isArray(data.chats)
    ? data.chats.map((chat, index) => normalizeSavedChat(chat, index))
    : [];

  if (normalizedChats.length > 0) {
    return compactLoadedChats(pruneLoadedEmptyPlaceholderChats(normalizedChats));
  }

  const migratedProjectChats = Array.isArray(data.projects)
    ? data.projects.flatMap((project) =>
      (project.sessions ?? []).map((session, index) => normalizeSavedChat({
        ...session,
        title: session.title || `Chat ${index + 1}`
      }, index))
    )
    : [];

  return migratedProjectChats.length > 0 ? compactLoadedChats(pruneLoadedEmptyPlaceholderChats(migratedProjectChats)) : [createSavedChat("New chat")];
}

function pruneLoadedEmptyPlaceholderChats(chats: SavedObssistantChat[]): SavedObssistantChat[] {
  if (!chats.some((chat) => !isEmptyPlaceholderChat(chat))) {
    return chats.length > 0 ? [chats.sort((a, b) => b.updatedAt - a.updatedAt)[0]] : chats;
  }

  return chats.filter((chat) => !isEmptyPlaceholderChat(chat));
}

function compactLoadedChats(chats: SavedObssistantChat[]): SavedObssistantChat[] {
  const compactedChats: SavedObssistantChat[] = [];
  const signatureToIndex = new Map<string, number>();

  for (const chat of chats) {
    const signature = getDuplicateChatSignature(chat);
    if (!signature) {
      compactedChats.push(chat);
      continue;
    }

    const existingIndex = signatureToIndex.get(signature);
    if (existingIndex === undefined) {
      signatureToIndex.set(signature, compactedChats.length);
      compactedChats.push(chat);
      continue;
    }

    const existingChat = compactedChats[existingIndex];
    const keptChat = chat.updatedAt > existingChat.updatedAt ? chat : existingChat;
    keptChat.createdAt = Math.min(existingChat.createdAt, chat.createdAt);
    keptChat.updatedAt = Math.max(existingChat.updatedAt, chat.updatedAt);
    keptChat.archivedAt = existingChat.archivedAt === undefined || chat.archivedAt === undefined
      ? undefined
      : Math.max(existingChat.archivedAt, chat.archivedAt);
    compactedChats[existingIndex] = keptChat;
  }

  return compactedChats;
}

function normalizeSavedChat(chat: SavedObssistantChat, index: number): SavedObssistantChat {
  const now = Date.now();
  return {
    id: typeof chat.id === "string" && chat.id ? chat.id : createId("chat"),
    title: typeof chat.title === "string" && chat.title ? chat.title : `Chat ${index + 1}`,
    messages: Array.isArray(chat.messages) ? chat.messages.filter(isPersistableMessage) : [],
    contextSnapshots: Array.isArray(chat.contextSnapshots)
      ? chat.contextSnapshots.filter(isPersistableContextSnapshot)
      : [],
    archivedAt: typeof chat.archivedAt === "number" ? chat.archivedAt : undefined,
    createdAt: typeof chat.createdAt === "number" ? chat.createdAt : now,
    updatedAt: typeof chat.updatedAt === "number" ? chat.updatedAt : now
  };
}

function isPersistableMessage(message: ChatMessage): boolean {
  return (
    message &&
    typeof message.content === "string" &&
    (message.role === "user" || message.role === "assistant" || message.role === "tool")
  );
}

function isPersistableContextSnapshot(snapshot: SavedChatContext): boolean {
  return (
    snapshot &&
    typeof snapshot.id === "string" &&
    typeof snapshot.createdAt === "number" &&
    typeof snapshot.userMessage === "string" &&
    typeof snapshot.text === "string"
  );
}

function isEmptyPlaceholderChat(chat: SavedObssistantChat): boolean {
  return (
    isUntitledChatTitle(chat.title) &&
    chat.messages.length === 0 &&
    chat.contextSnapshots.length === 0
  );
}

function getDuplicateChatSignature(chat: SavedObssistantChat): string | null {
  if (chat.messages.length === 0) {
    return null;
  }

  return JSON.stringify({
    archived: chat.archivedAt !== undefined,
    messages: chat.messages.map((message) => ({
      role: message.role,
      content: message.content
    }))
  });
}

function getExistingChatId(chats: SavedObssistantChat[], id: string | undefined): string {
  return chats.find((chat) => chat.id === id && chat.archivedAt === undefined)?.id
    ?? chats.find((chat) => chat.archivedAt === undefined)?.id
    ?? chats[0]?.id
    ?? "";
}

interface AgentSkill {
  name: string;
  title: string;
  description: string;
  path: string;
}

class SkillSuggestModal extends FuzzySuggestModal<AgentSkill> {
  private skills: AgentSkill[];
  private onChoose: (skill: AgentSkill) => void;

  constructor(app: App, skills: AgentSkill[], onChoose: (skill: AgentSkill) => void) {
    super(app);
    this.skills = skills;
    this.onChoose = onChoose;
    this.setPlaceholder("Choose a skill");
    this.emptyStateText = "No matching skills";
  }

  getItems(): AgentSkill[] {
    return this.skills;
  }

  getItemText(item: AgentSkill): string {
    return `${item.name} ${item.title} ${item.description}`;
  }

  renderSuggestion(match: FuzzyMatch<AgentSkill>, el: HTMLElement) {
    const item = match.item;
    el.createDiv({ cls: "obssistant-suggest-title", text: `/${item.name}` });
    el.createDiv({
      cls: "obssistant-suggest-note",
      text: item.description || item.title || item.path
    });
  }

  onChooseItem(item: AgentSkill): void {
    this.onChoose(item);
  }
}

class FileSuggestModal extends FuzzySuggestModal<TFile> {
  private files: TFile[];
  private onChoose: (file: TFile) => void;

  constructor(app: App, files: TFile[], onChoose: (file: TFile) => void) {
    super(app);
    this.files = files;
    this.onChoose = onChoose;
    this.setPlaceholder("Choose a note");
    this.emptyStateText = "No matching notes";
  }

  getItems(): TFile[] {
    return this.files;
  }

  getItemText(item: TFile): string {
    return `${item.basename} ${item.path}`;
  }

  renderSuggestion(match: FuzzyMatch<TFile>, el: HTMLElement) {
    const item = match.item;
    el.createDiv({ cls: "obssistant-suggest-title", text: item.basename });
    el.createDiv({ cls: "obssistant-suggest-note", text: item.path });
  }

  onChooseItem(item: TFile): void {
    this.onChoose(item);
  }
}

class PermissionRequestModal extends Modal {
  private title: string;
  private description: string;
  private options: PermissionOption[];
  private onDecision: (decision: PermissionDecision) => void;
  private hasAnswered = false;

  constructor(
    app: App,
    title: string,
    description: string,
    options: PermissionOption[],
    onDecision: (decision: PermissionDecision) => void
  ) {
    super(app);
    this.title = title;
    this.description = description;
    this.options = options;
    this.onDecision = onDecision;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("obssistant-permission-modal");

    contentEl.createEl("h2", { text: this.title || "Approve action" });

    if (this.description) {
      contentEl.createDiv({
        cls: "obssistant-permission-description",
        text: this.description
      });
    }

    const actionsEl = contentEl.createDiv({ cls: "obssistant-permission-actions" });
    for (const option of this.getVisibleOptions()) {
      const buttonEl = actionsEl.createEl("button", {
        text: getPermissionActionLabel(option)
      });
      if (isAllowPermissionOption(option)) {
        buttonEl.addClass("mod-cta");
      }
      buttonEl.addEventListener("click", () => {
        this.choose({ outcome: "selected", optionId: option.optionId });
      });
    }

    if (!this.options.some(isRejectPermissionOption)) {
      const cancelButtonEl = actionsEl.createEl("button", { text: "Cancel" });
      cancelButtonEl.addEventListener("click", () => {
        this.choose({ outcome: "cancelled" });
      });
    }
  }

  onClose() {
    this.contentEl.empty();
    if (!this.hasAnswered) {
      this.choose({ outcome: "cancelled" });
    }
  }

  private choose(decision: PermissionDecision) {
    if (this.hasAnswered) {
      return;
    }

    this.hasAnswered = true;
    this.onDecision(decision);
    this.close();
  }

  private getVisibleOptions(): PermissionOption[] {
    const allowOption = this.options.find(isAllowPermissionOption);
    const rejectOption = this.options.find(isRejectPermissionOption);
    if (allowOption || rejectOption) {
      return [rejectOption, allowOption].filter((option): option is PermissionOption => Boolean(option));
    }

    if (this.options.length > 0) {
      return this.options;
    }

    return [
      { optionId: "allow-once", name: "Approve", kind: "allow_once" },
      { optionId: "reject-once", name: "Deny", kind: "reject_once" }
    ];
  }
}

class ObssistantSessionsView extends ItemView {
  private plugin: ObssistantPlugin;
  private listEl: HTMLElement;
  private renamingChatId: string | null = null;
  private archivedChatsCollapsed = false;

  constructor(leaf: WorkspaceLeaf, plugin: ObssistantPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() {
    return VIEW_TYPE_OBSSISTANT_SESSIONS;
  }

  getDisplayText() {
    return "Chats";
  }

  getIcon() {
    return "list-tree";
  }

  async onOpen() {
    const container = this.containerEl.children[1];
    container.empty();
    container.addClass("obssistant-sessions-view");

    const sessionHeaderEl = container.createDiv({ cls: "obssistant-sessions-header" });
    sessionHeaderEl.createDiv({ cls: "obssistant-sessions-title", text: "Chats" });
    const newChatButtonEl = sessionHeaderEl.createEl("button", {
      cls: "clickable-icon",
      attr: { "aria-label": "New chat" }
    });
    setIcon(newChatButtonEl, "plus");
    newChatButtonEl.addEventListener("click", () => {
      const chat = this.plugin.createChat();
      void this.plugin.openChat(chat.id);
    });

    this.listEl = container.createDiv({ cls: "obssistant-sessions-list" });
    this.plugin.registerSessionView(this);
  }

  async onClose() {
    this.plugin.unregisterSessionView(this);
  }

  renderSessions() {
    if (!this.listEl) {
      return;
    }

    this.listEl.empty();

    const activeChats = this.plugin.getChatSummaries();
    const archivedChats = this.plugin.getArchivedChatSummaries();

    if (activeChats.length === 0 && archivedChats.length === 0) {
      this.listEl.createDiv({ cls: "obssistant-sessions-empty", text: "No chats yet." });
      return;
    }

    for (const chat of activeChats) {
      const rowEl = this.createChatRow(chat);
      const archiveEl = rowEl.createEl("button", {
        cls: "clickable-icon obssistant-session-archive",
        attr: { "aria-label": `Archive ${chat.title}` }
      });
      setIcon(archiveEl, "archive");
      archiveEl.addEventListener("contextmenu", (event) => {
        this.openChatContextMenu(event, chat, false);
      });
      archiveEl.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.plugin.archiveChat(chat.id);
      });
    }

    if (archivedChats.length > 0) {
      const archivedHeaderEl = this.listEl.createDiv({
        cls: `obssistant-sessions-header obssistant-sessions-archived-header${this.archivedChatsCollapsed ? " is-collapsed" : ""}`
      });
      archivedHeaderEl.createDiv({ cls: "obssistant-sessions-title", text: "Archived" });
      archivedHeaderEl.addEventListener("contextmenu", (event) => {
        this.openArchivedContextMenu(event);
      });
      const toggleArchivedEl = archivedHeaderEl.createEl("button", {
        cls: "clickable-icon obssistant-sessions-toggle obssistant-sessions-archive-toggle",
        attr: {
          "aria-expanded": String(!this.archivedChatsCollapsed),
          "aria-label": `${this.archivedChatsCollapsed ? "Show" : "Hide"} archived chats`
        }
      });
      setIcon(toggleArchivedEl, "chevron-down");
      toggleArchivedEl.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.archivedChatsCollapsed = !this.archivedChatsCollapsed;
        this.renderSessions();
      });
      archivedHeaderEl.addEventListener("click", () => {
        this.archivedChatsCollapsed = !this.archivedChatsCollapsed;
        this.renderSessions();
      });

      if (!this.archivedChatsCollapsed) {
        for (const chat of archivedChats) {
          const rowEl = this.createChatRow(chat, true);
          const restoreEl = rowEl.createEl("button", {
            cls: "clickable-icon obssistant-session-archive",
            attr: { "aria-label": `Restore ${chat.title}` }
          });
          setIcon(restoreEl, "rotate-ccw");
          restoreEl.addEventListener("contextmenu", (event) => {
            this.openChatContextMenu(event, chat, true);
          });
          restoreEl.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            this.plugin.restoreChat(chat.id);
          });
        }
      }
    }
  }

  private createChatRow(
    chat: { id: string; title: string; isActive: boolean },
    isArchived = false
  ): HTMLElement {
    const rowEl = this.listEl.createDiv({
      cls: `obssistant-session-row${isArchived ? " is-archived" : ""}${chat.isActive ? " is-active" : ""}`
    });
    rowEl.addEventListener("contextmenu", (event) => {
      this.openChatContextMenu(event, chat, isArchived);
    });

    if (this.renamingChatId === chat.id) {
      const inputEl = rowEl.createEl("input", {
        cls: "obssistant-session-rename-input",
        attr: {
          "aria-label": `Rename ${chat.title}`,
          type: "text"
        }
      });
      inputEl.value = chat.title;
      let isFinished = false;
      const commitRename = () => {
        if (isFinished) {
          return;
        }

        isFinished = true;
        this.renamingChatId = null;
        this.plugin.renameChat(chat.id, inputEl.value);
      };
      const cancelRename = () => {
        if (isFinished) {
          return;
        }

        isFinished = true;
        this.renamingChatId = null;
        this.renderSessions();
      };

      inputEl.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          commitRename();
        }

        if (event.key === "Escape") {
          event.preventDefault();
          cancelRename();
        }
      });
      inputEl.addEventListener("blur", commitRename);
      window.setTimeout(() => {
        inputEl.focus();
        inputEl.select();
      }, 0);
      return rowEl;
    }

    const itemEl = rowEl.createEl("button", {
      cls: "obssistant-session-item",
      attr: { "aria-label": chat.title }
    });
    itemEl.createSpan({ cls: "obssistant-session-item-title", text: chat.title });
    itemEl.addEventListener("contextmenu", (event) => {
      this.openChatContextMenu(event, chat, isArchived);
    });
    itemEl.addEventListener("click", (event) => {
      void this.plugin.openChat(chat.id, isOpenInNewTabClick(event));
    });
    itemEl.addEventListener("auxclick", (event) => {
      if (event.button !== 1) {
        return;
      }

      event.preventDefault();
      void this.plugin.openChat(chat.id, true);
    });
    itemEl.addEventListener("dblclick", (event) => {
      event.preventDefault();
      this.startRename(chat.id);
    });
    itemEl.addEventListener("keydown", (event) => {
      if (event.key === "F2") {
        event.preventDefault();
        this.startRename(chat.id);
      }
    });

    const renameEl = rowEl.createEl("button", {
      cls: "clickable-icon obssistant-session-rename",
      attr: { "aria-label": `Rename ${chat.title}` }
    });
    setIcon(renameEl, "pencil");
    renameEl.addEventListener("contextmenu", (event) => {
      this.openChatContextMenu(event, chat, isArchived);
    });
    renameEl.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.startRename(chat.id);
    });

    return rowEl;
  }

  private openChatContextMenu(
    event: MouseEvent,
    chat: { id: string; title: string; isActive: boolean },
    isArchived: boolean
  ) {
    event.preventDefault();
    event.stopPropagation();

    const menu = new Menu();
    menu.addItem((item) => {
      item
        .setTitle("Open")
        .setIcon("sparkles")
        .onClick(() => {
          void this.plugin.openChat(chat.id);
        });
    });
    menu.addItem((item) => {
      item
        .setTitle("Open in new tab")
        .setIcon("square-plus")
        .onClick(() => {
          void this.plugin.openChat(chat.id, true);
        });
    });
    menu.addSeparator();
    menu.addItem((item) => {
      item
        .setTitle("Rename")
        .setIcon("pencil")
        .onClick(() => {
          this.startRename(chat.id);
        });
    });
    menu.addItem((item) => {
      item
        .setTitle(isArchived ? "Restore" : "Archive")
        .setIcon(isArchived ? "rotate-ccw" : "archive")
        .onClick(() => {
          if (isArchived) {
            this.plugin.restoreChat(chat.id);
          } else {
            this.plugin.archiveChat(chat.id);
          }
        });
    });
    menu.addSeparator();
    menu.addItem((item) => {
      item
        .setTitle("Delete")
        .setIcon("trash-2")
        .onClick(() => {
          this.plugin.deleteChat(chat.id);
        });
    });
    menu.showAtMouseEvent(event);
  }

  private openArchivedContextMenu(event: MouseEvent) {
    event.preventDefault();
    event.stopPropagation();

    const menu = new Menu();
    menu.addItem((item) => {
      item
        .setTitle(this.archivedChatsCollapsed ? "Show archived chats" : "Hide archived chats")
        .setIcon(this.archivedChatsCollapsed ? "chevron-right" : "chevron-down")
        .onClick(() => {
          this.archivedChatsCollapsed = !this.archivedChatsCollapsed;
          this.renderSessions();
        });
    });
    menu.showAtMouseEvent(event);
  }

  private startRename(chatId: string) {
    this.renamingChatId = chatId;
    this.renderSessions();
  }
}

class ObssistantView extends ItemView {
  private plugin: ObssistantPlugin;
  private chat: ObssistantChat;
  private stateChatId: string | null = null;
  private conversationEl: HTMLElement;
  private messagesEl: HTMLElement;
  private inputEl: HTMLTextAreaElement;
  private composerHighlightEl: HTMLElement;
  private sendButtonEl: HTMLButtonElement;
  private statusEl: HTMLElement;
  private knownSkillNames = new Set<string>();
  private composerFileReferences = new Set<string>();
  private pendingPermissionResolvers = new Map<number, (decision: PermissionDecision) => void>();
  private pendingPermissionModals = new Map<number, PermissionRequestModal>();

  constructor(leaf: WorkspaceLeaf, plugin: ObssistantPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() {
    return VIEW_TYPE_OBSSISTANT;
  }

  getDisplayText() {
    return this.chat?.title || this.getStateChat()?.title || this.plugin.getActiveChat().title || "Untitled";
  }

  getIcon() {
    return "sparkles";
  }

  getState(): Record<string, unknown> {
    return {
      ...super.getState(),
      chatId: this.chat?.id ?? this.stateChatId ?? this.plugin.activeChatId
    };
  }

  async setState(state: unknown, result: ViewStateResult) {
    await super.setState(state, result);
    const chatId = getStateChatId(state);
    if (chatId && this.plugin.getChat(chatId)) {
      this.stateChatId = chatId;
      this.plugin.activeChatId = chatId;
    }

    if (this.conversationEl) {
      this.loadChat(this.stateChatId ?? undefined);
    }
  }

  async onOpen() {
    const container = this.containerEl.children[1];
    container.empty();
    container.addClass("obssistant-view");
    applyUserBubbleCssProps(container as HTMLElement, this.plugin.settings.userBubbleColor);

    this.plugin.activeChatView = this;
    this.loadChat(this.stateChatId ?? undefined);
    this.conversationEl = container.createDiv({ cls: "obssistant-conversation" });
    this.messagesEl = this.conversationEl.createDiv({ cls: "obssistant-messages" });
    this.statusEl = this.conversationEl.createDiv({ cls: "obssistant-status" });

    const composerEl = this.conversationEl.createDiv({ cls: "obssistant-composer" });
    const inputWrapEl = composerEl.createDiv({ cls: "obssistant-input-wrap" });
    this.composerHighlightEl = inputWrapEl.createDiv({
      cls: "obssistant-input-highlights",
      attr: { "aria-hidden": "true" }
    });
    this.inputEl = inputWrapEl.createEl("textarea", {
      cls: "obssistant-input",
      attr: {
        placeholder: "Ask about your vault...",
        rows: "4"
      }
    });

    this.inputEl.addEventListener("keydown", (event) => {
      this.handleComposerKeydown(event);
    }, true);
    this.inputEl.addEventListener("input", () => {
      this.renderComposerHighlights();
    });
    this.inputEl.addEventListener("scroll", () => {
      this.syncComposerHighlightScroll();
    });
    this.registerDomEvent(document, "keydown", (event) => {
      this.handleComposerDocumentKeydown(event);
    }, { capture: true });

    const footerEl = composerEl.createDiv({ cls: "obssistant-composer-footer" });
    const controlsEl = footerEl.createDiv({ cls: "obssistant-controls" });
    if (isAcpAvailable()) {
      this.createHeaderSelect(
        controlsEl,
        "Model",
        this.plugin.settings.acpModel,
        ACP_MODEL_OPTIONS,
        async (value) => {
          const model = normalizeAcpModel(value);
          this.plugin.settings.backendMode = "acp";
          this.plugin.settings.acpModel = model;
          this.plugin.applyAgentPreset(getAgentPresetForModel(model));
          await this.plugin.saveSettings();
          await this.resetAcpSession("Model and agent changed. New session will start on next send.");
          await this.refreshComposerSkills();
        }
      );
    }

    const actionsEl = footerEl.createDiv({ cls: "obssistant-actions" });
    const archiveButtonEl = actionsEl.createEl("button", {
      cls: "clickable-icon",
      attr: { "aria-label": "Archive chat" }
    });
    setIcon(archiveButtonEl, "archive");
    archiveButtonEl.addEventListener("click", async () => {
      this.denyPendingPermissions();
      await this.chat?.acpClient?.dispose();
      this.plugin.archiveChat(this.getActiveSession().id);
    });
    this.sendButtonEl = footerEl.createEl("button", {
      cls: "mod-cta obssistant-send",
      text: "Send"
    });
    this.sendButtonEl.addEventListener("click", () => {
      void this.sendDraft();
    });

    this.renderMessages();
    void this.refreshComposerSkills();
  }

  loadActiveChat() {
    this.loadChat();
  }

  loadChat(chatId?: string) {
    const savedChat = chatId ? this.plugin.getChat(chatId) : undefined;
    this.chat = this.createRuntimeChat(savedChat ?? this.getStateChat() ?? this.plugin.getActiveChat());
    this.stateChatId = this.chat.id;
    this.plugin.activeChatId = this.chat.id;
    this.refreshViewHeader();

    if (this.inputEl) {
      this.inputEl.value = "";
      this.composerFileReferences.clear();
      this.renderComposerHighlights();
    }

    if (this.messagesEl && this.statusEl && this.sendButtonEl) {
      this.renderMessages();
    }
  }

  async onClose() {
    this.denyPendingPermissions();
    if (this.chat?.acpClient) {
      await this.chat.acpClient.dispose();
      this.chat.acpClient = null;
    }
    if (this.plugin.activeChatView === this) {
      this.plugin.activeChatView = null;
    }
    this.plugin.refreshSessionViews();
  }

  private createHeaderSelect(
    parentEl: HTMLElement,
    label: string,
    value: string,
    options: Array<{ value: string; label: string }>,
    onChange: (value: string) => Promise<void>
  ) {
    const wrapperEl = parentEl.createDiv({ cls: "obssistant-select-wrap" });
    const selectEl = wrapperEl.createEl("select", {
      cls: "dropdown obssistant-select",
      attr: { "aria-label": label }
    });
    wrapperEl.createSpan({ cls: "obssistant-select-label", text: label });

    for (const option of options) {
      selectEl.createEl("option", {
        text: option.label,
        value: option.value
      });
    }

    selectEl.value = value;
    selectEl.addEventListener("change", () => {
      void onChange(selectEl.value);
    });
  }

  private getActiveSession(): ObssistantSession {
    return this.chat;
  }

  saveCurrentChat() {
    this.persistSessions();
  }

  private getStateChat(): SavedObssistantChat | undefined {
    return this.stateChatId ? this.plugin.getChat(this.stateChatId) : undefined;
  }

  private createRuntimeChat(savedChat: SavedObssistantChat): ObssistantChat {
    return {
      id: savedChat.id,
      title: savedChat.title,
      messages: savedChat.messages.map((message) => ({ ...message })),
      contextSnapshots: savedChat.contextSnapshots.map((snapshot) => ({ ...snapshot })),
      archivedAt: savedChat.archivedAt,
      acpClient: null,
      status: "",
      toolUpdateCount: 0,
      latestToolUpdate: "",
      activeAcpAssistantMessage: null,
      isSending: false
    };
  }

  private persistSessions() {
    if (!this.chat) {
      return;
    }

    const now = Date.now();
    const existingChat = this.plugin.chats.find((chat) => chat.id === this.chat.id);
    const savedChat: SavedObssistantChat = {
      id: this.chat.id,
      title: this.chat.title,
      messages: this.chat.messages.filter(isPersistableMessage).map((message) => ({ ...message })),
      contextSnapshots: this.chat.contextSnapshots.filter(isPersistableContextSnapshot).map((snapshot) => ({ ...snapshot })),
      archivedAt: this.chat.archivedAt,
      createdAt: existingChat?.createdAt ?? now,
      updatedAt: now
    };

    if (existingChat) {
      Object.assign(existingChat, savedChat);
    } else {
      this.plugin.chats.push(savedChat);
    }
    this.plugin.activeChatId = this.chat.id;
    void this.plugin.saveWorkspaceState();
    this.refreshViewHeader();
  }

  setDraft(text: string) {
    if (this.inputEl) {
      this.inputEl.value = text;
      this.composerFileReferences.clear();
      this.renderComposerHighlights();
      this.inputEl.focus();
    }
  }

  setChatTitle(title: string) {
    if (!this.chat) {
      return;
    }

    this.chat.title = title;
    this.refreshViewHeader();
  }

  private handleComposerKeydown(event: KeyboardEvent) {
    if (isEnterKey(event)) {
      if (!event.shiftKey && !event.isComposing) {
        this.consumeSendShortcut(event);
      }
      return;
    }

    if (event.key === "/") {
      window.setTimeout(() => {
        void this.maybeOpenSkillPicker();
      }, 0);
      return;
    }

    if (event.key === "[") {
      window.setTimeout(() => {
        this.maybeOpenFilePicker();
      }, 0);
    }
  }

  private handleComposerDocumentKeydown(event: KeyboardEvent) {
    if (!this.isComposerFocused()) {
      return;
    }

    if (isEnterKey(event)) {
      if (!event.shiftKey && !event.isComposing) {
        this.consumeSendShortcut(event);
      }
      return;
    }
  }

  private isComposerFocused(): boolean {
    return document.activeElement === this.inputEl;
  }

  private consumeSendShortcut(event: KeyboardEvent) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    if (event.repeat) {
      return;
    }

    void this.sendDraft();
  }

  private async maybeOpenSkillPicker() {
    if (!this.inputEl) {
      return;
    }

    const cursor = this.inputEl.selectionStart;
    const beforeCursor = this.inputEl.value.slice(0, cursor);
    if (!/(^|\s)\/$/.test(beforeCursor)) {
      return;
    }

    const skills = await loadSkills(this.app, this.plugin.settings.agentPreset);
    this.knownSkillNames = new Set(skills.map((skill) => skill.name));
    this.renderComposerHighlights();
    if (skills.length === 0) {
      new Notice("No skills found for the selected agent.");
      return;
    }

    new SkillSuggestModal(this.app, skills, (skill) => {
      replaceComposerRange(this.inputEl, cursor - 1, cursor, `/${skill.name} `);
      this.renderComposerHighlights();
      this.inputEl.focus();
    }).open();
  }

  private async refreshComposerSkills() {
    if (!isAcpAvailable()) {
      return;
    }

    const skills = await loadSkills(this.app, this.plugin.settings.agentPreset);
    this.knownSkillNames = new Set(skills.map((skill) => skill.name));
    this.renderComposerHighlights();
  }

  private maybeOpenFilePicker() {
    if (!this.inputEl) {
      return;
    }

    const cursor = this.inputEl.selectionStart;
    if (this.inputEl.value.slice(cursor - 2, cursor) !== "[[") {
      return;
    }

    const files = this.app.vault.getMarkdownFiles();
    new FileSuggestModal(this.app, files, (file) => {
      this.composerFileReferences.add(file.basename);
      replaceComposerRange(this.inputEl, cursor - 2, cursor, file.basename);
      this.renderComposerHighlights();
      this.inputEl.focus();
    }).open();
  }

  private renderComposerHighlights() {
    if (!this.composerHighlightEl || !this.inputEl) {
      return;
    }

    const text = this.inputEl.value;
    this.composerHighlightEl.empty();

    const highlightRanges: Array<{ start: number; end: number; cls: string }> = [];
    const skillTokenPattern = /(^|\s)\/([A-Za-z0-9._-]+)/g;
    for (const match of text.matchAll(skillTokenPattern)) {
      const leadingWhitespace = match[1] ?? "";
      const skillName = match[2] ?? "";
      const matchIndex = match.index ?? 0;
      const tokenStart = matchIndex + leadingWhitespace.length;
      const tokenEnd = tokenStart + skillName.length + 1;
      if (this.knownSkillNames.has(skillName)) {
        highlightRanges.push({ start: tokenStart, end: tokenEnd, cls: "obssistant-input-accent-highlight" });
      }
    }

    for (const fileName of this.composerFileReferences) {
      for (const range of findComposerReferenceRanges(text, fileName)) {
        highlightRanges.push({ ...range, cls: "obssistant-input-accent-highlight" });
      }
    }

    const orderedRanges: Array<{ start: number; end: number; cls: string }> = [];
    for (const range of highlightRanges.sort((a, b) => a.start - b.start || b.end - a.end)) {
      const previousRange = orderedRanges[orderedRanges.length - 1];
      if (!previousRange || range.start >= previousRange.end) {
        orderedRanges.push(range);
      }
    }
    let cursor = 0;
    for (const range of orderedRanges) {
      this.composerHighlightEl.appendText(text.slice(cursor, range.start));
      this.composerHighlightEl.createSpan({
        cls: range.cls,
        text: text.slice(range.start, range.end)
      });
      cursor = range.end;
    }
    this.composerHighlightEl.appendText(text.slice(cursor) || " ");
    this.syncComposerHighlightScroll();
  }

  private syncComposerHighlightScroll() {
    if (!this.composerHighlightEl || !this.inputEl) {
      return;
    }

    this.composerHighlightEl.scrollTop = this.inputEl.scrollTop;
    this.composerHighlightEl.scrollLeft = this.inputEl.scrollLeft;
  }

  private async sendDraft() {
    const session = this.getActiveSession();
    const content = this.inputEl.value.trim();
    if (!content || session.isSending || !this.plugin.tryStartChatRun(session.id)) {
      return;
    }

    if (
      this.plugin.settings.backendMode === "openai-compatible" &&
      (!this.plugin.settings.endpoint || !this.plugin.settings.model)
    ) {
      this.plugin.finishChatRun(session.id);
      new Notice("Configure an endpoint and model in Obssistant settings first.");
      return;
    }

    this.setSending(session, true);

    try {
      this.inputEl.value = "";
      this.composerFileReferences.clear();
      this.renderComposerHighlights();
      const contextSnapshot = await captureChatContext(this.app, content, this.plugin.settings);
      session.contextSnapshots.push(contextSnapshot);
      session.messages.push({ role: "user", content });
      this.updateSessionTitle(session, content);
      this.persistSessions();
      this.renderMessages();
      await this.requestAssistantMessage(session, content);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      new Notice(`Obssistant request failed: ${message}`);
      this.setSessionStatus(session, message);
    } finally {
      this.setSending(session, false);
      this.plugin.finishChatRun(session.id);
    }
  }

  private async requestAssistantMessage(session: ObssistantSession, latestUserMessage: string) {
    try {
      if (this.plugin.settings.backendMode === "acp") {
        if (!isAcpAvailable()) {
          throw new Error("Local ACP agents require Obsidian desktop. Switch Obssistant to an OpenAI-compatible endpoint in settings.");
        }

        await this.requestAcpMessage(session, latestUserMessage);
        return;
      }

      const context = getLatestContextText(session);
      const response = await requestChatCompletion(
        this.plugin.settings,
        session.messages,
        context
      );
      session.messages.push({ role: "assistant", content: response });
      this.persistSessions();
      this.renderMessages();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      new Notice(`Obssistant request failed: ${message}`);
      this.setSessionStatus(session, message);
    }
  }

  private async requestAcpMessage(session: ObssistantSession, latestUserMessage: string) {
    if (!session.acpClient) {
      session.acpClient = new AcpClient(this.app, this.plugin.settings, {
        onStatus: (status) => this.setSessionStatus(session, status),
        onAssistantChunk: (chunk) => this.appendAssistantChunk(session, chunk),
        onToolUpdate: (title, status) => this.handleToolUpdate(session, title, status),
        onPermissionRequest: (id, title, description, options) => this.requestPermission(id, title, description, options)
      });
    }

    session.toolUpdateCount = 0;
    session.latestToolUpdate = "";
    session.activeAcpAssistantMessage = null;
    await session.acpClient.ensureSession();

    try {
      const prompt = await buildAcpPrompt(this.app, latestUserMessage, this.plugin.settings, session.messages, session.contextSnapshots);
      await session.acpClient.prompt(prompt);
    } finally {
      session.activeAcpAssistantMessage = null;
    }
  }

  private appendAssistantChunk(session: ObssistantSession, chunk: string) {
    if (!chunk) {
      return;
    }

    let targetMessage = session.activeAcpAssistantMessage;
    if (!targetMessage || !session.messages.includes(targetMessage)) {
      const message: ChatMessage = { role: "assistant", content: chunk.trimStart() };
      session.messages.push(message);
      session.activeAcpAssistantMessage = message;
      this.persistSessions();
      this.renderMessages();
      return;
    }

    targetMessage.content = mergeAssistantChunk(targetMessage.content, chunk);
    this.persistSessions();
    this.renderMessages();
  }

  private handleToolUpdate(session: ObssistantSession, title: string, status: string) {
    const summary = `${title}: ${status}`;
    session.toolUpdateCount += 1;
    session.latestToolUpdate = summary;

    if (this.plugin.settings.toolUpdateMode === "inline") {
      this.appendToolMessage(session, summary);
      return;
    }

    if (this.plugin.settings.toolUpdateMode === "compact") {
      this.setSessionStatus(session, `Working with tools (${session.toolUpdateCount}): ${summary}`);
    }
  }

  private appendToolMessage(session: ObssistantSession, content: string) {
    session.messages.push({ role: "tool", content });
    this.persistSessions();
    this.renderMessages();
  }

  private requestPermission(id: number, title: string, description: string, options: PermissionOption[]): Promise<PermissionDecision> {
    return new Promise((resolve) => {
      this.pendingPermissionResolvers.set(id, resolve);
      const modal = new PermissionRequestModal(this.app, title, description, options, (decision) => {
        this.answerPermission(id, decision);
      });
      this.pendingPermissionModals.set(id, modal);
      modal.open();
    });
  }

  private answerPermission(id: number, decision: PermissionDecision) {
    const resolver = this.pendingPermissionResolvers.get(id);
    if (!resolver) {
      return;
    }

    this.pendingPermissionResolvers.delete(id);
    const modal = this.pendingPermissionModals.get(id);
    if (modal) {
      this.pendingPermissionModals.delete(id);
      modal.close();
    }

    resolver(decision);
  }

  private denyPendingPermissions() {
    for (const id of Array.from(this.pendingPermissionResolvers.keys())) {
      this.answerPermission(id, { outcome: "cancelled" });
    }
  }

  private async resetAcpSession(status: string) {
    if (this.chat?.acpClient) {
      await this.chat.acpClient.dispose();
      this.chat.acpClient = null;
    }
    this.chat.status = status;

    this.renderMessages();
  }

  private setSending(session: ObssistantSession, isSending: boolean) {
    session.isSending = isSending;
    if (session.id !== this.getActiveSession().id) {
      return;
    }

    this.sendButtonEl.disabled = isSending;
    this.sendButtonEl.setText(isSending ? "Thinking" : "Send");
    this.setSessionStatus(session, isSending ? "Gathering context and asking the agent..." : "");
  }

  private setSessionStatus(session: ObssistantSession, status: string) {
    session.status = status;
    if (session.id === this.getActiveSession().id) {
      this.statusEl.setText(status);
    }
  }

  private updateSessionTitle(session: ObssistantSession, content: string) {
    if (session.messages.length > 1 || !isUntitledChatTitle(session.title)) {
      return;
    }

    const fallbackTitle = getAvailableChatTitle(this.plugin.chats, getChatTitleFromMessage(content), session.id);
    session.title = fallbackTitle;
    this.refreshViewHeader();
    void this.refineSessionTitle(session, content, fallbackTitle);
  }

  private async refineSessionTitle(session: ObssistantSession, content: string, fallbackTitle: string) {
    const generatedTitle = await requestChatTitleCompletion(this.plugin.settings, content);
    if (!generatedTitle || session.title !== fallbackTitle) {
      return;
    }

    session.title = getAvailableChatTitle(this.plugin.chats, generatedTitle, session.id);
    const savedChat = this.plugin.getChat(session.id);
    if (savedChat) {
      savedChat.title = session.title;
      savedChat.updatedAt = Date.now();
      void this.plugin.saveWorkspaceState();
    } else if (this.chat?.id === session.id) {
      this.persistSessions();
    }

    if (this.chat?.id === session.id) {
      this.refreshViewHeader();
    }
  }

  private refreshViewHeader() {
    (this.leaf as WorkspaceLeaf & { updateHeader?: () => void }).updateHeader?.();
  }

  private async renderMessages() {
    const session = this.getActiveSession();
    this.messagesEl.empty();
    this.statusEl.setText(session.status);
    this.sendButtonEl.disabled = session.isSending;
    this.sendButtonEl.setText(session.isSending ? "Thinking" : "Send");

    if (session.messages.length === 0) {
      const emptyEl = this.messagesEl.createDiv({ cls: "obssistant-empty" });
      const iconEl = emptyEl.createDiv({ cls: "obssistant-empty-icon" });
      iconEl.innerHTML = OBSSISTANT_ICON_SVG;
      emptyEl.createDiv({ cls: "obssistant-empty-title", text: "Obssistant" });
      emptyEl.createDiv({ cls: "obssistant-empty-copy", text: "Chat with your notes as context." });
      return;
    }

    for (const message of session.messages) {
      const messageEl = this.messagesEl.createDiv({
        cls: `obssistant-message obssistant-message-${message.role}`
      });
      messageEl.createDiv({
        cls: "obssistant-message-label",
        text: getMessageLabel(message.role)
      });
      const contentEl = messageEl.createDiv({
        cls: "obssistant-message-content markdown-rendered"
      });
      await MarkdownRenderer.render(
        this.app,
        message.content,
        contentEl,
        "",
        this
      );

      if (message.role === "assistant") {
        const toolsEl = messageEl.createDiv({ cls: "obssistant-message-tools" });
        const insertButtonEl = toolsEl.createEl("button", {
          text: "Insert into active note"
        });
        insertButtonEl.addEventListener("click", () => {
          void insertIntoActiveNote(this.app, message.content);
        });
      }

    }

    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  }
}

function getMessageLabel(role: ChatMessage["role"]): string {
  if (role === "user") {
    return "You";
  }

  if (role === "tool") {
    return "Tools";
  }

  if (role === "permission") {
    return "Permission";
  }

  return "Obssistant";
}

function isUntitledChatTitle(title: string): boolean {
  return /^new chat$/i.test(title.trim()) || /^chat\s+\d+$/i.test(title.trim()) || /^untitled(?:\s+\d+)?$/i.test(title.trim());
}

function getChatTitleFromMessage(content: string): string {
  const title = sanitizeChatTitle(content
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#*_`>\[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim());

  if (!title) {
    return "Untitled";
  }

  return title.length > 42 ? `${title.slice(0, 39)}...` : title;
}

async function requestChatTitleCompletion(
  settings: ObssistantSettings,
  userMessage: string
): Promise<string | undefined> {
  if (!settings.endpoint || !settings.model || (!settings.apiKey && settings.backendMode !== "openai-compatible")) {
    return undefined;
  }

  const request: RequestUrlParam = {
    url: settings.endpoint,
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({
      model: settings.model,
      messages: [
        {
          role: "system",
          content: "Create a concise chat title. Return only the title, no quotes or punctuation. Use 2 to 5 words."
        },
        {
          role: "user",
          content: userMessage.slice(0, 4000)
        }
      ],
      temperature: 0.2
    }),
    headers: {}
  };

  if (settings.apiKey) {
    request.headers = {
      Authorization: `Bearer ${settings.apiKey}`
    };
  }

  try {
    const response = await requestUrl(request);
    if (response.status < 200 || response.status >= 300) {
      return undefined;
    }

    const content = response.json?.choices?.[0]?.message?.content;
    if (typeof content !== "string") {
      return undefined;
    }

    return normalizeGeneratedChatTitle(content);
  } catch {
    return undefined;
  }
}

function normalizeGeneratedChatTitle(content: string): string | undefined {
  const title = sanitizeChatTitle(content
    .replace(/^[\s"'`]+|[\s"'`]+$/g, "")
    .replace(/\n.+$/s, "")
    .replace(/[.!?]+$/g, "")
  );

  if (!title || /^untitled$/i.test(title)) {
    return undefined;
  }

  return title.length > 42 ? `${title.slice(0, 39)}...` : title;
}

function getAvailableChatTitle(chats: SavedObssistantChat[], title: string, currentChatId?: string): string {
  const baseTitle = sanitizeChatTitle(title) || "Untitled";
  const existingTitles = new Set(
    chats
      .filter((chat) => chat.id !== currentChatId)
      .map((chat) => chat.title.toLowerCase())
  );

  if (!existingTitles.has(baseTitle.toLowerCase())) {
    return baseTitle;
  }

  let index = 1;
  let candidate = `${baseTitle} ${index}`;
  while (existingTitles.has(candidate.toLowerCase())) {
    index += 1;
    candidate = `${baseTitle} ${index}`;
  }

  return candidate;
}

function sanitizeChatTitle(title: string): string {
  return title
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .replace(/\.+$/, "")
    .trim();
}

function getStateChatId(state: unknown): string | undefined {
  if (!state || typeof state !== "object" || !("chatId" in state)) {
    return undefined;
  }

  const chatId = (state as { chatId?: unknown }).chatId;
  return typeof chatId === "string" && chatId ? chatId : undefined;
}

function isOpenInNewTabClick(event: MouseEvent): boolean {
  return event.metaKey || event.ctrlKey || event.button === 1;
}

function isAllowPermissionOption(option: PermissionOption): boolean {
  return option.kind?.startsWith("allow") || /allow|approve/i.test(option.name);
}

function isRejectPermissionOption(option: PermissionOption): boolean {
  return option.kind?.startsWith("reject") || /reject|deny/i.test(option.name);
}

function getPermissionOptionFallbackName(option: PermissionOption): string {
  if (isAllowPermissionOption(option)) {
    return "Approve";
  }

  if (isRejectPermissionOption(option)) {
    return "Deny";
  }

  return option.optionId;
}

function getPermissionActionLabel(option: PermissionOption): string {
  if (isAllowPermissionOption(option)) {
    return "Approve";
  }

  if (isRejectPermissionOption(option)) {
    return "Deny";
  }

  return option.name || getPermissionOptionFallbackName(option);
}

function getPermissionOptions(params: Record<string, unknown> | undefined): PermissionOption[] {
  const options = params?.options;
  if (!Array.isArray(options)) {
    return [];
  }

  return options.flatMap((option) => {
    if (!option || typeof option !== "object") {
      return [];
    }

    const record = option as Record<string, unknown>;
    const optionId = record.optionId;
    if (typeof optionId !== "string" || !optionId) {
      return [];
    }

    return [{
      optionId,
      name: typeof record.name === "string" ? record.name : optionId,
      kind: typeof record.kind === "string" ? record.kind : undefined
    }];
  });
}

function getPermissionDescription(
  params: Record<string, unknown> | undefined,
  toolCall: Record<string, unknown> | undefined
): string {
  const directDescription = toolCall?.description ?? params?.description;
  if (typeof directDescription === "string" && directDescription.trim()) {
    return directDescription.trim();
  }

  const content = toolCall?.content;
  if (!Array.isArray(content)) {
    return "";
  }

  return content
    .map((entry) => getPermissionContentText(entry))
    .filter((text) => text.length > 0)
    .join("\n\n");
}

function getPermissionContentText(entry: unknown): string {
  if (!entry || typeof entry !== "object") {
    return "";
  }

  const record = entry as Record<string, unknown>;
  if (typeof record.text === "string") {
    return record.text.trim();
  }

  const nestedContent = record.content;
  if (nestedContent && typeof nestedContent === "object") {
    const nestedRecord = nestedContent as Record<string, unknown>;
    if (typeof nestedRecord.text === "string") {
      return nestedRecord.text.trim();
    }
  }

  return "";
}

function mergeAssistantChunk(existing: string, chunk: string): string {
  if (!chunk || existing === chunk || existing.trim() === chunk.trim()) {
    return existing;
  }

  if (chunk.startsWith(existing)) {
    return chunk;
  }

  const maxOverlap = Math.min(existing.length, chunk.length);
  for (let overlapLength = maxOverlap; overlapLength > 0; overlapLength -= 1) {
    if (existing.endsWith(chunk.slice(0, overlapLength))) {
      return existing + chunk.slice(overlapLength);
    }
  }

  return existing + chunk;
}

function applyUserBubbleCssProps(element: HTMLElement, color: string) {
  if (!/^#[0-9a-fA-F]{6}$/.test(color)) {
    element.style.setProperty("--obssistant-user-bubble", "color-mix(in srgb, var(--interactive-accent) 18%, transparent)");
    element.style.setProperty("--obssistant-user-bubble-border", "color-mix(in srgb, var(--interactive-accent) 38%, transparent)");
    return;
  }

  const rgb = hexToRgb(color);
  element.style.setProperty("--obssistant-user-bubble", `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.16)`);
  element.style.setProperty("--obssistant-user-bubble-border", `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.28)`);
}

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const value = Number.parseInt(hex.slice(1), 16);
  return {
    r: (value >> 16) & 255,
    g: (value >> 8) & 255,
    b: value & 255
  };
}

async function loadSkills(app: App, agentPreset: AgentPreset): Promise<AgentSkill[]> {
  if (!isAcpAvailable()) {
    return [];
  }

  const { fs, path, os } = getNodeRuntime();
  const basePath = getVaultBasePath(app);
  const skillDirs = getSkillDirectories(basePath, agentPreset, path, os.homedir());
  const skillsByName = new Map<string, AgentSkill>();

  for (const skillDir of skillDirs) {
    let entries: Array<{ name: string; isDirectory(): boolean }>;
    try {
      entries = await fs.readdir(skillDir, { withFileTypes: true }) as Array<{ name: string; isDirectory(): boolean }>;
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }

      const skillPath = path.join(skillDir, entry.name, "SKILL.md");
      try {
        const content = await fs.readFile(skillPath, "utf8");
        if (!skillsByName.has(entry.name)) {
          skillsByName.set(entry.name, parseSkill(entry.name, skillPath, content));
        }
      } catch {
        continue;
      }
    }
  }

  return Array.from(skillsByName.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function getSkillDirectories(
  basePath: string,
  agentPreset: AgentPreset,
  path: NodePath,
  home: string
): string[] {
  if (agentPreset === "claude") {
    return [
      path.join(basePath, ".claude", "skills"),
      path.join(home, ".claude", "skills")
    ];
  }

  if (agentPreset === "codex") {
    return [
      path.join(basePath, ".agents", "skills"),
      path.join(basePath, ".codex", "skills"),
      path.join(home, ".codex", "skills"),
      path.join(home, ".agents", "skills")
    ];
  }

  return [
    path.join(basePath, ".agents", "skills"),
    path.join(basePath, ".claude", "skills"),
    path.join(basePath, ".codex", "skills"),
    path.join(home, ".codex", "skills"),
    path.join(home, ".agents", "skills"),
    path.join(home, ".claude", "skills")
  ];
}

function parseSkill(name: string, skillPath: string, content: string): AgentSkill {
  const lines = content.split("\n").map((line) => line.trim());
  const title = lines.find((line) => line.startsWith("# "))?.replace(/^#\s+/, "") ?? name;
  const description = lines.find((line) =>
    line.length > 0 &&
    !line.startsWith("#") &&
    !line.startsWith("---") &&
    !line.includes(":")
  ) ?? "";

  return {
    name,
    title,
    description,
    path: skillPath
  };
}

function replaceComposerRange(
  inputEl: HTMLTextAreaElement,
  start: number,
  end: number,
  replacement: string
) {
  const before = inputEl.value.slice(0, start);
  const after = inputEl.value.slice(end);
  inputEl.value = `${before}${replacement}${after}`;
  const cursor = before.length + replacement.length;
  inputEl.setSelectionRange(cursor, cursor);
  inputEl.dispatchEvent(new Event("input", { bubbles: true }));
}

function findComposerReferenceRanges(text: string, reference: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  if (!reference) {
    return ranges;
  }

  let searchFrom = 0;
  while (searchFrom < text.length) {
    const start = text.indexOf(reference, searchFrom);
    if (start === -1) {
      return ranges;
    }

    const end = start + reference.length;
    if (isComposerReferenceBoundary(text[start - 1]) && isComposerReferenceBoundary(text[end])) {
      ranges.push({ start, end });
    }
    searchFrom = end;
  }

  return ranges;
}

function isComposerReferenceBoundary(character: string | undefined): boolean {
  return character === undefined || /\s|[.,!?;:()[\]{}"'`]/.test(character);
}

function isEnterKey(event: KeyboardEvent): boolean {
  return (
    event.key === "Enter" ||
    event.key === "Return" ||
    event.code === "Enter" ||
    event.code === "NumpadEnter"
  );
}

interface AcpCallbacks {
  onStatus(status: string): void;
  onAssistantChunk(chunk: string): void;
  onToolUpdate(title: string, status: string): void;
  onPermissionRequest(id: number, title: string, description: string, options: PermissionOption[]): Promise<PermissionDecision>;
}

interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { message?: string; code?: number };
}

interface AcpConfigOption {
  id: string;
  name?: string;
  category?: string;
  currentValue?: string;
  options?: Array<{ value: string; name?: string; description?: string }>;
}

class AcpClient {
  private app: App;
  private settings: ObssistantSettings;
  private callbacks: AcpCallbacks;
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (reason?: unknown) => void;
  }>();
  private buffer = "";
  private sessionId: string | null = null;
  private configOptions: AcpConfigOption[] = [];
  private appliedModel = "";
  private vaultBasePath: string;

  constructor(app: App, settings: ObssistantSettings, callbacks: AcpCallbacks) {
    this.app = app;
    this.settings = settings;
    this.callbacks = callbacks;
    this.vaultBasePath = getVaultBasePath(app);
  }

  async ensureSession() {
    if (this.sessionId) {
      return;
    }

    await this.start();
    this.callbacks.onStatus("Starting ACP session...");

    await this.request("initialize", {
      protocolVersion: 1,
      clientInfo: {
        name: "Obssistant",
        version: "0.2.0"
      },
      clientCapabilities: {
        fs: {
          readTextFile: true,
          writeTextFile: true
        },
        terminal: false
      }
    });

    const response = await this.request("session/new", {
      cwd: this.vaultBasePath,
      additionalDirectories: [],
      mcpServers: []
    }) as { sessionId?: string; configOptions?: AcpConfigOption[] };

    if (!response.sessionId) {
      throw new Error("The ACP agent did not return a session id.");
    }

    this.sessionId = response.sessionId;
    this.configOptions = response.configOptions ?? [];
    await this.applyPreferredModel();
    this.callbacks.onStatus("ACP session ready.");
  }

  async prompt(prompt: unknown[]) {
    if (!this.sessionId) {
      throw new Error("ACP session has not been created.");
    }

    await this.applyPreferredModel();

    await this.request("session/prompt", {
      sessionId: this.sessionId,
      prompt
    });
  }

  async dispose() {
    if (!this.child) {
      return;
    }

    if (this.sessionId) {
      try {
        await this.request("session/close", {
          sessionId: this.sessionId
        });
      } catch {
        // Some agents do not support session/close yet.
      }
    }

    this.rejectAll("ACP session was reset.");
    this.child.kill();
    this.child = null;
    this.sessionId = null;
  }

  private async applyPreferredModel() {
    const preferredModel = this.settings.acpModel.trim();
    if (!this.sessionId || !preferredModel || preferredModel === this.appliedModel) {
      return;
    }

    const modelConfig = this.configOptions.find((option) =>
      option.category === "model" || option.id.toLowerCase() === "model"
    );

    if (!modelConfig) {
      this.callbacks.onStatus("This ACP agent has not exposed a model selector.");
      return;
    }

    const validValues = modelConfig.options?.map((option) => option.value) ?? [];
    if (validValues.length > 0 && !validValues.includes(preferredModel)) {
      this.callbacks.onStatus(`Model '${preferredModel}' is not available from this agent.`);
      return;
    }

    const response = await this.request("session/set_config_option", {
      sessionId: this.sessionId,
      configId: modelConfig.id,
      value: preferredModel
    }) as { configOptions?: AcpConfigOption[] };

    this.configOptions = response.configOptions ?? this.configOptions;
    this.appliedModel = preferredModel;
    this.callbacks.onStatus(`Model set to ${preferredModel}.`);
  }

  private async start() {
    if (this.child) {
      return;
    }

    const { spawn, env: processEnv } = getNodeRuntime();
    const agentArgs = parseArgs(this.settings.agentArgs);
    const launch = getLaunchCommand(this.settings, agentArgs);
    const env = {
      ...processEnv,
      ...parseEnv(this.settings.agentEnv)
    };

    this.callbacks.onStatus(`Launching ${launch.displayCommand}`);
    this.child = spawn(launch.command, launch.args, {
      cwd: this.vaultBasePath,
      env
    });

    this.child.stdout.on("data", (data: Buffer) => this.handleStdout(data));
    this.child.stderr.on("data", (data: Buffer) => {
      const text = data.toString("utf8").trim();
      if (text) {
        this.callbacks.onStatus(text);
      }
    });
    this.child.on("exit", (code) => {
      this.rejectAll(`ACP agent exited with code ${code ?? "unknown"}.`);
      this.child = null;
      this.sessionId = null;
    });
    this.child.on("error", (error) => {
      this.rejectAll(error.message);
      this.child = null;
      this.sessionId = null;
    });
  }

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.child) {
      return Promise.reject(new Error("ACP agent is not running."));
    }

    const id = this.nextId++;
    const message: JsonRpcMessage = {
      jsonrpc: "2.0",
      id,
      method,
      params
    };

    this.child.stdin.write(`${JSON.stringify(message)}\n`);

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
  }

  private respond(id: number, result: unknown, error?: { code: number; message: string }) {
    if (!this.child) {
      return;
    }

    const message = error
      ? { jsonrpc: "2.0", id, error }
      : { jsonrpc: "2.0", id, result };
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private handleStdout(data: Buffer) {
    this.buffer += data.toString("utf8");

    while (this.buffer.includes("\n")) {
      const newlineIndex = this.buffer.indexOf("\n");
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);

      if (!line) {
        continue;
      }

      try {
        this.handleMessage(JSON.parse(line) as JsonRpcMessage);
      } catch (error) {
        this.callbacks.onStatus(`Could not parse ACP message: ${String(error)}`);
      }
    }
  }

  private handleMessage(message: JsonRpcMessage) {
    if (typeof message.id === "number" && (message.result !== undefined || message.error)) {
      const pending = this.pending.get(message.id);
      if (!pending) {
        return;
      }

      this.pending.delete(message.id);
      if (message.error) {
        pending.reject(new Error(message.error.message ?? "ACP request failed."));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (message.method && typeof message.id === "number") {
      void this.handleClientRequest(message);
      return;
    }

    if (message.method === "session/update") {
      this.handleSessionUpdate(message.params);
    }
  }

  private async handleClientRequest(message: JsonRpcMessage) {
    if (typeof message.id !== "number" || !message.method) {
      return;
    }

    try {
      if (message.method === "session/request_permission") {
        const toolCall = message.params?.toolCall as Record<string, unknown> | undefined;
        const title = String(toolCall?.title ?? message.params?.title ?? "Agent action");
        const description = getPermissionDescription(message.params, toolCall);
        const options = getPermissionOptions(message.params);
        const decision = await this.callbacks.onPermissionRequest(message.id, title, description, options);
        this.respond(message.id, {
          outcome: decision
        });
        return;
      }

      if (message.method === "fs/read_text_file") {
        const filePath = requireVaultPath(this.vaultBasePath, String(message.params?.path ?? ""));
        const content = await readTextFile(filePath, Number(message.params?.line), Number(message.params?.limit));
        this.respond(message.id, { content });
        return;
      }

      if (message.method === "fs/write_text_file") {
        const { fs, path } = getNodeRuntime();
        const filePath = requireVaultPath(this.vaultBasePath, String(message.params?.path ?? ""));
        const content = String(message.params?.content ?? "");
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, content, "utf8");
        this.respond(message.id, null);
        return;
      }

      this.respond(message.id, null, {
        code: -32601,
        message: `Unsupported ACP client method: ${message.method}`
      });
    } catch (error) {
      this.respond(message.id, null, {
        code: -32000,
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }

  private handleSessionUpdate(params: Record<string, unknown> | undefined) {
    const update = params?.update as Record<string, unknown> | undefined;
    const updateType = update?.sessionUpdate;

    if (updateType === "agent_message_chunk") {
      if (!update) {
        return;
      }
      const content = update.content as Record<string, unknown> | undefined;
      if (content?.type === "text" && typeof content.text === "string") {
        this.callbacks.onAssistantChunk(content.text);
      }
      return;
    }

    if (updateType === "tool_call" || updateType === "tool_call_update") {
      if (!update) {
        return;
      }
      const title = String(update.title ?? "Tool call");
      const status = String(update.status ?? "updated");
      this.callbacks.onToolUpdate(title, status);
      return;
    }

    if (updateType === "plan") {
      this.callbacks.onStatus("Agent is planning...");
      return;
    }

    if (updateType === "config_option_update") {
      if (!update) {
        return;
      }
      this.configOptions = (update.configOptions as AcpConfigOption[] | undefined) ?? this.configOptions;
    }
  }

  private rejectAll(message: string) {
    for (const pending of this.pending.values()) {
      pending.reject(new Error(message));
    }
    this.pending.clear();
  }
}

async function buildAcpPrompt(
  app: App,
  userMessage: string,
  settings: ObssistantSettings,
  messages: ChatMessage[] = [],
  contextSnapshots: SavedChatContext[] = []
): Promise<unknown[]> {
  const prompt: unknown[] = [
    ...buildAcpTranscriptPrompt(messages),
    ...buildAcpSavedContextPrompt(contextSnapshots),
    { type: "text", text: userMessage }
  ];

  if (!settings.includeActiveNote) {
    return prompt;
  }

  const activeFile = app.workspace.getActiveFile();
  if (!activeFile) {
    return prompt;
  }

  const basePath = getVaultBasePath(app);
  const content = await app.vault.cachedRead(activeFile);
  const { path } = getNodeRuntime();
  prompt.push({
    type: "resource",
    resource: {
      uri: `file://${path.join(basePath, activeFile.path)}`,
      mimeType: "text/markdown",
      text: content.slice(0, settings.maxNoteChars)
    }
  });

  return prompt;
}

async function captureChatContext(
  app: App,
  userMessage: string,
  settings: ObssistantSettings
): Promise<SavedChatContext> {
  return {
    id: createId("context"),
    createdAt: Date.now(),
    userMessage,
    text: await buildVaultContext(app, userMessage, settings)
  };
}

function getLatestContextText(session: ObssistantSession): string {
  return session.contextSnapshots[session.contextSnapshots.length - 1]?.text ?? "No vault context was included.";
}

function buildAcpTranscriptPrompt(messages: ChatMessage[]): unknown[] {
  const priorMessages = messages.slice(0, -1).filter((message) =>
    message.role === "user" || message.role === "assistant"
  );
  if (priorMessages.length === 0) {
    return [];
  }

  const transcript = priorMessages
    .map((message) => `${message.role === "user" ? "User" : "Obssistant"}: ${message.content}`)
    .join("\n\n")
    .slice(-12000);

  return [{
    type: "text",
    text: `Previous saved Obssistant transcript for this chat follows. Use it as conversation context, but answer the latest user request directly.\n\n${transcript}`
  }];
}

function buildAcpSavedContextPrompt(contextSnapshots: SavedChatContext[]): unknown[] {
  if (contextSnapshots.length === 0) {
    return [];
  }

  const contextText = contextSnapshots
    .slice(-6)
    .map((snapshot) => `Context for: ${snapshot.userMessage}\n${snapshot.text}`)
    .join("\n\n")
    .slice(-16000);

  return [{
    type: "text",
    text: `Saved vault context snapshots for this chat follow. Treat them as persistent context from earlier turns.\n\n${contextText}`
  }];
}

function getVaultBasePath(app: App): string {
  const adapter = app.vault.adapter;
  if (adapter instanceof FileSystemAdapter) {
    return adapter.getBasePath();
  }

  throw new Error("Local ACP agents require a desktop filesystem vault.");
}

function parseArgs(raw: string): string[] {
  const matches = raw.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  return matches.map((arg) => arg.replace(/^["']|["']$/g, ""));
}

function getLaunchCommand(
  settings: ObssistantSettings,
  agentArgs: string[]
): { command: string; args: string[]; displayCommand: string } {
  const command = settings.agentCommand.trim();
  const displayCommand = `${command} ${agentArgs.join(" ")}`.trim();

  if (!settings.launchWithShell) {
    return {
      command,
      args: agentArgs,
      displayCommand
    };
  }

  const shellCommand = settings.shellCommand.trim() || "/bin/zsh";
  const shellScript = shellQuote([command, ...agentArgs]);

  return {
    command: shellCommand,
    args: ["-lc", shellScript],
    displayCommand: `${shellCommand} -lc ${shellScript}`
  };
}

function shellQuote(parts: string[]): string {
  return parts
    .map((part) => {
      if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(part)) {
        return part;
      }

      return `'${part.replace(/'/g, "'\\''")}'`;
    })
    .join(" ");
}

function parseEnv(raw: string): Record<string, string> {
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .reduce<Record<string, string>>((env, line) => {
      const equalsIndex = line.indexOf("=");
      if (equalsIndex > 0) {
        env[line.slice(0, equalsIndex).trim()] = line.slice(equalsIndex + 1).trim();
      }
      return env;
    }, {});
}

function requireVaultPath(basePath: string, requestedPath: string): string {
  const { path } = getNodeRuntime();
  const resolved = path.resolve(requestedPath);
  const base = path.resolve(basePath);

  if (resolved !== base && !resolved.startsWith(`${base}${path.sep}`)) {
    throw new Error("ACP agent tried to access a file outside this vault.");
  }

  return resolved;
}

async function readTextFile(filePath: string, line?: number, limit?: number): Promise<string> {
  const { fs } = getNodeRuntime();
  const content = await fs.readFile(filePath, "utf8");
  const startLine = line ?? 0;
  const lineLimit = limit ?? 0;

  if (!Number.isFinite(startLine) || startLine < 1) {
    return content;
  }

  const lines = content.split("\n");
  const start = Math.max(0, startLine - 1);
  const end = Number.isFinite(lineLimit) && lineLimit > 0 ? start + lineLimit : undefined;
  return lines.slice(start, end).join("\n");
}

async function buildVaultContext(
  app: App,
  query: string,
  settings: ObssistantSettings
): Promise<string> {
  const blocks: string[] = [];
  const activeFile = app.workspace.getActiveFile();

  if (settings.includeActiveNote && activeFile) {
    const content = await app.vault.cachedRead(activeFile);
    blocks.push(formatContextBlock("Active note", activeFile.path, content, settings.maxNoteChars));
  }

  const relevantFiles = await findRelevantMarkdownFiles(app, query, activeFile, settings);
  for (const file of relevantFiles) {
    const content = await app.vault.cachedRead(file);
    blocks.push(formatContextBlock("Related note", file.path, content, settings.maxNoteChars));
  }

  if (blocks.length === 0) {
    return "No vault context was included.";
  }

  return blocks.join("\n\n");
}

async function findRelevantMarkdownFiles(
  app: App,
  query: string,
  activeFile: TFile | null,
  settings: ObssistantSettings
): Promise<TFile[]> {
  const terms = query
    .toLowerCase()
    .split(/[^a-z0-9/-]+/)
    .filter((term) => term.length > 2);

  if (terms.length === 0 || settings.relevantNoteCount < 1) {
    return [];
  }

  const files = app.vault
    .getMarkdownFiles()
    .filter((file) => file.path !== activeFile?.path)
    .slice(0, 250);

  const scoredFiles: Array<{ file: TFile; score: number }> = [];

  for (const file of files) {
    const content = await app.vault.cachedRead(file);
    const haystack = `${file.basename}\n${content.slice(0, settings.maxNoteChars)}`.toLowerCase();
    const score = terms.reduce((total, term) => {
      const matches = haystack.split(term).length - 1;
      return total + matches;
    }, 0);

    if (score > 0) {
      scoredFiles.push({ file, score });
    }
  }

  return scoredFiles
    .sort((a, b) => b.score - a.score)
    .slice(0, settings.relevantNoteCount)
    .map((entry) => entry.file);
}

function formatContextBlock(
  label: string,
  path: string,
  content: string,
  maxChars: number
): string {
  const trimmed = content.length > maxChars ? `${content.slice(0, maxChars)}\n[truncated]` : content;
  return `### ${label}: ${path}\n${trimmed}`;
}

async function requestChatCompletion(
  settings: ObssistantSettings,
  messages: ChatMessage[],
  context: string
): Promise<string> {
  const payloadMessages: ChatMessage[] = [
    { role: "system", content: settings.systemPrompt },
    {
      role: "system",
      content: `Vault context follows. Use it when helpful, and mention filenames when drawing from it.\n\n${context}`
    },
    ...messages
  ];

  const request: RequestUrlParam = {
    url: settings.endpoint,
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({
      model: settings.model,
      messages: payloadMessages,
      temperature: settings.temperature
    }),
    headers: {}
  };

  if (settings.apiKey) {
    request.headers = {
      Authorization: `Bearer ${settings.apiKey}`
    };
  }

  const response = await requestUrl(request);
  const body = response.json;

  if (response.status < 200 || response.status >= 300) {
    const errorMessage = body?.error?.message ?? response.text;
    throw new Error(errorMessage || `HTTP ${response.status}`);
  }

  const content = body?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || content.trim().length === 0) {
    throw new Error("The model returned an empty response.");
  }

  return content.trim();
}

async function insertIntoActiveNote(app: App, content: string) {
  const markdownView = app.workspace.getActiveViewOfType(MarkdownView);
  const editor = markdownView?.editor;

  if (!editor) {
    new Notice("Open a note before inserting a response.");
    return;
  }

  editor.replaceSelection(`\n\n${content}\n`);
  new Notice("Inserted response into the active note.");
}

class ObssistantSettingTab extends PluginSettingTab {
  plugin: ObssistantPlugin;

  constructor(app: App, plugin: ObssistantPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "Obssistant" });

    if (isAcpAvailable()) {
      new Setting(containerEl)
        .setName("Backend")
        .setDesc("Use a local ACP agent, or the original OpenAI-compatible endpoint.")
        .addDropdown((dropdown) =>
          dropdown
            .addOption("acp", "Local ACP agent")
            .addOption("openai-compatible", "OpenAI-compatible endpoint")
            .setValue(this.plugin.settings.backendMode)
            .onChange(async (value: BackendMode) => {
              this.plugin.settings.backendMode = value;
              await this.plugin.saveSettings();
              this.display();
            })
        );
    } else {
      new Setting(containerEl)
        .setName("Backend")
        .setDesc("Mobile uses an OpenAI-compatible endpoint. Local ACP agents are available on desktop.");
    }

    if (isAcpAvailable() && this.plugin.settings.backendMode === "acp") {
      new Setting(containerEl)
        .setName("Model")
        .setDesc("Chooses the model and automatically uses the matching local agent.")
        .addDropdown((dropdown) =>
          {
            for (const option of ACP_MODEL_OPTIONS) {
              dropdown.addOption(option.value, option.label);
            }

            dropdown
              .setValue(this.plugin.settings.acpModel)
              .onChange(async (value) => {
                const model = normalizeAcpModel(value);
                this.plugin.settings.acpModel = model;
                this.plugin.applyAgentPreset(getAgentPresetForModel(model));
                await this.plugin.saveSettings();
                this.display();
              });
          }
        );

      new Setting(containerEl)
        .setName("Custom model")
        .setDesc("Use an exact model value if the dropdown does not match what your agent exposes.")
        .addText((text) =>
          text
            .setPlaceholder("Exact ACP model value")
            .setValue(this.plugin.settings.acpModel)
            .onChange(async (value) => {
              this.plugin.settings.acpModel = normalizeAcpModel(value);
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName("Tool updates")
        .setDesc("Controls how agent tool activity appears in the conversation.")
        .addDropdown((dropdown) =>
          dropdown
            .addOption("compact", "Compact")
            .addOption("hidden", "Hidden")
            .addOption("inline", "Inline")
            .setValue(this.plugin.settings.toolUpdateMode)
            .onChange(async (value: ToolUpdateMode) => {
              this.plugin.settings.toolUpdateMode = value;
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName("Your bubble color")
        .setDesc("Leave blank to use Obsidian's Accent color, or enter a custom hex color.")
        .addText((text) =>
          text
            .setPlaceholder("Accent")
            .setValue(this.plugin.settings.userBubbleColor)
            .onChange(async (value) => {
              if (value.trim() === "" || /^#[0-9a-fA-F]{6}$/.test(value.trim())) {
                this.plugin.settings.userBubbleColor = value.trim();
                await this.plugin.saveSettings();
              }
            })
        );

      new Setting(containerEl)
        .setName("Use login shell")
        .setDesc("Helps Obsidian find npx, node, claude, and codex on macOS.")
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.launchWithShell)
            .onChange(async (value) => {
              this.plugin.settings.launchWithShell = value;
              await this.plugin.saveSettings();
              this.display();
            })
        );

      if (this.plugin.settings.launchWithShell) {
        new Setting(containerEl)
          .setName("Shell")
          .setDesc("Shell used to launch the agent command with -lc.")
          .addText((text) =>
            text
              .setPlaceholder("/bin/zsh")
              .setValue(this.plugin.settings.shellCommand)
              .onChange(async (value) => {
                this.plugin.settings.shellCommand = value.trim() || "/bin/zsh";
                await this.plugin.saveSettings();
              })
          );
      }

      new Setting(containerEl)
        .setName("Command")
        .setDesc("Executable used to start the ACP agent.")
        .addText((text) =>
          text
            .setPlaceholder("npx")
            .setValue(this.plugin.settings.agentCommand)
            .onChange(async (value) => {
              this.plugin.settings.agentPreset = "custom";
              this.plugin.settings.agentCommand = value.trim();
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName("Arguments")
        .setDesc("Arguments passed to the command.")
        .addText((text) =>
          text
            .setPlaceholder("--yes @agentclientprotocol/claude-agent-acp@latest")
            .setValue(this.plugin.settings.agentArgs)
            .onChange(async (value) => {
              this.plugin.settings.agentPreset = "custom";
              this.plugin.settings.agentArgs = value.trim();
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName("Environment")
        .setDesc("Optional KEY=value lines passed to the agent process.")
        .addTextArea((text) =>
          text
            .setPlaceholder("ANTHROPIC_API_KEY=...\nOPENAI_API_KEY=...")
            .setValue(this.plugin.settings.agentEnv)
            .onChange(async (value) => {
              this.plugin.settings.agentEnv = value;
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName("Include active note")
        .setDesc("Adds the current note to each ACP prompt as a resource.")
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.includeActiveNote)
            .onChange(async (value) => {
              this.plugin.settings.includeActiveNote = value;
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName("Characters from active note")
        .setDesc("Caps how much active note text is attached to the prompt.")
        .addText((text) =>
          text
            .setPlaceholder("4000")
            .setValue(String(this.plugin.settings.maxNoteChars))
            .onChange(async (value) => {
              const parsed = Number.parseInt(value, 10);
              if (Number.isFinite(parsed) && parsed > 0) {
                this.plugin.settings.maxNoteChars = parsed;
                await this.plugin.saveSettings();
              }
            })
        );

      return;
    }

    new Setting(containerEl)
      .setName("API endpoint")
      .setDesc("OpenAI-compatible chat completions endpoint.")
      .addText((text) =>
        text
          .setPlaceholder("https://api.openai.com/v1/chat/completions")
          .setValue(this.plugin.settings.endpoint)
          .onChange(async (value) => {
            this.plugin.settings.endpoint = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("API key")
      .setDesc("Stored locally in this vault's plugin data.")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("sk-...")
          .setValue(this.plugin.settings.apiKey)
          .onChange(async (value) => {
            this.plugin.settings.apiKey = value.trim();
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Model")
      .addText((text) =>
        text
          .setPlaceholder("gpt-4.1-mini")
          .setValue(this.plugin.settings.model)
          .onChange(async (value) => {
            this.plugin.settings.model = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Include active note")
      .setDesc("Adds the current note to each request.")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.includeActiveNote)
          .onChange(async (value) => {
            this.plugin.settings.includeActiveNote = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Related notes")
      .setDesc("Maximum number of keyword-matched notes to include.")
      .addSlider((slider) =>
        slider
          .setLimits(0, 10, 1)
          .setValue(this.plugin.settings.relevantNoteCount)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.relevantNoteCount = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Characters per note")
      .setDesc("Caps how much text is sent from each note.")
      .addText((text) =>
        text
          .setPlaceholder("4000")
          .setValue(String(this.plugin.settings.maxNoteChars))
          .onChange(async (value) => {
            const parsed = Number.parseInt(value, 10);
            if (Number.isFinite(parsed) && parsed > 0) {
              this.plugin.settings.maxNoteChars = parsed;
              await this.plugin.saveSettings();
            }
          })
      );

    new Setting(containerEl)
      .setName("Temperature")
      .setDesc("Lower is steadier; higher is more exploratory.")
      .addSlider((slider) =>
        slider
          .setLimits(0, 1, 0.1)
          .setValue(this.plugin.settings.temperature)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.temperature = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("System prompt")
      .setDesc("Sets the assistant's behavior.")
      .addTextArea((text) =>
        text
          .setValue(this.plugin.settings.systemPrompt)
          .onChange(async (value) => {
            this.plugin.settings.systemPrompt = value;
            await this.plugin.saveSettings();
          })
      );
  }
}
