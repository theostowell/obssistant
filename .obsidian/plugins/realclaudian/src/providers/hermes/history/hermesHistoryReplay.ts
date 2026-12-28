import type { ChatMessage, ContentBlock, ToolCallInfo } from '@/core/types';
import type { ACPSessionNotification } from '@/providers/acp';

import {
  buildHermesToolProviderPayload,
  normalizeHermesToolName,
  presentHermesToolUpdate,
  readHermesToolName,
} from '../normalization/hermesToolNormalization';

type Update = ACPSessionNotification['update'];

interface TurnBuilder {
  readonly assistant: ChatMessage;
  readonly blocks: ContentBlock[];
  readonly toolCalls: ToolCallInfo[];
}

/**
 * Builds chat messages from the transcript Hermes replays on `session/load`: user chunks start a turn; thoughts,
 * replies and tool calls fill it. Hermes replays each stored message as one chunk, so adjacent chunks of the same
 * kind are separate messages and are joined with a blank line. The replay carries no timestamps or turn ids, so ids
 * are positional within the session, which is stable because Hermes only appends.
 */
export function buildHermesHistoryMessages(sessionId: string, updates: readonly Update[]): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const seenTools = new Set<string>();
  const toolsById = new Map<string, ToolCallInfo>();
  let turn: TurnBuilder | null = null;
  let index = 0;

  const finishTurn = (): void => {
    if (!turn) return;
    const { assistant, blocks, toolCalls } = turn;
    if (assistant.content || blocks.length > 0 || toolCalls.length > 0) {
      if (blocks.length > 0) assistant.contentBlocks = blocks;
      if (toolCalls.length > 0) assistant.toolCalls = toolCalls;
      messages.push(assistant);
    }
    turn = null;
  };

  const startTurn = (automatic: boolean): TurnBuilder => {
    finishTurn();
    const id = `${sessionId}:${index}:assistant`;
    turn = {
      assistant: {
        assistantMessageId: id,
        content: '',
        id,
        role: 'assistant',
        timestamp: 0,
        turnId: id,
        ...(automatic ? { isAutomaticResponse: true } : {}),
      },
      blocks: [],
      toolCalls: [],
    };
    return turn;
  };

  // Read through a function: TypeScript narrows `turn` to null after the closures above reassign it.
  const currentTurn = (): TurnBuilder | null => turn;
  let lastKind: Update['sessionUpdate'] | null = null;
  for (const update of updates) {
    index += 1;
    switch (update.sessionUpdate) {
      case 'user_message_chunk': {
        const text = readChunkText(update);
        if (text === null) break;
        const previous = messages.at(-1);
        // Consecutive user chunks are one user message (text, then its attachments).
        if (lastKind === 'user_message_chunk' && previous?.role === 'user' && !currentTurn()?.assistant.content) {
          if (text) previous.content = previous.content ? `${previous.content}\n\n${text}` : text;
          break;
        }
        finishTurn();
        const id = `${sessionId}:${index}:user`;
        messages.push({ content: text, id, role: 'user', timestamp: 0, userMessageId: id });
        startTurn(false);
        break;
      }
      case 'agent_thought_chunk': {
        const text = readText(update.content);
        if (!text) break;
        const current = currentTurn() ?? startTurn(true);
        current.blocks.push({ content: text, type: 'thinking' });
        break;
      }
      case 'agent_message_chunk': {
        const text = readChunkText(update);
        if (!text) break;
        const current = currentTurn() ?? startTurn(true);
        current.blocks.push({ content: text, type: 'text' });
        current.assistant.content += current.assistant.content ? `\n\n${text}` : text;
        break;
      }
      case 'tool_call': {
        const presented = presentHermesToolUpdate(update, seenTools);
        if (!presented) break;
        const current = currentTurn() ?? startTurn(true);
        const rawName = readHermesToolName(presented.title);
        const input = isRecord(presented.rawInput) ? presented.rawInput : {};
        const call: ToolCallInfo = {
          id: `${sessionId}:${presented.toolCallId}`,
          input,
          name: normalizeHermesToolName(rawName),
          providerPayload: buildHermesToolProviderPayload(rawName, presented.rawInput, undefined),
          resultFormat: 'plain',
          status: 'running',
        };
        if (presented.status === 'completed' || presented.status === 'failed') completeTool(call, presented);
        toolsById.set(presented.toolCallId, call);
        current.toolCalls.push(call);
        current.blocks.push({ toolId: call.id, type: 'tool_use' });
        break;
      }
      case 'tool_call_update': {
        const call = toolsById.get(update.toolCallId);
        if (call && (update.status === 'completed' || update.status === 'failed')) completeTool(call, update);
        break;
      }
      default:
        break;
    }
    lastKind = update.sessionUpdate;
  }
  finishTurn();
  // A reply that ends with a tool still running was cut off when the transcript was saved.
  for (const call of toolsById.values()) {
    if (call.status === 'running') {
      call.status = 'error';
      call.result = 'This tool call ended without a result.';
    }
  }
  return messages;
}

function completeTool(call: ToolCallInfo, update: { content?: unknown; status?: string | null }): void {
  call.status = update.status === 'failed' ? 'error' : 'completed';
  const text = readToolContent(update.content);
  if (text) call.result = text;
}

const PRIOR_CONTEXT_HEADER = '[PRIOR CONTEXT — for reference only; not a new message]';
export const HERMES_SUMMARY_DELIMITER = '[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]';

/**
 * Chunk text without Hermes' compaction handoff, or null for a chunk that is only a handoff. Hermes marks them in
 * `_meta.hermes`: `compactionSummary` is a whole summary, `containsCompactionSummary` is real content kept before
 * the summary (between the prior-context header and the delimiter).
 */
function readChunkText(update: { _meta?: unknown; content: unknown }): string | null {
  const hermes = isRecord(update._meta) && isRecord(update._meta.hermes) ? update._meta.hermes : {};
  if (hermes.compactionSummary === true) return null;
  const text = readText(update.content);
  const end = hermes.containsCompactionSummary === true ? text.indexOf(HERMES_SUMMARY_DELIMITER) : -1;
  if (end < 0) return text;
  return text.slice(0, end).replace(PRIOR_CONTEXT_HEADER, '').trim() || null;
}

function readText(content: unknown): string {
  if (!isRecord(content)) return '';
  if (content.type === 'text' && typeof content.text === 'string') return content.text;
  if (content.type === 'image') return '';
  return typeof content.text === 'string' ? content.text : '';
}

function readToolContent(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const entry of content) {
    if (!isRecord(entry)) continue;
    if (entry.type === 'content' && isRecord(entry.content) && typeof entry.content.text === 'string') {
      parts.push(entry.content.text);
    } else if (entry.type === 'diff' && typeof entry.path === 'string') {
      parts.push(`Edited ${entry.path}`);
    }
  }
  return parts.join('\n\n');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
