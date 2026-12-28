import { NativeSessionArchiveSync } from '@/app/conversations/NativeSessionArchiveSync';
import type { ProviderSessionArchive } from '@/core/providers/types';
import type { ConversationMetadataSnapshot, ConversationPlacement } from '@/core/types';
import { ConversationLifecycle, type ConversationLifecycleStore } from '@/features/chat/conversation/ConversationLifecycle';

/** A user's pin, rename and delete reach the provider's own session (Hermes) after the vault commits them. */
function setup(options: { running?: string[]; failRename?: boolean } = {}) {
  const records = new Map<string, ConversationMetadataSnapshot>([
    ['a', { id: 'a', providerId: 'hermes', sessionId: 'local-a', title: 'A', createdAt: 1, lastActivityAt: 1 }],
    ['b', { id: 'b', providerId: 'hermes', sessionId: 'local-b', title: 'B', createdAt: 1, lastActivityAt: 1 }],
    ['draft', { id: 'draft', providerId: 'hermes', sessionId: null, title: 'Never sent', createdAt: 1, lastActivityAt: 1 }],
  ]);
  const native: string[] = [];
  const archive: ProviderSessionArchive = {
    setSessionsArchived: async (changes) => { native.push(...changes.map(c => `archive ${c.conversation.sessionId} ${c.isArchived}`)); },
    setSessionsPinned: async (changes) => { native.push(...changes.map(c => `pin ${c.conversation.sessionId} ${c.isPinned}`)); },
    renameSession: async (conversation, title) => {
      if (options.failRename) throw new Error('gateway refused');
      native.push(`rename ${conversation.sessionId} ${title}`);
    },
    deleteSession: async (conversation) => { native.push(`delete ${conversation.sessionId}`); },
  };
  const failures: unknown[] = [];
  const sync = new NativeSessionArchiveSync({
    getConversation: id => records.get(id) ?? null,
    getSessionArchive: async providerId => (providerId === 'hermes' ? archive : null),
    onFailure: (_providerId, error) => { failures.push(error); },
    onControlFailure: (_providerId, error) => { failures.push(error); },
  });
  const store: ConversationLifecycleStore = {
    ensureAllConversationMetadataLoaded: async () => undefined,
    getConversationList: () => [...records.values()],
    deleteConversation: async (id) => { records.delete(id); },
    renameConversation: async (id, title) => { records.get(id)!.title = title; },
    setConversationArchived: async () => undefined,
    setConversationsPlacement: async (ids, placement: ConversationPlacement) => {
      for (const id of ids) Object.assign(records.get(id)!, { isPinned: placement.isPinned ?? records.get(id)!.isPinned });
    },
    restoreConversations: async () => undefined,
    archiveProjectIfEmpty: async () => undefined,
    archiveConversationsIf: async () => 0,
  };
  const running = new Set(options.running ?? []);
  const lifecycle = new ConversationLifecycle({
    conversations: store,
    nativeSessions: sync,
    projects: { get: () => null, setArchived: async () => undefined },
    sessions: { get: () => null, isRunning: id => running.has(id), retire: async () => undefined, whenSettled: async () => true },
    views: { getAllViews: () => [] },
  });
  return { lifecycle, store, sync, native, failures, records };
}

it('mirrors a user\'s rename, pin and delete in order, with the committed values', async () => {
  const { lifecycle, sync, native, records } = setup();

  await lifecycle.rename('a', 'Reading list');
  await lifecycle.setPinned(['a', 'b'], true);
  await lifecycle.setPlacement(['b'], { isPinned: false });
  await lifecycle.delete(['a']);
  await sync.whenControlsSettled();

  expect(native).toEqual([
    'rename local-a Reading list',
    'pin local-a true',
    'pin local-b true',
    'pin local-b false',
    // Read before the record went.
    'delete local-a',
  ]);
  expect(records.has('a')).toBe(false);
});

it('leaves Hermes alone for automatic titles, project moves, running sessions and sessions never sent', async () => {
  const { lifecycle, store, sync, native } = setup({ running: ['b'] });

  // Automatic titles and the Bot Chat binding rename through the store, not the user's lifecycle.
  await store.renameConversation('a', 'Generated title');
  await lifecycle.setPlacement(['a'], { projectId: 'bot' });
  await lifecycle.delete(['b']);
  await lifecycle.rename('draft', 'Renamed draft');
  await lifecycle.delete(['draft']);
  await sync.whenControlsSettled();

  expect(native).toEqual([]);
});

it('reports a refused mirror and keeps mirroring what follows', async () => {
  const { lifecycle, sync, native, failures, records } = setup({ failRename: true });

  await lifecycle.rename('a', 'Reading list');
  await lifecycle.setPinned(['a'], true);
  await sync.whenControlsSettled();

  // The vault keeps the user's rename; Hermes said no.
  expect(records.get('a')?.title).toBe('Reading list');
  expect(failures).toEqual([new Error('gateway refused')]);
  expect(native).toEqual(['pin local-a true']);
});
