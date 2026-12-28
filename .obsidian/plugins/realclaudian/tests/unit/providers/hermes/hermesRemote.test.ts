import {
  buildSshArgs,
  buildSshTunnelArgs,
  parseHermesRemotes,
  resolveHermesProfile,
  withHermesRemote,
} from '@/providers/hermes/runtime/HermesRemote';

const REMOTES = 'vps root@box.ts.net /root/vault\n# lab me@lab /srv\nbad -oProxyCommand=x /tmp\nrel host vault';

describe('Hermes remotes', () => {
  it('keeps only well-formed lines', () => {
    expect(parseHermesRemotes(REMOTES)).toEqual([{ name: 'vps', ssh: 'root@box.ts.net', cwd: '/root/vault' }]);
  });

  it('splits remote profile keys and leaves local ones alone', () => {
    expect(resolveHermesProfile('writer@vps', REMOTES)).toEqual({
      profile: 'writer',
      remote: { name: 'vps', ssh: 'root@box.ts.net', cwd: '/root/vault' },
    });
    expect(resolveHermesProfile('obssistant', REMOTES)).toEqual({ profile: 'obssistant', remote: null });
    expect(() => resolveHermesProfile('x@gone', REMOTES)).toThrow('gone');
  });

  it('quotes the remote command and its environment for the login shell', () => {
    const [remote] = parseHermesRemotes(REMOTES);
    const args = buildSshArgs(remote!, ['hermes', '-p', 'default', 'acp'], { REQ: '{"op":"it\'s"}' });
    expect(args.slice(-3)).toEqual(['root@box.ts.net', '--', `exec env PATH="$PATH:$HOME/.local/bin" REQ='{"op":"it'\\''s"}' hermes -p default acp`]);
    expect(args[0]).toBe('-T');
  });

  it('forwards a loopback port for as long as its command runs, on its own connection', () => {
    const [remote] = parseHermesRemotes(REMOTES);
    const args = buildSshTunnelArgs(remote, 5001, 9120, ['hermes', 'gateway', 'tickets']);
    expect(args).toEqual(expect.arrayContaining(['ControlPath=none', 'ExitOnForwardFailure=yes', '127.0.0.1:5001:127.0.0.1:9120']));
    expect(args.slice(-3)).toEqual(['root@box.ts.net', '--', 'exec env PATH="$PATH:$HOME/.local/bin" hermes gateway tickets']);
  });

  it('adds a server under a free name, and changes the folder of one it knows', () => {
    const added = withHermesRemote(REMOTES, 'me@vps.other.net', '/srv/vault');
    expect(added.remote).toEqual({ name: 'vps-2', ssh: 'me@vps.other.net', cwd: '/srv/vault' });
    expect(added.text.split('\n').slice(0, -1)).toEqual(REMOTES.split('\n'));
    expect(withHermesRemote(added.text, 'root@box.ts.net', '/new').text.split('\n')[0]).toBe('vps root@box.ts.net /new');
    expect(withHermesRemote('', '100.64.0.1', '/v').remote.name).toBe('server');
    expect(() => withHermesRemote('', '-oProxyCommand=x', '/v')).toThrow('SSH address');
    expect(() => withHermesRemote('', 'box', 'vault')).toThrow('SSH address');
  });
});
