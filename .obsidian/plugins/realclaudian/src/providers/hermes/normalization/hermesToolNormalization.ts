import { SESSION_TOOL_MCP_SERVER_NAME } from '@/core/session-tools/sessionToolMCP';
import {
  isSessionTool,
  TOOL_BASH,
  TOOL_EDIT,
  TOOL_GENERATE_IMAGE,
  TOOL_GREP,
  TOOL_READ,
  TOOL_SKILL,
  TOOL_SUBAGENT,
  TOOL_TODO_WRITE,
  TOOL_WEB_FETCH,
  TOOL_WEB_SEARCH,
  TOOL_WRITE,
} from '@/core/tools/toolNames';
import type { ToolProviderPayload } from '@/core/types';
import {
  type ACPResolvedToolRawName,
  type ACPSessionNotification,
  ACPToolStreamAdapter,
} from '@/providers/acp';

/** Hermes tool names (the part of an ACP tool title before `: `) that have a Claudian presentation. */
const HERMES_TOOL_NAME_MAP: Readonly<Record<string, string>> = {
  delegate_task: TOOL_SUBAGENT,
  image_generate: TOOL_GENERATE_IMAGE,
  patch: TOOL_EDIT,
  read_file: TOOL_READ,
  search_files: TOOL_GREP,
  skill_view: TOOL_SKILL,
  terminal: TOOL_BASH,
  todo: TOOL_TODO_WRITE,
  web_extract: TOOL_WEB_FETCH,
  web_search: TOOL_WEB_SEARCH,
  write_file: TOOL_WRITE,
};

/** MCP tools reach Hermes' model as `mcp_<server>_<tool>`. */
const SESSION_TOOL_PREFIXES = [`mcp_${SESSION_TOOL_MCP_SERVER_NAME}_`, `${SESSION_TOOL_MCP_SERVER_NAME}_`];

type ToolUpdate = Extract<ACPSessionNotification['update'], { sessionUpdate: 'tool_call' | 'tool_call_update' }>;

/** `read_file: Welcome.md` names `read_file`; a bare title is the tool name itself. */
export function readHermesToolName(title: string | null | undefined): string {
  const trimmed = title?.trim() ?? '';
  const separator = trimmed.indexOf(': ');
  const name = separator > 0 ? trimmed.slice(0, separator) : trimmed;
  return /^[A-Za-z0-9_.-]+$/.test(name) ? name : 'tool';
}

export function normalizeHermesToolName(rawName: string): string {
  const name = readHermesToolName(rawName);
  if (Object.hasOwn(HERMES_TOOL_NAME_MAP, name)) return HERMES_TOOL_NAME_MAP[name];
  for (const prefix of SESSION_TOOL_PREFIXES) {
    if (name.startsWith(prefix) && isSessionTool(name.slice(prefix.length))) return name.slice(prefix.length);
  }
  return name;
}

/**
 * Hermes sends a tool's arguments only for tools it has no formatter for. For the rest, the title preview, the
 * locations and the start content (`$ <command>`) identify the target, so Claudian's tool cards are built from those.
 */
export function presentHermesToolUpdate<T extends ToolUpdate>(update: T, seen: Set<string>): T | null {
  if (update.sessionUpdate === 'tool_call_update' && !seen.has(update.toolCallId)) return null;
  seen.add(update.toolCallId);
  if (update.sessionUpdate !== 'tool_call' || isRecord(update.rawInput)) return update;
  const rawInput = synthesizeHermesToolInput(update);
  return rawInput ? { ...update, rawInput } : update;
}

function synthesizeHermesToolInput(update: ToolUpdate): Record<string, unknown> | null {
  const name = readHermesToolName(update.title);
  const preview = readTitlePreview(update.title);
  const path = update.locations?.find(location => typeof location.path === 'string' && location.path)?.path ?? null;
  const startText = readFirstText(update.content);
  switch (name) {
    case 'read_file':
    case 'write_file':
    case 'patch':
      return path || preview ? { file_path: path ?? preview } : null;
    case 'terminal': {
      const command = startText?.startsWith('$ ') ? startText.slice(2) : preview;
      return command ? { command } : null;
    }
    case 'search_files':
      return preview ? { pattern: preview, ...(path ? { path } : {}) } : null;
    case 'web_search':
      return preview ? { query: preview } : null;
    case 'web_extract':
      return preview ? { url: preview } : null;
    case 'delegate_task':
      return { description: preview || 'Delegated task', prompt: startText ?? preview };
    case 'skill_view':
      return preview ? { skill: preview } : null;
    default:
      return preview ? { summary: preview } : null;
  }
}

export function buildHermesToolProviderPayload(
  rawName: string,
  rawInput: unknown,
  rawOutput: unknown,
): ToolProviderPayload | undefined {
  const payload: ToolProviderPayload = { rawName: readHermesToolName(rawName) };
  if (rawInput !== undefined) payload.rawInput = rawInput;
  if (rawOutput !== undefined) payload.rawOutput = rawOutput;
  return payload;
}

export function createHermesToolStreamAdapter(): ACPToolStreamAdapter {
  return new ACPToolStreamAdapter({
    buildToolProviderPayload: (rawName, rawInput, rawOutput) => buildHermesToolProviderPayload(rawName ?? 'tool', rawInput, rawOutput),
    normalizeToolInput: (_rawName, input) => input,
    normalizeToolName: rawName => normalizeHermesToolName(rawName ?? 'tool'),
    // Hermes formats every result as display text (Read results already carry their own line numbers).
    normalizeToolResultDetails: () => ({ resultFormat: 'plain' }),
    resolveRawToolName: (current, update) => resolveHermesRawToolName(current, update),
  });
}

function resolveHermesRawToolName(
  current: ACPResolvedToolRawName | undefined,
  update: { kind?: string | null; title?: string | null },
): ACPResolvedToolRawName {
  if (current?.provenance === 'title') return current;
  const title = update.title?.trim();
  if (title) return { provenance: 'title', rawName: readHermesToolName(title) };
  if (current) return current;
  const kind = update.kind?.trim();
  return kind ? { provenance: 'kind', rawName: kind } : { provenance: 'fallback', rawName: 'tool' };
}

function readTitlePreview(title: string | null | undefined): string {
  const trimmed = title?.trim() ?? '';
  const separator = trimmed.indexOf(': ');
  return separator > 0 ? trimmed.slice(separator + 2).trim() : '';
}

function readFirstText(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  for (const entry of content) {
    if (!isRecord(entry) || entry.type !== 'content' || !isRecord(entry.content)) continue;
    const text = entry.content.text;
    if (typeof text === 'string' && text.trim()) return text.trim();
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
