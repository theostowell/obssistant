import type { ChatMessage } from '@/core/types';
import { t } from '@/i18n/i18n';

import type { GrokBotEntry } from '../client/GrokBotClient';

/** Builds chat messages from a bot's transcript (newest first, as the API lists it), one per message it posted. */
export function buildGrokBotMessages(entries: readonly GrokBotEntry[]): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (const entry of [...entries].reverse()) {
    const timestamp = Math.round(Number(entry.body.timestampMs)) || 0;
    const { id } = entry;
    if (isUserEntry(entry)) {
      messages.push({ content: readString(entry.body.content), id, role: 'user', timestamp, userMessageId: id });
      continue;
    }
    const content = readGrokBotReply(entry);
    if (!content) continue;
    messages.push({
      assistantMessageId: id,
      completedAt: timestamp,
      content,
      contentBlocks: [{ content, type: 'text' }],
      id,
      role: 'assistant',
      timestamp,
      turnId: id,
      // Bots also write on their own, and often follow a first reply with a longer one.
      ...(messages.at(-1)?.role === 'user' ? {} : { isAutomaticResponse: true }),
    });
  }
  return messages;
}

export function isUserEntry(entry: GrokBotEntry): boolean {
  return entry.body.kind === 'message' && entry.body.role === 'user';
}

/**
 * What the bot posted to the chat, as Markdown; null for entries that aren't part of the conversation (automation
 * changes, messages between bots). Cards that need the app, such as a form or a sign-in, are described in words.
 */
export function readGrokBotReply({ body }: GrokBotEntry): string | null {
  switch (body.kind) {
    case 'send-message': return isRecord(body.message) ? describeMessage(body.message) : null;
    case 'voice-call': {
      const description = isRecord(body.call) ? readString(body.call.description) : '';
      return `*${[t('chat.bots.grok.voiceCall'), description].filter(Boolean).join(': ')}*`;
    }
    case 'notice': return readString(body.text) || null;
    default: return null;
  }
}

function describeMessage(message: Record<string, unknown>): string | null {
  if (message.type === 'text') return readString(message.content) || null;
  const parts: string[] = [];
  if (isRecord(message.widget)) {
    const steps = Array.isArray(message.widget.steps) ? message.widget.steps.filter(isRecord) : [];
    for (const step of [message.widget, ...steps]) {
      parts.push(readString(step.prompt));
      const options = Array.isArray(step.options) ? step.options.filter(isRecord) : [];
      parts.push(options.map(option => readString(option.label)).filter(Boolean).map(label => `- ${label}`).join('\n'));
    }
  }
  const secret = isRecord(message.secretRequest) ? message.secretRequest : {};
  parts.push(readString(secret.label), readString(secret.description), readString(message.summary));
  parts.push(`*${t('chat.bots.grok.openApp')}*`);
  return parts.filter(Boolean).join('\n\n');
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
