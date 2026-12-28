import { REMOTE_PATH, shellQuote, withHermesRemote } from './HermesRemote';

/** The official installer, with the browser tools skipped so a lean install stays well under 1 GB. */
export const HERMES_LEAN_INSTALL_COMMAND =
  'curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash -s -- --skip-browser';

/**
 * Runs on this computer: lets it sign in to the server ($1) without a password, which every later connection needs,
 * then runs the server's part ($2) there. No single quotes, so it stays readable once quoted.
 */
const LOCAL_SCRIPT = [
  'ssh -o BatchMode=yes -o ConnectTimeout=15 "$1" true 2>/dev/null',
  '|| { { ls ~/.ssh/id_*.pub >/dev/null 2>&1 || ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519; } && ssh-copy-id "$1"; }',
  '&& ssh -t "$1" "$2"',
].join(' ');

/**
 * Runs on the server: makes the vault's folder ($1), installs Hermes, updates one without the gateway Obssistant talks
 * to, and asks for a model. What is already there is left alone, so running it again is safe.
 */
const SERVER_SCRIPT = [
  `export PATH=${REMOTE_PATH};`,
  'dir=$1; case "$dir" in "~/"*) dir=$HOME/${dir#??};; esac;',
  'mkdir -p "$dir" || exit 1;',
  'if ! command -v hermes >/dev/null; then',
  'if ! command -v git >/dev/null || ! command -v curl >/dev/null; then',
  'as=; [ "$(id -u)" = 0 ] || as=sudo;',
  '$as apt-get update && $as apt-get install -y git curl || { echo "Install git and curl on the server, then run this again."; exit 1; };',
  'fi;',
  `${HERMES_LEAN_INSTALL_COMMAND} --non-interactive; command -v hermes >/dev/null || exit 1;`,
  'new=1;',
  'fi;',
  'hermes gateway tickets --help >/dev/null 2>&1 || hermes update || exit 1;',
  'hermes config get model.default >/dev/null 2>&1 || hermes model || exit 1;',
  // Best effort: chats start the gateway themselves; the service also brings it back after a reboot.
  '[ -z "$new" ] || hermes gateway install --if-missing --start-on-login --start-now </dev/null || true;',
  'echo; echo "Your server is ready. Go back to Obsidian and choose Connect."',
].join(' ');

/** One line for the user's terminal that gets a server ready for `connectServer`, from nothing but an SSH address. */
export function buildServerSetupCommand(ssh: string, folder: string): string {
  // Rejects an address that would smuggle ssh options.
  const { remote } = withHermesRemote('', ssh, '/');
  const onServer = ['sh', '-c', SERVER_SCRIPT, 'sh', folder].map(shellQuote).join(' ');
  return ['sh', '-c', LOCAL_SCRIPT, 'sh', remote.ssh, onServer].map(shellQuote).join(' ');
}
