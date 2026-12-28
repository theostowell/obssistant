import { OwnedProbeRegistry } from '@/core/providers/metadata/OwnedProbeRegistry';
import { ProviderTransitionFence } from '@/core/providers/metadata/ProviderTransitionFence';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';
import type { ChatMessage, SlashCommand } from '@/core/types';
import { t } from '@/i18n/i18n';
import { type ACPSessionNotification, normalizeACPAvailableCommands } from '@/providers/acp';

import { filterHermesCommands } from '../commands/HermesCommandCatalog';
import { DENY_HERMES_PERMISSION, type HermesConnection } from '../execution/HermesNativeConnection';
import { openHermesConnection } from '../execution/openHermesConnection';
import { buildHermesHistoryMessages } from '../history/hermesHistoryReplay';
import { type HermesModel, readHermesSessionModels } from '../models';

const ABORT_MESSAGE = 'Hermes probe aborted';
const DISPOSED_MESSAGE = 'Hermes is unavailable.';
/** Hermes may start its gateway first, which takes several seconds on a cold start. */
const PROBE_TIMEOUT_MS = 60_000;
/** Hermes publishes commands in a notification shortly after `session/new` returns. */
const COMMANDS_WAIT_MS = 3_000;

export interface HermesMetadata {
  readonly commands: SlashCommand[];
  readonly currentModelId: string | null;
  readonly models: HermesModel[];
}

/**
 * Short-lived connections (`hermes acp` here, a socket to a server's gateway) for work outside a chat turn: reading a session's transcript, forking it, and
 * discovering commands and models. Hermes' gateway owns every session, so these only attach to it.
 */
export class HermesProbe {
  private disposeFlight: Promise<void> | null = null;
  private readonly metadataFlights = new Map<string, Promise<HermesMetadata>>();
  private readonly probes = new OwnedProbeRegistry<HermesConnection>({
    abortMessage: ABORT_MESSAGE,
    dispose: native => native.shutdown(),
    unavailableError: () => new Error(DISPOSED_MESSAGE),
  });
  private readonly transitionFence = new ProviderTransitionFence({ abortMessage: ABORT_MESSAGE });

  constructor(private readonly host: ProviderRuntimeHost) {}

  /**
   * The session's transcript as Hermes replays it on load; a session Hermes no longer has rejects. `profile` is the
   * session's own profile, else the connected one.
   */
  readHistory(sessionId: string, cwd: string, profile?: string, signal?: AbortSignal): Promise<ChatMessage[]> {
    return this.#run(cwd, signal, profile, async native => {
      const updates: ACPSessionNotification['update'][] = [];
      const unsubscribe = native.onNotification(notification => {
        if (notification.sessionId === sessionId) updates.push(notification.update);
      });
      try {
        await native.loadSession({ cwd: native.targetCwd, mcpServers: [], sessionId });
        return buildHermesHistoryMessages(sessionId, updates);
      } finally {
        unsubscribe();
      }
    });
  }

  /** Copies the whole session; Hermes takes no fork point, so the fork ends where the source ends now. */
  fork(sourceSessionId: string, cwd: string, profile?: string): Promise<string> {
    return this.#run(cwd, undefined, profile, async (native, initialized) => {
      if (!initialized.agentCapabilities?.sessionCapabilities?.fork) {
        throw new Error(t('chat.fork.errorCLIOutdated', { cli: 'hermes' }));
      }
      const child = await native.forkSession({ cwd: native.targetCwd, mcpServers: [], sessionId: sourceSessionId });
      if (!child.sessionId?.trim() || child.sessionId === sourceSessionId) {
        throw new Error(t('chat.fork.errorInvalidFork'));
      }
      return child.sessionId;
    });
  }

  /** Models from a session that is never prompted; returns as soon as `session/new` answers without waiting for commands. */
  loadModels(signal?: AbortSignal, profile?: string): Promise<Pick<HermesMetadata, 'currentModelId' | 'models'>> {
    return this.#run(this.host.workingDirectory ?? process.cwd(), signal, profile?.trim() || undefined, async native => {
      const response = await native.newSession({ cwd: native.targetCwd, mcpServers: [] });
      return readHermesSessionModels(response.configOptions);
    });
  }

  /**
   * Commands and models from a session that is never prompted. Hermes lists only sessions with messages, so discovery
   * leaves no visible conversation behind. Concurrent callers for the same profile share one probe.
   */
  loadMetadata(signal?: AbortSignal, profile?: string): Promise<HermesMetadata> {
    const key = profile?.trim() || '';
    let flight = this.metadataFlights.get(key);
    if (!flight) {
      flight = this.#run(this.host.workingDirectory ?? process.cwd(), undefined, key || undefined, native => this.#readMetadata(native));
      this.metadataFlights.set(key, flight);
      const clear = () => { if (this.metadataFlights.get(key) === flight) this.metadataFlights.delete(key); };
      flight.then(clear, clear);
    }
    return raceAbort(flight, signal);
  }

  beginEnvironmentTransition(): void {
    this.transitionFence.beginTransition();
  }

  endEnvironmentTransition(): void {
    this.transitionFence.endTransition();
  }

  quiesceForEnvironmentChange(): Promise<void> {
    return this.probes.quiesce();
  }

  dispose(): Promise<void> {
    if (this.disposeFlight) return this.disposeFlight;
    this.transitionFence.dispose();
    this.disposeFlight = this.probes.dispose();
    return this.disposeFlight;
  }

  async #readMetadata(native: HermesConnection): Promise<HermesMetadata> {
    let resolveCommands!: (commands: SlashCommand[]) => void;
    const commandsReceived = new Promise<SlashCommand[]>(resolve => { resolveCommands = resolve; });
    let sessionId: string | null = null;
    const pending: ACPSessionNotification[] = [];
    const accept = (notification: ACPSessionNotification) => {
      if (notification.update.sessionUpdate === 'available_commands_update' && notification.sessionId === sessionId) {
        resolveCommands(filterHermesCommands(normalizeACPAvailableCommands(notification.update.availableCommands)));
      }
    };
    const unsubscribe = native.onNotification(notification => {
      if (sessionId) accept(notification);
      else pending.push(notification);
    });
    try {
      const response = await native.newSession({ cwd: native.targetCwd, mcpServers: [] });
      sessionId = response.sessionId;
      pending.splice(0).forEach(accept);
      let timer: number | undefined;
      const commands = await Promise.race([
        commandsReceived,
        new Promise<SlashCommand[]>(resolve => { timer = window.setTimeout(() => resolve([]), COMMANDS_WAIT_MS); }),
      ]).finally(() => window.clearTimeout(timer));
      return { commands, ...readHermesSessionModels(response.configOptions) };
    } finally {
      unsubscribe();
    }
  }

  async #run<T>(
    cwd: string,
    callerSignal: AbortSignal | undefined,
    profile: string | undefined,
    query: (native: HermesConnection, initialized: Awaited<ReturnType<HermesConnection['initialize']>>) => Promise<T>,
  ): Promise<T> {
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, AbortSignal.timeout(PROBE_TIMEOUT_MS)])
      : AbortSignal.timeout(PROBE_TIMEOUT_MS);
    if (this.transitionFence.isUnavailable() && !await this.transitionFence.waitUntilAvailable(signal)) {
      throw new Error(DISPOSED_MESSAGE);
    }
    let initialized: Awaited<ReturnType<HermesConnection['initialize']>> | null = null;
    return this.probes.run({
      create: async ownedSignal => {
        const native = await openHermesConnection(this.host, {
          cwd, profile, replayHistory: true, requestPermission: DENY_HERMES_PERMISSION,
        });
        ownedSignal.throwIfAborted();
        return native;
      },
      initialize: async native => { initialized = await native.initialize(); },
      query: native => query(native, initialized!),
    }, signal);
  }
}

async function raceAbort<T>(flight: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return flight;
  if (signal.aborted) throw new Error(ABORT_MESSAGE);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error(ABORT_MESSAGE));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([flight, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort!);
  }
}
