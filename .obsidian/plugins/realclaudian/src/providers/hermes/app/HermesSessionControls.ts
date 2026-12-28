import type { ProviderHost } from '@/core/providers/ProviderHost';
import type {
  ProviderSessionArchive,
  ProviderSessionArchiveChange,
  ProviderSessionBinding,
  ProviderSessionPinChange,
} from '@/core/providers/types';

import type { HermesSessionMutation } from '../runtime/hermesGatewayBridge';
import { getHermesProviderSettings } from '../settings';
import { parseHermesProviderState } from '../types';
import type { HermesBotProfiles } from './HermesBotProfiles';

/**
 * Mirrors what the user does to a Hermes session in the vault onto the session itself, so Hermes Desktop (and every
 * other Hermes app) shows the same thing: archive and restore, pin, rename and delete, as the gateway's
 * `session.mutate` applies them for Desktop. Each change goes to the session's own profile (its Bot's), else the
 * connected one.
 * The profile's Bot Chat is Hermes' own and is never renamed, archived or deleted from here: removing its view in the
 * vault only removes the view.
 */
export class HermesSessionControls implements ProviderSessionArchive {
  constructor(
    private readonly host: Pick<ProviderHost, 'settings'>,
    private readonly profiles: Pick<HermesBotProfiles, 'mutateSessions'>,
  ) {}

  async setSessionsArchived(changes: readonly ProviderSessionArchiveChange[]): Promise<void> {
    await this.#mutate(changes.map(({ conversation, isArchived }) =>
      mutation(conversation, 'archive', { archived: isArchived })));
  }

  async setSessionsPinned(changes: readonly ProviderSessionPinChange[]): Promise<void> {
    await this.#mutate(changes.map(({ conversation, isPinned }) => mutation(conversation, 'sidebar', { pinned: isPinned })));
  }

  async renameSession(conversation: ProviderSessionBinding, title: string): Promise<void> {
    await this.#mutate([mutation(conversation, 'rename', { title })]);
  }

  async deleteSession(conversation: ProviderSessionBinding): Promise<void> {
    await this.#mutate([mutation(conversation, 'delete', {})]);
  }

  async #mutate(changes: readonly (ProfileMutation | null)[]): Promise<void> {
    const connected = getHermesProviderSettings(this.host.settings).profile.trim() || 'default';
    const byProfile = new Map<string, HermesSessionMutation[]>();
    for (const change of changes) {
      if (!change) continue;
      const profile = change.profile ?? connected;
      byProfile.set(profile, [...byProfile.get(profile) ?? [], change.mutation]);
    }
    for (const [profile, bound] of byProfile) await this.profiles.mutateSessions(profile, bound);
  }
}

interface ProfileMutation {
  readonly profile: string | undefined;
  readonly mutation: HermesSessionMutation;
}

/** Null for a conversation that never reached Hermes. */
function mutation(
  conversation: ProviderSessionBinding,
  operation: HermesSessionMutation['operation'],
  payload: HermesSessionMutation['payload'],
): ProfileMutation | null {
  if (!conversation.sessionId) return null;
  return {
    profile: parseHermesProviderState(conversation.providerState).profile,
    mutation: { session_id: conversation.sessionId, operation, payload },
  };
}
