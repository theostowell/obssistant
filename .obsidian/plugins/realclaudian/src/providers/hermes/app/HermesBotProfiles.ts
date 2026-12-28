import { watch as watchPath } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type {
  BotProfileCreation,
  BotProfileFile,
  BotProfileInstallation,
  BotProfileListing,
  BotProfileModels,
  BotProfileServer,
  BotProfileSession,
  BotProfileSessions,
  BotProfileSettingChange,
  BotProfileSettings,
  BotProfileStatus,
  ProviderBotProfiles,
} from '@/core/providers/bots/ProviderBotProfiles';
import { getRuntimeEnvironmentText } from '@/core/providers/providerEnvironment';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';

import { HermesGatewayClient } from '../gateway/HermesGatewayClient';
import { watchHermesGatewaySessions } from '../gateway/watchHermesGatewaySessions';
import { type CommandResult, describeFailure, runHermesCommand } from '../runtime/hermesCommand';
import {
  BRIDGE_REQUEST_ENV,
  type HermesAvatar,
  type HermesBotChatResult,
  hermesBridgeInvocation,
  type HermesBridgeRequest,
  type HermesConfigState,
  type HermesModelState,
  type HermesMutationOutcome,
  type HermesProfileRow,
  type HermesSessionMutation,
  type HermesSessionsSnapshot,
  type HermesSettableConfigKey,
  type HermesStoredSession,
  parseHermesBridgeOutput,
} from '../runtime/hermesGatewayBridge';
import {
  buildSshArgs,
  type HermesProfileTarget,
  parseHermesRemotes,
  remoteProfileKey,
  resolveHermesProfile,
  shellQuote,
  withHermesRemote,
} from '../runtime/HermesRemote';
import { buildHermesRuntimeEnv } from '../runtime/HermesRuntimeEnvironment';
import { buildServerSetupCommand, HERMES_LEAN_INSTALL_COMMAND } from '../runtime/hermesServerSetup';
import { getHermesProviderSettings, HERMES_PROVIDER_ID, updateHermesProviderSettings } from '../settings';

/** `acp --check` and quick reads answer in seconds; creating a profile copies skills and can take longer. */
const QUICK_TIMEOUT_MS = 60_000;
const CREATE_TIMEOUT_MS = 180_000;
/** A bridge call starts the profile's gateway when it is not running. */
const BRIDGE_TIMEOUT_MS = 90_000;
/** Recent sessions read for the list under the bot. */
const SESSION_LIST_LIMIT = 100;
/**
 * Every write to the profile's store (a turn in any app, a rename in Desktop) touches `state.db*`; changes settle
 * this long before listeners hear of them, and listeners hear at most once per interval.
 */
const WATCH_SETTLE_MS = 1_500;
const WATCH_MIN_INTERVAL_MS = 5_000;

/** Prints the folder's full path, then the first thing in it that isn't hidden (a new vault folder has none). */
const READ_FOLDER_SCRIPT = 'dir=$1; case "$dir" in "~/"*) dir=$HOME/${dir#??};; esac; cd "$dir" && pwd && ls | head -n 1';

function requireServerFolder(folder: string): string {
  const typed = folder.trim();
  if (!/^~?\/\S+$/.test(typed)) throw new Error('Enter the vault folder on the server as a path without spaces, such as ~/vault.');
  return typed;
}

const PROFILE_FILES: Record<BotProfileFile, readonly string[]> = {
  soul: ['SOUL.md'],
  memory: ['memories', 'MEMORY.md'],
  user: ['memories', 'USER.md'],
};

/**
 * A Bot is a Hermes profile, managed through the `hermes` CLI: `profile create` makes it (sharing the default
 * profile's keys and model, so it works at once), its `SOUL.md` is written directly, and `terminal.cwd` roots it at
 * the vault. Profile files are read and written in the profile's home, which `hermes -p <name> config path` names.
 * Its Bot Chat and session list come from the profile's gateway, as Hermes Desktop gets them (`hermesGatewayBridge`).
 */
/** Where each Bot page setting lives in the profile's config. */
const SETTING_KEYS: Record<BotProfileSettingChange['key'], HermesSettableConfigKey> = {
  personality: 'display.personality',
  showReasoning: 'display.show_reasoning',
  memory: 'memory.memory_enabled',
  learnsAboutUser: 'memory.user_profile_enabled',
  autoCompress: 'compression.enabled',
  maxSteps: 'agent.max_turns',
  workingDirectory: 'terminal.cwd',
};

export class HermesBotProfiles implements ProviderBotProfiles {
  readonly installCommand = HERMES_LEAN_INSTALL_COMMAND;
  private readonly homes = new Map<string, string>();
  /** One Bot Chat resolution per profile at a time, so a double click never mints two. */
  private readonly botChats = new Map<string, Promise<string>>();

  constructor(
    private readonly host: ProviderHost,
    private readonly onModelChanged?: (profile: string) => void,
  ) {}

  async checkInstallation(): Promise<BotProfileInstallation> {
    const command = await this.host.getResolvedProviderCliPath(HERMES_PROVIDER_ID);
    if (!command) return { status: 'not-installed' };
    const result = await this.#run(command, ['acp', '--check'], QUICK_TIMEOUT_MS);
    return result.ok ? { status: 'ready' } : { status: 'unavailable' };
  }

  listServers(): readonly BotProfileServer[] {
    return parseHermesRemotes(getHermesProviderSettings(this.host.settings).remotes)
      .map(({ cwd, name }) => ({ folder: cwd, name }));
  }

  async connectServer(ssh: string, folder: string): Promise<BotProfileServer & { readonly isFolderEmpty: boolean }> {
    const address = ssh.trim();
    const typedFolder = requireServerFolder(folder);
    const { remotes: known } = getHermesProviderSettings(this.host.settings);
    const { remote: box } = withHermesRemote(known, address, '/');
    // The gateway a chat will use, reached the way a chat reaches it.
    const client = await HermesGatewayClient.open(box);
    client.close();
    const found = await this.#ssh(box, ['sh', '-c', READ_FOLDER_SCRIPT, 'sh', typedFolder], QUICK_TIMEOUT_MS);
    const [cwd, firstEntry] = found.stdout.split('\n');
    if (!found.ok || !cwd) throw new Error(describeFailure(found, `${box.name} has no folder ${typedFolder}.`));
    const { remote } = withHermesRemote(known, address, cwd);
    await this.host.applyProviderRuntimeSettings([HERMES_PROVIDER_ID], (settings) => {
      const { remotes } = getHermesProviderSettings(settings);
      updateHermesProviderSettings(settings, { remotes: withHermesRemote(remotes, remote.ssh, remote.cwd).text });
    });
    await this.#connect(remoteProfileKey('default', remote));
    return { folder: remote.cwd, isFolderEmpty: !firstEntry, name: remote.name };
  }

  async connectThisComputer(): Promise<void> {
    await this.#connect('default');
  }

  async disconnect(machine: string, fallback: string | null): Promise<void> {
    await this.host.applyProviderRuntimeSettings([HERMES_PROVIDER_ID], (settings) => {
      const { profile, remotes } = getHermesProviderSettings(settings);
      const connected = profile.includes('@') ? profile.slice(profile.lastIndexOf('@') + 1) : '';
      updateHermesProviderSettings(settings, {
        remotes: remotes.split('\n').filter(line => !machine || parseHermesRemotes(line)[0]?.name !== machine).join('\n'),
        ...(connected === machine ? { profile: fallback ?? '' } : {}),
      });
    });
    this.host.notifyProviderChatOptionsChanged(HERMES_PROVIDER_ID);
  }

  serverSetupCommand(ssh: string, folder: string): string {
    return buildServerSetupCommand(ssh.trim(), requireServerFolder(folder));
  }

  async runServerSetupInTerminal(ssh: string, folder: string): Promise<void> {
    await this.#runInTerminal(this.serverSetupCommand(ssh, folder));
  }

  /**
   * Every profile on this machine and on each remote in settings, with the look Hermes Desktop gives it. A machine
   * that can't be read (Hermes not installed, box unreachable) adds none, and the rest still come.
   */
  async listProfiles(): Promise<BotProfileListing[]> {
    const machines = ['default', ...parseHermesRemotes(getHermesProviderSettings(this.host.settings).remotes)
      .map(remote => remoteProfileKey('default', remote))];
    const listed = await Promise.all(machines.map(async (defaultKey) => {
      const suffix = defaultKey.slice('default'.length);
      try {
        const rows = await this.#bridge<HermesProfileRow[]>(defaultKey, { op: 'profiles' });
        return rows.map(row => ({
          profile: `${row.name}${suffix}`,
          title: row.title,
          description: row.description,
          hidden: row.hidden,
          pinned: row.pinned,
          avatarRevision: row.avatar_rev,
        }));
      } catch {
        return [];
      }
    }));
    return listed.flat();
  }

  async readAvatar(profile: string): Promise<Uint8Array | null> {
    const { data } = await this.#bridge<HermesAvatar>(profile, { op: 'avatar' });
    return data ? Buffer.from(data, 'base64') : null;
  }

  async runInstallerInTerminal(): Promise<void> {
    await this.#runInTerminal(this.installCommand);
  }

  async runUpdateInTerminal(): Promise<void> {
    const settings = getHermesProviderSettings(this.host.settings);
    const { remote } = resolveHermesProfile(settings.profile, settings.remotes);
    if (remote) {
      await this.#runInTerminal(['ssh', ...buildSshArgs(remote, ['hermes', 'update'], {}, true)].map(shellQuote).join(' '));
      return;
    }
    const command = await this.#requireCommand();
    await this.#runInTerminal(`${shellQuote(command)} update`);
  }

  async runModelSetupInTerminal(profile: string): Promise<void> {
    const { profile: name, remote } = this.#target(profile);
    if (remote) {
      const args = buildSshArgs(remote, ['hermes', '-p', name, 'model'], {}, true);
      await this.#runInTerminal(['ssh', ...args].map(shellQuote).join(' '));
      return;
    }
    const command = await this.#requireCommand();
    await this.#runInTerminal(`${shellQuote(command)} -p ${shellQuote(profile)} model`);
  }

  async readStatus(profile: string): Promise<BotProfileStatus> {
    // A remote Bot's box answers for itself below: an unreachable box reads as unknown, never as missing.
    if (!profile.includes('@')) {
      if (!await this.host.getResolvedProviderCliPath(HERMES_PROVIDER_ID)) return { kind: 'not-installed' };
      try {
        // A profile deleted since its home was looked up (in Hermes Desktop, say) is missing too.
        await fs.access(path.join(await this.#home(profile), 'config.yaml'));
      } catch {
        this.homes.delete(profile);
        return { kind: 'missing' };
      }
    }
    try {
      const state = await this.#bridge<HermesModelState>(profile, { op: 'model-state' });
      if (!state.model || !state.provider) return { kind: 'no-model' };
      const current = state.providers.find(provider => provider.slug === state.provider);
      return current?.authenticated
        ? { kind: 'ready', provider: state.provider, model: state.model }
        : { kind: 'signed-out', provider: current?.name ?? state.provider, model: state.model };
    } catch (error) {
      return { kind: 'unknown', message: error instanceof Error ? error.message : String(error) };
    }
  }

  async readModels(profile: string): Promise<BotProfileModels> {
    const state = await this.#bridge<HermesModelState>(profile, { op: 'model-state' });
    return {
      provider: state.provider,
      model: state.model,
      providers: state.providers.map(provider => ({
        id: provider.slug, name: provider.name, signedIn: provider.authenticated, models: provider.models,
      })),
    };
  }

  async setModel(profile: string, provider: string, model: string): Promise<void> {
    await this.#bridge(profile, { op: 'set-model', provider, model });
    this.onModelChanged?.(profile);
  }

  async readSettings(profile: string): Promise<BotProfileSettings> {
    return toBotProfileSettings(await this.#bridge<HermesConfigState>(profile, { op: 'read-config' }));
  }

  async writeSetting(profile: string, change: BotProfileSettingChange): Promise<BotProfileSettings> {
    // The vault's folder is the server's copy of it for a Bot there.
    const { remote } = this.#target(profile);
    const value = remote && change.key === 'workingDirectory' ? remote.cwd : change.value;
    const state = await this.#bridge<HermesConfigState>(profile, { op: 'set-config', key: SETTING_KEYS[change.key], value });
    return toBotProfileSettings(state);
  }

  async #runInTerminal(commandLine: string): Promise<void> {
    if (process.platform !== 'darwin') throw new Error('Opening a terminal is only supported on macOS.');
    const script = `tell application "Terminal"
  activate
  do script "${commandLine.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"
end tell`;
    const result = await this.#exec('osascript', ['-e', script], process.env, QUICK_TIMEOUT_MS);
    if (!result.ok) throw new Error(describeFailure(result, 'Could not open Terminal.'));
  }

  async createProfile(request: BotProfileCreation): Promise<void> {
    const { remote } = this.#target(request.name);
    const description = request.description.trim();
    const created = await this.#hermes(
      request.name,
      name => ['profile', 'create', name, '--no-alias', ...(description ? ['--description', description] : [])],
      CREATE_TIMEOUT_MS,
    );
    if (!created.ok) throw new Error(describeFailure(created, `Hermes could not create the profile "${request.name}".`));

    await this.writeFile(request.name, 'soul', request.soul.trim() ? `${request.soul.trim()}\n` : '');
    const rooted = await this.#hermes(
      request.name,
      name => ['-p', name, 'config', 'set', 'terminal.cwd', remote?.cwd ?? request.workingDirectory],
      QUICK_TIMEOUT_MS,
    );
    if (!rooted.ok) throw new Error(describeFailure(rooted, 'Hermes could not set the profile\'s working folder.'));

    // Its Bot Chat is created on first open, which follows setup at once: one path, retried there on failure.
    await this.#connect(request.name);
  }

  async duplicateProfile(source: string, description: string): Promise<string> {
    const { profile, remote } = this.#target(source);
    const copy = await this.#freeCopyName(source);
    const args = ['profile', 'create', copy, '--no-alias', '--clone-from', profile];
    if (description.trim()) args.push('--description', description.trim());
    const created = await this.#hermes(source, () => args, CREATE_TIMEOUT_MS);
    if (!created.ok) throw new Error(describeFailure(created, `Hermes could not copy the profile "${source}".`));
    return remote ? remoteProfileKey(copy, remote) : copy;
  }

  async deleteProfile(profile: string, fallback: string | null): Promise<void> {
    if (this.#target(profile).profile === 'default') throw new Error('Hermes\' default profile cannot be deleted.');
    const deleted = await this.#hermes(profile, name => ['profile', 'delete', name, '--yes'], CREATE_TIMEOUT_MS);
    if (!deleted.ok) throw new Error(describeFailure(deleted, `Hermes could not delete the profile "${profile}".`));
    this.homes.delete(profile);
    this.botChats.delete(profile);
    if (getHermesProviderSettings(this.host.settings).profile === profile) {
      await this.host.applyProviderRuntimeSettings(
        [HERMES_PROVIDER_ID],
        settings => { updateHermesProviderSettings(settings, { profile: fallback ?? '' }); },
      );
      this.host.notifyProviderChatOptionsChanged(HERMES_PROVIDER_ID);
    }
  }

  /** `<source>-2`, `-3`, …: the first name no profile has. The source is shortened, never the suffix. */
  async #freeCopyName(source: string): Promise<string> {
    const { profile } = this.#target(source);
    for (let n = 2; n < 100; n++) {
      const suffix = `-${n}`;
      const candidate = `${profile.slice(0, 48 - suffix.length)}${suffix}`;
      const taken = await this.#hermes(source, () => ['-p', candidate, 'config', 'path'], QUICK_TIMEOUT_MS);
      if (!taken.ok) return candidate;
    }
    throw new Error(`No free name for a copy of "${source}".`);
  }

  async readFile(profile: string, file: BotProfileFile): Promise<string> {
    const filePath = path.join(await this.#home(profile), ...PROFILE_FILES[file]);
    const { remote } = this.#target(profile);
    if (remote) {
      const result = await this.#ssh(remote, ['sh', '-c', '[ ! -e "$1" ] || cat "$1"', 'sh', filePath], QUICK_TIMEOUT_MS);
      if (!result.ok) throw new Error(describeFailure(result, `Could not read ${filePath} on ${remote.name}.`));
      return result.stdout;
    }
    try {
      return await fs.readFile(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw error;
    }
  }

  async writeFile(profile: string, file: BotProfileFile, content: string): Promise<void> {
    const filePath = path.join(await this.#home(profile), ...PROFILE_FILES[file]);
    const { remote } = this.#target(profile);
    if (remote) {
      const script = 'mkdir -p "$(dirname "$1")" && cat > "$1"';
      const result = await this.#ssh(remote, ['sh', '-c', script, 'sh', filePath], QUICK_TIMEOUT_MS, {}, content);
      if (!result.ok) throw new Error(describeFailure(result, `Could not write ${filePath} on ${remote.name}.`));
      return;
    }
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content, 'utf8');
  }

  ensureBotChat(profile: string, workingDirectory: string): Promise<string> {
    const existing = this.botChats.get(profile);
    if (existing) return existing;
    // The chat needs the Hermes provider on; it runs on the Bot's own profile (see `#connect`).
    const flight = this.#connect(profile)
      .then(() => this.#bridge<HermesBotChatResult>(profile, {
        op: 'ensure-bot-chat',
        cwd: this.#target(profile).remote?.cwd ?? workingDirectory,
      }))
      .then(result => result.session_id)
      .finally(() => { if (this.botChats.get(profile) === flight) this.botChats.delete(profile); });
    this.botChats.set(profile, flight);
    return flight;
  }

  async readSessions(profile: string, known: readonly string[]): Promise<BotProfileSessions> {
    const result = await this.#bridge<HermesSessionsSnapshot>(
      profile,
      { op: 'read-sessions', known, limit: SESSION_LIST_LIMIT },
    );
    return {
      recent: result.recent.map(toBotProfileSession),
      known: new Map(Object.entries(result.known).map(([id, session]) => [id, session && toBotProfileSession(session)])),
    };
  }

  /**
   * The session's transcript revision, which changes on every write to it from any app; null when it is gone or no
   * profile is known. `profile` is the session's own, else the connected one.
   */
  async readSessionRevision(sessionId: string, profile?: string): Promise<string | null> {
    profile ||= getHermesProviderSettings(this.host.settings).profile;
    if (!profile) return null;
    const result = await this.#bridge<HermesSessionsSnapshot>(profile, { op: 'read-sessions', known: [sessionId], limit: 1 });
    return result.known[sessionId]?.revision ?? null;
  }

  watchSessions(profile: string, onChange: () => void): () => void {
    let closed = false;
    let watcher: { close(): void } | null = null;
    let timer: number | undefined;
    let lastFired = 0;
    const schedule = () => {
      if (closed || timer !== undefined) return;
      const delay = Math.max(WATCH_SETTLE_MS, lastFired + WATCH_MIN_INTERVAL_MS - Date.now());
      timer = window.setTimeout(() => {
        timer = undefined;
        lastFired = Date.now();
        if (!closed) onChange();
      }, delay);
    };
    const { profile: name, remote } = this.#target(profile);
    if (remote) {
      const stop = watchHermesGatewaySessions(remote, name, schedule);
      return () => {
        closed = true;
        window.clearTimeout(timer);
        stop();
      };
    }
    void this.#home(profile).then((home) => {
      if (closed) return;
      const fsWatcher = watchPath(home, { persistent: false }, (_event, file) => {
        if (!file || String(file).startsWith('state.db')) schedule();
      });
      // A profile folder that goes away (the profile was deleted) ends the watch; the next open starts a new one.
      fsWatcher.on('error', () => { fsWatcher.close(); });
      watcher = fsWatcher;
    }).catch(() => undefined);
    return () => {
      closed = true;
      window.clearTimeout(timer);
      watcher?.close();
    };
  }

  /**
   * Turns Obssistant's Hermes provider on, connected to the profile when it has none yet. A Bot's sessions run on its
   * own profile whichever is connected (`HermesProviderState.profile`), so opening another Bot never switches it:
   * that would restart every open chat. The connected profile stays the first Bot's, which conversations from before
   * Bots had their own profiles belong to.
   */
  async #connect(profile: string): Promise<void> {
    const current = getHermesProviderSettings(this.host.settings);
    if (current.profile && current.enabled) return;
    if (!current.profile) {
      await this.host.applyProviderRuntimeSettings(
        [HERMES_PROVIDER_ID],
        settings => { updateHermesProviderSettings(settings, { profile }); },
      );
    }
    if (!current.enabled) {
      await this.host.runProviderExecutionTransition([HERMES_PROVIDER_ID], () => this.host.mutateSettings(settings => {
        ProviderSettingsCoordinator.applyProviderEnablement(settings, HERMES_PROVIDER_ID, true);
      }));
    }
    this.host.notifyProviderChatOptionsChanged(HERMES_PROVIDER_ID);
  }

  /** Applies gateway mutations to the profile's stored sessions, in order (see `HermesSessionControls`). */
  async mutateSessions(profile: string, changes: readonly HermesSessionMutation[]): Promise<readonly HermesMutationOutcome[]> {
    if (changes.length === 0) return [];
    const result = await this.#bridge<{ outcomes: HermesMutationOutcome[] }>(profile, { op: 'mutate', changes });
    return result.outcomes;
  }

  /** Runs a Bot Mode operation against the profile's gateway with Hermes' own client (see `hermesGatewayBridge`). */
  async #bridge<T>(profile: string, request: HermesBridgeRequest): Promise<T> {
    const home = await this.#home(profile);
    const env = { HERMES_HOME: home, [BRIDGE_REQUEST_ENV]: JSON.stringify(request) };
    const { args, input } = hermesBridgeInvocation();
    const result = await this.#hermes(profile, () => [...args], BRIDGE_TIMEOUT_MS, env, input);
    try {
      return parseHermesBridgeOutput<T>(result.stdout);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(result.ok ? message : describeFailure(result, message), { cause: error });
    }
  }

  /** The profile's home folder, from the path of its `config.yaml`. */
  async #home(profile: string): Promise<string> {
    const cached = this.homes.get(profile);
    if (cached) return cached;
    const result = await this.#hermes(profile, name => ['-p', name, 'config', 'path'], QUICK_TIMEOUT_MS);
    const configPath = result.stdout.trim().split('\n').pop()?.trim() ?? '';
    if (!result.ok || !path.isAbsolute(configPath)) {
      throw new Error(describeFailure(result, `Hermes has no profile named "${profile}".`));
    }
    const home = path.dirname(configPath);
    this.homes.set(profile, home);
    return home;
  }

  /** Runs `hermes <args(profile)>` for a profile key: here, or on its remote over SSH; `env` is set for Hermes. */
  async #hermes(
    key: string,
    args: (profile: string) => string[],
    timeoutMs: number,
    env: Record<string, string> = {},
    input?: string,
  ): Promise<CommandResult> {
    const { profile, remote } = this.#target(key);
    if (remote) return this.#ssh(remote, ['hermes', ...args(profile)], timeoutMs, env, input);
    const command = await this.#requireCommand();
    const environmentText = getRuntimeEnvironmentText(this.host.settings, HERMES_PROVIDER_ID);
    return this.#exec(command, args(profile), { ...buildHermesRuntimeEnv(environmentText, command), ...env }, timeoutMs, input);
  }

  #ssh(
    remote: NonNullable<HermesProfileTarget['remote']>,
    words: string[],
    timeoutMs: number,
    env: Record<string, string> = {},
    input?: string,
  ): Promise<CommandResult> {
    return this.#exec('ssh', buildSshArgs(remote, words, env), buildHermesRuntimeEnv('', 'ssh'), timeoutMs, input);
  }

  #target(key: string): HermesProfileTarget {
    return resolveHermesProfile(key, getHermesProviderSettings(this.host.settings).remotes);
  }

  async #requireCommand(): Promise<string> {
    const command = await this.host.getResolvedProviderCliPath(HERMES_PROVIDER_ID);
    if (!command) throw new Error('Hermes is not installed.');
    return command;
  }

  #run(command: string, args: string[], timeoutMs: number): Promise<CommandResult> {
    const environmentText = getRuntimeEnvironmentText(
      this.host.settings,
      HERMES_PROVIDER_ID,
    );
    return this.#exec(command, args, buildHermesRuntimeEnv(environmentText, command), timeoutMs);
  }

  #exec(
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
    input?: string,
  ): Promise<CommandResult> {
    return runHermesCommand({ command, args, cwd: this.host.workingDirectory ?? os.homedir(), env, timeoutMs, input });
  }
}

function toBotProfileSettings(state: HermesConfigState): BotProfileSettings {
  return {
    personality: state.personality,
    personalities: state.personalities,
    showReasoning: state.show_reasoning,
    memory: state.memory_enabled,
    learnsAboutUser: state.user_profile_enabled,
    autoCompress: state.compression_enabled,
    maxSteps: state.max_turns,
    workingDirectory: state.cwd,
  };
}

function toBotProfileSession(session: HermesStoredSession): BotProfileSession {
  return {
    sessionId: session.session_id,
    title: session.title,
    startedAt: Math.round(session.started_at * 1000),
    lastActiveAt: Math.round(session.last_active * 1000),
    messageCount: session.message_count,
    isArchived: session.archived,
    isPinned: session.pinned,
  };
}
