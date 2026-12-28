import type { BotRecord } from '@/core/bots/botChat';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProviderIconSvg } from '@/core/providers/types';

/** What `renderBotAvatar` draws: the profile's picture when it loads, else its provider's Bot icon. */
export interface BotAvatarSource {
  readonly imageUrl?: string;
  readonly icon?: ProviderIconSvg;
}

/** A profile Bot's picture, copied from its provider profile into the Bot's vault folder (beside its note). */
export function profileBotAvatarPath(profile: string): string {
  // shortcut: always named .png; Hermes also allows JPEG and WebP, which Chromium sniffs and shows all the same.
  return `.obssistant/bots/${profile}/avatar.png`;
}

let toResourceUrl: ((vaultPath: string) => string) | null = null;
/** Changes whenever a picture is copied, so views redraw and the image isn't served from cache. */
let avatarVersion = Date.now();

export function getBotAvatarVersion(): number {
  return avatarVersion;
}

export function noteBotAvatarsChanged(): void {
  avatarVersion += 1;
}

/** Set once on load: how a vault path becomes a URL the views can load (the vault adapter's resource path). */
export function setBotAvatarResourceResolver(resolver: ((vaultPath: string) => string) | null): void {
  toResourceUrl = resolver;
}

/** How to draw the Bot; empty for a Bot that isn't a profile, which gets the Obssistant square. */
export function botAvatar(bot: BotRecord | null | undefined): BotAvatarSource {
  const providerId = bot?.bot.profile?.providerId;
  return providerId ? { imageUrl: botAvatarUrl(bot), icon: ProviderRegistry.getBotIcon(providerId) } : {};
}

/** The URL of the Bot's picture; undefined for a Bot that isn't a profile. */
export function botAvatarUrl(bot: BotRecord | null | undefined): string | undefined {
  const profile = bot?.bot.profile?.name;
  if (!profile || !toResourceUrl) return undefined;
  // The adapter stamps each URL with the current time; a stable one keeps redraws from reloading the image.
  return `${toResourceUrl(profileBotAvatarPath(profile)).split('?')[0]}?v=${avatarVersion}`;
}
