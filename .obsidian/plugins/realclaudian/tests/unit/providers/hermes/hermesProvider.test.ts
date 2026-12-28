import { getInstallationKey } from '@/core/device/InstallationKey';
import { JSONRPCErrorResponse } from '@/core/rpc/JSONRPCTransport';
import type { ACPSessionNotification } from '@/providers/acp';
import { isHermesSessionMissing, readHermesErrorDetail } from '@/providers/hermes/execution/hermesErrors';
import { hermesModelPolicy } from '@/providers/hermes/HermesModelPolicy';
import { buildHermesHistoryMessages } from '@/providers/hermes/history/hermesHistoryReplay';
import {
  decodeHermesModelId,
  encodeHermesModelId,
  readHermesSessionModels,
} from '@/providers/hermes/models';
import {
  normalizeHermesToolName,
  presentHermesToolUpdate,
  readHermesToolName,
} from '@/providers/hermes/normalization/hermesToolNormalization';
import { resolveHermesEditPolicy } from '@/providers/hermes/permissionModes';
import { buildHermesACPArgs } from '@/providers/hermes/runtime/HermesExecutionContext';
import { projectHermesModelSettings, updateHermesProviderSettings } from '@/providers/hermes/settings';

type Update = ACPSessionNotification['update'];

const text = (value: string) => ({ text: value, type: 'text' as const });

describe('Hermes provider', () => {
  it('launches the selected profile through ACP', () => {
    expect(buildHermesACPArgs('')).toEqual(['acp']);
    expect(buildHermesACPArgs('work')).toEqual(['-p', 'work', 'acp']);
  });

  it('round-trips model selection ids', () => {
    const id = encodeHermesModelId('anthropic:claude-haiku-5-5');
    expect(id).toBe('hermes/anthropic:claude-haiku-5-5');
    expect(decodeHermesModelId(id)).toBe('anthropic:claude-haiku-5-5');
    expect(decodeHermesModelId('claude-code/sonnet')).toBeNull();
  });

  it('reads models and session-wide reasoning levels from config options', () => {
    const { currentModelId, models } = readHermesSessionModels([
      {
        currentValue: 'anthropic:claude-haiku-5-5',
        id: 'model',
        name: 'Model',
        options: [
          { name: 'Haiku', value: 'anthropic:claude-haiku-5-5' },
          { name: 'Opus', value: 'anthropic:claude-opus-5-5' },
        ],
        type: 'select',
      },
      {
        currentValue: 'medium',
        id: 'reasoning_effort',
        name: 'Reasoning',
        options: [{ name: 'Low', value: 'low' }, { name: 'Medium', value: 'medium' }],
        type: 'select',
      },
    ] as never);
    expect(currentModelId).toBe('anthropic:claude-haiku-5-5');
    expect(models.map(model => model.rawId)).toEqual(['anthropic:claude-haiku-5-5', 'anthropic:claude-opus-5-5']);
    expect(models[0].reasoningEfforts.map(level => level.value)).toEqual(['low', 'medium']);
  });

  it('names a model as Hermes does, dropping a nickname saved by an earlier version', () => {
    const settings: { providerConfigs: Record<string, Record<string, unknown>> } = { providerConfigs: {} };
    updateHermesProviderSettings(settings, {
      catalogsByHost: {
        [getInstallationKey()]: {
          defaultModelId: null,
          models: [{ displayName: 'Anthropic · claude-opus-5-5', rawId: 'anthropic:claude-opus-5-5', reasoningEfforts: [] }],
          refreshedAt: 1,
        },
      },
    });
    settings.providerConfigs.hermes.modelAliases = { 'anthropic:claude-opus-5-5': 'My Opus' };
    expect(hermesModelPolicy.getModelOptions(settings).map(option => option.label)).toEqual(['Anthropic · claude-opus-5-5']);
    expect(projectHermesModelSettings(settings)).not.toHaveProperty('modelAliases');
  });

  it('maps permission modes to Hermes edit approval policies', () => {
    expect(resolveHermesEditPolicy('normal')).toBe('ask');
    expect(resolveHermesEditPolicy('acceptEdits')).toBe('workspace_session');
    expect(resolveHermesEditPolicy('yolo')).toBe('session');
  });

  it('recognizes a missing gateway session', () => {
    const missing = new JSONRPCErrorResponse('session/load', -32002, 'Not found', { details: 'not_found' });
    expect(readHermesErrorDetail(missing)).toBe('not_found');
    expect(isHermesSessionMissing(missing)).toBe(true);
    expect(isHermesSessionMissing(new Error('boom'))).toBe(false);
  });

  it('names tools from their titles and hides edit-approval updates', () => {
    expect(readHermesToolName('read_file: Welcome.md')).toBe('read_file');
    expect(normalizeHermesToolName('terminal')).toBe('Bash');
    expect(normalizeHermesToolName('custom_tool')).toBe('custom_tool');

    const seen = new Set<string>();
    const approval = { sessionUpdate: 'tool_call_update', status: 'completed', toolCallId: 'edit-approval-1' } as const;
    expect(presentHermesToolUpdate(approval as never, seen)).toBeNull();

    const call = presentHermesToolUpdate({
      sessionUpdate: 'tool_call',
      status: 'pending',
      title: 'read_file: Welcome.md',
      toolCallId: 't1',
    } as never, seen) as { rawInput?: Record<string, unknown> } | null;
    expect(call?.rawInput).toMatchObject({ file_path: 'Welcome.md' });
  });

  it('rebuilds chat history from a session/load replay', () => {
    const updates = [
      { content: text('Hello'), sessionUpdate: 'user_message_chunk' },
      { content: text('Thinking'), sessionUpdate: 'agent_thought_chunk' },
      { sessionUpdate: 'tool_call', status: 'pending', title: 'terminal: ls', toolCallId: 'c1' },
      {
        content: [{ content: text('Welcome.md'), type: 'content' }],
        sessionUpdate: 'tool_call_update',
        status: 'completed',
        toolCallId: 'c1',
      },
      { content: text('Hi there'), sessionUpdate: 'agent_message_chunk' },
      { content: text('Again'), sessionUpdate: 'user_message_chunk' },
      { sessionUpdate: 'tool_call', status: 'in_progress', title: 'terminal: sleep', toolCallId: 'c2' },
    ] as unknown as Update[];

    const messages = buildHermesHistoryMessages('s1', updates);
    expect(messages.map(message => [message.role, message.content])).toEqual([
      ['user', 'Hello'],
      ['assistant', 'Hi there'],
      ['user', 'Again'],
      ['assistant', ''],
    ]);
    expect(messages[1].toolCalls?.[0]).toMatchObject({ name: 'Bash', result: 'Welcome.md', status: 'completed' });
    expect(messages[1].contentBlocks?.map(block => block.type)).toEqual(['thinking', 'tool_use', 'text']);
    expect(messages[3].toolCalls?.[0].status).toBe('error');
    // Ids are positional, so a reload produces the same ids.
    expect(buildHermesHistoryMessages('s1', updates).map(message => message.id)).toEqual(messages.map(m => m.id));
  });

  it('hides compaction handoffs Hermes marks in the replay', () => {
    const summary = '[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted into the summary below.';
    const merged = '[PRIOR CONTEXT — for reference only; not a new message]\n\nEarlier reply\n\n'
      + `[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]\n\n${summary}`;
    const updates = [
      { _meta: { hermes: { compactionSummary: true } }, content: text(summary), sessionUpdate: 'user_message_chunk' },
      { content: text('Carried reply'), sessionUpdate: 'agent_message_chunk' },
      { content: text('Next'), sessionUpdate: 'user_message_chunk' },
      { _meta: { hermes: { containsCompactionSummary: true } }, content: text(merged), sessionUpdate: 'agent_message_chunk' },
      { content: text('Later'), sessionUpdate: 'user_message_chunk' },
      {
        _meta: { hermes: { containsCompactionSummary: true } },
        content: text(merged.replace('Earlier reply', '')),
        sessionUpdate: 'agent_message_chunk',
      },
    ] as unknown as Update[];

    expect(buildHermesHistoryMessages('s1', updates).map(message => [message.role, message.content])).toEqual([
      ['assistant', 'Carried reply'],
      ['user', 'Next'],
      ['assistant', 'Earlier reply'],
      ['user', 'Later'],
    ]);
  });
});
