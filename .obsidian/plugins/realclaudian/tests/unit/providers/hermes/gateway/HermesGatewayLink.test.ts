import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { HermesGatewayLink, leaseHermesGatewayLink } from '@/providers/hermes/gateway/HermesGatewayLink';

// The real one puts the login shell's PATH, with the real ssh, first.
vi.mock('@/providers/hermes/runtime/HermesRuntimeEnvironment', () => ({ buildHermesRuntimeEnv: () => ({ ...process.env }) }));

/** Gives one ticket, then ends like an idle `tickets --serve`: its output closes while `ssh` stays up for the open sockets. */
const FAKE_SSH = `#!/bin/sh
case "$*" in
  *attach*) echo '{"state":"ready","endpoint":{"api_origin":"http://127.0.0.1:9120","runtime_protocol":1,"capabilities":["session-authority-v1"]}}';;
  *) echo '{"type":"hello"}'; read -r line; echo '{"id":1,"ok":true,"ticket":"T1"}'; exec >&-; exec sleep 30;;
esac
`;

it.skipIf(process.platform === 'win32')('opens a new link once an idle one stops giving tickets, though its ssh is still up', async () => {
  const bin = await mkdtemp(join(tmpdir(), 'fake-ssh-'));
  onTestFinished(() => rm(bin, { recursive: true }));
  await writeFile(join(bin, 'ssh'), FAKE_SSH, { mode: 0o755 });
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const openLink = vi.fn(HermesGatewayLink.open);
  const lease = () => leaseHermesGatewayLink({ cwd: '/v', name: 'vps', ssh: 'root@idle-vps' }, openLink);

  const first = await lease();
  await expect(first.link.ticket()).resolves.toBe('T1');
  await vi.waitFor(() => expect(first.link.isAlive()).toBe(false), 10_000);
  await expect(first.link.ticket()).rejects.toThrow('Hermes transport closed');

  const second = await lease();
  expect(openLink).toHaveBeenCalledTimes(2);
  await expect(second.link.ticket()).resolves.toBe('T1');
  await Promise.all([first.link.close(), second.link.close()]);
}, 30_000);
