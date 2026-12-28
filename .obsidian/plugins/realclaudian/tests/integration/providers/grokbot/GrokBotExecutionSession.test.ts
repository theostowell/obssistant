import { createGrokBotApp, GrokBotBackend } from '@test/helpers/providers/grokbot/GrokBotBackend';

import type { ProviderExecutionEvent, ProviderExecutionRequest, ProviderSessionConfig } from '@/core/execution';
import { t } from '@/i18n/i18n';
import { GrokBotClient } from '@/providers/grokbot/client/GrokBotClient';
import { GrokBotError } from '@/providers/grokbot/client/GrokBotError';
import { GrokBotLoginReader } from '@/providers/grokbot/client/GrokBotLoginReader';
import { GrokBotExecutionBackend } from '@/providers/grokbot/execution/GrokBotExecutionBackend';

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

async function setup(config: Partial<ProviderSessionConfig> = {}) {
  const backend = new GrokBotBackend();
  const agentId = backend.addBot('Personal');
  backend.reply(agentId, 'An earlier message');
  const login = new GrokBotLoginReader((await createGrokBotApp()).source);
  const client = new GrokBotClient({ isOn: () => true, readLogin: () => login.read(), transport: backend.transport });
  const session = new GrokBotExecutionBackend(client).createSession({
    interactionPort: { askUserQuestion: vi.fn(), dismissInteraction: vi.fn(), requestApproval: vi.fn() },
    lifecycle: 'persistent',
    nativePersistence: 'enabled',
    resumeSeed: { providerSessionId: agentId },
    workingDirectory: '/vault',
    ...config,
  });
  onTestFinished(() => session.dispose());
  const start = (request: Partial<ProviderExecutionRequest> = {}) => {
    const run = session.execute({
      configuration: { systemInstructions: { instructions: '', kind: 'main-agent' } },
      input: [{ text: 'Hello', type: 'text' }],
      signal: new AbortController().signal,
      toolPolicy: { kind: 'provider-default' },
      ...request,
    });
    const events: ProviderExecutionEvent[] = [];
    const finished = (async () => { for await (const event of run.events) events.push(event); })();
    return { events, finished, run };
  };
  /** Until the message is with the bot; reading the sign-in is real file work that no timer drives. */
  const sent = () => vi.waitFor(() => expect(backend.sent()).toHaveLength(1));
  return { agentId, backend, session, start, sent };
}

const textOf = (events: readonly ProviderExecutionEvent[]) => events
  .flatMap(event => (event.type === 'text_delta' ? [event.text] : [])).join('');

/** Advances the clock in poll-sized steps, letting each poll's file and request work settle. */
async function pass(milliseconds: number, until: () => boolean = () => false) {
  for (let elapsed = 0; elapsed < milliseconds && !until(); elapsed += 500) {
    await vi.advanceTimersByTimeAsync(500);
    await new Promise(resolve => { setImmediate(resolve); });
  }
}

it('sends the message once and shows every reply until the bot goes quiet', async () => {
  const { agentId, backend, session, start, sent } = await setup();
  const { events, finished, run } = start();
  await sent();
  backend.reply(agentId, 'On it.');
  await vi.waitFor(async () => { await pass(1_500); expect(textOf(events)).toBe('On it.'); });
  backend.post(agentId, { kind: 'message', role: 'assistant', content: 'note to another bot', toAgent: { name: 'CTO' } });
  backend.reply(agentId, 'Done.');
  await vi.waitFor(async () => { await pass(1_500); expect(textOf(events)).toBe('On it.\n\nDone.'); });
  await vi.waitFor(async () => { await pass(2_000); expect(events.at(-1)?.type).toBe('turn_completed'); });
  await finished;

  expect(backend.sent()).toMatchObject([{ agentId, text: 'Hello' }]);
  expect(run.turnId).toBe((events[0].scope as { turnId?: string }).turnId);
  expect(session.getStatus()).toBe('idle');
});

it('interrupts the bot when stopped', async () => {
  const { agentId, backend, session, start, sent } = await setup();
  const { events, finished } = start();
  await sent();
  await vi.waitFor(() => expect(events.some(event => event.type === 'turn_started')).toBe(true));
  session.cancel();
  await finished;
  expect(events.at(-1)?.type).toBe('cancelled');
  await vi.waitFor(() => expect(backend.calls.at(-1)).toMatchObject({ method: 'InterruptGrokBotAgentRun', body: { agentId } }));
});

it('ends a turn nobody answers with a note that the reply will still show up', async () => {
  const { events, finished } = await setup().then(async (context) => { const run = context.start(); await context.sent(); return run; });
  await vi.waitFor(async () => { await pass(60_000); expect(events.at(-1)?.type).toBe('turn_completed'); }, { timeout: 20_000 });
  await finished;
  expect(events).toContainEqual(expect.objectContaining({ type: 'notice', message: t('chat.bots.grok.noReplyYet') }));
}, 30_000);

it.each([
  // `configuration` gives the composer its text back; a message that may have arrived must not be offered for resending.
  ['offline', new GrokBotError('offline', 'ENOTFOUND'), 'configuration'],
  ['a refusal by the server', { status: 429, message: 'slow down' }, 'configuration'],
  ['a dropped connection', new GrokBotError('unconfirmed', 'ECONNRESET'), 'transport'],
  ['a server error', { status: 502, message: '' }, 'transport'],
])('never resends after %s', async (_name, failure, category) => {
  const { backend, start } = await setup();
  backend.failWith(failure);
  const { events, finished } = start();
  await finished;
  expect(events).toMatchObject([{ type: 'execution_error', category }]);
  expect(backend.sent()).toHaveLength(1);
});

it('shows why Grok Bot refused the message', async () => {
  const { backend, start } = await setup();
  backend.answerDelivery('GROK_BOT_USER_MESSAGE_DELIVERY_REFUSED');
  const { events, finished } = start();
  await finished;
  expect(events).toMatchObject([{ type: 'execution_error', category: 'configuration', message: expect.stringContaining('Out of usage') }]);
});

it.each<[string, Partial<ProviderSessionConfig>, Partial<ProviderExecutionRequest>]>([
  ['a title', { lifecycle: 'ephemeral' }, {}],
  ['an inline edit', {}, {
    configuration: { systemInstructions: { instructions: 'Edit', kind: 'explicit', purpose: 'inline-edit' } },
    toolPolicy: { kind: 'read-only' },
  }],
  ['compaction', {}, { input: [{ text: '/compact', type: 'text' }] }],
])('never posts %s to the user\'s chat', async (_name, config, request) => {
  const { backend, start } = await setup(config);
  const { events, finished } = start(request);
  await finished;
  expect(events).toMatchObject([{ type: 'execution_error', category: 'configuration' }]);
  expect(backend.calls).toEqual([]);
});

it('keeps vault paths out of the message and says the bot cannot open notes', async () => {
  const { backend, start, sent } = await setup();
  const { events, run, finished } = start({ context: {
    linkedContent: { path: 'Private/Diary.md' },
    selections: [{ kind: 'editor', selection: { notePath: 'Plan.md', mode: 'selection', selectedText: 'the chosen words' } }],
  } });
  await sent();
  const text = String(backend.sent()[0].text);
  expect(text).toContain('the chosen words');
  expect(text).not.toContain('Diary');
  await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: 'notice', message: t('chat.bots.grok.cloudOnly') })));
  run.cancel();
  await finished;
});
