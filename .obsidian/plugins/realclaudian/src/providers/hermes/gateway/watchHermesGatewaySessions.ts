import type { HermesRemote } from '../runtime/HermesRemote';
import { HermesGatewayClient } from './HermesGatewayClient';

const RETRY_MS = 30_000;
/** Everything is read again this often even without a signal, in case one was missed. */
const BACKSTOP_TICKS = 10;

type WatchClient = Pick<HermesGatewayClient, 'close' | 'isAlive' | 'onClose' | 'onEvent'>;

interface Watcher {
  readonly onChange: () => void;
  readonly profile: string;
}

/** One socket per box, whatever the number of its Bots: the gateway tells every viewer which profiles changed. */
class RemoteSessionWatch {
  readonly watchers = new Set<Watcher>();
  private client: WatchClient | null = null;
  private connecting = false;
  private stopped = false;
  private ticks = 0;
  private readonly timer: number;

  constructor(private readonly remote: HermesRemote, private readonly open: (remote: HermesRemote) => Promise<WatchClient>) {
    this.timer = window.setInterval(() => {
      if (!this.client?.isAlive()) void this.#connect();
      else if (++this.ticks % BACKSTOP_TICKS === 0) this.#fire(null);
    }, RETRY_MS);
    void this.#connect();
  }

  stop(): void {
    this.stopped = true;
    window.clearInterval(this.timer);
    this.client?.close();
  }

  async #connect(): Promise<void> {
    if (this.connecting) return;
    this.connecting = true;
    try {
      const client = await this.open(this.remote);
      if (this.stopped) {
        client.close();
        return;
      }
      this.client = client;
      client.onEvent(event => {
        if (event.type !== 'sessions.changed') return;
        const { full_refresh: isFull, profiles } = event.payload;
        this.#fire(!isFull && Array.isArray(profiles) ? profiles : null);
      });
      // Whatever changed while nothing was listening.
      this.#fire(null);
    } catch {
      // The box is unreachable; the next tick tries again.
    } finally {
      this.connecting = false;
    }
  }

  /** Null: any profile may have changed. */
  #fire(profiles: readonly unknown[] | null): void {
    for (const watcher of [...this.watchers]) {
      if (!profiles || profiles.includes(watcher.profile)) watcher.onChange();
    }
  }
}

const watches = new Map<string, RemoteSessionWatch>();

/** Calls `onChange` whenever the profile's sessions on the box may have changed, from any app; returns the unsubscribe. */
export function watchHermesGatewaySessions(
  remote: HermesRemote,
  profile: string,
  onChange: () => void,
  open: (remote: HermesRemote) => Promise<WatchClient> = box => HermesGatewayClient.open(box),
): () => void {
  const watch = watches.get(remote.ssh) ?? new RemoteSessionWatch(remote, open);
  watches.set(remote.ssh, watch);
  const watcher: Watcher = { onChange, profile };
  watch.watchers.add(watcher);
  return () => {
    if (!watch.watchers.delete(watcher) || watch.watchers.size > 0) return;
    watch.stop();
    if (watches.get(remote.ssh) === watch) watches.delete(remote.ssh);
  };
}
