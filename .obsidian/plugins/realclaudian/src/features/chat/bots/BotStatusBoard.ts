import { isProfileBot, type ProfileBotRecord } from '@/core/bots/botChat';
import type { BotProfileStatus } from '@/core/providers/bots/ProviderBotProfiles';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import type { ConversationMetadataSnapshot, ProjectReader } from '@/core/types';

import { getBotChats } from './botProfiles';

/** Why a Bot needs the user, from its latest failed turn (Hermes Desktop's attention classes). */
export type BotAttentionReason = 'missing-config' | 'provider-auth' | 'quota' | 'blocked';

export interface BotAttention {
  readonly reason: BotAttentionReason;
  /** The failure as the turn reported it, shortened. */
  readonly message: string;
}

/**
 * What the roster shows for a Bot. The two facts vary independently: the profile's health comes from checking it,
 * attention from its latest turn (a failure sets it, the next good turn clears it).
 */
export interface BotStatus {
  /** Null until the first check finishes. */
  readonly profile: BotProfileStatus | null;
  readonly attention: BotAttention | null;
}

/** How the roster reads and refreshes a Bot's status. */
export interface BotStatusReader {
  get(botId: string): BotStatus;
  /** Checks the Bot's profile again, as after the user fixed its model. */
  check(botId: string): Promise<void>;
}

const NO_STATUS: BotStatus = { profile: null, attention: null };

export interface BotStatusBoardDeps {
  readonly providerHost: ProviderHost;
  readonly projects: Pick<ProjectReader, 'list' | 'get'>;
  getConversationMetadata(id: string): ConversationMetadataSnapshot | null;
  /** The status of some Bot changed. */
  onChanged(): void;
}

/**
 * The single owner of every Bot's status, as Hermes Desktop's roster shows it: ready, or why the Bot needs attention
 * (sign in again, quota used up, no model set). Statuses live only while the plugin runs.
 */
export class BotStatusBoard implements BotStatusReader {
  readonly #profiles = new Map<string, BotProfileStatus>();
  readonly #attention = new Map<string, BotAttention>();
  readonly #checks = new Map<string, Promise<void>>();
  #disposed = false;

  constructor(private readonly deps: BotStatusBoardDeps) {}

  get(botId: string): BotStatus {
    const profile = this.#profiles.get(botId) ?? null;
    const attention = this.#attention.get(botId) ?? null;
    return profile || attention ? { profile, attention } : NO_STATUS;
  }

  /** Checks each live profile Bot not checked yet, and forgets Bots that went. */
  refresh(): void {
    const bots = this.#bots();
    const live = new Set(bots.map(bot => bot.id));
    let changed = false;
    for (const id of [...this.#profiles.keys(), ...this.#attention.keys()]) {
      if (live.has(id)) continue;
      changed = this.#profiles.delete(id) || changed;
      changed = this.#attention.delete(id) || changed;
    }
    if (changed) this.#changed();
    for (const bot of bots) {
      if (!this.#profiles.has(bot.id)) void this.check(bot.id);
    }
  }

  check(botId: string): Promise<void> {
    const inflight = this.#checks.get(botId);
    if (inflight) return inflight;
    const bot = this.deps.projects.get(botId);
    if (!isProfileBot(bot) || bot.isArchived) return Promise.resolve();
    const flight = (async () => {
      let status: BotProfileStatus;
      try {
        const profiles = await getBotChats(this.deps.providerHost, bot.bot.profile.providerId);
        status = await profiles.readStatus(bot.bot.profile.name);
      } catch (error) {
        status = { kind: 'unknown', message: error instanceof Error ? error.message : String(error) };
      }
      if (this.#disposed || !this.#bots().some(live => live.id === botId)) return;
      this.#profiles.set(botId, status);
      // A good status clears a stale reason to sign in or set a model; the next failed turn sets one again.
      if (status.kind === 'ready') {
        const attention = this.#attention.get(botId);
        if (attention && attention.reason !== 'quota' && attention.reason !== 'blocked') this.#attention.delete(botId);
      }
      this.#changed();
    })().finally(() => { if (this.#checks.get(botId) === flight) this.#checks.delete(botId); });
    this.#checks.set(botId, flight);
    return flight;
  }

  /** A turn in one of a Bot's sessions ended: `failure` is its error, or null when it completed. */
  noteTurn(conversationId: string, failure: string | null): void {
    const projectId = this.deps.getConversationMetadata(conversationId)?.projectId;
    const bot = projectId ? this.deps.projects.get(projectId) : null;
    if (!isProfileBot(bot)) return;
    if (failure === null) {
      if (this.#attention.delete(bot.id)) this.#changed();
      if (this.#profiles.get(bot.id)?.kind !== 'ready') void this.check(bot.id);
      return;
    }
    const reason = classifyBotFailure(failure);
    // Transient failures (rate limits, timeouts, server errors) never mark a Bot.
    if (!reason) return;
    this.#attention.set(bot.id, { reason, message: failure.trim().slice(0, 200) });
    this.#changed();
    void this.check(bot.id);
  }

  dispose(): void {
    this.#disposed = true;
  }

  #bots(): ProfileBotRecord[] {
    return this.deps.projects.list()
      .filter((project): project is ProfileBotRecord => isProfileBot(project) && !project.isArchived);
  }

  #changed(): void {
    if (!this.#disposed) this.deps.onChanged();
  }
}

/**
 * The attention class of a failed turn's error text, or null for a transient one. Hermes Desktop's classifier
 * (`attentionReasonFromError`), plus Obssistant's own hint for a turn Hermes could not run (`hermes model`).
 */
export function classifyBotFailure(error: string): BotAttentionReason | null {
  const text = error.trim().toLowerCase();
  if (!text) return null;
  // Transient failures first, so a retryable error never sticks.
  if (/rate.?limit|too many requests|\b429\b|\b5\d\d\b|server error|overloaded|timed?.?out|timeout|temporar/.test(text)) {
    return null;
  }
  if (/no llm provider|no access token|not configured|no api key|missing api key|hermes model/.test(text)) {
    return 'missing-config';
  }
  if (/\b401\b|\b403\b|unauthorized|forbidden|authentication|invalid.?api.?key|credentials? (are )?(invalid|expired)/.test(text)) {
    return 'provider-auth';
  }
  if (/quota|out of funds|insufficient (credits?|funds|balance)|payment required|\b402\b|billing/.test(text)) {
    return 'quota';
  }
  if (/\bblocked\b/.test(text)) return 'blocked';
  return null;
}
