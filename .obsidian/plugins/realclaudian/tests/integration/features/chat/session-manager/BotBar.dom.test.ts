/** @vitest-environment jsdom */
import { axe } from '@test/helpers/accessibility';
import { createProjectsFake, projectRecord } from '@test/helpers/features/chat/ProjectsFake';
import { within } from '@testing-library/dom';
import { Menu } from 'obsidian';

import type { BotRecord } from '@/core/bots/botChat';
import { BotBar } from '@/features/chat/session-manager/BotBar';
import { t } from '@/i18n/i18n';

const bot = (id: string, name: string, extra: { isPinned?: boolean; hidden?: boolean; profile?: string } = {}) => projectRecord({
  id,
  name,
  isPinned: extra.isPinned ?? false,
  bot: {
    title: '',
    description: '',
    hidden: extra.hidden,
    ...(extra.profile ? { profile: { providerId: 'hermes', name: extra.profile } } : {}),
  },
}) as BotRecord;

function setup(bots: BotRecord[], current: BotRecord | null) {
  const openBot = vi.fn(async () => undefined);
  const setUpBot = vi.fn();
  const bar = new BotBar({
    plugin: {
      projects: createProjectsFake(bots),
      settings: { projectOrder: bots.map(record => record.id) } as never,
      botStatus: { get: () => ({ profile: null, attention: null }), check: vi.fn() },
    },
    getCurrentBot: () => current,
    openBot,
    botMenu: () => new Menu(),
    setUpBot,
  });
  const container = document.body.createDiv();
  bar.mount(container);
  return { container, openBot, setUpBot, view: within(container) };
}

afterEach(() => document.body.replaceChildren());

it('shows every Bot, pinned first, marks the current one, and keeps hidden Bots off the row', async () => {
  const alpha = bot('alpha', 'Alpha');
  const beta = bot('beta', 'Beta', { isPinned: true });
  const ghost = bot('ghost', 'Ghost', { hidden: true });
  const { container, openBot, setUpBot, view } = setup([alpha, beta, ghost], alpha);

  const toolbar = view.getByRole('toolbar', { name: t('chat.bots.header') });
  const names = within(toolbar).getAllByRole('button').map(button => button.getAttribute('aria-label'));
  expect(names).toEqual([
    t('chat.bots.openChat', { name: 'Beta' }),
    t('chat.bots.openChat', { name: 'Alpha' }),
    t('chat.bots.newBotAction'),
  ]);
  expect(view.getByRole('button', { name: t('chat.bots.openChat', { name: 'Alpha' }) }).getAttribute('aria-pressed')).toBe('true');
  expect((await axe(container)).violations).toEqual([]);

  view.getByRole('button', { name: t('chat.bots.openChat', { name: 'Beta' }) }).click();
  expect(openBot).toHaveBeenCalledWith(beta);
  view.getByRole('button', { name: t('chat.bots.newBotAction') }).click();
  expect(setUpBot).toHaveBeenCalled();
});

it('shows a hidden Bot while it is the current one', () => {
  const ghost = bot('ghost', 'Ghost', { hidden: true });
  const { view } = setup([ghost], ghost);
  expect(view.getByRole('button', { name: t('chat.bots.openChat', { name: 'Ghost' }) })).toBeTruthy();
});

it('outlines the Bots of each machine as a group, this device first, only when there is more than one', async () => {
  const remote = bot('remote', 'Remote', { profile: 'writer@vps', isPinned: true });
  const local = bot('local', 'Local', { profile: 'obssistant' });
  const { container, view } = setup([remote, local], local);

  const groups = view.getAllByRole('group');
  expect(groups.map(group => group.getAttribute('aria-label'))).toEqual([t('chat.bots.thisDevice'), 'vps']);
  expect(within(groups[0]!).getAllByRole('button').map(button => button.getAttribute('aria-label')))
    .toEqual([t('chat.bots.openChat', { name: 'Local' })]);
  expect(within(groups[1]!).getByRole('button', { name: t('chat.bots.openChat', { name: 'Remote' }) })).toBeTruthy();
  expect((await axe(container)).violations).toEqual([]);

  document.body.replaceChildren();
  expect(setup([local], local).view.queryAllByRole('group')).toEqual([]);
});
