import { randomUUID } from 'node:crypto';

import { parseCompactCommand } from '@/core/commands/compactCommand';
import {
  type ProviderExecutionRequest,
  type ProviderExecutionRun,
  type ProviderExecutionSession,
  type ProviderSessionConfig,
  type ProviderSessionEvent,
  type ProviderSessionSnapshot,
  type ProviderSessionStatus,
  RequestedRunChannel,
  SessionSnapshotState,
} from '@/core/execution';
import { appendExecutionContext } from '@/core/prompt/promptContext';
import { t } from '@/i18n/i18n';

import type { GrokBotClient } from '../client/GrokBotClient';
import { GrokBotError } from '../client/GrokBotError';
import { isUserEntry, readGrokBotReply } from '../history/grokBotTranscript';
import { GROK_BOT_PROVIDER_ID } from '../settings';

const POLL_MS = 1_500;
/** A bot never says it has finished. After this long without another message the turn ends; later ones still show up. */
const QUIET_MS = 8_000;
const NO_REPLY_MS = 5 * 60_000;
const POLLED_ENTRIES = 50;

interface ActiveExecution {
  readonly run: RequestedRunChannel;
  readonly stopped: AbortController;
}

/** One chat's connection to its Grok Bot: posts the message, then follows the bot's transcript for the replies. */
export class GrokBotExecutionSession implements ProviderExecutionSession {
  readonly providerId = GROK_BOT_PROVIDER_ID;
  readonly sessionInstanceId = randomUUID();
  readonly #state: SessionSnapshotState;
  #active: ActiveExecution | null = null;
  #disposed = false;

  constructor(
    private readonly client: Pick<GrokBotClient, 'listEntries' | 'sendMessage' | 'interrupt'>,
    private readonly config: ProviderSessionConfig,
  ) {
    this.#state = new SessionSnapshotState({
      providerId: this.providerId,
      readProviderSessionId: () => config.resumeSeed?.providerSessionId,
      sessionInstanceId: this.sessionInstanceId,
    });
  }

  execute(request: ProviderExecutionRequest): ProviderExecutionRun {
    if (this.#disposed) throw new Error('Grok Bot execution session is disposed.');
    if (this.#active) throw new Error('Grok Bot execution session is already executing.');
    const stopped = new AbortController();
    const run = new RequestedRunChannel({
      onCancel: () => {
        stopped.abort();
        this.#settle(run);
        run.finish({ type: 'cancelled' });
      },
      sessionInstanceId: this.sessionInstanceId,
    });
    this.#active = { run, stopped };
    this.#state.setStatus('executing');
    run.attachAbortSignal(request.signal);
    if (!run.isCancellationRequested) void this.#perform(run, stopped.signal, request);
    return run;
  }

  cancel(): void {
    this.#active?.run.cancel();
  }

  getSnapshot(): ProviderSessionSnapshot {
    return this.#state.getSnapshot();
  }

  getStatus(): ProviderSessionStatus {
    return this.#state.status;
  }

  onEvent(listener: (event: ProviderSessionEvent) => void): () => void {
    return this.#state.onEvent(listener);
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.cancel();
    this.#state.clearListeners();
    this.#state.setStatus('disposed');
  }

  async #perform(run: RequestedRunChannel, stopped: AbortSignal, request: ProviderExecutionRequest): Promise<void> {
    const agentId = this.config.resumeSeed?.providerSessionId;
    const text = request.input.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('\n\n').trim();
    const refusal = this.#refusal(request, agentId, text);
    if (refusal || !agentId) {
      this.#fail(run, 'configuration', refusal ?? t('chat.bots.grok.chatOnly'));
      return;
    }

    const messageId = randomUUID();
    try {
      // Vault paths mean nothing to a bot in the cloud, so only the text the user selected goes with the message.
      const selections = request.context?.selections;
      await this.client.sendMessage(agentId, messageId, appendExecutionContext(text, selections ? { selections } : undefined));
    } catch (error) {
      const unconfirmed = !(error instanceof GrokBotError) || error.kind === 'unconfirmed';
      // Every other failure means it was not sent, which `configuration` reports: the composer gets its text back.
      if (unconfirmed) this.#fail(run, 'transport', t('chat.bots.grok.unconfirmed'));
      else this.#fail(run, 'configuration', error.message);
      return;
    }
    if (stopped.aborted) {
      // Stopped while the message was on its way.
      void this.client.interrupt(agentId).catch(() => undefined);
      return;
    }
    stopped.addEventListener('abort', () => {
      if (!run.isTerminal) void this.client.interrupt(agentId).catch(() => undefined);
    }, { once: true });
    run.emit({ type: 'turn_started', accepted: true });
    run.emit({ type: 'user_message_started', content: text });
    if (request.context?.linkedContent || request.context?.sessionReferences?.length) {
      run.emit({ type: 'notice', level: 'warning', message: t('chat.bots.grok.cloudOnly') });
    }
    await this.#followReplies(run, stopped, agentId, messageId);
  }

  async #followReplies(run: RequestedRunChannel, stopped: AbortSignal, agentId: string, messageId: string): Promise<void> {
    const sentAt = Date.now();
    const shown = new Set<string>();
    let revision = '';
    let sentSeq: number | null = null;
    let lastReplyAt = 0;
    while (!run.isTerminal) {
      await delay(POLL_MS, stopped);
      if (run.isTerminal) return;
      try {
        // One entry says whether anything is new; the rest are read only then.
        const latest = await this.client.listEntries(agentId, 1);
        if (latest.revision !== revision) {
          const { entries } = await this.client.listEntries(agentId, POLLED_ENTRIES);
          revision = latest.revision;
          sentSeq ??= entries.find(entry => isUserEntry(entry) && entry.body.clientNonce === messageId)?.seq ?? null;
          for (const entry of [...entries].reverse()) {
            if (sentSeq === null || entry.seq <= sentSeq || shown.has(entry.id)) continue;
            const reply = readGrokBotReply(entry);
            if (!reply) continue;
            shown.add(entry.id);
            lastReplyAt = Date.now();
            run.emit({ type: 'assistant_message_started', nativeAssistantId: entry.id });
            run.emit({ type: 'text_delta', text: shown.size > 1 ? `\n\n${reply}` : reply });
          }
        }
      } catch {
        // The message is delivered, so a failed check only delays the reply; the time limit below still ends the turn.
      }
      if (shown.size > 0 ? Date.now() - lastReplyAt < QUIET_MS : Date.now() - sentAt < NO_REPLY_MS) continue;
      if (shown.size === 0) run.emit({ type: 'notice', level: 'info', message: t('chat.bots.grok.noReplyYet') });
      this.#settle(run);
      run.finish({ type: 'turn_completed', reason: 'completed' });
    }
  }

  /** Why this request must not reach the bot; null when it may. */
  #refusal(request: ProviderExecutionRequest, agentId: string | undefined, text: string): string | null {
    // Titles and inline edits would show up in the user's real chat as messages from them.
    if (!agentId || this.config.lifecycle !== 'persistent' || request.toolPolicy.kind !== 'provider-default'
      || request.configuration.systemInstructions.kind !== 'main-agent' || !text) {
      return t('chat.bots.grok.chatOnly');
    }
    return parseCompactCommand(text) ? t('chat.bots.grok.noCompact') : null;
  }

  #fail(run: RequestedRunChannel, category: 'configuration' | 'transport', message: string): void {
    if (run.isTerminal) return;
    this.#settle(run);
    run.finish({ type: 'execution_error', category, message, recoverable: true });
  }

  #settle(run: RequestedRunChannel): void {
    if (this.#active?.run !== run) return;
    this.#active = null;
    if (!this.#disposed) this.#state.setStatus('idle');
  }
}

/** Ends early when stopped. */
function delay(milliseconds: number, stopped: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (stopped.aborted) {
      resolve();
      return;
    }
    const finish = (): void => {
      window.clearTimeout(timer);
      stopped.removeEventListener('abort', finish);
      resolve();
    };
    const timer = window.setTimeout(finish, milliseconds);
    stopped.addEventListener('abort', finish, { once: true });
  });
}
