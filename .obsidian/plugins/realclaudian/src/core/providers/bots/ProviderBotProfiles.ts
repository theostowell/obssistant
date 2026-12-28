/** What every provider with Bots offers: its bots, and each one's permanent chat. */
export interface ProviderBotChats {
  /**
   * Every profile the provider can reach, here and on the user's other machines, so each gets a Bot unless the
   * provider itself hides it. Absent: the provider can't list them.
   */
  listProfiles?(): Promise<readonly BotProfileListing[]>;
  /** The profile's picture (PNG, JPEG or WebP bytes); null when it has none. */
  readAvatar?(profile: string): Promise<Uint8Array | null>;
  /**
   * The id of the profile's Bot Chat: its one forever-chat, which the provider owns and finds by name every time.
   * Adopts an existing one (making it the provider's canonical, protected chat) and creates it, rooted at
   * `workingDirectory`, only when the profile has none. Never forks a second one.
   */
  ensureBotChat(profile: string, workingDirectory: string): Promise<string>;
  /**
   * The profile's sessions other than its Bot Chat, as the provider's own apps show them under the bot: its recent
   * ones, and the current state of each `known` session (the ones this vault already shows).
   */
  readSessions(profile: string, known: readonly string[]): Promise<BotProfileSessions>;
  /**
   * Calls `onChange` (coalesced) whenever the profile's stored sessions may have changed, from any app. Returns the
   * unsubscribe.
   */
  watchSessions(profile: string, onChange: () => void): () => void;
  /** Whether the profile can chat right now: the CLI is installed, the profile exists, and it has a usable model. */
  readStatus(profile: string): Promise<BotProfileStatus>;
}

/**
 * A provider whose bots are made and set up in its own app (Grok Bot). Obssistant only chats with them, once the user
 * signs in.
 */
export interface ProviderChatOnlyBots extends ProviderBotChats {
  /** The sign-in in use: Obssistant's own, or the one of the provider's app. Null while signed out. */
  signedInWith(): 'browser' | 'app' | null;
  /** Whether the provider's app can lend its sign-in on this device. */
  readonly canUseAppSignIn: boolean;
  /** Settles once the user has signed in on the page `openPage` is given, or rejects with the reason they didn't. */
  signInWithBrowser(openPage: (url: string) => void, signal: AbortSignal): Promise<void>;
  signInWithApp(): Promise<void>;
  /** Tries the sign-in; how many bots it reaches, or the reason it fails. */
  check(): Promise<number>;
  /** Forgets the sign-in. While signed out, the provider contacts nothing and lists no bots. */
  signOut(): Promise<void>;
}

/**
 * A provider whose agents are named profiles (Hermes): each profile has its own soul, memory, skills and sessions.
 * Obssistant's Bot is one such profile, rooted at the vault. The provider owns the profile's files; the plugin keeps
 * only which profile its Bot is (`BotPersona.profile`).
 */
export interface ProviderBotProfiles extends ProviderBotChats {
  /** The command that installs the provider, shown to the user before anything runs. */
  readonly installCommand: string;
  /** Whether the CLI is installed and can serve the chat protocol. */
  checkInstallation(): Promise<BotProfileInstallation>;
  /** Connects the provider to its default profile on this machine when it has no profile yet. */
  connectThisComputer(): Promise<void>;
  /**
   * Stops using a machine (a server's name, or '' for this one). Nothing on it changes. When the provider was
   * connected to a profile there, it is connected to `fallback` instead (none: no profile). Callers take its Bots out
   * of the vault first.
   */
  disconnect(machine: string, fallback: string | null): Promise<void>;
  /** The user's servers a profile can live on instead of this machine: its key is then `<profile>@<name>`. */
  listServers(): readonly BotProfileServer[];
  /**
   * Adds a server the provider already runs on, once it answers and has `folder` (its copy of the vault, which may start with `~/`); connects the
   * provider to it when it has no profile yet. Resolves the server's name; throws with the reason it can't be used.
   */
  connectServer(ssh: string, folder: string): Promise<BotProfileServer & { readonly isFolderEmpty: boolean }>;
  /**
   * The command, for a terminal on this machine, that makes a server ready for `connectServer`: sign-in by key, the
   * provider with a model, and `folder`. Safe to run again. Throws for an address or folder that can't be used.
   */
  serverSetupCommand(ssh: string, folder: string): string;
  /** Opens a terminal running `serverSetupCommand`; the user answers its questions there. */
  runServerSetupInTerminal(ssh: string, folder: string): Promise<void>;
  /** Opens a terminal window that runs `installCommand`; the user watches and answers the installer there. */
  runInstallerInTerminal(): Promise<void>;
  /** Opens a terminal running the provider's own updater, so the user sees its progress and answers its questions. */
  runUpdateInTerminal(): Promise<void>;
  /**
   * Creates the profile, writes its soul, roots it at `workingDirectory` and connects the provider to it. Throws with
   * the provider's own message when a step fails; a profile created before the failure is left for the user to keep or
   * delete.
   */
  createProfile(request: BotProfileCreation): Promise<void>;
  /**
   * Copies the profile as Hermes Desktop's "Duplicate" does: its config, soul and skills, not its sessions or memory
   * of chats. The copy is named `<source>-2`, `-3`, … (the first free name) and that name is returned.
   */
  duplicateProfile(source: string, description: string): Promise<string>;
  /**
   * Permanently deletes the profile with its soul, memory, skills and sessions. When the provider was connected to it,
   * it is connected to `fallback` instead (none: the provider's own active profile). Refuses the provider's default
   * profile. Callers stop the profile's open sessions first.
   */
  deleteProfile(profile: string, fallback: string | null): Promise<void>;
  readFile(profile: string, file: BotProfileFile): Promise<string>;
  writeFile(profile: string, file: BotProfileFile, content: string): Promise<void>;
  /** The profile's model and the ones it can switch to: those of the providers it is signed in to. */
  readModels(profile: string): Promise<BotProfileModels>;
  /** Makes `model` of `provider` the profile's model, as the provider's own model picker does. */
  setModel(profile: string, provider: string, model: string): Promise<void>;
  /** Opens a terminal running the provider's own interactive model and sign-in setup for the profile. */
  runModelSetupInTerminal(profile: string): Promise<void>;
  /** The profile's settings that a Bot's page shows, as the provider resolves them (its own over the defaults). */
  readSettings(profile: string): Promise<BotProfileSettings>;
  /**
   * Changes one of them in the profile's config and returns the settings as they now are. Throws with the provider's
   * own message when it refuses the value.
   */
  writeSetting(profile: string, change: BotProfileSettingChange): Promise<BotProfileSettings>;
}

export interface BotProfileServer {
  readonly name: string;
  readonly folder: string;
}

/** A profile as the provider's own apps show it in their roster. */
export interface BotProfileListing {
  /** The profile key a Bot stores (Hermes: `<profile>` here, `<profile>@<remote>` on another machine). */
  readonly profile: string;
  /** Empty when the provider gave it none. */
  readonly title: string;
  readonly description: string;
  readonly hidden: boolean;
  readonly pinned: boolean;
  /** Changes whenever its picture does; null when it has none. */
  readonly avatarRevision: string | null;
}

/** A profile's behaviour settings, as Hermes Desktop's agent settings show them. */
export interface BotProfileSettings {
  /** Empty: no personality. */
  readonly personality: string;
  readonly personalities: readonly BotPersonality[];
  /** Shows the model's reasoning in replies. */
  readonly showReasoning: boolean;
  /** Keeps memories across sessions. */
  readonly memory: boolean;
  /** Learns about the user from their chats. */
  readonly learnsAboutUser: boolean;
  /** Compresses long chats instead of failing when they outgrow the model's context. */
  readonly autoCompress: boolean;
  /** Most tool-using steps in one turn; null: the provider's own limit. */
  readonly maxSteps: number | null;
  /** The folder its tools run in; empty when the profile sets none. */
  readonly workingDirectory: string;
}

export interface BotPersonality {
  readonly name: string;
  /** The start of its prompt. */
  readonly description: string;
}

export type BotProfileSettingChange =
  | { readonly key: 'personality'; readonly value: string }
  | { readonly key: 'showReasoning' | 'memory' | 'learnsAboutUser' | 'autoCompress'; readonly value: boolean }
  | { readonly key: 'maxSteps'; readonly value: number | null }
  | { readonly key: 'workingDirectory'; readonly value: string };

export type BotProfileStatus =
  | { readonly kind: 'ready'; readonly provider: string; readonly model: string }
  | { readonly kind: 'not-installed' }
  /** The profile no longer exists (deleted in another app). */
  | { readonly kind: 'missing' }
  /** No model or provider is set for the profile. */
  | { readonly kind: 'no-model' }
  /** The profile's provider needs signing in again. */
  | { readonly kind: 'signed-out'; readonly provider: string; readonly model: string }
  /** The status could not be read; `message` is the provider's own reason. */
  | { readonly kind: 'unknown'; readonly message: string };

export interface BotProfileModels {
  /** Empty when the profile has none set. */
  readonly provider: string;
  readonly model: string;
  readonly providers: readonly BotProfileModelProvider[];
}

export interface BotProfileModelProvider {
  readonly id: string;
  readonly name: string;
  readonly signedIn: boolean;
  readonly models: readonly string[];
}

export interface BotProfileSessions {
  /** Newest activity first; archived sessions included. */
  readonly recent: readonly BotProfileSession[];
  /**
   * Each asked-for session's state, or null when the provider no longer has it. A session the provider could not
   * vouch for either way is absent, so it is left as it is.
   */
  readonly known: ReadonlyMap<string, BotProfileSession | null>;
}

/** A stored session of a profile, other than its Bot Chat. */
export interface BotProfileSession {
  readonly sessionId: string;
  /** Empty when the provider has not titled it yet. */
  readonly title: string;
  /** Epoch milliseconds. */
  readonly startedAt: number;
  /** Epoch milliseconds. */
  readonly lastActiveAt: number;
  readonly messageCount: number;
  readonly isArchived: boolean;
  readonly isPinned: boolean;
}

export type BotProfileInstallation =
  | { readonly status: 'ready' }
  | { readonly status: 'not-installed' }
  /** The CLI was found, but its chat server failed its own check (often no model or provider is set up yet). */
  | { readonly status: 'unavailable' };

export interface BotProfileCreation {
  /** Profile id: lowercase letters, digits and dashes; then `@<server>` for one on a server. */
  readonly name: string;
  readonly description: string;
  /** The profile's `SOUL.md`: who the bot is and how it behaves. */
  readonly soul: string;
  /** Absolute folder the profile's sessions and tools run in: the vault root. */
  readonly workingDirectory: string;
}

/** The profile files Obssistant shows and edits: its soul, its own memory, and what it knows about the user. */
export type BotProfileFile = 'soul' | 'memory' | 'user';

/** Profile ids the CLI accepts and Obssistant creates: lowercase, starting with a letter or digit. */
export const BOT_PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;

/** A profile id derived from a display name, such as "Vault Helper" → "vault-helper". */
export function botProfileNameFrom(displayName: string): string {
  return displayName
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
}
