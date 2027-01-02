import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as path from 'node:path';

import { parseCompactCommand } from '@/core/commands/compactCommand';
import {
  buildContextFromHistory,
  buildPromptWithHistoryContext,
} from '@/core/prompt/historyContext';
import { appendContextFiles, appendExecutionContext } from '@/core/prompt/promptContext';
import { invokeSessionTool } from '@/core/session-tools/invokeSessionTool';
import { SESSION_TOOL_ROUTE_HEADER, type SessionToolRoute } from '@/core/session-tools/SessionToolEndpoint';
import { SESSION_TOOL_MCP_SERVER_NAME } from '@/core/session-tools/sessionToolMCP';
import { isSessionTool } from '@/core/tools/toolNames';
import {
  type ACPContentBlock,
  ACPInteractionController,
  type ACPMCPServer,
  ACPNativeOwnerSlot,
  type ACPPromptResponse,
  ACPRequestedTurn,
  type ACPRequestPermissionRequest,
  type ACPRequestPermissionResponse,
  type ACPSessionConfigOption,
  type ACPSessionNotification,
  allowACPPermission,
  buildACPUsageInfo,
  CANCELLED_ACP_PERMISSION_RESPONSE,
  normalizeACPAvailableCommands,
} from '@/providers/acp';

import {
  PendingInteractionLedger,
  type ProviderExecutionRequest,
  type ProviderExecutionRun,
  type ProviderExecutionSession,
  type ProviderSessionConfig,
  type ProviderSessionEvent,
  type ProviderSessionInvalidation,
  type ProviderSessionSnapshot,
  type ProviderSessionStatus,
  RequestedRunChannel,
  SessionSnapshotState,
} from '../../../core/execution';
import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import type { ProviderSessionBinding } from '../../../core/providers/types';
import type { ChatMessage, SlashCommand } from '../../../core/types';
import { filterHermesCommands } from '../commands/HermesCommandCatalog';
import { decodeHermesConfig } from '../config';
import { HermesGatewayClosedError } from '../gateway/HermesGatewayClient';
import {
  decodeHermesModelId,
  HERMES_EDIT_POLICY_CONFIG_ID,
  HERMES_MODEL_CONFIG_ID,
  HERMES_REASONING_CONFIG_ID,
  type HermesModel,
  readHermesConfigValue,
  readHermesReasoningLevels,
  readHermesSessionModels,
  withHermesConfigValue,
} from '../models';
import {
  createHermesToolStreamAdapter,
  normalizeHermesToolName,
  presentHermesToolUpdate,
} from '../normalization/hermesToolNormalization';
import { resolveHermesEditPolicy, shouldAutoApproveHermesPermission } from '../permissionModes';
import { parseHermesProviderState } from '../types';
import { describeHermesError, isHermesSessionMissing, readHermesErrorDetail } from './hermesErrors';
import type { HermesConnection, HermesQuestion } from './HermesNativeConnection';
import { openHermesConnection } from './openHermesConnection';

export interface HermesLiveModelSink {
  mergeLiveModels(models: HermesModel[], defaultModelId: string | null, profile?: string): Promise<unknown>;
}

export interface HermesExecutionSessionOptions {
  readonly modelSink?: HermesLiveModelSink;
  /** Deletes a stored session; an ephemeral session (title generation, Inline Edit) deletes its own when disposed. */
  readonly deleteSession?: (binding: ProviderSessionBinding) => Promise<void>;
}

interface ActiveExecution {
  readonly abortController: AbortController;
  /** Set once the run starts native work; cancelling before any prompt then retires the process. */
  nativeTouched: boolean;
  prompt: Promise<ACPPromptResponse> | null;
  readonly request: ProviderExecutionRequest;
  readonly run: RequestedRunChannel;
  /** Tool calls this run has streamed; updates for others (Hermes' edit-approval cards) are not shown. */
  readonly toolCallIds: Set<string>;
  readonly turn: ACPRequestedTurn;
}

interface NativeOwner {
  /** Latest filtered `available_commands_update` per native session; it can follow session capture. */
  readonly commandsBySession: Map<string, SlashCommand[]>;
  configOptions: ACPSessionConfigOption[];
  initialized: boolean;
  /** The session attached in this process. */
  loadedSessionId: string | null;
  readonly native: HermesConnection;
  unsubscribe: () => void;
}

const CANCEL_SETTLE_TIMEOUT_MS = 2_000;

/** Hermes has no system-prompt transport over ACP, so auxiliary requests carry their instructions in the prompt. */
const PASSIVE_TOOL_INSTRUCTION = [
  'Do not use any tools for this request.',
  'Answer only from information supplied directly in the prompt.',
].join(' ');

/**
 * One Claudian tab's Hermes session. Hermes' gateway owns the session, its persona (the profile's SOUL), memory and
 * skills; this process only attaches to it, so Claudian's main-agent system prompt is not delivered.
 */
export class HermesExecutionSession implements ProviderExecutionSession {
  readonly providerId = 'hermes' as const;
  readonly sessionInstanceId = randomUUID();

  private active: ActiveExecution | null = null;
  private cancellationFlight: Promise<void> | null = null;
  private disposalFlight: Promise<void> | null = null;
  private disposed = false;
  private nativeConversationContextEstablished: boolean;
  private readonly nativeSlot = new ACPNativeOwnerSlot<NativeOwner>(async (owner, wasCurrent) => {
    if (wasCurrent) owner.unsubscribe();
    await owner.native.shutdown();
  });
  private providerSessionId: string | undefined;
  private sessionToolRoute: Promise<SessionToolRoute> | null = null;
  private readonly interactionController: ACPInteractionController;
  private questionSequence = 0;
  private readonly questions: PendingInteractionLedger;
  private readonly state: SessionSnapshotState;

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly config: ProviderSessionConfig,
    private readonly options: HermesExecutionSessionOptions = {},
  ) {
    const providerState = parseHermesProviderState(config.resumeSeed?.providerState);
    // A fork already exists natively; it is loaded like a saved session.
    this.providerSessionId = config.resumeSeed?.providerSessionId ?? providerState.forkSessionId;
    this.state = new SessionSnapshotState({
      providerId: this.providerId,
      providerState: { ...providerState },
      readProviderSessionId: () => this.providerSessionId,
      sessionInstanceId: this.sessionInstanceId,
    });
    this.nativeConversationContextEstablished = Boolean(
      this.providerSessionId && providerState.nativeConversationContextEstablished !== false,
    );
    this.questions = new PendingInteractionLedger(config.interactionPort);
    this.interactionController = new ACPInteractionController({
      getTurnId: () => this.active?.run.turnId ?? null,
      interactionPort: config.interactionPort,
      presentPermission: request => {
        const name = normalizeHermesToolName(request.toolCall.title ?? 'tool');
        return { description: request.toolCall.title || name, toolName: name };
      },
      sessionInstanceId: this.sessionInstanceId,
    });
  }

  execute(request: ProviderExecutionRequest): ProviderExecutionRun {
    if (this.disposed) throw new Error('Hermes execution session is disposed.');
    if (this.active) throw new Error('Hermes execution session is already executing.');
    const run = new RequestedRunChannel({
      onCancel: source => { void this.#cancelRun(run, source === 'abort-signal' ? 'aborted' : 'cancelled'); },
      sessionInstanceId: this.sessionInstanceId,
    });
    const active: ActiveExecution = {
      abortController: new AbortController(),
      nativeTouched: false,
      prompt: null,
      request,
      run,
      toolCallIds: new Set(),
      turn: new ACPRequestedTurn({
        onAccept: () => {
          if (this.nativeConversationContextEstablished) return;
          this.#setNativeConversationContextEstablished(true);
          this.#updateSnapshot('executing');
          this.#emitCurrentSnapshot();
        },
        run,
        toolStreamAdapter: createHermesToolStreamAdapter(),
      }),
    };
    this.active = active;
    this.#updateSnapshot('executing');
    this.#emitCurrentSnapshot();
    run.attachAbortSignal(request.signal);
    if (!run.isCancellationRequested) void this.#performExecution(active);
    return run;
  }

  cancel(): void {
    this.active?.run.cancel();
  }

  getCommandSnapshot(): readonly SlashCommand[] | undefined {
    const sessionId = this.providerSessionId;
    const commands = sessionId ? this.nativeSlot.current?.commandsBySession.get(sessionId) : undefined;
    return commands?.map(command => ({ ...command }));
  }

  getSnapshot(): ProviderSessionSnapshot {
    return this.state.getSnapshot();
  }

  getStatus(): ProviderSessionStatus {
    return this.state.status;
  }

  onEvent(listener: (event: ProviderSessionEvent) => void): () => void {
    return this.state.onEvent(listener);
  }

  dispose(): Promise<void> {
    if (this.disposalFlight) return this.disposalFlight;
    this.disposed = true;
    this.disposalFlight = (async () => {
      try {
        const active = this.active;
        if (active) await this.#cancelRun(active.run, 'session-disposed');
        if (this.cancellationFlight) await this.cancellationFlight;
        await this.nativeSlot.shutdown();
      } finally {
        // Hermes persists every session, so one made for a single auxiliary request (title generation, Inline Edit)
        // would be listed as a chat in the vault and in Desktop. Deleted in the background; the caller has its result.
        const created = this.config.lifecycle === 'ephemeral' && !this.config.resumeSeed ? this.providerSessionId : undefined;
        if (created) void this.options.deleteSession?.({ sessionId: created }).catch(() => undefined);
        const route = await this.sessionToolRoute?.catch(() => null);
        route?.dispose();
        this.interactionController.dispose();
        this.state.clearListeners();
        this.#updateSnapshot('disposed');
      }
    })();
    return this.disposalFlight;
  }

  async #performExecution(active: ActiveExecution): Promise<void> {
    let unsubscribeClose: (() => void) | undefined;
    try {
      if (this.cancellationFlight) await this.cancellationFlight;
      if (this.#isCancellationRequested(active)) return;
      active.nativeTouched = true;
      const owner = await this.#ensureSession(active);
      if (this.#isCancellationRequested(active)) return;
      await this.#applyConfiguration(owner, active);
      if (this.#isCancellationRequested(active)) return;
      const sessionId = this.providerSessionId!;
      const compact = parseCompactCommand(getInputText(active.request));
      if (compact && !this.nativeConversationContextEstablished && active.request.conversationHistory?.length) {
        throw new Error('Send a normal message to restore the native conversation before using /compact.');
      }
      active.turn.beginLiveOutput();
      const closed = new Promise<never>((_resolve, reject) => {
        unsubscribeClose = owner.native.onClose(error => reject(
          error instanceof HermesGatewayClosedError ? error : new Error('Hermes transport closed', { cause: error }),
        ));
      });
      // Hermes compacts with `/compress`; any focus instructions follow the command.
      const blocks = compact
        ? [{ text: `/compress${compact.instructions ? ` ${compact.instructions}` : ''}`, type: 'text' as const }]
        : buildPromptBlocks(
          active.request, this.config.workingDirectory, owner.native.targetCwd, !this.nativeConversationContextEstablished,
        );
      // Until a fork receives a prompt it has no turns of its own; history needs its fork id until then.
      if ('forkSessionId' in this.state.providerState) this.state.deleteProviderStateValue('forkSessionId');
      active.prompt = owner.native.prompt({ prompt: blocks, sessionId });
      // Consumers treat the first user boundary as the turn's own input.
      active.run.emit({ content: getInputText(active.request), type: 'user_message_started' });
      const response = await Promise.race([closed, active.prompt]);
      if (this.#isCancellationRequested(active)) return;
      const compacted = compact !== null && response.stopReason === 'end_turn';
      if (compacted) active.run.emit({ type: 'context_compacted' });
      this.#finishCompleted(active, response, compacted);
    } catch (error) {
      if (this.#isCancellationRequested(active)) return;
      this.#failRecoverable(active, error);
    } finally {
      unsubscribeClose?.();
    }
  }

  async #ensureNative(active: ActiveExecution): Promise<NativeOwner> {
    const started = await this.nativeSlot.ensure(
      owner => owner.initialized && owner.native.isAlive(),
      () => this.#startNative(active),
    );
    this.#throwIfCancellationRequested(active);
    return started;
  }

  async #startNative(active: ActiveExecution): Promise<NativeOwner> {
    const previous = this.nativeSlot.current;
    if (previous) await this.nativeSlot.detach(previous);
    const native = await openHermesConnection(this.host, {
      askQuestion: (question, signal) => this.#handleQuestion(question, signal),
      cwd: this.config.workingDirectory,
      profile: this.#ownProfile(),
      replayHistory: false,
      requestPermission: (request, signal) => this.#handlePermission(request, signal),
    });
    // A run cancelled during CLI lookup must not leave a process that cancellation then waits on.
    if (this.#isCancellationRequested(active)) await native.shutdown().catch(() => undefined);
    this.#throwIfCancellationRequested(active);
    const owner: NativeOwner = {
      commandsBySession: new Map(),
      configOptions: [],
      initialized: false,
      loadedSessionId: null,
      native,
      unsubscribe: () => {},
    };
    this.nativeSlot.install(owner);
    try {
      owner.unsubscribe = native.onNotification(notification => {
        if (this.#isCurrentOwner(owner)) this.#handleNotification(owner, notification);
      });
      await native.initialize();
      if (this.disposed || !this.#isCurrentOwner(owner)) throw new HermesExecutionCancellationError();
      owner.initialized = true;
      return owner;
    } catch (error) {
      await this.nativeSlot.detach(owner).catch(() => undefined);
      throw error;
    }
  }

  async #ensureSession(active: ActiveExecution): Promise<NativeOwner> {
    const owner = await this.#ensureNative(active);
    if (this.providerSessionId && owner.loadedSessionId === this.providerSessionId) return owner;
    const mcpServers = await this.#getMCPServers();
    this.#throwIfCancellationRequested(active);
    const request = { cwd: owner.native.targetCwd, mcpServers };
    if (this.providerSessionId) {
      // Loading replays the transcript as session updates; no turn is accepting output yet, so they are not shown.
      const sessionId = this.providerSessionId;
      // Hermes refuses editor MCP servers on a session another surface (Desktop) started; it then runs without them.
      const loaded = await owner.native.loadSession({ ...request, sessionId }).catch(error => {
        if (!mcpServers.length || readHermesErrorDetail(error) !== 'invalid_params') throw error;
        return owner.native.loadSession({ ...request, mcpServers: [], sessionId });
      });
      this.#throwIfCancellationRequested(active);
      owner.loadedSessionId = this.providerSessionId;
      this.#adoptConfigOptions(owner, loaded.configOptions, true);
    } else {
      const created = await owner.native.newSession(request);
      // Publish the recoverable locator first, including when cancellation won the race.
      this.providerSessionId = created.sessionId;
      owner.loadedSessionId = created.sessionId;
      this.#setNativeConversationContextEstablished(false);
      this.#emitCurrentSnapshot();
      this.#throwIfCancellationRequested(active);
      this.#adoptConfigOptions(owner, created.configOptions, true);
    }
    this.#updateSnapshot(this.active ? 'executing' : 'idle');
    this.#emitCurrentSnapshot();
    return owner;
  }

  async #applyConfiguration(owner: NativeOwner, active: ActiveExecution): Promise<void> {
    const sessionId = this.providerSessionId!;
    const { configuration } = active.request;
    const rawModel = configuration.model ? decodeHermesModelId(configuration.model) : null;
    if (rawModel && rawModel !== readHermesConfigValue(owner.configOptions, HERMES_MODEL_CONFIG_ID)) {
      const { models } = readHermesSessionModels(owner.configOptions);
      const offered = models.length === 0 || models.some(model => model.rawId === rawModel);
      // Until another Bot's models are discovered, its chat still holds the connected profile's seeded model;
      // the session then keeps its own.
      if (!offered && !this.#isOffProfile()) {
        throw new Error(`Hermes model "${rawModel}" is not available in this session.`);
      }
      if (offered) await this.#setConfigOption(owner, active, sessionId, HERMES_MODEL_CONFIG_ID, rawModel);
    }
    const reasoning = configuration.reasoning?.trim();
    const levels = readHermesReasoningLevels(owner.configOptions);
    if (reasoning && levels.length > 0) {
      if (levels.some(level => level.value === reasoning)) {
        await this.#setConfigOption(owner, active, sessionId, HERMES_REASONING_CONFIG_ID, reasoning);
      } else if (configuration.model) {
        // With no model picked, the profile's own model may have changed elsewhere to one without this level.
        throw new Error(`Hermes does not support reasoning effort "${reasoning}".`);
      }
    }
    await this.#setConfigOption(
      owner, active, sessionId, HERMES_EDIT_POLICY_CONFIG_ID, resolveHermesEditPolicy(configuration.permissionMode),
    );
  }

  async #setConfigOption(
    owner: NativeOwner,
    active: ActiveExecution,
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<void> {
    if (readHermesConfigValue(owner.configOptions, configId) === value) return;
    const response = await owner.native.setConfigOption({ configId, sessionId, value });
    this.#throwIfCancellationRequested(active);
    if (response.configOptions?.length) this.#adoptConfigOptions(owner, response.configOptions);
    else owner.configOptions = withHermesConfigValue(owner.configOptions, configId, value);
  }

  /** Session responses carry Hermes' full model list for this Bot's profile, so they refresh that profile's catalog. */
  #adoptConfigOptions(
    owner: NativeOwner,
    configOptions: ACPSessionConfigOption[] | null | undefined,
    reportModels = false,
  ): void {
    if (!configOptions?.length) return;
    owner.configOptions = configOptions;
    if (!reportModels) return;
    const { currentModelId, models } = readHermesSessionModels(configOptions);
    if (models.length > 0) {
      void this.options.modelSink?.mergeLiveModels(models, currentModelId, this.#ownProfile()).catch(() => undefined);
    }
  }

  /** The profile this session belongs to (its Bot's); undefined for one that runs on the connected profile. */
  #ownProfile(): string | undefined {
    return parseHermesProviderState(this.state.providerState).profile;
  }

  #isOffProfile(): boolean {
    const own = this.#ownProfile();
    return own !== undefined && own !== this.#connectedProfile();
  }

  #connectedProfile(): string {
    return decodeHermesConfig(this.host.config, this.host.selection).profile;
  }

  async #getMCPServers(): Promise<ACPMCPServer[]> {
    // The route is on this machine's localhost, which a server can't reach.
    if (!this.config.sessionTools || (this.#ownProfile() ?? this.#connectedProfile()).includes('@')) return [];
    this.sessionToolRoute ??= this.host.sessionToolEndpoint.registerMCPRoute(call => {
      // Capture ownership before dispatch: a pending call must never adopt a later turn.
      const active = this.active;
      return invokeSessionTool(call.name, call.args, {
        port: this.config.sessionTools,
        signal: active ? AbortSignal.any([active.abortController.signal, call.signal]) : AbortSignal.abort(),
        toolPolicy: active?.request.toolPolicy,
      });
    }).then(route => {
      if (this.disposed) {
        route.dispose();
        throw new HermesExecutionCancellationError();
      }
      return route;
    }).catch(error => {
      this.sessionToolRoute = null;
      throw error;
    });
    const route = await this.sessionToolRoute;
    return [{
      headers: [{ name: SESSION_TOOL_ROUTE_HEADER, value: route.routeId }],
      name: SESSION_TOOL_MCP_SERVER_NAME,
      type: 'http',
      url: route.url,
    }];
  }

  #handlePermission(request: ACPRequestPermissionRequest, signal?: AbortSignal): Promise<ACPRequestPermissionResponse> {
    if (request.sessionId !== this.providerSessionId) return Promise.resolve(CANCELLED_ACP_PERMISSION_RESPONSE);
    const active = this.active;
    if (!active || this.#isCancellationRequested(active)) return Promise.resolve(CANCELLED_ACP_PERMISSION_RESPONSE);
    const { permissionMode } = active.request.configuration;
    const policy = active.request.toolPolicy.kind;
    // Hermes asks only before edits and risky commands, which neither auxiliary policy permits.
    if (policy === 'passive' || policy === 'read-only') return Promise.resolve(CANCELLED_ACP_PERMISSION_RESPONSE);
    if (isSessionTool(normalizeHermesToolName(request.toolCall.title ?? ''))) {
      return Promise.resolve(this.config.sessionTools ? allowACPPermission(request.options) : CANCELLED_ACP_PERMISSION_RESPONSE);
    }
    if (shouldAutoApproveHermesPermission(permissionMode)) return Promise.resolve(allowACPPermission(request.options));
    return this.interactionController.requestPermission(request, withSignal(active.abortController.signal, signal));
  }

  async #handleQuestion(question: HermesQuestion, signal: AbortSignal): Promise<string | string[] | null | undefined> {
    const active = this.active;
    if (!active || this.#isCancellationRequested(active)) return undefined;
    // An auxiliary request has nobody to ask.
    if (active.request.toolPolicy.kind === 'passive' || active.request.toolPolicy.kind === 'read-only') return null;
    const pending = this.questions.begin(
      `${this.sessionInstanceId}:question:${++this.questionSequence}`,
      withSignal(active.abortController.signal, signal),
    );
    if (!pending) return undefined;
    try {
      const response = await this.config.interactionPort.askUserQuestion({
        input: {
          questions: [{
            header: 'Q1',
            id: 'answer',
            isOther: true,
            multiSelect: question.multiSelect,
            options: question.choices.map(choice => ({ description: '', label: choice, value: choice })),
            question: question.question,
          }],
        },
        interactionId: pending.interactionId,
        kind: 'question',
        sessionInstanceId: this.sessionInstanceId,
        turnId: active.run.turnId,
      }, pending.signal);
      if (this.questions.isStaleResponse(pending, response)) return undefined;
      return response.answers?.answer ?? null;
    } finally {
      this.questions.settle(pending, 'resolved');
      this.questions.release(pending);
    }
  }

  #handleNotification(owner: NativeOwner, notification: ACPSessionNotification): void {
    if (notification.update.sessionUpdate === 'available_commands_update') {
      owner.commandsBySession.set(
        notification.sessionId,
        filterHermesCommands(normalizeACPAvailableCommands(notification.update.availableCommands)),
      );
      if (notification.sessionId === this.providerSessionId) this.state.emit({ type: 'commands_changed' });
      return;
    }
    if (notification.sessionId !== this.providerSessionId) return;
    const update = notification.update;
    switch (update.sessionUpdate) {
      // Claudian emits its own user boundaries and owns conversation titles.
      case 'user_message_chunk':
      case 'session_info_update':
        return;
      default:
        break;
    }
    const active = this.active;
    // Updates outside a live turn are a load's transcript replay, which history shows instead.
    if (!active || this.#isCancellationRequested(active) || !active.turn.acceptingLiveOutput) return;
    const presented = update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update'
      ? presentHermesToolUpdate(update, active.toolCallIds)
      : update;
    if (!presented) return;
    const metadata = active.turn.handleUpdate(presented);
    if (metadata?.type === 'config_options') this.#adoptConfigOptions(owner, metadata.configOptions);
  }

  #finishCompleted(active: ActiveExecution, response: ACPPromptResponse, compacted: boolean): void {
    // A successful response proves acceptance even when Hermes streamed no output for it.
    active.turn.accept();
    const contextUsage = active.turn.contextUsage;
    if (response.usage || contextUsage) {
      const model = active.request.configuration.model
        ? decodeHermesModelId(active.request.configuration.model) ?? undefined
        : undefined;
      // Hermes' latest usage_update measures the context. A compaction's report measures the old context, so it
      // stays unmeasured until the next call.
      const usage = buildACPUsageInfo({
        contextWindow: { size: contextUsage?.size ?? 0, used: compacted ? 0 : contextUsage?.used ?? 0 },
        model,
        ...(response.usage ? { promptUsage: response.usage } : {}),
      });
      if (usage) active.run.emit({ type: 'usage_updated', usage });
    }
    this.#updateSnapshot('idle');
    this.#emitCurrentSnapshot();
    active.abortController.abort();
    this.#endRun(active, {
      providerPayload: response,
      reason: response.stopReason === 'max_tokens' ? 'max-tokens' : response.stopReason === 'end_turn' ? 'completed' : 'provider-ended',
      type: 'turn_completed',
    });
  }

  #failRecoverable(active: ActiveExecution, error: unknown): void {
    const message = describeHermesError(error);
    const category = classifyError(error);
    this.#updateSnapshot('invalidated', {
      message,
      reason: category === 'provider-session-missing'
        ? 'provider-session-missing'
        : category === 'transport' ? 'transport-closed' : 'provider-error',
      recoverable: true,
    });
    this.#emitCurrentSnapshot();
    active.abortController.abort();
    this.#endRun(active, {
      category,
      message,
      recoverable: true,
      type: 'execution_error',
    });
  }

  async #cancelRun(run: RequestedRunChannel, reason: string): Promise<void> {
    const active = this.active;
    if (!active || active.run !== run || run.isTerminal) return;
    if (this.cancellationFlight) return this.cancellationFlight;
    this.#updateSnapshot('cancelling');
    this.#emitCurrentSnapshot();
    active.abortController.abort();
    this.interactionController.dismissAll('cancelled');
    const owner = this.nativeSlot.current;
    const sessionId = this.providerSessionId;
    this.cancellationFlight = (async () => {
      try {
        const prompt = active.prompt;
        if (owner && sessionId && prompt) {
          owner.native.cancel(sessionId);
          // Hermes settles a cancelled prompt promptly; a process that does not is replaced.
          const settled = await settleWithin(prompt, CANCEL_SETTLE_TIMEOUT_MS);
          if (!settled) await this.nativeSlot.shutdown();
          else if (await prompt.then(() => true, () => false)) active.turn.accept();
        } else if (active.nativeTouched) {
          // Startup, load or configuration was interrupted; its native outcome is unknown.
          await this.nativeSlot.shutdown();
        }
      } catch {
        // Teardown failure cannot replace the already-requested cancellation terminal.
      } finally {
        if (!this.disposed) {
          this.#updateSnapshot('idle');
          this.#emitCurrentSnapshot();
        }
        this.#endRun(active, { reason, type: 'cancelled' });
      }
    })().finally(() => { this.cancellationFlight = null; });
    return this.cancellationFlight;
  }

  /** The one way a run ends: its terminal event, its turn's disposal, and release of the session slot. */
  #endRun(active: ActiveExecution, terminal: Parameters<RequestedRunChannel['finish']>[0]): void {
    active.run.finish(terminal);
    active.turn.dispose();
    if (this.active === active) this.active = null;
  }

  #isCancellationRequested(active: ActiveExecution): boolean {
    return this.disposed || active.run.isCancellationRequested || this.active !== active || active.run.isTerminal;
  }

  #throwIfCancellationRequested(active: ActiveExecution): void {
    if (this.#isCancellationRequested(active)) throw new HermesExecutionCancellationError();
  }

  #isCurrentOwner(owner: NativeOwner): boolean {
    return !this.disposed && this.nativeSlot.isCurrent(owner);
  }

  #setNativeConversationContextEstablished(established: boolean): void {
    this.nativeConversationContextEstablished = established;
    this.state.setProviderStateValue('nativeConversationContextEstablished', established);
  }

  #updateSnapshot(status: ProviderSessionStatus, invalidation?: ProviderSessionInvalidation): void {
    if (status === 'invalidated') this.state.invalidate(invalidation!);
    else this.state.setStatus(status);
  }

  #emitCurrentSnapshot(): void {
    const active = this.active;
    const event = { snapshot: this.state.getSnapshot(), type: 'session_state_changed' as const };
    if (active && !active.run.isTerminal) {
      active.run.emit(event);
      return;
    }
    this.state.emit(event);
  }
}

class HermesExecutionCancellationError extends Error {
  constructor() {
    super('Hermes execution was cancelled.');
    this.name = 'HermesExecutionCancellationError';
  }
}

function withSignal(turn: AbortSignal, request: AbortSignal | undefined): AbortSignal {
  return request ? AbortSignal.any([turn, request]) : turn;
}

function getInputText(request: ProviderExecutionRequest): string {
  return request.input.filter(block => block.type === 'text').map(block => block.text).join('\n');
}

/**
 * Builds the prompt. Auxiliary requests (title generation, Inline Edit) carry their instructions inline, because
 * Hermes' ACP server has no system-prompt transport; main-agent turns rely on the profile's own SOUL.
 */
function buildPromptBlocks(
  request: ProviderExecutionRequest,
  vault: string,
  botFolder: string,
  replayConversationHistory: boolean,
): ACPContentBlock[] {
  const blocks: ACPContentBlock[] = [];
  let text = appendFullPathContext(request, vault, botFolder);
  if (replayConversationHistory && request.conversationHistory?.length) {
    const history = [...request.conversationHistory] as ChatMessage[];
    text = buildPromptWithHistoryContext(buildContextFromHistory(history), text, text, history);
  }
  const instructions = request.configuration.systemInstructions;
  if (instructions.kind !== 'main-agent') {
    const passive = request.toolPolicy.kind === 'passive' ? `\n\n${PASSIVE_TOOL_INSTRUCTION}` : '';
    text = `<instructions>\n${instructions.instructions}${passive}\n</instructions>\n\n${text}`;
  }
  if (text) blocks.push({ text, type: 'text' });
  for (const block of request.input) {
    if (block.type === 'image' && block.image.data) {
      blocks.push({ data: block.image.data, mimeType: block.image.mediaType, type: 'image' });
    }
  }
  return blocks;
}

/**
 * The request's text and context with every vault path written in full, as the Bot's machine sees it: under this
 * vault, or under a server's own copy of it. Notes mentioned in the text keep their wikilink, which the chat shows,
 * and are listed with their full paths after it.
 */
function appendFullPathContext(request: ProviderExecutionRequest, vault: string, botFolder: string): string {
  // The Bot's machine decides the separator, not this one.
  const { resolve } = botFolder.startsWith('/') ? path.posix : path.win32;
  const full = (vaultPath: string): string => resolve(botFolder, vaultPath);
  const { context } = request;
  const input = getInputText(request);
  const mentioned = request.configuration.systemInstructions.kind === 'main-agent'
    ? [...input.matchAll(/\[\[([^\]|#^]+)/g)].map(match => match[1]).filter(link => existsSync(path.join(vault, link)))
    : [];
  const text = mentioned.length > 0 ? appendContextFiles(input, [...new Set(mentioned)].map(full)) : input;
  return appendExecutionContext(text, context && {
    ...context,
    ...(context.linkedContent ? { linkedContent: { path: full(context.linkedContent.path) } } : {}),
    selections: context.selections?.map((snapshot) => {
      switch (snapshot.kind) {
        case 'editor':
          return { ...snapshot, selection: { ...snapshot.selection, notePath: full(snapshot.selection.notePath) } };
        case 'canvas':
          return { ...snapshot, selection: { ...snapshot.selection, canvasPath: full(snapshot.selection.canvasPath) } };
        default:
          return snapshot;
      }
    }),
  });
}

async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: number | undefined;
  const timeout = new Promise<false>(resolve => { timer = window.setTimeout(() => resolve(false), timeoutMs); });
  try {
    return await Promise.race([promise.then(() => true, () => true), timeout]);
  } finally {
    window.clearTimeout(timer);
  }
}

function classifyError(
  error: unknown,
): 'authentication' | 'configuration' | 'provider-session-missing' | 'transport' | 'unknown' {
  if (isHermesSessionMissing(error)) return 'provider-session-missing';
  const message = error instanceof Error ? error.message.toLowerCase() : '';
  if (/not connected to any ai provider|auth|credential/.test(message)) return 'authentication';
  if (message.includes('transport') || message.includes('closed')) return 'transport';
  if (message.includes('model') || message.includes('reasoning') || message.includes('config')) return 'configuration';
  return 'unknown';
}
