import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import spawn from 'cross-spawn';

import type { ProviderExecutionEvent, ProviderInteractionPort } from '@/core/execution';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { HermesExecutionBackend } from '@/providers/hermes/execution/HermesExecutionBackend';
import { HermesGatewayClient, type HermesGatewayEvent } from '@/providers/hermes/gateway/HermesGatewayClient';
import { hermesProviderRegistration } from '@/providers/hermes/registration';
import { updateHermesProviderSettings } from '@/providers/hermes/settings';

vi.mock('cross-spawn', () => ({ default: vi.fn(() => { throw new Error('Nothing may be launched on this machine.'); }) }));

registerProviderModules([claudeProviderRegistration, hermesProviderRegistration]);

it('chats with a server\'s bot as the connected one: a question, its answer and the reply, with nothing launched here', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let emit: (event: HermesGatewayEvent) => void = () => undefined;
  const send = (type: string, payload: Record<string, unknown>) => emit({ admissionId: 'turn', payload, sessionId: 'chat', type });
  const answers: Record<string, () => Record<string, unknown>> = {
    'clarify.respond': () => {
      send('message.delta', { text: 'Blue it is.' });
      send('message.complete', { outcome: 'complete', text: 'Blue it is.' });
      return {};
    },
    'prompt.submit': () => {
      queueMicrotask(() => send('clarify.request', { choices: ['Red', 'Blue'], execution_generation: 1, prompt_id: 'q', question: 'Colour?' }));
      return { admission_id: 'turn' };
    },
    'session.resume': () => ({ info: { cwd: '/srv/vault', model: 'opus', provider: 'anthropic' }, session_id: 'chat' }),
  };
  const opened = vi.spyOn(HermesGatewayClient, 'open').mockResolvedValue({
    call: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      return answers[method]?.() ?? {};
    },
    close: () => undefined,
    isAlive: () => true,
    onClose: () => () => undefined,
    onEvent: (listener: typeof emit) => { emit = listener; return () => undefined; },
  } as unknown as HermesGatewayClient);
  const { host } = await createProviderHostFixture({
    overrides: { getResolvedProviderCliPath: async () => null },
    settings: { providerConfigs: { hermes: { enabled: true } } },
  });
  updateHermesProviderSettings(host.settings, { profile: 'default@vps', remotes: 'vps root@box.invalid /srv/vault' });
  const askUserQuestion = vi.fn<ProviderInteractionPort['askUserQuestion']>(async request => ({
    answers: { answer: 'Blue' }, interactionId: request.interactionId,
  }));
  const session = new HermesExecutionBackend(host.getRuntimeHost('hermes')).createSession({
    interactionPort: { askUserQuestion, dismissInteraction: vi.fn(), requestApproval: vi.fn() },
    lifecycle: 'persistent',
    nativePersistence: 'enabled',
    resumeSeed: { providerSessionId: 'chat', providerState: {} },
    workingDirectory: host.workingDirectory!,
  });
  onTestFinished(() => session.dispose());

  const events: ProviderExecutionEvent[] = [];
  for await (const event of session.execute({
    configuration: { permissionMode: 'normal', systemInstructions: { instructions: '', kind: 'main-agent' } },
    input: [{ text: 'Pick', type: 'text' }],
    signal: new AbortController().signal,
    toolPolicy: { kind: 'provider-default' },
  }).events) events.push(event);

  expect(events.at(-1)).toMatchObject({ reason: 'completed', type: 'turn_completed' });
  expect(JSON.stringify(events)).toContain('Blue it is.');
  expect(askUserQuestion).toHaveBeenCalledOnce();
  expect(calls.find(call => call.method === 'clarify.respond')?.params).toMatchObject({ answer: 'Blue', prompt_id: 'q' });
  expect(calls.find(call => call.method === 'prompt.submit')?.params).toMatchObject({ profile: 'default', text: 'Pick' });
  expect(opened).toHaveBeenCalledOnce();
  expect(spawn).not.toHaveBeenCalled();
});
