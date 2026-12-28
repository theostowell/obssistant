// @test-ci {"native":true}
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { buildServerSetupCommand } from '@/providers/hermes/runtime/hermesServerSetup';

/** The user's terminal and a blank server, as two home folders: `ssh` runs its command in the server's. */
async function machines() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hermes-setup-'));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const [bin, laptop, server] = ['bin', 'laptop', 'server'].map(name => path.join(root, name));
  for (const folder of [bin, laptop, server]) await fs.mkdir(folder);
  const command = (name: string, script: string) => fs.writeFile(path.join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const log = path.join(root, 'log');
  // Signing in works once a key was copied; `-t` is the session the user sees.
  await command('ssh', `
if [ "$1" = -t ]; then HOME='${server}' exec sh -c "$3"; fi
[ -f '${server}/authorized' ]`);
  await command('ssh-keygen', `echo keygen >> '${log}'; mkdir -p ~/.ssh; touch ~/.ssh/id_ed25519.pub`);
  await command('ssh-copy-id', `echo "copy-id $1" >> '${log}'; [ -f ~/.ssh/id_ed25519.pub ] && touch '${server}/authorized'`);
  await command('git', 'exit 0');
  await command('hermes-stand-in', `
echo "hermes $*" >> '${log}'
case "$*" in
  "config get model.default") [ -f ~/model ] ;;
  model) touch ~/model ;;
esac`);
  // The installer, piped into bash: it puts Hermes where the real one does.
  await command('curl', `echo 'echo "install $*" >> "${log}"; mkdir -p ~/.local/bin; cp "${bin}/hermes-stand-in" ~/.local/bin/hermes'`);
  const run = (line: string) => spawnSync('sh', ['-c', line], {
    encoding: 'utf8', env: { HOME: laptop, PATH: `${bin}:/usr/bin:/bin` },
  });
  const takeLog = async () => {
    const lines = (await fs.readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean);
    await fs.rm(log, { force: true });
    return lines;
  };
  return { run, server, takeLog };
}

describe.skipIf(process.platform === 'win32')('Hermes server setup command', () => {
  it('takes a blank server to a working Hermes, and changes nothing when run again', async () => {
    const { run, server, takeLog } = await machines();
    const line = buildServerSetupCommand('root@203.0.113.7', "~/it's-notes");

    const first = run(line);
    expect(first).toMatchObject({ status: 0 });
    expect(first.stdout).toContain('Your server is ready');
    expect(await takeLog()).toEqual([
      'keygen',
      'copy-id root@203.0.113.7',
      'install --skip-browser --non-interactive',
      'hermes gateway tickets --help',
      'hermes config get model.default',
      'hermes model',
      'hermes gateway install --if-missing --start-on-login --start-now',
    ]);
    const note = path.join(server, "it's-notes", 'Note.md');
    await fs.writeFile(note, 'Kept');

    expect(run(line)).toMatchObject({ status: 0 });
    expect(await takeLog()).toEqual(['hermes gateway tickets --help', 'hermes config get model.default']);
    expect(await fs.readFile(note, 'utf8')).toBe('Kept');
  });

  it('refuses an address that is an ssh option', () => {
    expect(() => buildServerSetupCommand('-oProxyCommand=x', '~/vault')).toThrow('SSH address');
  });
});
