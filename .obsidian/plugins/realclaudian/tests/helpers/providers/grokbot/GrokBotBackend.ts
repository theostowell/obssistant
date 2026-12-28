import { createCipheriv, pbkdf2Sync, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { GrokBotSecrets } from '@/providers/grokbot/client/GrokBotAccount';
import type { GrokBotTransport } from '@/providers/grokbot/client/GrokBotClient';
import { GrokBotError } from '@/providers/grokbot/client/GrokBotError';
import type { GrokBotLoginSource } from '@/providers/grokbot/client/GrokBotLoginReader';

export const GROK_BOT_TOKEN = 'header.payload.signature';
const PASSWORD = 'keychain-password';

interface Entry {
  readonly entryId: string;
  readonly seq: string;
  readonly updatedSeq: string;
  readonly body: Record<string, unknown>;
}

/** Grok Bot's backend at its HTTP boundary: answers the calls the desktop app makes, as the live service did. */
export class GrokBotBackend {
  readonly bots: Array<{ agentId: string; name: string; avatarUrl?: string; avatarVersion?: string }> = [];
  readonly calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  /** Every request's URL with the credentials it carried. */
  readonly requests: Array<{ url: string; authorization: string | undefined }> = [];
  readonly #transcripts = new Map<string, Entry[]>();
  #failure: GrokBotError | { status: number; message: string } | null = null;
  /** What the sign-in page hands over once the user finishes there; null while they haven't. */
  signedIn: Record<string, unknown> | null = null;
  /** The answer to a renewal, by HTTP status and body. */
  renewal: { status: number; body: Record<string, unknown> } = { status: 500, body: {} };
  #delivery = 'GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_TEMPORAL';

  addBot(name: string, picture?: { url: string; version: string }): string {
    const agentId = randomUUID();
    this.bots.push({ agentId, name, ...(picture ? { avatarUrl: picture.url, avatarVersion: picture.version } : {}) });
    this.#transcripts.set(agentId, []);
    return agentId;
  }

  post(agentId: string, body: Record<string, unknown>): string {
    const entries = this.#transcripts.get(agentId)!;
    const seq = String(entries.length + 1);
    const entryId = `entry-${seq}`;
    entries.push({ entryId, seq, updatedSeq: seq, body: { id: entryId, timestampMs: Date.now(), ...body } });
    return entryId;
  }

  reply(agentId: string, content: string): string {
    return this.post(agentId, { kind: 'send-message', message: { type: 'text', content } });
  }

  sent(): Record<string, unknown>[] {
    return this.calls.filter(call => call.method === 'SendGrokBotUserMessage').map(call => call.body);
  }

  /** Every request fails this way until cleared with null. */
  failWith(failure: GrokBotError | { status: number; message: string } | null): void {
    this.#failure = failure;
  }

  answerDelivery(delivery: string): void {
    this.#delivery = delivery;
  }

  readonly transport: GrokBotTransport = async (request) => {
    this.requests.push({ url: request.url, authorization: request.headers.authorization });
    const { pathname } = new URL(request.url);
    if (pathname === '/auth/poll') return this.signedIn ? respond(this.signedIn) : respond({}, 404);
    if (pathname === '/oauth/token') return respond(this.renewal.body, this.renewal.status);
    if (pathname === '/auth/logout') return respond({});
    if (request.method === 'GET') return { status: 200, body: Buffer.from('picture') };
    const method = request.url.slice(request.url.lastIndexOf('/') + 1);
    const body = JSON.parse(request.body ?? '{}') as Record<string, unknown>;
    this.calls.push({ method, body });
    if (this.#failure instanceof GrokBotError) throw this.#failure;
    if (this.#failure) return respond({ message: this.#failure.message }, this.#failure.status);
    const agentId = String(body.agentId);
    switch (method) {
      case 'ListGrokBotAgents': return respond({ agents: this.bots });
      case 'ListGrokBotTranscriptEntries': {
        const entries = [...this.#transcripts.get(agentId) ?? []].reverse().slice(0, Number(body.limit));
        return respond({ entries: entries.map(entry => ({ ...entry, body: Buffer.from(JSON.stringify(entry.body)).toString('base64') })) });
      }
      case 'SendGrokBotUserMessage':
        if (this.#delivery.endsWith('_REFUSED')) return respond({ delivery: this.#delivery, refusal: { message: 'Out of usage' } });
        this.post(agentId, { kind: 'message', role: 'user', content: body.text, clientNonce: body.messageId });
        return respond({ delivery: this.#delivery });
      case 'InterruptGrokBotAgentRun': return respond({});
      default: throw new Error(`GrokBotBackend does not model ${method}.`);
    }
  };
}

function respond(body: unknown, status = 200) {
  return { status, body: Buffer.from(JSON.stringify(body)) };
}

/** The signed-in Grok Bot app's files, encrypted as Chromium's safeStorage does on macOS. */
export async function createGrokBotApp(token = GROK_BOT_TOKEN) {
  const folder = await mkdtemp(join(tmpdir(), 'grok-bot-app-'));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const cipher = createCipheriv('aes-128-cbc', pbkdf2Sync(PASSWORD, 'saltysalt', 1003, 16, 'sha1'), Buffer.alloc(16, 0x20));
  const encrypted = Buffer.concat([Buffer.from('v10'), cipher.update(token), cipher.final()]).toString('base64');
  await writeFile(join(folder, 'sand-secrets.json'), JSON.stringify({
    version: 1,
    'cursor-accounts': JSON.stringify({ active: 'me', accounts: { other: {}, me: { 'cursor-access-token': encrypted } } }),
  }));
  await writeFile(join(folder, 'desktop-status.json'), JSON.stringify({ appVersion: '1.14.0' }));
  const readKeychainPassword = vi.fn(async () => PASSWORD);
  const source: GrokBotLoginSource = { platform: 'darwin', folder, readKeychainPassword };
  return { source, readKeychainPassword };
}

/** Obsidian's secret store in memory. */
export function createSecrets(): GrokBotSecrets & { readonly values: Map<string, string> } {
  const values = new Map<string, string>();
  return { values, getSecret: id => values.get(id) ?? null, setSecret: (id, secret) => { values.set(id, secret); } };
}

/** A session token that runs out `lifetimeMs` from now. */
export function createSessionToken(lifetimeMs: number, name = 'session'): string {
  const payload = Buffer.from(JSON.stringify({ sub: name, exp: Math.floor((Date.now() + lifetimeMs) / 1_000) }));
  return `header.${payload.toString('base64url')}.signature`;
}
