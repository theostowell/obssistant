import { createServer } from 'node:net';
import * as os from 'node:os';
import { createInterface } from 'node:readline';

import { ManagedStdioProcess } from '@/core/process/ManagedStdioProcess';

import { describeFailure, runHermesCommand } from '../runtime/hermesCommand';
import { buildSshArgs, buildSshTunnelArgs, type HermesRemote } from '../runtime/HermesRemote';
import { buildHermesRuntimeEnv } from '../runtime/HermesRuntimeEnvironment';

/** Starting the box's gateway from cold takes several seconds. */
const ATTACH_TIMEOUT_SECONDS = 45;
const HELLO_TIMEOUT_MS = 30_000;
const TICKET_TIMEOUT_MS = 15_000;
/** A link nobody uses stays open this long, so the next chat or read skips the handshake. */
const LINGER_MS = 120_000;
const RUNTIME_PROTOCOL = 1;
/** One gateway serves every profile of the box; a named profile never depends on which one is active there. */
const GATEWAY_COMMAND = ['hermes', '--profile', 'default', 'gateway'];

type TicketReply = { ok: true; ticket: string } | { ok: false; error: Error };

/**
 * The way to one box's Hermes gateway, as Hermes Desktop reaches it: `gateway attach` finds the gateway (starting it if
 * needed), then a single `ssh` process both forwards its loopback port here and runs `gateway tickets --serve`, which
 * mints the single-use ticket each WebSocket opens with. Nothing on the box listens beyond its own loopback for this.
 */
export class HermesGatewayLink {
  private readonly closeListeners = new Set<() => void>();
  private hasEnded = false;
  private nextId = 1;
  private readonly waiting = new Map<number, (reply: TicketReply) => void>();

  private constructor(
    /** The gateway's origin on this machine. */
    readonly origin: string,
    private readonly tunnel: ManagedStdioProcess,
  ) {}

  static async open(remote: HermesRemote): Promise<HermesGatewayLink> {
    const env = buildHermesRuntimeEnv('', 'ssh');
    const remotePort = await attachGateway(remote, env);
    const localPort = await freeLocalPort();
    const tunnel = new ManagedStdioProcess({
      args: buildSshTunnelArgs(remote, localPort, remotePort, [...GATEWAY_COMMAND, 'tickets', '--serve', '--json']),
      command: 'ssh',
      cwd: os.homedir(),
      env,
      stdinCloseGraceMs: 1_000,
    });
    const link = new HermesGatewayLink(`127.0.0.1:${localPort}`, tunnel);
    try {
      await link.#start(remote);
      return link;
    } catch (error) {
      await link.close();
      throw error;
    }
  }

  /** Whether it still gives tickets. Hermes ends `--serve` after 10 idle minutes, while `ssh` stays up for the sockets open through it. */
  isAlive(): boolean {
    return !this.hasEnded && this.tunnel.isAlive();
  }

  onClose(listener: () => void): void {
    this.closeListeners.add(listener);
  }

  /** A single-use credential for one WebSocket, valid for seconds. Never log it. */
  ticket(): Promise<string> {
    if (!this.isAlive()) return Promise.reject(new Error('Hermes transport closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(
        () => settle({ ok: false, error: new Error('The Hermes gateway did not answer in time.') }),
        TICKET_TIMEOUT_MS,
      );
      const settle = (reply: TicketReply): void => {
        window.clearTimeout(timer);
        this.waiting.delete(id);
        if (reply.ok) resolve(reply.ticket);
        else reject(reply.error);
      };
      this.waiting.set(id, settle);
      this.tunnel.stdin.write(`${JSON.stringify({ id, purpose: 'interactive' })}\n`);
    });
  }

  close(): Promise<void> {
    return this.tunnel.shutdown();
  }

  #end(): void {
    if (this.hasEnded) return;
    this.hasEnded = true;
    for (const settle of [...this.waiting.values()]) settle({ ok: false, error: new Error('Hermes transport closed') });
    for (const listener of this.closeListeners) listener();
  }

  #start(remote: HermesRemote): Promise<void> {
    return new Promise((resolve, reject) => {
      const failure = (fallback: string): Error =>
        new Error(describeFailure({ ok: false, stdout: '', stderr: this.tunnel.getStderrSnapshot() }, fallback));
      const timer = window.setTimeout(
        () => reject(failure(`${remote.name} did not open its Hermes gateway in time.`)),
        HELLO_TIMEOUT_MS,
      );
      this.tunnel.onExit(() => {
        window.clearTimeout(timer);
        reject(failure(`The connection to ${remote.name} closed.`));
        this.#end();
      });
      this.tunnel.onError(error => { window.clearTimeout(timer); reject(error); });
      this.tunnel.start();
      // A pipe the tunnel already closed fails asynchronously; its exit reports it.
      this.tunnel.stdin.on('error', () => undefined);
      createInterface({ input: this.tunnel.stdout }).on('close', () => this.#end()).on('line', (line) => {
        const message = parseRecord(line);
        if (message?.type === 'hello') {
          window.clearTimeout(timer);
          resolve();
        } else if (message?.type === 'error') {
          window.clearTimeout(timer);
          reject(new Error(readErrorMessage(message) || `${remote.name}'s Hermes gateway is not available.`));
        } else if (typeof message?.id === 'number') {
          this.waiting.get(message.id)?.(message.ok === true && typeof message.ticket === 'string'
            ? { ok: true, ticket: message.ticket }
            : { ok: false, error: new Error(readErrorMessage(message) || 'The Hermes gateway refused the connection.') });
        }
      });
    });
  }
}

export interface HermesGatewayLease {
  readonly link: HermesGatewayLink;
  release(): void;
  /** Releases a link that gives no tickets: the next lease opens a new one, and this one closes after its last user. */
  retire(): void;
}

interface SharedLink {
  readonly opening: Promise<HermesGatewayLink>;
  users: number;
  linger: number | undefined;
}

const shared = new Map<string, SharedLink>();

/** The box's link, shared by everything that talks to it; it closes a while after its last user releases it. */
export async function leaseHermesGatewayLink(
  remote: HermesRemote,
  open: (remote: HermesRemote) => Promise<HermesGatewayLink> = box => HermesGatewayLink.open(box),
): Promise<HermesGatewayLease> {
  const key = remote.ssh;
  let entry = shared.get(key);
  if (!entry) {
    const created: SharedLink = { opening: open(remote), users: 0, linger: undefined };
    const forget = (): void => {
      window.clearTimeout(created.linger);
      if (shared.get(key) === created) shared.delete(key);
    };
    created.opening.then(link => {
      link.onClose(forget);
      if (!link.isAlive()) forget();
    }, forget);
    shared.set(key, created);
    entry = created;
  }
  const held = entry;
  held.users++;
  window.clearTimeout(held.linger);
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    held.users--;
    if (held.users > 0) return;
    const close = (): void => { void held.opening.then(link => link.close()).catch(() => undefined); };
    if (shared.get(key) !== held) {
      close();
      return;
    }
    held.linger = window.setTimeout(() => {
      shared.delete(key);
      close();
    }, LINGER_MS);
  };
  const retire = (): void => {
    if (shared.get(key) === held) shared.delete(key);
    release();
  };
  try {
    return { link: await held.opening, release, retire };
  } catch (error) {
    release();
    throw error;
  }
}

/** Finds the box's gateway, starting it when it is not running; resolves its loopback port there. */
async function attachGateway(remote: HermesRemote, env: NodeJS.ProcessEnv): Promise<number> {
  const words = [...GATEWAY_COMMAND, 'attach', '--start', '--json', '--timeout', String(ATTACH_TIMEOUT_SECONDS)];
  const result = await runHermesCommand({
    args: buildSshArgs(remote, words),
    command: 'ssh',
    cwd: os.homedir(),
    env,
    timeoutMs: (ATTACH_TIMEOUT_SECONDS + 20) * 1000,
  });
  const verdict = parseRecord(result.stdout.trim().split('\n').at(-1) ?? '');
  if (!verdict) throw new Error(describeAttachFailure(remote, describeFailure(result, `Could not reach Hermes on ${remote.name}.`)));
  const endpoint = isRecord(verdict.endpoint) ? verdict.endpoint : null;
  // A gateway waiting for its turns to end before it restarts still takes viewers.
  const attachable = verdict.state === 'ready' || (verdict.state === 'draining' && verdict.reason_code === 'restart_wait');
  if (!attachable || !endpoint) {
    const reason = typeof verdict.message === 'string' ? verdict.message : typeof verdict.state === 'string' ? verdict.state : 'unknown';
    throw new Error(`Hermes' gateway on ${remote.name} is not ready: ${reason}`);
  }
  const capabilities = Array.isArray(endpoint.capabilities) ? endpoint.capabilities : [];
  if (endpoint.runtime_protocol !== RUNTIME_PROTOCOL || !capabilities.includes('session-authority-v1')) {
    throw new Error(`Hermes on ${remote.name} speaks a different gateway version. Update Hermes there and Obssistant here.`);
  }
  const port = Number(new URL(String(endpoint.api_origin)).port);
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Hermes' gateway on ${remote.name} did not report its port.`);
  return port;
}

function describeAttachFailure(remote: HermesRemote, message: string): string {
  if (/command not found|No such file|not found/i.test(message)) return `Hermes isn't installed on ${remote.name}, or its login shell can't run it.`;
  if (/Host key verification|Permission denied/i.test(message)) {
    return `SSH to ${remote.ssh} was refused. Run \`ssh ${remote.ssh}\` once in a terminal, then try again. ${message}`;
  }
  if (/unrecognized arguments|invalid choice/i.test(message)) return `Hermes on ${remote.name} is too old. Run \`hermes update\` there. ${message}`;
  return message;
}

function freeLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === 'object') resolve(address.port);
        else reject(new Error('No free local port.'));
      });
    });
  });
}

function readErrorMessage(message: Record<string, unknown>): string {
  return isRecord(message.error) && typeof message.error.message === 'string' ? message.error.message : '';
}

function parseRecord(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
