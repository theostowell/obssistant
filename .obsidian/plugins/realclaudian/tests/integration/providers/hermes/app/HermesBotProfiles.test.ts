// @test-ci {"native":true}
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';

import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { HermesBotProfiles } from '@/providers/hermes/app/HermesBotProfiles';
import { HermesSessionControls } from '@/providers/hermes/app/HermesSessionControls';
import { hermesProviderRegistration } from '@/providers/hermes/registration';
import { getHermesProviderSettings, updateHermesProviderSettings } from '@/providers/hermes/settings';

const fakeSsh = vi.hoisted(() => ({ command: null as string | null }));
vi.mock('@/providers/hermes/runtime/hermesCommand', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/providers/hermes/runtime/hermesCommand')>();
  return {
    ...original,
    // Never the real `ssh`.
    runHermesCommand: (options: Parameters<typeof original.runHermesCommand>[0]) => original.runHermesCommand(
      options.command === 'ssh' ? { ...options, command: fakeSsh.command ?? 'no-ssh-in-tests' } : options,
    ),
  };
});

registerProviderModules([claudeProviderRegistration, hermesProviderRegistration]);

let fixture: Awaited<ReturnType<typeof createProviderHostFixture>>;
let cliPath: string | null;
let hermesHome: string;

beforeEach(async () => {
  cliPath = null;
  fixture = await createProviderHostFixture({ overrides: { getResolvedProviderCliPath: async () => cliPath } });
  hermesHome = path.join(fixture.vault.root, '.fake-hermes');
  await fs.mkdir(path.join(hermesHome, 'profiles'), { recursive: true });
});

/**
 * A fake `hermes` with the CLI surface Obssistant uses: `acp --check`, `profile create` (with `--clone-from`, which
 * copies the soul), `profile delete`, `-p <name> config path` and `-p <name> config set`. Each call is appended to `calls.log`; profiles live under `profiles/<name>`, and creating one
 * that exists fails with Hermes' kind of message.
 *
 * `--run-module code` is the gateway bridge: it logs `bridge <HERMES_HOME> <request>`, keeps the script it was fed,
 * and answers as the real script does. The profile's Bot Chat is `local-bot`, minted on the first ensure; a read of its
 * other sessions answers `sessions.json`, of its model `model-state.json`, and of its settings (read or after a change)
 * `config-state.json`; a `bridge-error` file makes the gateway refuse with that message.
 */
async function installFakeHermes(): Promise<string> {
  const file = path.join(fixture.vault.root, 'hermes');
  await fs.writeFile(file, `#!/bin/sh
ROOT='${hermesHome}'
if [ "$1" = "--run-module" ] && [ "$2" = "code" ]; then
  cat > "$ROOT/bridge.stdin"
  echo "bridge $HERMES_HOME $OBSSISTANT_BRIDGE_REQUEST" >> "$ROOT/calls.log"
  echo "Python 3 (InteractiveConsole)" >&2
  if [ -f "$HERMES_HOME/bridge-error" ]; then
    echo ">>> @@OBSSISTANT@@{\\"ok\\": false, \\"error\\": \\"$(cat "$HERMES_HOME/bridge-error")\\"}"; exit 0
  fi
  case "$OBSSISTANT_BRIDGE_REQUEST" in
    *ensure-bot-chat*)
      CREATED=false
      if [ ! -f "$HERMES_HOME/bot-chat" ]; then echo local-bot > "$HERMES_HOME/bot-chat"; CREATED=true; fi
      echo ">>> @@OBSSISTANT@@{\\"ok\\": true, \\"result\\": {\\"session_id\\": \\"local-bot\\", \\"created\\": $CREATED}}" ;;
    *'"op":"mutate"'*)
      echo ">>> @@OBSSISTANT@@{\\"ok\\": true, \\"result\\": {\\"outcomes\\": [\\"done\\"]}}" ;;
    *model-state*)
      echo ">>> @@OBSSISTANT@@{\\"ok\\": true, \\"result\\": $(cat "$HERMES_HOME/model-state.json")}" ;;
    *set-model*)
      echo ">>> @@OBSSISTANT@@{\\"ok\\": true, \\"result\\": {}}" ;;
    *read-config*|*set-config*)
      echo ">>> @@OBSSISTANT@@{\\"ok\\": true, \\"result\\": $(cat "$HERMES_HOME/config-state.json")}" ;;
    *read-sessions*)
      echo ">>> @@OBSSISTANT@@{\\"ok\\": true, \\"result\\": $(cat "$HERMES_HOME/sessions.json" 2>/dev/null || echo '{"recent": [], "known": {}}')}" ;;
  esac
  exit 0
fi
echo "$*" >> "$ROOT/calls.log"
PROFILE=default
if [ "$1" = "-p" ]; then PROFILE="$2"; shift 2; fi
case "$1 $2" in
  "acp --check") echo "ACP OK"; exit 0 ;;
  "profile create")
    if [ -d "$ROOT/profiles/$3" ]; then echo "Error: profile '$3' already exists" >&2; exit 1; fi
    NAME="$3"; shift 3
    while [ $# -gt 0 ]; do
      if [ "$1" = "--clone-from" ]; then
        if [ ! -d "$ROOT/profiles/$2" ]; then echo "Error: Profile '$2' does not exist." >&2; exit 1; fi
        mkdir -p "$ROOT/profiles/$NAME"; cp "$ROOT/profiles/$2/SOUL.md" "$ROOT/profiles/$NAME/" 2>/dev/null; shift
      fi
      shift
    done
    mkdir -p "$ROOT/profiles/$NAME"; echo "Created profile $NAME"; exit 0 ;;
  "profile delete")
    if [ ! -d "$ROOT/profiles/$3" ]; then echo "Error: Profile '$3' does not exist." >&2; exit 1; fi
    rm -rf "$ROOT/profiles/$3"; echo "Profile '$3' deleted."; exit 0 ;;
  "config path")
    if [ ! -d "$ROOT/profiles/$PROFILE" ]; then echo "Error: no profile $PROFILE" >&2; exit 1; fi
    echo "$ROOT/profiles/$PROFILE/config.yaml"; exit 0 ;;
  "config set") echo "$3=$4" >> "$ROOT/profiles/$PROFILE/config.set"; exit 0 ;;
esac
echo "unknown command: $*" >&2
exit 2
`, { mode: 0o755 });
  return file;
}

async function calls(): Promise<string[]> {
  const log = await fs.readFile(path.join(hermesHome, 'calls.log'), 'utf8').catch(() => '');
  return log.split('\n').filter(Boolean);
}

it('reports a missing CLI, and a ready one once its chat server passes its check', async () => {
  const profiles = new HermesBotProfiles(fixture.host);
  expect(await profiles.checkInstallation()).toEqual({ status: 'not-installed' });

  cliPath = await installFakeHermes();
  expect(await profiles.checkInstallation()).toEqual({ status: 'ready' });
  expect(await calls()).toEqual(['acp --check']);
});

it('creates the profile with its soul, roots it at the vault and connects Hermes to it', async () => {
  cliPath = await installFakeHermes();
  const profiles = new HermesBotProfiles(fixture.host);

  await profiles.createProfile({
    name: 'vault-helper',
    description: 'Helps in this vault.',
    soul: 'You are Vault Helper.\n',
    workingDirectory: fixture.vault.root,
  });

  const home = path.join(hermesHome, 'profiles', 'vault-helper');
  expect(await calls()).toEqual([
    'profile create vault-helper --no-alias --description Helps in this vault.',
    '-p vault-helper config path',
    `-p vault-helper config set terminal.cwd ${fixture.vault.root}`,
  ]);
  expect(await fs.readFile(path.join(home, 'SOUL.md'), 'utf8')).toBe('You are Vault Helper.\n');
  expect(await fs.readFile(path.join(home, 'config.set'), 'utf8')).toBe(`terminal.cwd=${fixture.vault.root}\n`);
  expect(getHermesProviderSettings(fixture.settings)).toMatchObject({ profile: 'vault-helper', enabled: true });
  expect(fixture.notifications).toContain('hermes');

  // Memory and what the bot knows about the user are the profile's own files, created on first save.
  expect(await profiles.readFile('vault-helper', 'memory')).toBe('');
  await profiles.writeFile('vault-helper', 'memory', 'Prefers short answers.');
  await profiles.writeFile('vault-helper', 'user', 'Name: Sam');
  expect(await fs.readFile(path.join(home, 'memories', 'MEMORY.md'), 'utf8')).toBe('Prefers short answers.');
  expect(await profiles.readFile('vault-helper', 'user')).toBe('Name: Sam');

  // Another Bot leaves Hermes connected to the first: each Bot's sessions run on their own profile, and switching would
  // restart every open chat.
  await profiles.createProfile({ name: 'second-bot', description: '', soul: '', workingDirectory: fixture.vault.root });
  expect(getHermesProviderSettings(fixture.settings)).toMatchObject({ profile: 'vault-helper', enabled: true });
});

it('stops with Hermes\' own message when the profile already exists, leaving Obssistant unconnected', async () => {
  cliPath = await installFakeHermes();
  await fs.mkdir(path.join(hermesHome, 'profiles', 'taken'));
  const profiles = new HermesBotProfiles(fixture.host);

  await expect(profiles.createProfile({
    name: 'taken', description: '', soul: 'x', workingDirectory: fixture.vault.root,
  })).rejects.toThrow("Error: profile 'taken' already exists");

  expect(await calls()).toEqual(['profile create taken --no-alias']);
  expect(getHermesProviderSettings(fixture.settings)).toMatchObject({ profile: '', enabled: false });
});

it('resolves the Bot Chat through the profile\'s gateway once per open, never twice at once', async () => {
  cliPath = await installFakeHermes();
  await fs.mkdir(path.join(hermesHome, 'profiles', 'vault-helper'));
  const home = path.join(hermesHome, 'profiles', 'vault-helper');
  const profiles = new HermesBotProfiles(fixture.host);

  const [first, second] = await Promise.all([
    profiles.ensureBotChat('vault-helper', '/vault'),
    profiles.ensureBotChat('vault-helper', '/vault'),
  ]);
  // A later open asks Hermes again: the chat is found by name every time, never remembered.
  const third = await profiles.ensureBotChat('vault-helper', '/vault');

  expect([first, second, third]).toEqual(['local-bot', 'local-bot', 'local-bot']);
  const ensure = `bridge ${home} {"op":"ensure-bot-chat","cwd":"/vault"}`;
  expect(await calls()).toEqual(['-p vault-helper config path', ensure, ensure]);
  expect(await fs.readFile(path.join(home, 'bot-chat'), 'utf8')).toBe('local-bot\n');
  // The bridge is Hermes' own Python running Obssistant's script, fed on stdin.
  expect(await fs.readFile(path.join(hermesHome, 'bridge.stdin'), 'utf8'))
    .toMatch(/^import base64;exec\(compile\(base64\.b64decode\('[A-Za-z0-9+/=]+'\)\.decode\(\),'obssistant-bridge','exec'\)\)\n$/);
  // Opening the Bot connects Hermes to the Bot's own profile, where its Bot Chat lives.
  expect(getHermesProviderSettings(fixture.settings)).toMatchObject({ profile: 'vault-helper', enabled: true });
});

it('reads the profile\'s other sessions in milliseconds, and reports the gateway\'s refusal', async () => {
  cliPath = await installFakeHermes();
  const home = path.join(hermesHome, 'profiles', 'vault-helper');
  await fs.mkdir(home);
  const reading = {
    session_id: 'local-2', title: 'Reading list', started_at: 1797076719.5, last_active: 1797076725.25,
    message_count: 4, archived: false, pinned: true,
  };
  await fs.writeFile(path.join(home, 'sessions.json'), JSON.stringify({
    recent: [reading],
    known: { 'local-2': { ...reading, archived: true }, 'local-gone': null },
  }));
  const profiles = new HermesBotProfiles(fixture.host);

  const sessions = await profiles.readSessions('vault-helper', ['local-2', 'local-gone']);

  const expected = {
    sessionId: 'local-2', title: 'Reading list', startedAt: 1797076719500, lastActiveAt: 1797076725250,
    messageCount: 4, isArchived: false, isPinned: true,
  };
  expect(sessions.recent).toEqual([expected]);
  expect(sessions.known).toEqual(new Map([['local-2', { ...expected, isArchived: true }], ['local-gone', null]]));
  expect((await calls()).at(-1)).toBe(
    `bridge ${home} ${JSON.stringify({ op: 'read-sessions', known: ['local-2', 'local-gone'], limit: 100 })}`,
  );

  await fs.writeFile(path.join(home, 'bridge-error'), 'Gateway inaccessible: profile_mismatch');
  await expect(profiles.ensureBotChat('vault-helper', '/vault')).rejects.toThrow('Gateway inaccessible: profile_mismatch');
});

it('hears of writes to the profile\'s session store from any app once they settle, until unsubscribed', async () => {
  cliPath = await installFakeHermes();
  const home = path.join(hermesHome, 'profiles', 'vault-helper');
  await fs.mkdir(home);
  const profiles = new HermesBotProfiles(fixture.host);
  const store = path.join(home, 'state.db-wal');
  // Knowing the profile's home, a watch starts at once.
  await profiles.readFile('vault-helper', 'soul');
  const settle = () => new Promise(resolve => setTimeout(resolve, 2_500));

  // A turn writes the store's log every so often while it runs; listeners hear once, after it settles.
  let heard = 0;
  let firstHeard!: () => void;
  const first = new Promise<void>((resolve) => { firstHeard = resolve; });
  const stop = profiles.watchSessions('vault-helper', () => { heard += 1; firstHeard(); });
  onTestFinished(stop);
  await new Promise(resolve => setTimeout(resolve, 100));
  for (const write of ['a', 'b', 'c', 'd', 'e']) {
    await fs.writeFile(store, write);
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  await first;
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(heard).toBe(1);
  stop();

  // Its profile's other files are not session changes, and an unsubscribed listener hears nothing.
  let other = 0;
  const stopOther = profiles.watchSessions('vault-helper', () => { other += 1; });
  onTestFinished(stopOther);
  await new Promise(resolve => setTimeout(resolve, 100));
  await fs.writeFile(path.join(home, 'SOUL.md'), 'You are Vault Helper.');
  await settle();
  expect(other).toBe(0);
  stopOther();
  await fs.writeFile(store, 'after');
  await settle();
  expect(other).toBe(0);
}, 15_000);

it('mirrors archive, pin, rename and delete onto each session\'s own profile, as Desktop\'s gateway applies them', async () => {
  cliPath = await installFakeHermes();
  const home = path.join(hermesHome, 'profiles', 'vault-helper');
  const otherHome = path.join(hermesHome, 'profiles', 'second-bot');
  await fs.mkdir(home);
  await fs.mkdir(otherHome);
  updateHermesProviderSettings(fixture.settings, { profile: 'vault-helper' });
  const controls = new HermesSessionControls(fixture.host, new HermesBotProfiles(fixture.host));
  // A session from before Bots had their own profiles belongs to the connected one.
  const session = { sessionId: 'local-2' };
  const otherBots = { sessionId: 'local-9', providerState: { profile: 'second-bot' } };

  await controls.setSessionsArchived([
    { conversation: session, isArchived: true },
    { conversation: otherBots, isArchived: true },
    { conversation: { sessionId: null }, isArchived: true },
  ]);
  await controls.setSessionsPinned!([{ conversation: session, isPinned: true }]);
  await controls.renameSession!(session, 'Reading list');
  await controls.renameSession!(otherBots, 'Errands');
  await controls.deleteSession!(session);
  // A conversation that never reached Hermes has nothing to mirror.
  await controls.deleteSession!({ sessionId: null });

  const mutate = (where: string, sessionId: string, operation: string, payload: object) =>
    `bridge ${where} ${JSON.stringify({ op: 'mutate', changes: [{ session_id: sessionId, operation, payload }] })}`;
  expect((await calls()).filter(call => call.startsWith('bridge'))).toEqual([
    mutate(home, 'local-2', 'archive', { archived: true }),
    mutate(otherHome, 'local-9', 'archive', { archived: true }),
    mutate(home, 'local-2', 'sidebar', { pinned: true }),
    mutate(home, 'local-2', 'rename', { title: 'Reading list' }),
    mutate(otherHome, 'local-9', 'rename', { title: 'Errands' }),
    mutate(home, 'local-2', 'delete', {}),
  ]);
});

it('reads whether a Bot\'s profile can chat: installed, present, and with a model it is signed in for', async () => {
  const profiles = new HermesBotProfiles(fixture.host);
  expect(await profiles.readStatus('vault-helper')).toEqual({ kind: 'not-installed' });

  cliPath = await installFakeHermes();
  expect(await profiles.readStatus('vault-helper')).toEqual({ kind: 'missing' });

  const home = path.join(hermesHome, 'profiles', 'vault-helper');
  await fs.mkdir(home);
  await fs.writeFile(path.join(home, 'config.yaml'), 'model: {}\n');
  const state = (model: string, provider: string, authenticated: boolean) => fs.writeFile(
    path.join(home, 'model-state.json'),
    JSON.stringify({ model, provider, providers: [
      { slug: 'anthropic', name: 'Anthropic', authenticated, models: ['claude-sonnet-5-5', 'claude-opus-5-5'] },
    ] }),
  );
  await state('', '', true);
  expect(await profiles.readStatus('vault-helper')).toEqual({ kind: 'no-model' });
  await state('claude-sonnet-5-5', 'anthropic', false);
  expect(await profiles.readStatus('vault-helper')).toEqual({ kind: 'signed-out', provider: 'Anthropic', model: 'claude-sonnet-5-5' });
  await state('claude-sonnet-5-5', 'anthropic', true);
  expect(await profiles.readStatus('vault-helper')).toEqual({ kind: 'ready', provider: 'anthropic', model: 'claude-sonnet-5-5' });

  // The models it can switch to, and the switch itself, are Hermes' own.
  expect(await profiles.readModels('vault-helper')).toEqual({
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    providers: [{ id: 'anthropic', name: 'Anthropic', signedIn: true, models: ['claude-sonnet-5-5', 'claude-opus-5-5'] }],
  });
  await profiles.setModel('vault-helper', 'anthropic', 'claude-opus-5-5');
  expect((await calls()).at(-1)).toBe(
    `bridge ${home} ${JSON.stringify({ op: 'set-model', provider: 'anthropic', model: 'claude-opus-5-5' })}`,
  );

  // Deleted in another app since: missing again.
  await fs.rm(home, { recursive: true });
  expect(await profiles.readStatus('vault-helper')).toEqual({ kind: 'missing' });
});

it('reads and changes a Bot\'s settings in its own profile\'s config, only through the keys a Bot page shows', async () => {
  cliPath = await installFakeHermes();
  const profiles = new HermesBotProfiles(fixture.host);
  const home = path.join(hermesHome, 'profiles', 'vault-helper');
  await fs.mkdir(home);
  await fs.writeFile(path.join(home, 'config-state.json'), JSON.stringify({
    personality: 'concise',
    personalities: [{ name: 'concise', description: 'You are a concise assistant.' }],
    show_reasoning: true, memory_enabled: false, user_profile_enabled: true, compression_enabled: false,
    max_turns: 40, cwd: '/vault',
  }));
  const settings = {
    personality: 'concise',
    personalities: [{ name: 'concise', description: 'You are a concise assistant.' }],
    showReasoning: true, memory: false, learnsAboutUser: true, autoCompress: false, maxSteps: 40, workingDirectory: '/vault',
  };
  expect(await profiles.readSettings('vault-helper')).toEqual(settings);
  expect((await calls()).at(-1)).toBe(`bridge ${home} {"op":"read-config"}`);

  const changes = [
    [{ key: 'personality', value: 'teacher' }, 'display.personality'],
    [{ key: 'showReasoning', value: false }, 'display.show_reasoning'],
    [{ key: 'memory', value: true }, 'memory.memory_enabled'],
    [{ key: 'learnsAboutUser', value: false }, 'memory.user_profile_enabled'],
    [{ key: 'autoCompress', value: true }, 'compression.enabled'],
    [{ key: 'maxSteps', value: null }, 'agent.max_turns'],
    [{ key: 'workingDirectory', value: '/vault' }, 'terminal.cwd'],
  ] as const;
  for (const [change, key] of changes) {
    // Hermes answers with the settings as they now are.
    expect(await profiles.writeSetting('vault-helper', change)).toEqual(settings);
    expect((await calls()).at(-1)).toBe(`bridge ${home} ${JSON.stringify({ op: 'set-config', key, value: change.value })}`);
  }

  await fs.writeFile(path.join(home, 'bridge-error'), 'Unknown personality: nope');
  await expect(profiles.writeSetting('vault-helper', { key: 'personality', value: 'nope' }))
    .rejects.toThrow('Unknown personality: nope');
});

it('copies a profile under the first free "-n" name, and deletes one, reconnecting Hermes when it was connected', async () => {
  cliPath = await installFakeHermes();
  const profiles = new HermesBotProfiles(fixture.host);
  const root = path.join(hermesHome, 'profiles');
  await fs.mkdir(path.join(root, 'helper'), { recursive: true });
  await fs.writeFile(path.join(root, 'helper', 'SOUL.md'), 'You are Helper.\n');
  // A copy already took the first name.
  await fs.mkdir(path.join(root, 'helper-2'));

  expect(await profiles.duplicateProfile('helper', 'Helps.')).toBe('helper-3');
  expect(await fs.readFile(path.join(root, 'helper-3', 'SOUL.md'), 'utf8')).toBe('You are Helper.\n');
  expect((await calls()).filter(call => call.startsWith('profile'))).toEqual([
    'profile create helper-3 --no-alias --clone-from helper --description Helps.',
  ]);

  // Deleting a profile Hermes is not connected to leaves the connection alone.
  updateHermesProviderSettings(fixture.settings, { profile: 'helper' });
  await profiles.deleteProfile('helper-2', 'helper-3');
  expect(getHermesProviderSettings(fixture.settings).profile).toBe('helper');
  // Deleting the connected one connects the Bot that stays.
  await profiles.deleteProfile('helper', 'helper-3');
  expect(await fs.readdir(root)).toEqual(['helper-3']);
  expect(getHermesProviderSettings(fixture.settings).profile).toBe('helper-3');
  expect((await calls()).filter(call => call.startsWith('profile delete'))).toEqual([
    'profile delete helper-2 --yes', 'profile delete helper --yes',
  ]);

  await expect(profiles.deleteProfile('gone', null)).rejects.toThrow('Profile \'gone\' does not exist.');
  await expect(profiles.deleteProfile('default', null)).rejects.toThrow('default profile cannot be deleted');
});

it('stops using a server or this computer, moving Hermes to the bot that is left', async () => {
  const profiles = new HermesBotProfiles(fixture.host);
  await fixture.host.mutateSettings((settings) => {
    updateHermesProviderSettings(settings, { profile: 'default', remotes: '# mine\nvps root@vps /root/vault\nlab me@lab /srv' });
  });
  const read = () => getHermesProviderSettings(fixture.host.settings);

  await profiles.disconnect('', 'default@vps');
  expect(read()).toMatchObject({ profile: 'default@vps', remotes: '# mine\nvps root@vps /root/vault\nlab me@lab /srv' });
  await profiles.disconnect('lab', 'default@vps');
  expect(read()).toMatchObject({ profile: 'default@vps', remotes: '# mine\nvps root@vps /root/vault' });
  await profiles.disconnect('vps', null);
  expect(read()).toMatchObject({ profile: '', remotes: '# mine' });
  expect(await calls()).toEqual([]);
});

it('creates, copies and deletes bots on a server, with no Hermes on this machine', async () => {
  await installFakeHermes();
  // A fake `ssh` that runs the command it is given here, where the fake `hermes` stands for the server's.
  fakeSsh.command = path.join(fixture.vault.root, 'ssh');
  onTestFinished(() => { fakeSsh.command = null; });
  await fs.writeFile(
    fakeSsh.command,
    `#!/bin/sh\nfor last; do :; done\nPATH='${fixture.vault.root}:/usr/bin:/bin' exec /bin/sh -c "$last"\n`,
    { mode: 0o755 },
  );
  updateHermesProviderSettings(fixture.settings, { remotes: 'vps root@box.invalid /srv/vault' });
  const profiles = new HermesBotProfiles(fixture.host);
  expect(profiles.listServers()).toEqual([{ folder: '/srv/vault', name: 'vps' }]);

  await profiles.createProfile({ name: 'sage@vps', description: '', soul: 'You are Sage.', workingDirectory: fixture.vault.root });
  const home = path.join(hermesHome, 'profiles', 'sage');
  expect(await fs.readFile(path.join(home, 'SOUL.md'), 'utf8')).toBe('You are Sage.\n');
  expect(await fs.readFile(path.join(home, 'config.set'), 'utf8')).toBe('terminal.cwd=/srv/vault\n');
  expect(getHermesProviderSettings(fixture.settings)).toMatchObject({ profile: 'sage@vps', enabled: true });

  expect(await profiles.duplicateProfile('sage@vps', '')).toBe('sage-2@vps');
  expect(await profiles.readFile('sage-2@vps', 'soul')).toBe('You are Sage.\n');

  await expect(profiles.deleteProfile('default@vps', null)).rejects.toThrow('default profile');
  await profiles.deleteProfile('sage@vps', 'sage-2@vps');
  expect(await fs.readdir(path.join(hermesHome, 'profiles'))).toEqual(['sage-2']);
  expect(getHermesProviderSettings(fixture.settings).profile).toBe('sage-2@vps');
});
