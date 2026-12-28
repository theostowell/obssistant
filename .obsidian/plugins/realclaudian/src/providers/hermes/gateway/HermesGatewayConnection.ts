import { randomUUID } from 'node:crypto';

import { JSONRPCErrorResponse } from '@/core/rpc/JSONRPCTransport';
import type {
  ACPContentBlock,
  ACPForkSessionRequest,
  ACPForkSessionResponse,
  ACPInitializeResponse,
  ACPLoadSessionRequest,
  ACPLoadSessionResponse,
  ACPNewSessionRequest,
  ACPNewSessionResponse,
  ACPPromptRequest,
  ACPPromptResponse,
  ACPSessionConfigOption,
  ACPSessionNotification,
  ACPSessionUpdate,
  ACPSetSessionConfigOptionRequest,
  ACPSetSessionConfigOptionResponse,
} from '@/providers/acp';

import { readHermesErrorDetail } from '../execution/hermesErrors';
import type { HermesConnection, HermesConnectionHandlers } from '../execution/HermesNativeConnection';
import { HERMES_EDIT_POLICY_CONFIG_ID, HERMES_MODEL_CONFIG_ID, HERMES_REASONING_CONFIG_ID } from '../models';
import type { HermesRemote } from '../runtime/HermesRemote';
import { HermesGatewayClient, HermesGatewayClosedError, type HermesGatewayEvent } from './HermesGatewayClient';
import {
  approvalCard,
  asRow,
  asRows,
  asText,
  buildGatewayConfigOptions,
  finalRemainder,
  type HermesModelChoice,
  readGatewayCommands,
  readGatewayModels,
  replayGatewayTranscript,
  todoPlan,
  toolComplete,
  toolStart,
  turnUsage,
} from './hermesGatewayProjection';

/** Compaction answers once its summary is written and committed. */
const COMPRESS_TIMEOUT_MS = 660_000;

type Row = Readonly<Record<string, unknown>>;
type GatewayCaller = Pick<HermesGatewayClient, 'call' | 'close' | 'isAlive' | 'onClose' | 'onEvent'>;

export interface HermesGatewayConnectionOptions extends HermesConnectionHandlers {
  readonly remote: HermesRemote;
  /** The profile on the remote. */
  readonly profile: string;
  /** Sends a loaded session's transcript as updates, for reading history; a chat attaches without it, much faster. */
  readonly replayHistory: boolean;
  readonly open?: (remote: HermesRemote) => Promise<GatewayCaller>;
}

/** The prompt this connection sent last; the gateway names its turn (`admissionId`) in the receipt. */
interface OwnTurn {
  admissionId: string | null;
  readonly cancelled: AbortController;
  /** Events that arrived before the receipt said which turn is ours. */
  early: HermesGatewayEvent[];
  readonly inputId: string;
  readonly openTools: Set<string>;
  readonly prompts: Map<string, AbortController>;
  reject: (error: Error) => void;
  resolve: (response: ACPPromptResponse) => void;
  segments: string[];
  streamed: string;
  /** Live text stopped at a gap in the event stream; the settled reply brings the rest. */
  isCut: boolean;
}

interface AttachedSession {
  /** The gateway's id for it. */
  readonly id: string;
  info: Row;
  /** Turns waiting in the session, from any app. */
  pending: Row[];
  /** Whether the session runs in the remote's folder and streams its reasoning, set before its first prompt. */
  isPrepared: boolean;
  turn: OwnTurn | null;
  usage: Row | null;
}

/**
 * A viewer of one profile's sessions on a remote Hermes, over the gateway WebSocket Hermes Desktop uses. It stands in
 * for `HermesNativeConnection` (`hermes acp`, which is itself a client of this gateway), so nothing needs installing
 * here. The gateway owns the sessions and their turns: closing this never ends one.
 */
export class HermesGatewayConnection implements HermesConnection {
  readonly targetCwd: string;
  private client: GatewayCaller | null = null;
  private readonly closeListeners = new Set<(error?: Error) => void>();
  private isShutDown = false;
  private readonly listeners = new Set<(notification: ACPSessionNotification) => void>();
  private models: Promise<HermesModelChoice[]> | null = null;
  /** By the id the caller holds. */
  private readonly sessions = new Map<string, AttachedSession>();

  constructor(private readonly options: HermesGatewayConnectionOptions) {
    this.targetCwd = options.remote.cwd;
  }

  async initialize(): Promise<ACPInitializeResponse> {
    const client = await (this.options.open ?? HermesGatewayClient.open)(this.options.remote);
    if (this.isShutDown) {
      client.close();
      throw new HermesGatewayClosedError();
    }
    this.client = client;
    client.onEvent(event => this.#handleEvent(event));
    client.onClose(error => {
      for (const session of this.sessions.values()) session.turn?.reject(error);
      for (const listener of [...this.closeListeners]) listener(error);
    });
    // Tells the gateway this client names its attachments in each prompt.
    await client.call('runtime.describe', {});
    return { agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } }, protocolVersion: 1 };
  }

  async newSession(request: ACPNewSessionRequest): Promise<ACPNewSessionResponse> {
    const snapshot = await this.#call('session.create', {
      cwd: request.cwd,
      editor: { edit_approval_policy: 'ask', mcp_servers: [] },
      request_id: newId(),
      source: 'acp',
    });
    const sessionId = asText(snapshot.session_id);
    if (!sessionId) throw new Error('Hermes did not create the session.');
    const configOptions = await this.#adopt(sessionId, snapshot);
    return { configOptions, sessionId };
  }

  async loadSession(request: ACPLoadSessionRequest): Promise<ACPLoadSessionResponse> {
    const { sessionId } = request;
    const snapshot = await this.#call('session.resume', {
      session_id: sessionId,
      ...(this.options.replayHistory ? {} : { omit_messages: true }),
    });
    const configOptions = await this.#adopt(sessionId, snapshot);
    if (this.options.replayHistory) {
      for (const update of replayGatewayTranscript(snapshot.messages)) this.#emit(sessionId, update);
    }
    return { configOptions };
  }

  async forkSession(request: ACPForkSessionRequest): Promise<ACPForkSessionResponse> {
    const result = await this.#mutate(request.sessionId, 'branch', {});
    return { sessionId: asText(result.branched_session_id) };
  }

  async setConfigOption(request: ACPSetSessionConfigOptionRequest): Promise<ACPSetSessionConfigOptionResponse> {
    const session = this.#session(request.sessionId);
    const { configId, value } = request;
    if (configId === HERMES_MODEL_CONFIG_ID) {
      await this.#switchModel(request.sessionId, session, value);
    } else if (configId === HERMES_REASONING_CONFIG_ID) {
      await this.#mutate(session.id, 'reasoning', { effort: value === 'default' ? null : value });
      session.info = { ...session.info, reasoning_effort: value === 'default' ? '' : value };
    } else if (configId === HERMES_EDIT_POLICY_CONFIG_ID) {
      // Only sessions an editor started have an edit policy; a Bot Chat follows its profile's approvals.
      if (typeof session.info.edit_approval_policy !== 'string') return {};
      await this.#mutate(session.id, 'edit_policy', { policy: value });
      session.info = { ...session.info, edit_approval_policy: value };
    }
    return { configOptions: buildGatewayConfigOptions(session.info, await this.#readModels()) };
  }

  async prompt(request: ACPPromptRequest): Promise<ACPPromptResponse> {
    const session = this.#session(request.sessionId);
    if (session.turn) throw new Error('Hermes is still answering the last message.');
    let settle!: Pick<OwnTurn, 'reject' | 'resolve'>;
    const settled = new Promise<ACPPromptResponse>((resolve, reject) => { settle = { reject, resolve }; });
    // The submit below may fail first; this promise then has no other reader.
    settled.catch(() => undefined);
    const turn: OwnTurn = {
      ...settle,
      admissionId: null,
      cancelled: new AbortController(),
      early: [],
      inputId: newId(),
      isCut: false,
      openTools: new Set(),
      prompts: new Map(),
      segments: [],
      streamed: '',
    };
    session.turn = turn;
    try {
      await this.#prepare(session);
      const blocks = request.prompt;
      const typed = blocks.filter(block => block.type === 'text').map(block => block.text).join('\n');
      const attachments = await this.#stageImages(session, blocks);
      const text = attachments.length > 0 ? typed : await this.#runCommand(request.sessionId, session, typed);
      if (turn.cancelled.signal.aborted) return { stopReason: 'cancelled' };
      if (text === null) return { stopReason: 'end_turn' };
      const receipt = await this.#call('prompt.submit', {
        input_id: turn.inputId,
        session_id: session.id,
        text,
        ...(attachments.length > 0 ? { attachments } : {}),
      });
      // A stop phrase that ended a voice chat starts no turn.
      if (receipt.voice_stopped === true) return { stopReason: 'end_turn' };
      // Stopped before the gateway took it up.
      if (!asText(receipt.admission_id)) return { stopReason: 'cancelled' };
      turn.admissionId = asText(receipt.admission_id);
      for (const event of turn.early.splice(0)) this.#handleEvent(event);
      return await settled;
    } finally {
      for (const prompt of turn.prompts.values()) prompt.abort();
      if (session.turn === turn) session.turn = null;
    }
  }

  cancel(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    const turn = session?.turn;
    if (!session || !turn) return;
    turn.cancelled.abort();
    // By the prompt's own id, which also stops one still on its way in. Another app's turn is never touched.
    void this.#call('prompt.cancel', {
      input_ids: [turn.inputId],
      session_id: session.id,
      ...(turn.admissionId ? { admission_ids: [turn.admissionId] } : {}),
    }).catch(() => undefined);
  }

  isAlive(): boolean {
    return this.client?.isAlive() === true;
  }

  onClose(listener: (error?: Error) => void): () => void {
    this.closeListeners.add(listener);
    return () => { this.closeListeners.delete(listener); };
  }

  onNotification(listener: (notification: ACPSessionNotification) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  shutdown(): Promise<void> {
    this.isShutDown = true;
    this.listeners.clear();
    this.client?.close();
    return Promise.resolve();
  }

  #call(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>> {
    if (!this.client) return Promise.reject(new HermesGatewayClosedError());
    return this.client.call(method, { ...params, profile: this.options.profile }, timeoutMs);
  }

  #session(sessionId: string): AttachedSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new JSONRPCErrorResponse('session', 0, 'Hermes has no such open session.', { details: 'not_found' });
    return session;
  }

  /** Takes a `session.create` or `session.resume` reply as the session's state; resolves its settings. */
  async #adopt(sessionId: string, snapshot: Row): Promise<ACPSessionConfigOption[]> {
    const session: AttachedSession = {
      id: asText(snapshot.session_id) || sessionId,
      info: asRow(snapshot.info),
      isPrepared: false,
      pending: asRows(snapshot.pending),
      turn: null,
      usage: null,
    };
    this.sessions.set(sessionId, session);
    const models = await this.#readModels();
    void this.#call('commands.catalog', {})
      .then(catalog => this.#emit(sessionId, { availableCommands: readGatewayCommands(catalog), sessionUpdate: 'available_commands_update' }))
      .catch(() => undefined);
    return buildGatewayConfigOptions(session.info, models);
  }

  /** The profile's models, read once per connection; a session still opens when they can't be listed. */
  #readModels(): Promise<HermesModelChoice[]> {
    this.models ??= this.#call('model.options', { explicit_only: true }).then(readGatewayModels).catch(() => {
      this.models = null;
      return [];
    });
    return this.models;
  }

  /** Before a session's first prompt here; reading its history changes nothing. */
  async #prepare(session: AttachedSession): Promise<void> {
    // A turn lost when the gateway restarted holds up the queue until someone says not to wait for it.
    for (const row of session.pending.filter(({ status }) => status === 'unknown')) {
      await this.#call('prompt.resolve_unknown', {
        admission_id: row.admission_id, execution_generation: row.execution_generation, session_id: session.id,
      });
    }
    session.pending = [];
    if (session.isPrepared) return;
    const cwd = asText(session.info.cwd);
    if (cwd && trimSlash(cwd) !== trimSlash(this.targetCwd)) {
      await this.#mutate(session.id, 'workspace', { cwd: this.targetCwd }).catch((error: unknown) => {
        // Another app's turn is running there; the session moves before the next prompt instead.
        if (readHermesErrorDetail(error) !== 'session_busy') throw error;
      });
    }
    // Only a display flag: without it the turn runs with its reasoning hidden.
    await this.#call('config.set', { key: 'show_reasoning', session_id: session.id, value: '1' }, 10_000).catch(() => undefined);
    session.isPrepared = true;
  }

  /** A change to the session, applied only if nobody changed it since it was read. */
  async #mutate(
    sessionId: string,
    operation: string,
    payload: Row | ((snapshot: Row) => Row | null),
  ): Promise<Row> {
    const derive = typeof payload === 'function' ? payload : null;
    const snapshot = await this.#call('session.resume', { session_id: sessionId, ...(derive ? {} : { omit_messages: true }) });
    const body = derive ? derive(snapshot) : payload as Row;
    if (!body) return {};
    return this.#call('session.mutate', {
      expected_revision: snapshot.revision,
      operation,
      payload: body,
      request_id: newId(),
      session_id: sessionId,
      ...(operation === 'rename' ? {} : { expected_generation: snapshot.execution_generation }),
    }, operation === 'compress' ? COMPRESS_TIMEOUT_MS : undefined);
  }

  async #switchModel(heldId: string, session: AttachedSession, choiceId: string): Promise<void> {
    const choice = (await this.#readModels()).find(candidate => candidate.id === choiceId);
    const separator = choiceId.indexOf(':');
    const target = choice
      ? { model: choice.model, provider: choice.provider }
      : { model: choiceId.slice(separator + 1), ...(separator > 0 ? { provider: choiceId.slice(0, separator) } : {}) };
    let result = await this.#mutate(session.id, 'model', target);
    if (result.status === 'confirmation_required') {
      // Hermes guards some switches (a very expensive model, say) and wants the user's word first.
      const title = asText(asRows(result.warnings)[0]?.title) || 'Switch model';
      const message = asText(result.confirm_message);
      const answer = await this.options.requestPermission({
        options: [
          { kind: 'allow_once', name: 'Switch anyway', optionId: 'allow_once' },
          { kind: 'reject_once', name: 'Cancel', optionId: 'deny' },
        ],
        sessionId: heldId,
        toolCall: {
          content: [{ content: { text: message, type: 'text' }, type: 'content' }],
          kind: 'other',
          rawInput: { message, model: target.model },
          status: 'pending',
          title: `${title}: ${message}`,
          toolCallId: `model-confirm-${newId()}`,
        },
      });
      if (answer.outcome.outcome !== 'selected' || answer.outcome.optionId !== 'allow_once') {
        throw new Error('The model was not switched.');
      }
      result = await this.#mutate(session.id, 'model', { ...target, confirm: result.confirm });
      if (result.status === 'confirmation_required') throw new Error('The model was not switched: the session changed meanwhile. Try again.');
    }
    session.info = { ...session.info, ...target };
  }

  /** Uploads the prompt's images; the gateway keeps them with the profile and the prompt names them. */
  async #stageImages(session: AttachedSession, blocks: readonly ACPContentBlock[]): Promise<Row[]> {
    const attachments: Row[] = [];
    for (const block of blocks) {
      if (block.type !== 'image') continue;
      const staged = await this.#call('image.attach_bytes', {
        content_base64: block.data, ext: block.mimeType.split('/')[1] ?? '', session_id: session.id,
      });
      attachments.push({ mime: staged.mime, path: staged.path });
    }
    return attachments;
  }

  /** Runs a `/command` and shows its answer; resolves the text still to be sent as a prompt, or null when it is done. */
  async #runCommand(heldId: string, session: AttachedSession, text: string): Promise<string | null> {
    const match = /^\s*\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text);
    if (!match) return text;
    const name = match[1].toLowerCase();
    const argument = match[2]?.trim() ?? '';
    const say = (reply: string): null => {
      this.#emit(heldId, { content: { text: `${reply}\n`, type: 'text' }, sessionUpdate: 'agent_message_chunk' });
      return null;
    };
    switch (name) {
      case 'compress': {
        const result = await this.#mutate(session.id, 'compress', argument ? { focus: argument } : {});
        const summary = asRow(result.summary);
        return say([summary.headline, summary.token_line, summary.note].filter(Boolean).join('\n') || 'Context compressed.');
      }
      case 'queue':
      case 'steer':
        // Nothing of ours is running, so both are simply the next prompt.
        return argument || say(`Usage: /${name} <text>`);
      case 'retry':
      case 'undo': {
        if (argument && !/^[1-9]\d*$/.test(argument)) return say('Usage: /undo [number of turns]');
        const turns = name === 'undo' ? Number(argument || 1) : 1;
        const result = await this.#mutate(session.id, 'rewind', snapshot => rewindTarget(snapshot, turns, name === 'retry'));
        if (!result.rewound_count) return say(name === 'retry' ? 'There is no message to send again.' : 'There is nothing to undo.');
        const removed = asText(asRow(result.target_message).content);
        return name === 'retry' ? removed : say(`Undid ${turns} turn${turns === 1 ? '' : 's'}.${removed ? `\nRemoved message: ${removed}` : ''}`);
      }
      case 'title':
        if (argument) {
          await this.#mutate(session.id, 'rename', { title: argument });
          return say(`Session title set: ${argument}`);
        }
    }
    let reply: Row;
    try {
      reply = await this.#call('slash.exec', { command: text.trim(), session_id: session.id });
    } catch (error) {
      if (readHermesErrorDetail(error) !== 'unsupported_command') throw error;
      const known = asRow((await this.#call('commands.catalog', {})).canon);
      // A word Hermes doesn't know is just how the message starts.
      return Object.hasOwn(known, `/${name}`) ? say(`/${name} isn't available in this chat.`) : text;
    }
    const notice = asText(reply.notice);
    if (reply.type === 'skill' || reply.type === 'send') {
      if (notice) say(notice);
      return asText(reply.message);
    }
    return say(asText(reply.output) || notice || `/${name}: no output`);
  }

  #emit(sessionId: string, update: ACPSessionUpdate): void {
    for (const listener of [...this.listeners]) listener({ sessionId, update });
  }

  #handleEvent(event: HermesGatewayEvent): void {
    for (const [heldId, session] of this.sessions) {
      if (session.id === event.sessionId) this.#project(heldId, session, event);
    }
  }

  /** Shows our own turn's events; other apps' turns in the session reach the chat through its history. */
  #project(heldId: string, session: AttachedSession, event: HermesGatewayEvent): void {
    const { payload, type } = event;
    if (type === 'session.info') {
      if (Array.isArray(payload.pending)) session.pending = asRows(payload.pending);
      return;
    }
    const { turn } = session;
    if (!turn) return;
    if (!turn.admissionId) {
      turn.early.push(event);
      return;
    }
    if (type === 'session.replay_gap') {
      void this.#recoverGap(session, turn);
      return;
    }
    if (type === 'session.usage') {
      session.usage = payload;
      const size = payload.context_length;
      if (typeof size === 'number' && size > 0) {
        this.#emit(heldId, { sessionUpdate: 'usage_update', size, used: Math.max(Number(payload.context_tokens) || 0, 0) });
      }
      return;
    }
    if (type === 'approval.settled' || type === 'clarify.settled') {
      turn.prompts.get(asText(payload.prompt_id))?.abort();
      return;
    }
    if (event.admissionId && event.admissionId !== turn.admissionId) return;
    const text = asText(payload.text);
    switch (type) {
      case 'message.delta':
        if (!text || turn.isCut) return;
        turn.streamed += text;
        this.#emit(heldId, { content: { text, type: 'text' }, sessionUpdate: 'agent_message_chunk' });
        return;
      case 'message.interim':
        closeSegment(turn);
        if (payload.already_streamed || !text.trim()) return;
        turn.segments.push(text);
        this.#emit(heldId, { content: { text: `${text}\n\n`, type: 'text' }, sessionUpdate: 'agent_message_chunk' });
        return;
      case 'message.complete':
        this.#settle(heldId, session, turn, text, asText(payload.outcome), payload.response_reused === true);
        return;
      case 'reasoning.delta':
        if (text) this.#emit(heldId, { content: { text, type: 'text' }, sessionUpdate: 'agent_thought_chunk' });
        return;
      case 'todo.updated':
        this.#emit(heldId, todoPlan(payload.todos));
        return;
      case 'tool.start': {
        const id = asText(payload.tool_call_id);
        closeSegment(turn);
        turn.openTools.add(id);
        this.#emit(heldId, toolStart(id, asText(payload.tool_name) || asText(payload.name) || 'tool', payload.args));
        return;
      }
      case 'tool.complete': {
        const id = asText(payload.tool_call_id);
        turn.openTools.delete(id);
        this.#emit(heldId, toolComplete(
          id, asText(payload.tool_name) || asText(payload.name), payload.result, payload.is_error === true,
        ));
        return;
      }
      case 'approval.request':
        this.#ask(turn, payload, signal => this.#answerApproval(heldId, session, payload, signal));
        return;
      case 'clarify.request':
        this.#ask(turn, payload, signal => this.#answerQuestion(session, payload, signal));
    }
  }

  #settle(heldId: string, session: AttachedSession, turn: OwnTurn, text: string, outcome: string, reused: boolean): void {
    // Hermes words an interrupted turn for its own terminal; the chat shows that it was stopped.
    const rest = outcome === 'cancelled' && !turn.streamed ? '' : finalRemainder(text, turn, reused);
    if (rest) this.#emit(heldId, { content: { text: rest, type: 'text' }, sessionUpdate: 'agent_message_chunk' });
    for (const id of turn.openTools) this.#emit(heldId, { sessionUpdate: 'tool_call_update', status: 'failed', toolCallId: id });
    if (outcome === 'failed') {
      turn.reject(new JSONRPCErrorResponse('prompt.submit', 0, 'Hermes could not finish this turn.', { details: 'admitted_turn_failed' }));
    } else if (outcome === 'unknown') {
      turn.reject(new Error('Hermes restarted during this turn and can\'t tell how it ended. Check the chat before you send it again.'));
    } else {
      turn.resolve({
        stopReason: outcome === 'cancelled' || outcome === 'interrupted' ? 'cancelled' : 'end_turn',
        ...(session.usage ? { usage: turnUsage(session.usage) } : {}),
      });
    }
  }

  /** The gateway dropped events for this socket: attach again, and if our turn ended meanwhile, read how. */
  async #recoverGap(session: AttachedSession, turn: OwnTurn): Promise<void> {
    turn.isCut = true;
    try {
      const snapshot = await this.#call('session.resume', { omit_messages: true, session_id: session.id });
      if (asRows(snapshot.pending).some(row => row.admission_id === turn.admissionId)) {
        for (const prompt of asRows(snapshot.prompts)) {
          this.#handleEvent({
            admissionId: turn.admissionId, payload: prompt, sessionId: session.id, type: `${asText(prompt.kind)}.request`,
          });
        }
        return;
      }
      const receipt = await this.#call('prompt.receipt', {
        admission_id: turn.admissionId, include_result: true, session_id: session.id,
      });
      if (receipt.status !== 'terminal' || session.turn !== turn) return;
      const result = asRow(receipt.result);
      this.#handleEvent({
        admissionId: turn.admissionId,
        payload: { outcome: receipt.outcome, response_reused: result.response_reused, text: result.final_response },
        sessionId: session.id,
        type: 'message.complete',
      });
    } catch (error) {
      turn.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** Asks the user once per prompt; an answer given in another app (`*.settled`) withdraws the question here. */
  #ask(turn: OwnTurn, prompt: Row, answer: (signal: AbortSignal) => Promise<void>): void {
    const id = asText(prompt.prompt_id);
    if (turn.prompts.has(id)) return;
    const controller = new AbortController();
    turn.prompts.set(id, controller);
    // An answer that came too late, or can't be sent, leaves the question to Hermes' other viewers.
    void answer(controller.signal).catch(() => undefined);
  }

  async #answerApproval(heldId: string, session: AttachedSession, prompt: Row, signal: AbortSignal): Promise<void> {
    const card = approvalCard(heldId, prompt);
    const { outcome } = await this.options.requestPermission(card.request, signal);
    // A dismissed card is no answer: the turn still waits, and another viewer may answer it.
    const choice = outcome.outcome === 'selected' ? card.answers.get(outcome.optionId) : undefined;
    if (!choice || signal.aborted) return;
    const jobs = choice === 'deny' ? [] : asRows(prompt.jobs).map(job => job.index);
    await this.#call('approval.respond', {
      choice,
      execution_generation: prompt.execution_generation,
      prompt_id: prompt.prompt_id,
      session_id: session.id,
      ...(jobs.length > 0 ? { include: jobs } : {}),
    });
  }

  async #answerQuestion(session: AttachedSession, prompt: Row, signal: AbortSignal): Promise<void> {
    const choices = Array.isArray(prompt.choices) ? prompt.choices.filter(choice => typeof choice === 'string') : [];
    const answer = await this.options.askQuestion?.(
      { choices, multiSelect: prompt.multi_select === true, question: asText(prompt.question) }, signal,
    );
    if (answer === undefined || signal.aborted) return;
    // Empty is Hermes' own "skipped".
    await this.#call('clarify.respond', {
      answer: answer !== null && prompt.multi_select === true ? JSON.stringify([answer].flat()) : [answer ?? ''].flat().join(', '),
      execution_generation: prompt.execution_generation,
      prompt_id: prompt.prompt_id,
      session_id: session.id,
    });
  }
}

function closeSegment(turn: OwnTurn): void {
  if (turn.streamed.trim()) turn.segments.push(turn.streamed);
  turn.streamed = '';
}

/** The user message `turns` back that a rewind removes along with everything after it. */
function rewindTarget(snapshot: Row, turns: number, isRetry: boolean): Row | null {
  const typed = asRows(snapshot.messages).filter(row => (
    row.role === 'user' && row.archived !== true && Number.isInteger(row.row_id)
    && (!row.display_kind || row.display_kind === 'steer')
    && !(typeof row.content === 'string' && /^\s*\[(CONTEXT|PRIOR CONTEXT|System:)/.test(row.content))
  ));
  const target = typed.at(-turns);
  if (target && isRetry && typeof target.content !== 'string') {
    throw new Error('/retry can\'t send a message with images again. Send it yourself.');
  }
  return target ? { target_message_id: target.row_id } : null;
}

function trimSlash(folder: string): string {
  return folder.replace(/(.)\/+$/, '$1');
}

function newId(): string {
  return randomUUID().replaceAll('-', '');
}
