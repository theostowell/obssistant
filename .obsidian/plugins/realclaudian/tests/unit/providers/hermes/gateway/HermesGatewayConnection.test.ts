import { JSONRPCErrorResponse } from '@/core/rpc/JSONRPCTransport';
import type { ACPSessionUpdate } from '@/providers/acp';
import { HermesGatewayClosedError, type HermesGatewayEvent } from '@/providers/hermes/gateway/HermesGatewayClient';
import { HermesGatewayConnection, type HermesGatewayConnectionOptions } from '@/providers/hermes/gateway/HermesGatewayConnection';

type Params = Record<string, unknown>;
type Handler = (params: Params) => Params | Promise<Params>;

const REMOTE = { cwd: '/root/vault', name: 'vps', ssh: 'root@vps' };
const INFO = { cwd: '/root/vault', edit_approval_policy: 'ask', model: 'opus', provider: 'anthropic', reasoning_effort: 'high' };

/** A box's gateway: answers calls from `handlers` (over sensible defaults) and records them. */
class FakeGateway {
  readonly calls: Array<{ method: string; params: Params }> = [];
  alive = true;
  readonly handlers: Record<string, Handler> = {
    'commands.catalog': () => ({ canon: { '/status': '/status', '/tools': '/tools' }, commands: {}, pairs: [] }),
    'model.options': () => ({ providers: [{ models: ['opus', 'haiku'], name: 'Anthropic', slug: 'anthropic' }] }),
    'prompt.submit': () => ({ admission_id: 'mine' }),
    'session.create': () => ({ info: INFO, session_id: 's1' }),
    'session.resume': () => ({ execution_generation: 3, info: INFO, revision: 7, session_id: 's1' }),
  };
  private readonly closeListeners: Array<(error: Error) => void> = [];
  private readonly eventListeners: Array<(event: HermesGatewayEvent) => void> = [];

  call = async (method: string, params: Params): Promise<Params> => {
    this.calls.push({ method, params });
    return this.handlers[method]?.(params) ?? {};
  };
  close = (): void => { this.alive = false; };
  isAlive = (): boolean => this.alive;
  onClose = (listener: (error: Error) => void) => { this.closeListeners.push(listener); return () => undefined; };
  onEvent = (listener: (event: HermesGatewayEvent) => void) => { this.eventListeners.push(listener); return () => undefined; };

  emit(type: string, payload: Params = {}, admissionId: string | null = 'mine'): void {
    for (const listener of this.eventListeners) listener({ admissionId, payload, sessionId: 's1', type });
  }

  drop(): void {
    this.alive = false;
    for (const listener of this.closeListeners) listener(new HermesGatewayClosedError());
  }

  sent(method: string): Params[] {
    return this.calls.filter(call => call.method === method).map(call => call.params);
  }
}

async function connect(options: Partial<HermesGatewayConnectionOptions> = {}) {
  const gateway = new FakeGateway();
  const updates: ACPSessionUpdate[] = [];
  const connection = new HermesGatewayConnection({
    open: async () => gateway,
    profile: 'default',
    remote: REMOTE,
    replayHistory: false,
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    ...options,
  });
  connection.onNotification(({ update }) => {
    if (update.sessionUpdate !== 'available_commands_update') updates.push(update);
  });
  await connection.initialize();
  const text = () => updates.map(update => (
    update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text' ? update.content.text : ''
  )).join('');
  const prompt = (value: string) => connection.prompt({ prompt: [{ text: value, type: 'text' }], sessionId: 's1' });
  const submitted = () => vi.waitFor(() => expect(gateway.sent('prompt.submit')).toHaveLength(1));
  return { connection, gateway, prompt, submitted, text, updates };
}

const NEW = { cwd: '/root/vault', mcpServers: [] };

describe('HermesGatewayConnection', () => {
  it('streams its own turn, including what arrived before the receipt, and no other app\'s', async () => {
    const { connection, gateway, prompt, text, updates } = await connect();
    const created = await connection.newSession(NEW);
    expect(created.configOptions?.map(option => [option.id, option.type === 'select' && option.currentValue])).toEqual([
      ['edit_approval_policy', 'ask'], ['model', 'anthropic:opus'], ['reasoning_effort', 'high'],
    ]);
    gateway.handlers['prompt.submit'] = () => {
      gateway.emit('message.delta', { text: 'Theirs' }, 'other');
      gateway.emit('message.delta', { text: 'Hel' });
      return { admission_id: 'mine' };
    };
    const answer = prompt('Hi');
    await vi.waitFor(() => expect(text()).toBe('Hel'));
    gateway.emit('message.delta', { text: 'lo' });
    gateway.emit('tool.start', { args: { path: 'a.md' }, tool_call_id: 't1', tool_name: 'read_file' });
    gateway.emit('tool.complete', { result: '{"content":"A"}', tool_call_id: 't1', tool_name: 'read_file' });
    gateway.emit('session.usage', { context_length: 100, context_tokens: 9, input_tokens: 5, output_tokens: 2, total_tokens: 7 }, null);
    gateway.emit('message.complete', { outcome: 'complete', text: 'Theirs' }, 'other');
    gateway.emit('message.delta', { text: 'Do' });
    gateway.emit('message.complete', { outcome: 'complete', text: 'Done.' });

    await expect(answer).resolves.toMatchObject({ stopReason: 'end_turn', usage: { totalTokens: 7 } });
    expect(text()).toBe('HelloDone.');
    expect(updates).toContainEqual(expect.objectContaining({ rawInput: { file_path: 'a.md' }, sessionUpdate: 'tool_call' }));
    expect(updates).toContainEqual(expect.objectContaining({ sessionUpdate: 'tool_call_update', status: 'completed' }));
    expect(updates).toContainEqual({ sessionUpdate: 'usage_update', size: 100, used: 9 });
    expect(gateway.sent('prompt.submit')[0]).toMatchObject({ profile: 'default', session_id: 's1', text: 'Hi' });
  });

  it('reports a failed turn, a cancelled one, and a lost connection without sending again', async () => {
    const failed = await connect();
    await failed.connection.newSession(NEW);
    const failing = failed.prompt('Hi');
    await failed.submitted();
    failed.gateway.emit('message.complete', { outcome: 'failed', text: '' });
    await expect(failing).rejects.toMatchObject({ data: { details: 'admitted_turn_failed' } });

    const stopped = await connect();
    await stopped.connection.newSession(NEW);
    const stopping = stopped.prompt('Hi');
    await stopped.submitted();
    await vi.waitFor(() => { stopped.connection.cancel('s1'); expect(stopped.gateway.sent('prompt.cancel').at(-1)).toHaveProperty('admission_ids', ['mine']); });
    expect(stopped.gateway.sent('prompt.cancel')[0]).toMatchObject({ input_ids: [stopped.gateway.sent('prompt.submit')[0].input_id] });
    stopped.gateway.emit('message.complete', { outcome: 'cancelled', text: 'Operation interrupted.' });
    await expect(stopping).resolves.toMatchObject({ stopReason: 'cancelled' });
    expect(stopped.text()).toBe('');

    const lost = await connect();
    const closed = vi.fn();
    lost.connection.onClose(closed);
    await lost.connection.newSession(NEW);
    const losing = lost.prompt('Hi');
    await lost.submitted();
    lost.gateway.drop();
    await expect(losing).rejects.toBeInstanceOf(HermesGatewayClosedError);
    expect(closed).toHaveBeenCalledOnce();
    expect(lost.gateway.sent('prompt.submit')).toHaveLength(1);
  });

  it('sends the user\'s approval and answer, and withdraws a question another app answered', async () => {
    const signals: AbortSignal[] = [];
    const { connection, gateway, prompt, submitted } = await connect({
      askQuestion: async (question, signal) => {
        if (question.question === 'Which?') return ['a', 'b'];
        signals.push(signal);
        return new Promise(resolve => signal.addEventListener('abort', () => resolve('late')));
      },
      requestPermission: async request => ({ outcome: { optionId: request.options[1].optionId, outcome: 'selected' } }),
    });
    await connection.newSession(NEW);
    const answer = prompt('Hi');
    await submitted();
    const approval = { choices: ['once', 'session', 'deny'], command: 'rm x', execution_generation: 3, prompt_id: 'p1' };
    gateway.emit('approval.request', approval);
    gateway.emit('approval.request', approval);
    gateway.emit('clarify.request', { choices: ['a', 'b'], execution_generation: 3, multi_select: true, prompt_id: 'p2', question: 'Which?' });
    gateway.emit('clarify.request', { choices: [], execution_generation: 3, prompt_id: 'p3', question: 'Name?' });
    await vi.waitFor(() => expect(gateway.sent('clarify.respond')).toHaveLength(1));
    gateway.emit('clarify.settled', { prompt_id: 'p3' }, null);
    expect(signals[0].aborted).toBe(true);
    gateway.emit('message.complete', { outcome: 'complete', text: 'ok' });
    await answer;

    expect(gateway.sent('approval.respond')).toEqual([
      { choice: 'session', execution_generation: 3, profile: 'default', prompt_id: 'p1', session_id: 's1' },
    ]);
    expect(gateway.sent('clarify.respond')).toEqual([expect.objectContaining({ answer: '["a","b"]', prompt_id: 'p2' })]);
  });

  it('runs commands without a turn, and sends a word Hermes does not know as a message', async () => {
    const { connection, gateway, prompt, submitted, text } = await connect();
    await connection.newSession(NEW);
    gateway.handlers['slash.exec'] = ({ command }) => {
      if (command === '/status') return { output: 'All good', type: 'exec' };
      throw new JSONRPCErrorResponse('slash.exec', 4001, 'unsupported_command', { details: 'unsupported_command' });
    };
    await expect(prompt('/status')).resolves.toEqual({ stopReason: 'end_turn' });
    await prompt('/tools');
    gateway.handlers['session.mutate'] = () => ({ summary: { headline: 'Compressed 10 → 4' } });
    await prompt('/compress the plan');
    expect(text()).toBe('All good\n/tools isn\'t available in this chat.\nCompressed 10 → 4\n');
    expect(gateway.sent('session.mutate')).toEqual([expect.objectContaining({
      expected_generation: 3, expected_revision: 7, operation: 'compress', payload: { focus: 'the plan' },
    })]);
    expect(gateway.sent('prompt.submit')).toEqual([]);

    const answer = prompt('/shrug whatever');
    await submitted();
    gateway.emit('message.complete', { outcome: 'complete', text: 'ok' });
    await answer;
    expect(gateway.sent('prompt.submit')[0]).toHaveProperty('text', '/shrug whatever');
  });

  it('undoes from the last typed message, not one Hermes added', async () => {
    const { connection, gateway, prompt } = await connect();
    await connection.newSession(NEW);
    gateway.handlers['session.resume'] = () => ({
      execution_generation: 3, info: INFO, revision: 7, session_id: 's1',
      messages: [
        { content: 'First', role: 'user', row_id: 1 },
        { content: 'Second', role: 'user', row_id: 3 },
        { content: 'job done', display_kind: 'internal_notification', role: 'user', row_id: 5 },
      ],
    });
    gateway.handlers['session.mutate'] = () => ({ rewound_count: 2, target_message: { content: 'Second' } });
    await prompt('/undo');
    expect(gateway.sent('session.mutate')[0]).toMatchObject({ operation: 'rewind', payload: { target_message_id: 3 } });
  });

  it('finishes a turn whose events were dropped from its receipt', async () => {
    const { connection, gateway, prompt, text } = await connect();
    await connection.newSession(NEW);
    const answer = prompt('Hi');
    await vi.waitFor(() => { gateway.emit('message.delta', { text: 'Half' }); expect(text()).toContain('Half'); });
    gateway.handlers['prompt.receipt'] = () => ({ outcome: 'complete', result: { final_response: `${text()} and half.` }, status: 'terminal' });
    gateway.emit('session.replay_gap', {}, null);
    await expect(answer).resolves.toMatchObject({ stopReason: 'end_turn' });
    expect(text()).toMatch(/^(Half)+ and half\.$/);
  });

  it('replays a stored transcript for history only, without changing the session', async () => {
    const { connection, gateway, updates } = await connect({ replayHistory: true });
    gateway.handlers['session.resume'] = () => ({
      info: { ...INFO, cwd: '/elsewhere' }, session_id: 's1',
      messages: [
        { content: 'Old', archived: true, role: 'user', row_id: 1 },
        { content: '[CONTEXT COMPACTION] earlier', role: 'user', row_id: 2 },
        { content: 'Look', role: 'user', row_id: 3 },
        { content: '', reasoning: 'Hm', role: 'assistant', row_id: 4, tool_calls: [{ function: { arguments: '{"command":"ls"}', name: 'terminal' }, id: 'c1' }] },
        { content: '{"output":"a.md","exit_code":2}', role: 'tool', row_id: 5, tool_call_id: 'c1' },
        { content: 'Here', role: 'assistant', row_id: 6 },
      ],
    });
    await connection.loadSession({ ...NEW, sessionId: 's1' });
    expect(updates.map(update => update.sessionUpdate)).toEqual([
      'user_message_chunk', 'user_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'agent_message_chunk',
    ]);
    expect(updates[0]).toHaveProperty('_meta.hermes.compactionSummary', true);
    expect(updates[4]).toMatchObject({ content: [{ content: { text: 'a.md\n\nExit code 2' } }], status: 'failed' });
    expect(gateway.sent('session.mutate')).toEqual([]);
  });
});
