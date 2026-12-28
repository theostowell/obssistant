/** @vitest-environment jsdom */

import { axe } from '@test/helpers/accessibility';

import { createWelcomeElement, renderWelcomeContent } from '@/features/chat/rendering/WelcomeRenderer';
import { setLocale, t } from '@/i18n/i18n';

afterEach(() => { setLocale('en'); document.body.replaceChildren(); vi.restoreAllMocks(); });

it('always shows the brand and tagline, never a caller greeting', () => {
  const welcome = createWelcomeElement(document.createElement('div'));
  expect(welcome.querySelector('.claudian-welcome-greeting')?.textContent).toBe('Obssistant');
  expect(welcome.querySelector('.claudian-welcome-copy')?.textContent).toBe(t('chat.welcome.tagline'));

  renderWelcomeContent(welcome, 'Good morning');
  expect(welcome.querySelector('.claudian-welcome-greeting')?.textContent).toBe('Obssistant');
  expect(welcome.textContent).not.toContain('Good morning');
  renderWelcomeContent(welcome, 'Welcome back');
  expect(welcome.querySelectorAll('.claudian-welcome-greeting')).toHaveLength(1);
  expect(welcome.textContent).not.toContain('Welcome back');
});

it('keeps one brand and one linked-content host while a Bot is shown', async () => {
  const bot = { name: 'Archive', description: 'Helps', isBotChat: true };
  const welcome = createWelcomeElement(document.body.createDiv(), { bot, greeting: 'Good morning' });
  expect(welcome.querySelector('.claudian-welcome-greeting')?.textContent).toBe('Obssistant');
  expect(welcome.querySelectorAll('.claudian-welcome-greeting')).toHaveLength(1);
  expect(welcome.querySelectorAll('.claudian-welcome-linked-content')).toHaveLength(1);
  expect(welcome.querySelector('.claudian-welcome-copy')?.textContent).toBe(t('chat.welcome.tagline'));
  expect(welcome.textContent).toContain(t('chat.bots.welcomeHint', { name: 'Archive' }));

  for (const greeting of ['Good morning', 'Welcome back', 'Archive?!']) {
    renderWelcomeContent(welcome, { bot, greeting });
    expect(welcome.querySelector('.claudian-welcome-greeting')?.textContent).toBe('Obssistant');
    expect(welcome.querySelectorAll('.claudian-welcome-greeting')).toHaveLength(1);
    expect(welcome.querySelectorAll('.claudian-welcome-linked-content')).toHaveLength(1);
  }
  expect((await axe(welcome, { runOnly: ['aria-valid-attr', 'aria-valid-attr-value'] })).violations).toEqual([]);
});
