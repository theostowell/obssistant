/** @vitest-environment jsdom */

import { fireEvent } from '@testing-library/dom';

import { botAvatar, setBotAvatarResourceResolver } from '@/core/bots/botAvatarImage';
import type { BotRecord } from '@/core/bots/botChat';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { grokBotProviderRegistration } from '@/providers/grokbot/registration';
import { hermesProviderRegistration } from '@/providers/hermes/registration';
import { renderBotAvatar } from '@/shared/components/BotAvatar';
import { GROK_BOT_ICON, HERMES_PROVIDER_ICON } from '@/shared/icons';

registerProviderModules([claudeProviderRegistration, hermesProviderRegistration, grokBotProviderRegistration]);

const bot = (providerId?: string): BotRecord => ({
  id: 'bot', name: 'Bot', instructions: '', memoryPath: 'Memory.md', createdAt: 0, isPinned: false, isArchived: false,
  bot: { title: '', description: '', ...(providerId ? { profile: { providerId, name: 'one' } } : {}) },
});

beforeEach(() => { setBotAvatarResourceResolver(path => `app://vault/${path}`); });

afterEach(() => {
  setBotAvatarResourceResolver(null);
  document.body.replaceChildren();
});

it.each([
  ['hermes', HERMES_PROVIDER_ICON.viewBox],
  ['grokbot', GROK_BOT_ICON.viewBox],
])('falls back to the %s Bot icon when the profile has no picture', (providerId, viewBox) => {
  const avatar = renderBotAvatar(document.body, 'Bot', 26, botAvatar(bot(providerId)));
  fireEvent.error(avatar.querySelector('img')!);
  expect(avatar.querySelector('img')).toBeNull();
  expect(avatar.querySelector('.claudian-provider-icon')?.getAttribute('viewBox')).toBe(viewBox);
  expect(avatar.querySelector('rect')).toBeNull();
});

it('keeps the Obssistant square without a Bot, and for a Bot that is not a profile', () => {
  for (const source of [undefined, botAvatar(bot())]) {
    const avatar = renderBotAvatar(document.body, 'Bot', 26, source);
    expect(avatar.querySelector('.claudian-provider-icon, img')).toBeNull();
    expect(avatar.querySelector('rect')?.getAttribute('fill')).toMatch(/^url\(#/);
  }
});
