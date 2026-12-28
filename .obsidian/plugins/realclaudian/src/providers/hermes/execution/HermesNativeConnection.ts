import type { TargetLaunchSpec } from '@/core/process/execution-target/types';
import {
  type ACPClientConnection,
  type ACPForkSessionRequest,
  type ACPForkSessionResponse,
  type ACPInitializeResponse,
  type ACPLoadSessionRequest,
  type ACPLoadSessionResponse,
  ACPNativeProcess,
  type ACPNewSessionRequest,
  type ACPNewSessionResponse,
  type ACPPromptRequest,
  type ACPPromptResponse,
  type ACPRequestPermissionRequest,
  type ACPRequestPermissionResponse,
  type ACPSessionNotification,
  type ACPSetSessionConfigOptionRequest,
  type ACPSetSessionConfigOptionResponse,
} from '@/providers/acp';

/** A question Hermes asks during a turn; free text is always a valid answer. */
export interface HermesQuestion {
  readonly choices: readonly string[];
  readonly multiSelect: boolean;
  readonly question: string;
}

export interface HermesConnectionHandlers {
  /** `signal` aborts when the approval was answered elsewhere. */
  readonly requestPermission: (
    request: ACPRequestPermissionRequest,
    signal?: AbortSignal,
  ) => Promise<ACPRequestPermissionResponse>;
  /** Null: the user skipped it; undefined: nobody answered here. Only a remote gateway asks (`hermes acp` can't). */
  readonly askQuestion?: (question: HermesQuestion, signal: AbortSignal) => Promise<string | string[] | null | undefined>;
}

export interface HermesNativeConnectionOptions extends HermesConnectionHandlers {
  readonly launch: TargetLaunchSpec;
  readonly version: string;
}

/** A viewer of one profile's sessions, through `hermes acp` here or a server's gateway (`HermesGatewayConnection`). */
export type HermesConnection = Pick<
  HermesNativeConnection,
  | 'cancel' | 'forkSession' | 'initialize' | 'isAlive' | 'loadSession' | 'newSession' | 'onClose' | 'onNotification'
  | 'prompt' | 'setConfigOption' | 'shutdown' | 'targetCwd'
>;

/** Answers every approval a probe or history read is asked for: those connections never run a turn. */
export const DENY_HERMES_PERMISSION = async (): Promise<ACPRequestPermissionResponse> => ({ outcome: { outcome: 'cancelled' } });

/**
 * One `hermes acp` process and its ACP client. The process is a viewer of the profile's gateway, which owns sessions,
 * execution and history; ending the process never ends a session.
 */
export class HermesNativeConnection {
  /** The folder its sessions run in, on the machine that runs them. */
  readonly targetCwd: string;
  private readonly listeners = new Set<(notification: ACPSessionNotification) => void>();
  private readonly native: ACPNativeProcess;

  constructor(options: HermesNativeConnectionOptions) {
    this.targetCwd = options.launch.targetCwd;
    this.native = new ACPNativeProcess({
      launch: {
        args: options.launch.args,
        command: options.launch.command,
        cwd: options.launch.spawnCwd,
        env: options.launch.env,
        windowsVerbatimArguments: options.launch.windowsVerbatimArguments,
      },
      version: options.version,
      delegate: {
        onSessionNotification: notification => {
          for (const listener of this.listeners) listener(notification);
        },
        requestPermission: request => options.requestPermission(request),
      },
    });
  }

  private get client(): ACPClientConnection {
    return this.native.client;
  }

  initialize(): Promise<ACPInitializeResponse> {
    return this.client.initialize();
  }

  newSession(request: ACPNewSessionRequest): Promise<ACPNewSessionResponse> {
    return this.client.newSession(request);
  }

  /** Attaches to a stored session; Hermes replays its transcript as `session/update`s before answering. */
  loadSession(request: ACPLoadSessionRequest): Promise<ACPLoadSessionResponse> {
    return this.client.loadSession(request);
  }

  forkSession(request: ACPForkSessionRequest): Promise<ACPForkSessionResponse> {
    return this.client.forkSession(request);
  }

  setConfigOption(request: ACPSetSessionConfigOptionRequest): Promise<ACPSetSessionConfigOptionResponse> {
    return this.client.setConfigOption(request);
  }

  prompt(request: ACPPromptRequest): Promise<ACPPromptResponse> {
    return this.client.prompt(request);
  }

  cancel(sessionId: string): void {
    this.client.cancel({ sessionId });
  }

  isAlive(): boolean {
    return this.native.isAlive();
  }

  onClose(listener: (error?: Error) => void): () => void {
    return this.native.onClose(listener);
  }

  onNotification(listener: (notification: ACPSessionNotification) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  shutdown(): Promise<void> {
    return this.native.shutdown(() => this.listeners.clear());
  }
}
