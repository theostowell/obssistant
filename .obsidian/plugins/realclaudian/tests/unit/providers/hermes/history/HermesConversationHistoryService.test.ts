import { HermesConversationHistoryService } from '@/providers/hermes/history/HermesConversationHistoryService';

describe('HermesConversationHistoryService transcript cache', () => {
  it('replays a session again only when its stored revision changed', async () => {
    let revision = 'r1';
    const readHistory = vi.fn(async () => [{ id: `m-${revision}`, role: 'user' as const, content: 'hi', timestamp: 1 }]);
    const service = new HermesConversationHistoryService(
      () => ({ readHistory, fork: vi.fn() }),
      () => ({ readSessionRevision: async () => revision }),
    );
    const input = { sessionId: 's1', providerState: {}, messages: [] } as never;

    const first = await service.hydrateConversationHistory(input, '/vault');
    first.messages![0].content = 'mutated by the view';
    const second = await service.hydrateConversationHistory(input, '/vault');
    expect(readHistory).toHaveBeenCalledTimes(1);
    expect(second.messages?.[0]).toMatchObject({ id: 'm-r1', content: 'hi' });

    revision = 'r2';
    const third = await service.hydrateConversationHistory(input, '/vault');
    expect(readHistory).toHaveBeenCalledTimes(2);
    expect(third.messages?.[0].id).toBe('m-r2');
  });
});
