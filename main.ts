import {
  App,
  FileSystemAdapter,
  FuzzyMatch,
  FuzzySuggestModal,
  ItemView,
  MarkdownRenderer,
  MarkdownView,
  Notice,
  Platform,
  Plugin,
  PluginSettingTab,
  RequestUrlParam,
  Setting,
  TFile,
  WorkspaceLeaf,
  requestUrl
} from "obsidian";

const VIEW_TYPE_OBSSISTANT = "obssistant-agent-view";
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

interface ChatMessage {
  role: "user" | "assistant" | "system" | "tool" | "permission";
  content: string;
  permissionId?: number;
  permissionTitle?: string;
  permissionStatus?: "pending" | "approved" | "denied";
}

const DEFAULT_SETTINGS: ObssistantSettings = {
  backendMode: "acp",
  agentPreset: "claude",
  acpModel: "",
  toolUpdateMode: "compact",
  userBubbleColor: "#448aff",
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

  async onload() {
    await this.loadSettings();

    this.registerView(
      VIEW_TYPE_OBSSISTANT,
      (leaf) => new ObssistantView(leaf, this)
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

  onunload() {
    this.app.workspace.detachLeavesOfType(VIEW_TYPE_OBSSISTANT);
  }

  async activateView(seedPrompt?: string) {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_OBSSISTANT);
    let leaf: WorkspaceLeaf | null = leaves[0] ?? null;

    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(true);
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
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());

    if (!isAcpAvailable() && this.settings.backendMode === "acp") {
      this.settings.backendMode = "openai-compatible";
    }
  }

  async saveSettings() {
    await this.saveData(this.settings);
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
  { value: "", label: "Default model" },
  { value: "claude-sonnet-4-5", label: "Claude Sonnet" },
  { value: "claude-opus-4-1", label: "Claude Opus" },
  { value: "claude-haiku-4-5", label: "Claude Haiku" },
  { value: "gpt-5-codex", label: "GPT-5 Codex" },
  { value: "gpt-5", label: "GPT-5" }
];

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

class ObssistantView extends ItemView {
  private plugin: ObssistantPlugin;
  private messages: ChatMessage[] = [];
  private acpClient: AcpClient | null = null;
  private messagesEl: HTMLElement;
  private inputEl: HTMLTextAreaElement;
  private sendButtonEl: HTMLButtonElement;
  private statusEl: HTMLElement;
  private toolUpdateCount = 0;
  private latestToolUpdate = "";
  private pendingPermissionResolvers = new Map<number, (approved: boolean) => void>();
  private sendShortcutHandledAt = 0;
  private isSending = false;

  constructor(leaf: WorkspaceLeaf, plugin: ObssistantPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() {
    return VIEW_TYPE_OBSSISTANT;
  }

  getDisplayText() {
    return "Obssistant";
  }

  getIcon() {
    return "sparkles";
  }

  async onOpen() {
    const container = this.containerEl.children[1];
    container.empty();
    container.addClass("obssistant-view");
    applyUserBubbleCssProps(container as HTMLElement, this.plugin.settings.userBubbleColor);

    const headerEl = container.createDiv({ cls: "obssistant-header" });
    headerEl.createDiv({ cls: "obssistant-title", text: "Obssistant" });

    const controlsEl = headerEl.createDiv({ cls: "obssistant-controls" });
    if (isAcpAvailable()) {
      this.createHeaderSelect(
        controlsEl,
        "Agent",
        this.plugin.settings.agentPreset,
        [
          { value: "claude", label: "Claude" },
          { value: "codex", label: "Codex" },
          { value: "custom", label: "Custom" }
        ],
        async (value) => {
          this.plugin.settings.backendMode = "acp";
          this.plugin.applyAgentPreset(value as AgentPreset);
          await this.plugin.saveSettings();
          await this.resetAcpSession("Agent changed. New session will start on next send.");
        }
      );
      this.createHeaderSelect(
        controlsEl,
        "Model",
        this.plugin.settings.acpModel,
        ACP_MODEL_OPTIONS,
        async (value) => {
          this.plugin.settings.backendMode = "acp";
          this.plugin.settings.acpModel = value;
          await this.plugin.saveSettings();
          await this.resetAcpSession("Model changed. New session will start on next send.");
        }
      );
    }

    const actionsEl = headerEl.createDiv({ cls: "obssistant-actions" });
    const clearButtonEl = actionsEl.createEl("button", {
      cls: "clickable-icon",
      attr: { "aria-label": "Clear conversation" }
    });
    clearButtonEl.createSpan({ cls: "svg-icon lucide-trash-2" });
    clearButtonEl.setText("Clear");
    clearButtonEl.addEventListener("click", () => {
      this.denyPendingPermissions();
      this.messages = [];
      this.renderMessages();
    });

    this.messagesEl = container.createDiv({ cls: "obssistant-messages" });
    this.statusEl = container.createDiv({ cls: "obssistant-status" });

    const composerEl = container.createDiv({ cls: "obssistant-composer" });
    this.inputEl = composerEl.createEl("textarea", {
      cls: "obssistant-input",
      attr: {
        placeholder: "Ask about your vault...",
        rows: "4"
      }
    });

    this.inputEl.addEventListener("keydown", (event) => {
      this.handleComposerKeydown(event);
    }, true);
    this.inputEl.addEventListener("keyup", (event) => {
      this.handleComposerKeyup(event);
    }, true);

    const footerEl = composerEl.createDiv({ cls: "obssistant-composer-footer" });
    this.sendButtonEl = footerEl.createEl("button", {
      cls: "mod-cta obssistant-send",
      text: "Send"
    });
    this.sendButtonEl.addEventListener("click", () => {
      void this.sendDraft();
    });

    this.renderMessages();
  }

  private createHeaderSelect(
    parentEl: HTMLElement,
    label: string,
    value: string,
    options: Array<{ value: string; label: string }>,
    onChange: (value: string) => Promise<void>
  ) {
    const wrapperEl = parentEl.createDiv({ cls: "obssistant-select-wrap" });
    wrapperEl.createSpan({ cls: "obssistant-select-label", text: label });
    const selectEl = wrapperEl.createEl("select", {
      cls: "dropdown obssistant-select",
      attr: { "aria-label": label }
    });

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

  setDraft(text: string) {
    if (this.inputEl) {
      this.inputEl.value = text;
      this.inputEl.focus();
    }
  }

  private handleComposerKeydown(event: KeyboardEvent) {
    if (isSendShortcut(event)) {
      this.consumeSendShortcut(event);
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

  private handleComposerKeyup(event: KeyboardEvent) {
    if (!isSendShortcut(event)) {
      return;
    }

    const now = Date.now();
    if (now - this.sendShortcutHandledAt < 350) {
      return;
    }

    this.consumeSendShortcut(event);
  }

  private consumeSendShortcut(event: KeyboardEvent) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    this.sendShortcutHandledAt = Date.now();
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
    if (skills.length === 0) {
      new Notice("No skills found for the selected agent.");
      return;
    }

    new SkillSuggestModal(this.app, skills, (skill) => {
      replaceComposerRange(this.inputEl, cursor - 1, cursor, `/${skill.name} `);
      this.inputEl.focus();
    }).open();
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
      replaceComposerRange(this.inputEl, cursor - 2, cursor, this.app.fileManager.generateMarkdownLink(file, "", undefined, file.basename));
      this.inputEl.focus();
    }).open();
  }

  private async sendDraft() {
    const content = this.inputEl.value.trim();
    if (!content || this.isSending) {
      return;
    }

    if (
      this.plugin.settings.backendMode === "openai-compatible" &&
      (!this.plugin.settings.endpoint || !this.plugin.settings.model)
    ) {
      new Notice("Configure an endpoint and model in Obssistant settings first.");
      return;
    }

    this.inputEl.value = "";
    this.messages.push({ role: "user", content });
    this.renderMessages();
    await this.requestAssistantMessage(content);
  }

  private async requestAssistantMessage(latestUserMessage: string) {
    this.setSending(true);

    try {
      if (this.plugin.settings.backendMode === "acp") {
        if (!isAcpAvailable()) {
          throw new Error("Local ACP agents require Obsidian desktop. Switch Obssistant to an OpenAI-compatible endpoint in settings.");
        }

        await this.requestAcpMessage(latestUserMessage);
        return;
      }

      const context = await buildVaultContext(
        this.app,
        latestUserMessage,
        this.plugin.settings
      );
      const response = await requestChatCompletion(
        this.plugin.settings,
        this.messages,
        context
      );
      this.messages.push({ role: "assistant", content: response });
      this.renderMessages();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      new Notice(`Obssistant request failed: ${message}`);
      this.statusEl.setText(message);
    } finally {
      this.setSending(false);
    }
  }

  private async requestAcpMessage(latestUserMessage: string) {
    if (!this.acpClient) {
      this.acpClient = new AcpClient(this.app, this.plugin.settings, {
        onStatus: (status) => this.statusEl.setText(status),
        onAssistantChunk: (chunk) => this.appendAssistantChunk(chunk),
        onToolUpdate: (title, status) => this.handleToolUpdate(title, status),
        onPermissionRequest: (id, title, description) => this.requestPermission(id, title, description)
      });
    }

    this.toolUpdateCount = 0;
    this.latestToolUpdate = "";
    await this.acpClient.ensureSession();

    const prompt = await buildAcpPrompt(this.app, latestUserMessage, this.plugin.settings);
    await this.acpClient.prompt(prompt);
  }

  private appendAssistantChunk(chunk: string) {
    const lastMessage = this.messages[this.messages.length - 1];

    if (lastMessage?.role === "assistant") {
      lastMessage.content += chunk;
    } else {
      this.messages.push({ role: "assistant", content: chunk.trimStart() });
    }

    this.renderMessages();
  }

  private handleToolUpdate(title: string, status: string) {
    const summary = `${title}: ${status}`;
    this.toolUpdateCount += 1;
    this.latestToolUpdate = summary;

    if (this.plugin.settings.toolUpdateMode === "inline") {
      this.appendToolMessage(summary);
      return;
    }

    if (this.plugin.settings.toolUpdateMode === "compact") {
      this.statusEl.setText(`Working with tools (${this.toolUpdateCount}): ${summary}`);
    }
  }

  private appendToolMessage(content: string) {
    this.messages.push({ role: "tool", content });
    this.renderMessages();
  }

  private requestPermission(id: number, title: string, description: string): Promise<boolean> {
    const content = description ? `${title}\n\n${description}` : title;
    this.messages.push({
      role: "permission",
      content,
      permissionId: id,
      permissionTitle: title,
      permissionStatus: "pending"
    });
    this.renderMessages();

    return new Promise((resolve) => {
      this.pendingPermissionResolvers.set(id, resolve);
    });
  }

  private answerPermission(id: number, approved: boolean) {
    const resolver = this.pendingPermissionResolvers.get(id);
    if (!resolver) {
      return;
    }

    this.pendingPermissionResolvers.delete(id);
    const message = this.messages.find((entry) => entry.permissionId === id);
    if (message) {
      message.permissionStatus = approved ? "approved" : "denied";
      message.content = `${message.permissionTitle ?? "Agent action"}\n\n${approved ? "Approved" : "Denied"}.`;
    }

    resolver(approved);
    this.renderMessages();
  }

  private denyPendingPermissions() {
    for (const [id, resolver] of this.pendingPermissionResolvers) {
      resolver(false);
      const message = this.messages.find((entry) => entry.permissionId === id);
      if (message) {
        message.permissionStatus = "denied";
      }
    }

    this.pendingPermissionResolvers.clear();
  }

  private async resetAcpSession(status: string) {
    if (this.acpClient) {
      await this.acpClient.dispose();
      this.acpClient = null;
    }

    this.statusEl.setText(status);
  }

  private setSending(isSending: boolean) {
    this.isSending = isSending;
    this.sendButtonEl.disabled = isSending;
    this.sendButtonEl.setText(isSending ? "Thinking" : "Send");
    this.statusEl.setText(isSending ? "Gathering context and asking the agent..." : "");
  }

  private async renderMessages() {
    this.messagesEl.empty();

    if (this.messages.length === 0) {
      const emptyEl = this.messagesEl.createDiv({ cls: "obssistant-empty" });
      const iconEl = emptyEl.createDiv({ cls: "obssistant-empty-icon" });
      iconEl.innerHTML = OBSSISTANT_ICON_SVG;
      emptyEl.createDiv({ cls: "obssistant-empty-title", text: "Obssistant" });
      emptyEl.createDiv({ cls: "obssistant-empty-copy", text: "Chat with your notes as context." });
      return;
    }

    for (const message of this.messages) {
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

      if (message.role === "permission" && message.permissionId !== undefined) {
        const toolsEl = messageEl.createDiv({ cls: "obssistant-message-tools" });
        const approveButtonEl = toolsEl.createEl("button", {
          cls: "mod-cta",
          text: "Approve"
        });
        const denyButtonEl = toolsEl.createEl("button", {
          text: "Deny"
        });
        const isPending = message.permissionStatus === "pending";
        approveButtonEl.disabled = !isPending;
        denyButtonEl.disabled = !isPending;
        approveButtonEl.addEventListener("click", () => {
          this.answerPermission(message.permissionId!, true);
        });
        denyButtonEl.addEventListener("click", () => {
          this.answerPermission(message.permissionId!, false);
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

function applyUserBubbleCssProps(element: HTMLElement, color: string) {
  const sanitizedColor = /^#[0-9a-fA-F]{6}$/.test(color) ? color : "#448aff";
  const rgb = hexToRgb(sanitizedColor);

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

function isSendShortcut(event: KeyboardEvent): boolean {
  if (!event.metaKey && !event.ctrlKey) {
    return false;
  }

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
  onPermissionRequest(id: number, title: string, description: string): Promise<boolean>;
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
        version: "0.1.0"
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
        const description = String(toolCall?.description ?? message.params?.description ?? "");
        const approved = await this.callbacks.onPermissionRequest(message.id, title, description);
        this.respond(message.id, {
          outcome: approved ? "approved" : "denied"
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
  settings: ObssistantSettings
): Promise<unknown[]> {
  const prompt: unknown[] = [
    {
      type: "text",
      text: userMessage
    }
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
        .setName("Agent")
        .setDesc("Preset command for a local ACP-compatible agent.")
        .addDropdown((dropdown) =>
          dropdown
            .addOption("claude", "Claude Agent")
            .addOption("codex", "Codex")
            .addOption("custom", "Custom")
            .setValue(this.plugin.settings.agentPreset)
            .onChange(async (value: AgentPreset) => {
              this.plugin.applyAgentPreset(value);
              await this.plugin.saveSettings();
              this.display();
            })
        );

      new Setting(containerEl)
        .setName("Model")
        .setDesc("Sets ACP's model config option after the session starts, when the agent exposes one.")
        .addDropdown((dropdown) =>
          {
            for (const option of ACP_MODEL_OPTIONS) {
              dropdown.addOption(option.value, option.label);
            }

            dropdown
              .setValue(this.plugin.settings.acpModel)
              .onChange(async (value) => {
                this.plugin.settings.acpModel = value;
                await this.plugin.saveSettings();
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
              this.plugin.settings.acpModel = value.trim();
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
        .setDesc("Hex color for your message bubbles.")
        .addText((text) =>
          text
            .setPlaceholder("#448aff")
            .setValue(this.plugin.settings.userBubbleColor)
            .onChange(async (value) => {
              if (/^#[0-9a-fA-F]{6}$/.test(value.trim())) {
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
