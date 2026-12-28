import type { ChildProcessWithoutNullStreams } from 'node:child_process';

import { createNativeRPCPeer } from '@test/helpers/providers/NativeRPCTestProcess';

import type {
  ACPPromptRequest,
  ACPSessionConfigOption,
  ACPSetSessionConfigOptionRequest,
} from '@/providers/acp';

/** One Hermes profile's own store: its sessions and the models of the providers it is signed in to. */
export interface HermesProfileStore {
  readonly sessions: Set<string>;
  /** Sessions Hermes Desktop started, which take no editor MCP servers. */
  desktopSessions?: Set<string>;
  readonly models: readonly string[];
  model: string;
}

/** Several Hermes profiles on one machine; each `hermes -p <name> acp` process sees only its profile's store. */
export class HermesProfiles {
  readonly stores = new Map<string, HermesProfileStore>();
  private nextSession = 0;

  add(profile: string, models: readonly string[], sessions: readonly string[] = []): HermesProfileStore {
    const store: HermesProfileStore = { sessions: new Set(sessions), models, model: models[0] };
    this.stores.set(profile, store);
    return store;
  }

  newSessionId(profile: string): string {
    return `${profile}-session-${++this.nextSession}`;
  }
}

/**
 * `hermes [-p <profile>] acp` peer. Hermes' gateway keeps each profile's sessions in that profile's own database, so a
 * session of another profile is not found; a model the profile's providers don't offer is refused. Prompts end their
 * turn at once.
 */
export class HermesNativeProcess {
  readonly child: ChildProcessWithoutNullStreams;
  /** `''` when launched without `-p`, which Hermes reads as its active profile. */
  readonly profile: string;
  readonly loadRequests: string[] = [];
  /** How many MCP servers each accepted load carried. */
  readonly loadMcpServers: number[] = [];
  readonly configRequests: ACPSetSessionConfigOptionRequest[] = [];
  readonly prompts: ACPPromptRequest[] = [];

  constructor(args: readonly string[], profiles: HermesProfiles, activeProfile: string) {
    const flag = args.indexOf('-p');
    this.profile = flag >= 0 ? args[flag + 1] : '';
    const store = () => {
      const found = profiles.stores.get(this.profile || activeProfile);
      if (!found) throw new Error(`Profile '${this.profile}' does not exist.`);
      return found;
    };
    this.child = createNativeRPCPeer(async (method, params) => {
      switch (method) {
        case 'initialize':
          return {
            agentCapabilities: { loadSession: true, promptCapabilities: {}, sessionCapabilities: { fork: {} } },
            authMethods: [],
            protocolVersion: 1,
          };
        case 'session/new': {
          const sessionId = profiles.newSessionId(this.profile || activeProfile);
          store().sessions.add(sessionId);
          return { configOptions: configOptions(store()), sessionId };
        }
        case 'session/load': {
          const sessionId = String(params.sessionId);
          this.loadRequests.push(sessionId);
          if (!store().sessions.has(sessionId)) throw new Error(`Session not found: ${sessionId}`);
          // Hermes' gateway accepts an editor's MCP servers only on a session an ACP launch started.
          if (store().desktopSessions?.has(sessionId) && (params.mcpServers as unknown[]).length) {
            throw { rpcError: { code: -32603, message: 'Internal error', data: { details: 'invalid_params' } } };
          }
          this.loadMcpServers.push((params.mcpServers as unknown[]).length);
          return { configOptions: configOptions(store()) };
        }
        case 'session/fork': {
          const sessionId = String(params.sessionId);
          if (!store().sessions.has(sessionId)) throw new Error(`Session not found: ${sessionId}`);
          const fork = profiles.newSessionId(this.profile || activeProfile);
          store().sessions.add(fork);
          return { configOptions: configOptions(store()), sessionId: fork };
        }
        case 'session/set_config_option': {
          const request = params as unknown as ACPSetSessionConfigOptionRequest;
          this.configRequests.push(request);
          if (request.configId === 'model') {
            if (!store().models.includes(String(request.value))) throw new Error(`Unknown model: ${String(request.value)}`);
            store().model = String(request.value);
          }
          return { configOptions: configOptions(store()) };
        }
        case 'session/prompt':
          this.prompts.push(params as unknown as ACPPromptRequest);
          return { stopReason: 'end_turn' };
        default:
          throw new Error('Unexpected native method: ' + method);
      }
    }).child;
  }
}

function configOptions(store: HermesProfileStore): ACPSessionConfigOption[] {
  return [
    {
      currentValue: store.model,
      id: 'model',
      name: 'Model',
      options: store.models.map(model => ({ name: model, value: model })),
      type: 'select',
    },
    {
      currentValue: 'ask',
      id: 'edit_approval_policy',
      name: 'Edit approval',
      options: ['ask', 'session', 'workspace_session'].map(value => ({ name: value, value })),
      type: 'select',
    },
  ];
}
