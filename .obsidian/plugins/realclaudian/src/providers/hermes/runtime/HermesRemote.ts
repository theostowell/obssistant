/**
 * Bots on another machine: Hermes stays on the box and the plugin reaches it over SSH, its chats through the box's
 * gateway WebSocket (`HermesGatewayLink`) and its profile commands with `ssh <box> hermes …`. A remote Bot's profile
 * key is `<profile>@<remote>`; a remote is one line of the Hermes settings: `<name> <ssh destination> <working folder>`.
 */
export interface HermesRemote {
  readonly name: string;
  /** What `ssh` connects to: `user@host` or a `~/.ssh/config` alias. */
  readonly ssh: string;
  /** Absolute folder on the box the Bot's sessions run in (its copy of the vault). */
  readonly cwd: string;
}

export interface HermesProfileTarget {
  /** The profile on the machine that runs it. */
  readonly profile: string;
  /** Null: this machine. */
  readonly remote: HermesRemote | null;
}

const REMOTE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

export function parseHermesRemotes(text: string): HermesRemote[] {
  const remotes: HermesRemote[] = [];
  for (const line of text.split('\n')) {
    const [name, ssh, cwd, ...rest] = line.trim().split(/\s+/);
    if (!name || name.startsWith('#') || rest.length > 0) continue;
    // `-` would let a destination smuggle ssh options.
    if (!REMOTE_NAME_PATTERN.test(name) || !ssh || ssh.startsWith('-') || !cwd?.startsWith('/')) continue;
    if (!remotes.some(remote => remote.name === name)) remotes.push({ name, ssh, cwd });
  }
  return remotes;
}

/** `text` with a line for this box: its existing line with the new folder, or a new one named after its host. */
export function withHermesRemote(text: string, ssh: string, cwd: string): { remote: HermesRemote; text: string } {
  const remotes = parseHermesRemotes(text);
  const known = remotes.find(remote => remote.ssh === ssh);
  const host = ssh.slice(ssh.lastIndexOf('@') + 1).split('.')[0].replace(/[^A-Za-z0-9_-]/g, '').replace(/^[_-]+/, '').slice(0, 24);
  let name = known?.name ?? (/[A-Za-z]/.test(host) ? host : 'server');
  for (let n = 2; !known && remotes.some(remote => remote.name === name); n++) name = `${name.replace(/-\d+$/, '')}-${n}`;
  const line = `${name} ${ssh} ${cwd}`;
  const [remote] = parseHermesRemotes(line);
  if (!remote) throw new Error('Enter an SSH address such as root@203.0.113.7 and a folder path without spaces, such as ~/vault.');
  const lines = text.split('\n').filter(entry => entry.trim());
  const at = known ? lines.findIndex(entry => parseHermesRemotes(entry)[0]?.name === known.name) : -1;
  if (at < 0) lines.push(line);
  else lines[at] = line;
  return { remote, text: lines.join('\n') };
}

export function remoteProfileKey(profile: string, remote: HermesRemote): string {
  return `${profile}@${remote.name}`;
}

/** Splits a profile key; throws for a remote that is no longer in settings rather than running the Bot here. */
export function resolveHermesProfile(key: string, remotesText: string): HermesProfileTarget {
  const at = key.lastIndexOf('@');
  if (at < 0) return { profile: key, remote: null };
  const name = key.slice(at + 1);
  const remote = parseHermesRemotes(remotesText).find(candidate => candidate.name === name);
  if (!remote) throw new Error(`The server "${name}" is not connected. Connect it under Settings → Obssistant → Hermes.`);
  return { profile: key.slice(0, at), remote };
}

const SSH_OPTIONS = [
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=15',
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=3',
];

/**
 * Every call shares one SSH connection per box (the first call opens it; it lingers 10 minutes after the last), so a
 * call costs Hermes' own start-up rather than a new handshake. A dead socket just falls back to a fresh connection.
 */
const SSH_SHARED_OPTIONS = [
  '-o', 'ControlMaster=auto',
  '-o', 'ControlPath=~/.ssh/obssistant-%C',
  '-o', 'ControlPersist=600',
];

/** Hermes' installer puts it in `~/.local/bin`, which only login shells look in; a command over `ssh` runs in neither. */
export const REMOTE_PATH = '"$PATH:$HOME/.local/bin"';

/** `ssh` arguments that run `words` on the remote, each word quoted for its login shell; `env` is set for it. */
export function buildSshArgs(
  remote: HermesRemote,
  words: readonly string[],
  env: Readonly<Record<string, string>> = {},
  tty = false,
): string[] {
  const assignments = Object.entries(env).map(([key, value]) => `${key}=${shellQuote(value)}`);
  const remoteCommand = ['exec', 'env', `PATH=${REMOTE_PATH}`, ...assignments, ...words.map(shellQuote)].join(' ');
  return [tty ? '-t' : '-T', ...SSH_OPTIONS, ...SSH_SHARED_OPTIONS, remote.ssh, '--', remoteCommand];
}

/**
 * `ssh` arguments that run `words` on the remote and, for as long as they run, forward `localPort` here to `remotePort`
 * on its loopback. It has its own connection: a forward opened through the shared one would outlive this process.
 */
export function buildSshTunnelArgs(
  remote: HermesRemote,
  localPort: number,
  remotePort: number,
  words: readonly string[],
): string[] {
  return [
    '-T', ...SSH_OPTIONS,
    '-o', 'ControlPath=none',
    '-o', 'ExitOnForwardFailure=yes',
    '-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
    remote.ssh, '--', ['exec', 'env', `PATH=${REMOTE_PATH}`, ...words.map(shellQuote)].join(' '),
  ];
}

/** A POSIX shell word: single-quoted unless it is plainly safe. */
export function shellQuote(word: string): string {
  return /^[\w./@:+-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}
