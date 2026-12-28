import type { GrokBotEntry } from '@/providers/grokbot/client/GrokBotClient';
import { GrokBotConversationHistoryService } from '@/providers/grokbot/history/GrokBotConversationHistoryService';

const entry = (seq: number, body: Record<string, unknown>): GrokBotEntry => ({ id: `e${seq}`, seq, updatedSeq: seq, body });
const input = { sessionId: 'bot', messages: [] };

function setup(entries: GrokBotEntry[]) {
  const state = { entries, offline: false };
  const service = new GrokBotConversationHistoryService(() => ({
    listEntries: async (_agentId, limit) => {
      if (state.offline) throw new Error('offline');
      const newest = [...state.entries].reverse().slice(0, limit);
      return { entries: newest, revision: String(newest[0]?.updatedSeq ?? '') };
    },
  }));
  return { service, state };
}

it('shows the chat in order, with cards in words and without messages between bots', async () => {
  const { service } = setup([
    entry(1, { kind: 'message', role: 'user', content: 'Refund them?', timestampMs: 1_000 }),
    entry(2, { kind: 'message', role: 'assistant', content: 'internal', toAgent: { name: 'CTO' } }),
    entry(3, { kind: 'event', event: { type: 'automation-changed' } }),
    entry(4, { kind: 'send-message', message: { type: 'text', content: 'Which ones?' }, timestampMs: 2_000 }),
    entry(5, { kind: 'send-message', message: { type: 'widget', widget: { prompt: 'Pick', options: [{ label: 'All' }, { label: 'None' }] } } }),
  ]);
  const { messages } = await service.hydrateConversationHistory(input, '/vault');
  expect(messages!.map(message => [message.id, message.role])).toEqual([['e1', 'user'], ['e4', 'assistant'], ['e5', 'assistant']]);
  expect(messages![0]).toMatchObject({ content: 'Refund them?', timestamp: 1_000 });
  expect(messages![1]).toMatchObject({ content: 'Which ones?', timestamp: 2_000 });
  expect(messages![2].content).toMatch(/^Pick\n\n- All\n- None\n\n/);
  expect(messages![2].isAutomaticResponse).toBe(true);
});

it('does not mistake going offline for a change, and reloads a chat it could not read', async () => {
  const { service, state } = setup([entry(1, { kind: 'send-message', message: { type: 'text', content: 'Hi' } })]);
  const revision = await service.readNativeHistoryRevision(input);
  state.offline = true;
  expect(await service.readNativeHistoryRevision(input)).toBe(revision);

  const stored = await service.hydrateConversationHistory(input, '/vault');
  expect(stored.messages).toEqual([]);
  state.offline = false;
  const afterFailure = await service.readNativeHistoryRevision(input);
  expect(await service.readNativeHistoryRevision(input)).not.toBe(afterFailure);
});
