import type {
  ACPAvailableCommand,
  ACPPlanEntry,
  ACPRequestPermissionRequest,
  ACPSessionConfigOption,
  ACPSessionUpdate,
  ACPToolCallContent,
  ACPUsage,
} from '@/providers/acp';

import { HERMES_SUMMARY_DELIMITER } from '../history/hermesHistoryReplay';
import { HERMES_EDIT_POLICY_CONFIG_ID, HERMES_MODEL_CONFIG_ID, HERMES_REASONING_CONFIG_ID } from '../models';

/**
 * The gateway's sessions, events and controls in ACP's shapes, as Hermes' own `hermes acp` translates them for editors
 * (`acp_adapter/` in Hermes), so chats, history and approvals above work the same for a local and a remote Hermes.
 */
type Row = Readonly<Record<string, unknown>>;

/** Hermes' reasoning ladder (`VALID_REASONING_EFFORTS`); `none` turns reasoning off. */
const REASONING_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
const EDIT_POLICIES = [['ask', 'Default'], ['workspace_session', 'Accept Edits'], ['session', 'Don\'t Ask']] as const;
/** Results are kept with the chat; Hermes' own copy stays whole. */
const RESULT_LIMIT = 20_000;

export interface HermesModelChoice {
  readonly id: string;
  readonly model: string;
  readonly name: string;
  readonly provider: string;
  /** Null: the full ladder. */
  readonly reasoningLevels: readonly string[] | null;
}

/** The profile's usable models from `model.options`, with the `<provider>:<model>` ids Hermes gives editors. */
export function readGatewayModels(result: Row): HermesModelChoice[] {
  const choices = new Map<string, HermesModelChoice>();
  for (const provider of asRows(result.providers)) {
    const slug = asText(provider.slug).toLowerCase();
    if (!slug || !Array.isArray(provider.models)) continue;
    const unavailable = new Set(Array.isArray(provider.unavailable_models) ? provider.unavailable_models : []);
    const capabilities = asRow(provider.capabilities);
    for (const model of provider.models) {
      if (typeof model !== 'string' || !model || unavailable.has(model)) continue;
      const efforts = asRow(capabilities[model]).reasoning_efforts;
      const id = `${editorProvider(slug, provider.is_user_defined === true)}:${model}`;
      if (choices.has(id)) continue;
      choices.set(id, {
        id,
        model,
        name: `${asText(provider.name) || slug} · ${model}`,
        provider: slug,
        reasoningLevels: Array.isArray(efforts) && efforts.length > 0 ? efforts.filter(level => typeof level === 'string') : null,
      });
    }
  }
  return [...choices.values()];
}

/** A provider the user defined is `custom:<name>` to editors. */
function editorProvider(slug: string, userDefined: boolean): string {
  return !slug.startsWith('custom') && (userDefined || slug === 'ollama') ? `custom:${slug}` : slug;
}

/** The session's settings as the pickers read them; `info` is the gateway's `session.info`. */
export function buildGatewayConfigOptions(info: Row, models: readonly HermesModelChoice[]): ACPSessionConfigOption[] {
  const model = asText(info.model);
  const provider = asText(info.provider).toLowerCase();
  const current = models.find(choice => choice.model === model && (choice.provider === provider || choice.id === `${provider}:${model}`));
  const currentId = current?.id ?? (provider ? `${provider}:${model}` : model);
  const offered = models.map(choice => ({ name: choice.name, value: choice.id }));
  if (model && !current) offered.unshift({ name: provider ? `${provider} · ${model}` : model, value: currentId });

  const supported = current?.reasoningLevels;
  const levels = REASONING_LEVELS.filter(level => level === 'none' || !supported || supported.includes(level));
  const effort = asText(info.reasoning_effort);
  // Hermes reports the level in force, so `default` is offered only while none is set.
  const isSet = levels.includes(effort);

  const options: ACPSessionConfigOption[] = [];
  const select = (id: string, name: string, currentValue: string, choices: { name: string; value: string }[]): void => {
    options.push({ currentValue, id, name, options: choices, type: 'select' });
  };
  if (typeof info.edit_approval_policy === 'string') {
    select(HERMES_EDIT_POLICY_CONFIG_ID, 'Edits', info.edit_approval_policy, EDIT_POLICIES.map(([value, name]) => ({ name, value })));
  }
  if (offered.length > 0) select(HERMES_MODEL_CONFIG_ID, 'Model', currentId, offered);
  select(HERMES_REASONING_CONFIG_ID, 'Reasoning effort', isSet ? effort : 'default',
    (isSet ? levels : ['default', ...levels]).map(value => ({ name: value, value })));
  return options;
}

/** Commands answered without `slash.exec` (see `HermesGatewayConnection`). */
const OWN_COMMANDS = new Set(['/compress', '/retry', '/undo']);

/** The commands and skills Hermes Desktop offers for this profile, from `commands.catalog`. */
export function readGatewayCommands(catalog: Row): ACPAvailableCommand[] {
  const meta = asRow(catalog.commands);
  const commands: ACPAvailableCommand[] = [];
  for (const pair of Array.isArray(catalog.pairs) ? catalog.pairs : []) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !pair[0].startsWith('/')) continue;
    const [name, description] = pair as [string, unknown];
    const known = Object.hasOwn(meta, name) ? asRow(meta[name]) : null;
    // Hermes marks the ones that only work in a terminal or a messaging app; skills have no mark.
    if (known && !OWN_COMMANDS.has(name) && (known.desktop || known.slash_exec !== true)) continue;
    commands.push({ description: asText(description), name: name.slice(1) });
  }
  return commands;
}

/** The transcript as the updates `hermes acp` replays on load. Rows a compaction summarized away are left out. */
export function replayGatewayTranscript(messages: unknown): ACPSessionUpdate[] {
  const updates: ACPSessionUpdate[] = [];
  const calls = new Map<string, string>();
  const live = asRows(messages).filter(message => message.archived !== true)
    .sort((left, right) => asNumber(left.row_id) - asNumber(right.row_id));
  for (const message of live) {
    if (message.role === 'user' || message.role === 'assistant') {
      const thought = message.role === 'assistant' ? flattenText(message.reasoning_content) || flattenText(message.reasoning) : '';
      if (thought) updates.push({ content: { text: thought, type: 'text' }, sessionUpdate: 'agent_thought_chunk' });
      const text = flattenText(message.content);
      if (text) {
        const summary = classifySummary(text);
        updates.push({
          ...(summary ? { _meta: { hermes: { [summary]: true } } } : {}),
          content: { text, type: 'text' },
          sessionUpdate: message.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
        });
      }
    }
    if (message.role === 'assistant') {
      for (const call of asRows(message.tool_calls)) {
        const id = asText(call.id) || asText(call.call_id);
        if (!id) continue;
        const fn = asRow(call.function);
        const name = asText(fn.name) || asText(call.name) || 'tool';
        calls.set(id, name);
        updates.push(toolStart(id, name, fn.arguments ?? call.arguments));
      }
    } else if (message.role === 'tool') {
      const id = asText(message.tool_call_id);
      const name = calls.get(id);
      if (name) updates.push(toolComplete(id, name, message.content));
    }
  }
  return updates;
}

function classifySummary(text: string): 'compactionSummary' | 'containsCompactionSummary' | null {
  const end = text.indexOf(HERMES_SUMMARY_DELIMITER);
  const start = (end < 0 ? text : text.slice(end + HERMES_SUMMARY_DELIMITER.length)).trimStart();
  if (!start.startsWith('[CONTEXT COMPACTION') && !start.startsWith('[CONTEXT SUMMARY]:')) return null;
  return end < 0 ? 'compactionSummary' : 'containsCompactionSummary';
}

export function toolStart(id: string, name: string, rawArgs: unknown): ACPSessionUpdate {
  const args = parseArgs(rawArgs);
  const preview = ['command', 'path', 'pattern', 'query', 'url', 'name', 'goal', 'action']
    .map(key => asText(args[key]).split('\n')[0]).find(Boolean);
  return {
    rawInput: toolInput(name, args),
    sessionUpdate: 'tool_call',
    status: 'in_progress',
    title: preview ? `${name}: ${preview.slice(0, 80)}` : name,
    toolCallId: id,
  };
}

/** Hermes' arguments under the names Claudian's tool cards read. */
function toolInput(name: string, args: Row): Record<string, unknown> {
  const { path, ...rest } = args;
  switch (name) {
    case 'read_file':
    case 'write_file':
    case 'patch':
      return { ...rest, ...(path === undefined ? {} : { file_path: path }) };
    case 'web_extract':
      return { ...args, url: Array.isArray(args.urls) ? args.urls.join(', ') : asText(args.url) };
    case 'delegate_task': {
      const goals = [args, ...asRows(args.tasks)].map(task => asText(task.goal)).filter(Boolean);
      return { ...args, description: goals[0]?.slice(0, 80) || 'Delegated task', prompt: goals.join('\n\n') };
    }
    case 'skill_view':
      return { ...args, skill: asText(args.name) };
    case 'todo':
      return Array.isArray(args.todos)
        ? { ...args, todos: readTodos(args.todos).map(todo => ({ ...todo, activeForm: todo.content })) }
        : { ...args };
    default:
      return { ...args };
  }
}

export function toolComplete(id: string, name: string, result: unknown, isError = false): ACPSessionUpdate {
  const data = parseResult(result);
  const failed = isError || toolFailed(result, data);
  const text = data ? formatResult(name, data) : flattenText(result);
  const shown = text.length > RESULT_LIMIT ? `${text.slice(0, RESULT_LIMIT)}\n… (shortened)` : text;
  return {
    content: shown ? [textContent(shown)] : [],
    sessionUpdate: 'tool_call_update',
    status: failed ? 'failed' : 'completed',
    toolCallId: id,
  };
}

/** Plain text may well contain "error", so only a structured failure counts. */
function toolFailed(result: unknown, data: Row | null): boolean {
  if (!data) return typeof result === 'string' && result.startsWith('Error executing tool \'');
  const exitCode = data.exit_code ?? data.returncode;
  return data.success === false || data.ok === false || (typeof exitCode === 'number' && exitCode !== 0)
    || Boolean(data.error && !data.content && !data.output);
}

function formatResult(name: string, data: Row): string {
  if (name === 'skill_view' && data.success === true) return asText(data.description) || `Loaded ${asText(data.name)}`;
  const body = ['output', 'content', 'result', 'message'].map(key => flattenText(data[key])).find(Boolean) ?? '';
  const exitCode = data.exit_code ?? data.returncode;
  const notes = [
    flattenText(data.error),
    typeof exitCode === 'number' && exitCode !== 0 ? `Exit code ${exitCode}` : '',
  ];
  const text = [body, ...notes].filter(Boolean).join('\n\n');
  if (text) return text;
  if (Array.isArray(data.files) && name === 'search_files') return data.files.join('\n');
  if (Array.isArray(data.matches)) {
    return asRows(data.matches).map(match => `${asText(match.path) || asText(match.file)}:${asNumber(match.line ?? match.line_number)}: `
      + (asText(match.content) || asText(match.text)).trim()).join('\n');
  }
  return JSON.stringify(data, null, 2);
}

export function todoPlan(todos: unknown): ACPSessionUpdate {
  return {
    entries: readTodos(todos).map((todo): ACPPlanEntry => ({ ...todo, priority: 'medium' })),
    sessionUpdate: 'plan',
  };
}

function readTodos(todos: unknown): { content: string; status: ACPPlanEntry['status'] }[] {
  return asRows(todos).map(todo => ({
    content: asText(todo.content) || asText(todo.id),
    // A cancelled step is over, and there is no status for that here.
    status: todo.status === 'in_progress' ? 'in_progress'
      : todo.status === 'completed' || todo.status === 'cancelled' ? 'completed' : 'pending',
  }));
}

/** An approval or question the gateway asks, as a permission request, and what each option answers. */
export interface HermesPermissionCard {
  readonly answers: ReadonlyMap<string, string>;
  readonly request: ACPRequestPermissionRequest;
}

const APPROVAL_OPTIONS = [
  ['once', 'allow_once', 'allow_once', 'Allow once'],
  ['session', 'allow_session', 'allow_always', 'Allow for session'],
  ['always', 'allow_always', 'allow_always', 'Allow always'],
  ['deny', 'deny', 'reject_once', 'Deny'],
] as const;

export function approvalCard(sessionId: string, prompt: Row): HermesPermissionCard {
  const choices = Array.isArray(prompt.choices) ? prompt.choices : [];
  const offered = APPROVAL_OPTIONS.filter(([choice]) => choices.includes(choice));
  const id = asText(prompt.prompt_id);
  const command = asText(prompt.command);
  const description = asText(prompt.description);
  const edit = prompt.edit ? asRow(prompt.edit) : null;
  const diff: ACPToolCallContent | null = edit && {
    newText: asText(edit.new_text), oldText: typeof edit.old_text === 'string' ? edit.old_text : null, path: asText(edit.path), type: 'diff',
  };
  return {
    answers: new Map(offered.map(([choice, optionId]) => [optionId, choice])),
    request: {
      options: offered.map(([, optionId, kind, name]) => ({ kind, name, optionId })),
      sessionId,
      toolCall: edit && diff
        ? {
          content: [diff],
          kind: 'edit',
          rawInput: { arguments: edit.arguments, tool: edit.tool_name },
          status: 'pending',
          title: `Approve edit: ${diff.path}`,
          toolCallId: `edit-approval-${id}`,
        }
        : {
          content: [textContent(description ? `${description}\n$ ${command}` : `$ ${command}`)],
          kind: 'execute',
          rawInput: { command, description },
          status: 'pending',
          title: description ? `${description}: ${command}` : command,
          toolCallId: `perm-check-${id}`,
        },
    },
  };
}

/** The part of a settled reply not shown yet: `streamed` is its open segment, `segments` the ones before it. */
export function finalRemainder(
  text: string,
  shown: { readonly streamed: string; readonly segments: readonly string[] },
  reused: boolean,
): string {
  const { segments, streamed } = shown;
  if (!text || (reused && (streamed || segments.length > 0))) return '';
  if (text.startsWith(streamed)) {
    return !streamed && segments.some(segment => segment.trim() === text.trim()) ? '' : text.slice(streamed.length);
  }
  return text.trim() === streamed.trim() ? '' : `\n\n${text}`;
}

export function turnUsage(stats: Row): ACPUsage {
  return {
    cachedReadTokens: asNumber(stats.cache_read_tokens) || null,
    inputTokens: asNumber(stats.input_tokens),
    outputTokens: asNumber(stats.output_tokens),
    thoughtTokens: asNumber(stats.reasoning_tokens) || null,
    totalTokens: asNumber(stats.total_tokens),
  };
}

export function asRow(value: unknown): Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
}

export function asRows(value: unknown): Row[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is Row => entry !== null && typeof entry === 'object' && !Array.isArray(entry))
    : [];
}

export function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Stored content is a string, or a list of parts of which the text ones are shown. */
function flattenText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (!Array.isArray(value)) return '';
  return value.map(part => (typeof part === 'string' ? part : asText(asRow(part).text) || asText(asRow(part).content)).trim())
    .filter(Boolean).join('\n');
}

function parseArgs(value: unknown): Row {
  if (typeof value !== 'string') return asRow(value);
  return parseResult(value) ?? {};
}

function parseResult(value: unknown): Row | null {
  if (typeof value !== 'string') return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : null;
  if (!value.trimStart().startsWith('{')) return null;
  try {
    return asRow(JSON.parse(value));
  } catch {
    return null;
  }
}

function textContent(text: string): ACPToolCallContent {
  return { content: { text, type: 'text' }, type: 'content' };
}
