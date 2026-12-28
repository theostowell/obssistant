import { request } from 'node:https';

import { GrokBotError } from './GrokBotError';
import type { GrokBotLogin } from './GrokBotLoginReader';

/** The Grok Bot app's own backend. The sign-in token is sent here and nowhere else. */
const GROK_BOT_SERVICE = 'https://api2.cursor.sh/aiserver.v1.GrokBotService/';
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

export interface GrokBotAgent {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly avatarUrl: string | null;
  /** Changes whenever the picture does; null without one. */
  readonly avatarRevision: string | null;
}

export interface GrokBotEntry {
  readonly id: string;
  readonly seq: number;
  /** Raised when the entry is edited after it was posted. */
  readonly updatedSeq: number;
  readonly body: Readonly<Record<string, unknown>>;
}

export interface GrokBotTranscriptPage {
  /** Newest first. */
  readonly entries: readonly GrokBotEntry[];
  /** Changes whenever the newest entry does. */
  readonly revision: string;
}

export interface GrokBotHTTPRequest {
  readonly url: string;
  readonly method: 'GET' | 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}

export interface GrokBotHTTPResponse {
  readonly status: number;
  readonly body: Buffer;
}

/** Rejects with `offline` when nothing was sent, and with `unconfirmed` when the outcome isn't known. */
export type GrokBotTransport = (request: GrokBotHTTPRequest) => Promise<GrokBotHTTPResponse>;

export interface GrokBotClientOptions {
  /** The user turned Grok Bots on; until then no file, keychain item or server is touched. */
  isOn(): boolean;
  readLogin(): Promise<GrokBotLogin>;
  readonly transport?: GrokBotTransport;
}

/**
 * The few calls of Grok Bot's private API that Obssistant uses. There is no public one; the calls match what the
 * desktop app sends, so an app update can break them.
 */
export class GrokBotClient {
  readonly #transport: GrokBotTransport;
  #agents: Promise<readonly GrokBotAgent[]> | null = null;

  constructor(private readonly options: GrokBotClientOptions) {
    this.#transport = options.transport ?? sendHTTPS;
  }

  /** Calls made while one is running share its answer. */
  listAgents(): Promise<readonly GrokBotAgent[]> {
    const flight = this.#agents ?? this.#call('ListGrokBotAgents', {})
      .then(response => records(response.agents).flatMap(decodeAgent))
      .finally(() => { this.#agents = null; });
    this.#agents = flight;
    return flight;
  }

  async listEntries(agentId: string, limit: number): Promise<GrokBotTranscriptPage> {
    const response = await this.#call('ListGrokBotTranscriptEntries', { agentId, limit });
    const entries = records(response.entries).flatMap(decodeEntry);
    const newest = entries[0];
    return {
      entries,
      revision: `${text(response.generation)}:${newest?.id ?? ''}:${newest?.updatedSeq ?? ''}`,
    };
  }

  /** Sends once and never retries, so a message can't arrive twice. The bot's transcript carries `messageId` back. */
  async sendMessage(agentId: string, messageId: string, message: string): Promise<void> {
    const response = await this.#call('SendGrokBotUserMessage', {
      agentId, messageId, text: message, sentAtMs: String(Date.now()), source: 1, initiator: 1, sendSource: 1,
    });
    const delivery = text(response.delivery);
    if (/_(ACCEPTED_\w+|DUPLICATE)$/.test(delivery)) return;
    if (delivery.endsWith('_REFUSED')) {
      const refusal = isRecord(response.refusal) ? response.refusal : {};
      throw new GrokBotError('rejected', shorten(refusal.message ?? refusal.reason ?? delivery));
    }
    throw new GrokBotError('unconfirmed', shorten(delivery));
  }

  async interrupt(agentId: string): Promise<void> {
    await this.#call('InterruptGrokBotAgentRun', { agentId, reason: 'user_interrupt' });
  }

  /** The picture is on a signed storage link, which is fetched without the sign-in. */
  async readAvatar(agentId: string): Promise<Uint8Array | null> {
    const url = (await this.listAgents()).find(agent => agent.id === agentId)?.avatarUrl;
    if (!url) return null;
    const response = await this.#transport({ url, method: 'GET', headers: {} });
    return response.status === 200 && response.body.length > 0 ? response.body : null;
  }

  async #call(method: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.options.isOn()) throw new GrokBotError('off');
    const login = await this.options.readLogin();
    const response = await this.#transport({
      url: `${GROK_BOT_SERVICE}${method}`,
      method: 'POST',
      headers: {
        authorization: `Bearer ${login.accessToken}`,
        'connect-protocol-version': '1',
        'content-type': 'application/json',
        'x-cursor-client-type': 'sand',
        'x-cursor-client-version': login.clientVersion,
        'x-sand-box-namespace': 'prod',
        ...(login.teamId ? { 'x-cursor-team-id': login.teamId } : {}),
      },
      body: JSON.stringify(body),
    });
    const parsed = parseJSON(response.body);
    if (response.status === 200 && parsed) return parsed;
    if (response.status === 401) throw new GrokBotError('signed-out');
    const reason = shorten(parsed?.message ?? '');
    const detail = reason ? `HTTP ${response.status}, ${reason}` : `HTTP ${response.status}`;
    // A 4xx was turned down before it ran; anything else may have been carried out.
    throw new GrokBotError(response.status >= 400 && response.status < 500 ? 'rejected' : 'unconfirmed', detail);
  }
}

function decodeAgent(value: Record<string, unknown>): GrokBotAgent[] {
  const id = value.agentId;
  // The id names the Bot's vault folder, so only a plain UUID is accepted.
  if (typeof id !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return [];
  const avatarUrl = typeof value.avatarUrl === 'string' && value.avatarUrl.startsWith('https://') ? value.avatarUrl : null;
  return [{
    id,
    name: text(value.name),
    description: text(value.description),
    avatarUrl,
    // The link is signed anew each time; its path is what identifies the picture.
    avatarRevision: avatarUrl ? text(value.avatarVersion) || avatarUrl.split('?')[0] : null,
  }];
}

function decodeEntry(value: Record<string, unknown>): GrokBotEntry[] {
  const body = typeof value.body === 'string' ? parseJSON(Buffer.from(value.body, 'base64')) : null;
  const seq = Number(value.seq);
  if (!body || !Number.isFinite(seq)) return [];
  return [{
    id: text(value.entryId) || text(body.id) || String(seq),
    seq,
    updatedSeq: Number(value.updatedSeq) || seq,
    body,
  }];
}

const NOT_SENT_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN']);

/** Node's client, as the renderer's `fetch` is blocked by CORS. It follows no redirects, so the token can't travel on. */
export const sendHTTPS: GrokBotTransport = ({ url, method, headers, body }) => new Promise((resolve, reject) => {
  const fail = (error: NodeJS.ErrnoException): void => {
    reject(new GrokBotError(NOT_SENT_CODES.has(error.code ?? '') ? 'offline' : 'unconfirmed', error.code ?? error.message));
  };
  const outgoing = request(url, {
    method, headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }, (response) => {
    const chunks: Buffer[] = [];
    let size = 0;
    response.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) response.destroy(new Error('The response is too large.'));
      else chunks.push(chunk);
    });
    response.on('error', fail);
    response.on('end', () => { resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks) }); });
  });
  outgoing.on('error', fail);
  outgoing.end(body);
});

export function parseJSON(data: Buffer): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(data.toString('utf8'));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function shorten(value: unknown): string {
  return text(value).trim().slice(0, 300);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
