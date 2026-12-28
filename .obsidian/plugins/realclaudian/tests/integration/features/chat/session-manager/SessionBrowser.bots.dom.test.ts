/** @vitest-environment jsdom */
import { axe } from '@test/helpers/accessibility';
import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { createProjectsFake, projectRecord } from '@test/helpers/features/chat/ProjectsFake';
import { createSessionBrowserHost } from '@test/helpers/features/chat/SessionBrowserTestHarness';
import { waitFor, within } from '@testing-library/dom';
import { Menu } from 'obsidian';

import { ProjectService } from '@/app/projects/ProjectService';
import { ProjectStore } from '@/app/projects/ProjectStore';
import type { BotRecord } from '@/core/bots/botChat';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { BotStatus } from '@/features/chat/bots/BotStatusBoard';
import { SessionBrowser } from '@/features/chat/session-manager/SessionBrowser';
import { t } from '@/i18n/i18n';

type MockMenu = { items: { title: string; clickHandler: (() => void) | null; disabled?: boolean }[] };
const menus = (): MockMenu[] => (Menu as unknown as { instances: MockMenu[] }).instances;

const bot = projectRecord({
  id: 'bot', name: 'Obssistant',
  bot: { title: 'Vault assistant', description: '', profile: { providerId: 'hermes', name: 'obssistant' } },
});

async function setup(status: BotStatus, shown = bot) {
  const check = vi.fn(async () => undefined);
  const fixture = await createSessionBrowserHost({ conversations: [], host: {
    settings: { enableAutoTitleGeneration: false, enableSessions: false },
    projects: createProjectsFake([shown]),
    botStatus: { get: id => (id === 'bot' ? status : { profile: null, attention: null }), check },
  } });
  const browser = new SessionBrowser({
    plugin: fixture.plugin,
    getCurrentConversationId: () => null,
    getTitleGenerationService: () => null,
    onListChanged: () => undefined,
  });
  onTestFinished(() => browser.dispose());
  const container = document.body.createDiv();
  browser.renderHistoryDropdown(container, {
    onSelectConversation: vi.fn().mockResolvedValue(undefined),
    onStartProjectConversation: vi.fn().mockResolvedValue(undefined),
    onRerender: () => undefined,
    showMetadataPopover: true,
    showPinnedSection: true,
    sessionScope: 'active',
    sessionActionMode: 'active',
    getConversationStatus: () => ({ openState: 'closed', isRunning: false }),
  });
  return { container, check, view: within(container) };
}

afterEach(() => {
  document.body.replaceChildren();
  menus().length = 0;
});

it('shows that a Bot needs attention and why, and offers Hermes\' model setup to fix it', async () => {
  const { container, check, view } = await setup({
    profile: { kind: 'signed-out', provider: 'Anthropic', model: 'claude-sonnet-5-5' },
    attention: null,
  });

  const open = view.getByRole('button', {
    name: t('chat.bots.openChat', { name: 'Obssistant' }),
    description: /Needs attention: sign in to Anthropic again/,
  });
  expect(within(open).getByText(t('chat.bots.status.badge'))).toBeTruthy();
  expect((await axe(container)).violations).toEqual([]);

  view.getByRole('button', { name: t('chat.bots.actionsFor', { name: 'Obssistant' }) }).click();
  const menu = menus().at(-1)!;
  expect(menu.items.map(item => item.title)).toEqual(expect.arrayContaining([
    t('chat.bots.model.menu'), t('chat.bots.model.setupInTerminal'), t('chat.bots.status.check'),
  ]));
  menu.items.find(item => item.title === t('chat.bots.status.check'))!.clickHandler!();
  expect(check).toHaveBeenCalledWith('bot');
});

it('shows a ready Bot quietly: the model in its description, no badge and no setup offer', async () => {
  const { view } = await setup({ profile: { kind: 'ready', provider: 'anthropic', model: 'claude-sonnet-5-5' }, attention: null });

  const open = view.getByRole('button', {
    name: t('chat.bots.openChat', { name: 'Obssistant' }),
    description: 'Ready · claude-sonnet-5-5',
  });
  expect(within(open).queryByText(t('chat.bots.status.badge'))).toBeNull();

  view.getByRole('button', { name: t('chat.bots.actionsFor', { name: 'Obssistant' }) }).click();
  const titles = menus().at(-1)!.items.map(item => item.title);
  expect(titles).toContain(t('chat.bots.model.menu'));
  expect(titles).not.toContain(t('chat.bots.model.setupInTerminal'));
});

it('offers a Grok Bot only what applies to it: no second session, and no Hermes model, files, copy or delete', async () => {
  ProviderWorkspaceRegistry.register('grokbot', {
    providesChatOnlyBots: true,
    initialize: () => Promise.reject(new Error('The list never needs the provider itself.')),
  });
  onTestFinished(() => ProviderWorkspaceRegistry.clear());
  const status: BotStatus = { profile: { kind: 'signed-out', provider: 'Grok Bot', model: '' }, attention: null };
  const hermes = await setup(status);
  expect(hermes.view.getByRole('button', { name: t('chat.bots.newSessionWith', { name: 'Obssistant' }) })).toBeTruthy();

  const { view } = await setup(status, projectRecord({
    id: 'grok', name: 'Personal', bot: { title: '', description: '', profile: { providerId: 'grokbot', name: 'agent' } },
  }));
  view.getByRole('button', { name: t('chat.bots.actionsFor', { name: 'Personal' }) }).click();
  expect(menus().at(-1)!.items.map(item => item.title)).toEqual([
    t('chat.bots.roster.pin'), t('chat.bots.roster.hide'), t('chat.projects.menu.edit'), t('chat.bots.status.check'),
  ]);
  expect(view.queryByRole('button', { name: t('chat.bots.newSessionWith', { name: 'Personal' }) })).toBeNull();
});

/** Three Hermes Bots in the real project store; the list re-renders on every change, as the chat view's does. */
async function setupRoster(options: { enableSessions: boolean }) {
  const vault = await DesktopVault.create();
  const projects = new ProjectService([], { store: new ProjectStore(vault.files), memory: vault.files });
  onTestFinished(() => projects.dispose());
  const create = (name: string, profile: string) => projects.create({
    name, instructions: '', memoryPath: `.obssistant/bots/${profile}/${profile}.md`,
    bot: { title: '', description: '', profile: { providerId: 'hermes', name: profile } },
  });
  const main = await create('Obssistant', 'obssistant');
  await create('Helper', 'helper');
  const old = await create('Old', 'old');
  await projects.setBotHidden(old.id, true);
  const fixture = await createSessionBrowserHost({ conversations: [], host: {
    settings: { enableAutoTitleGeneration: false, enableSessions: options.enableSessions },
    projects,
  } });
  const container = document.body.createDiv();
  const render = () => {
    container.empty();
    browser.renderHistoryDropdown(container, {
      onSelectConversation: vi.fn().mockResolvedValue(undefined),
      onRerender: () => undefined,
      showMetadataPopover: true,
      showPinnedSection: true,
      sessionScope: 'active',
      sessionActionMode: 'active',
      getConversationStatus: () => ({ openState: 'closed', isRunning: false }),
    });
  };
  const browser = new SessionBrowser({
    plugin: fixture.plugin,
    getCurrentConversationId: () => null,
    getTitleGenerationService: () => null,
    onListChanged: render,
  });
  onTestFinished(() => browser.dispose());
  projects.onChanged(render);
  render();
  const view = within(container);
  const bots = () => within(view.getByRole('region', { name: t('chat.bots.header') }));
  const botNames = () => bots().getAllByRole('button', { name: /^Open Bot Chat with/ })
    .map(button => button.getAttribute('aria-label'));
  const menuOf = (name: string) => {
    view.getByRole('button', { name: t('chat.bots.actionsFor', { name }) }).click();
    return menus().at(-1)!;
  };
  const choose = (name: string, title: string) => {
    const item = menuOf(name).items.find(entry => entry.title === title);
    if (!item?.clickHandler) throw new Error(`No enabled "${title}" for ${name}`);
    item.clickHandler();
  };
  return { container, view, bots, botNames, menuOf, choose, projects, main };
}

const openChat = (name: string, ...marks: string[]) => [t('chat.bots.openChat', { name }), ...marks].join(', ');

it.each([false, true])('pins a Bot to the top of the Bots list and hides one until shown (sessions %s)', async (enableSessions) => {
  const { container, view, bots, botNames, menuOf, choose, projects, main } = await setupRoster({ enableSessions });

  // By name until one is pinned.
  expect(botNames()).toEqual([openChat('Helper'), openChat('Obssistant')]);
  // With a Bot set up, the Bots header adds another; the setup prompt is gone.
  expect(view.getByRole('button', { name: t('chat.bots.newBotAction') })).toBeTruthy();
  expect(view.queryByRole('button', { name: t('chat.bots.setup.open') })).toBeNull();
  expect(menuOf('Helper').items.map(item => item.title)).toEqual(expect.arrayContaining([
    t('chat.bots.roster.pin'), t('chat.bots.roster.hide'), t('chat.bots.duplicate.menu'), t('chat.bots.delete.menu'),
  ]));

  choose('Obssistant', t('chat.bots.roster.pin'));
  await waitFor(() => expect(botNames()).toEqual([openChat('Obssistant', t('chat.bots.roster.pinned')), openChat('Helper')]));
  expect(projects.get(main.id)?.isPinned).toBe(true);
  // A pinned Bot stays in the Bots section rather than moving to the pinned sessions.
  expect(view.queryByRole('region', { name: 'Pinned' })).toBeNull();

  const reveal = bots().getByRole('button', { name: t('chat.bots.roster.showHidden', { count: 1 }) });
  expect(reveal.getAttribute('aria-pressed')).toBe('false');
  reveal.click();
  await waitFor(() => expect(botNames()).toEqual([
    openChat('Obssistant', t('chat.bots.roster.pinned')), openChat('Helper'), openChat('Old', t('chat.bots.roster.hidden')),
  ]));
  expect(bots().getByRole('button', { name: t('chat.bots.roster.hideHidden') }).getAttribute('aria-pressed')).toBe('true');
  expect((await axe(container)).violations).toEqual([]);

  choose('Old', t('chat.bots.roster.show'));
  await waitFor(() => expect(botNames()).toContain(openChat('Old')));
  expect(bots().queryByRole('button', { name: /hidden Bots/ })).toBeNull();
  choose('Helper', t('chat.bots.roster.hide'));
  await waitFor(() => expect(botNames()).toEqual([openChat('Obssistant', t('chat.bots.roster.pinned')), openChat('Old')]));
});

it('under a picked Bot lists only that Bot\'s sessions: no Bot Chat, no other Bot, no roster', async () => {
  const other = projectRecord({ id: 'other', name: 'Helper', bot: { title: '', description: '' } });
  const session = (id: string, title: string, projectId?: string) => ({
    id, providerId: 'hermes', title, createdAt: 1, lastActivityAt: 1, ...(projectId ? { projectId } : {}),
  });
  const fixture = await createSessionBrowserHost({
    conversations: [
      session('chat', 'Bot Chat', 'bot'),
      session('mine', 'Trip plan', 'bot'),
      session('theirs', 'Helper notes', 'other'),
      session('loose', 'Loose chat'),
    ],
    host: {
      settings: { enableAutoTitleGeneration: false, enableSessions: true },
      projects: createProjectsFake([bot, other]),
      botStatus: { get: () => ({ profile: null, attention: null }), check: vi.fn() },
    },
  });
  let current = bot as BotRecord;
  const browser = new SessionBrowser({
    plugin: fixture.plugin,
    getCurrentConversationId: () => null,
    getTitleGenerationService: () => null,
    onListChanged: () => undefined,
    getCurrentBot: () => current,
  });
  onTestFinished(() => browser.dispose());
  const container = document.body.createDiv();
  browser.renderHistoryDropdown(container, {
    onSelectConversation: vi.fn().mockResolvedValue(undefined),
    onRerender: () => undefined,
    showPinnedSection: true,
    sessionScope: 'active',
    sessionActionMode: 'active',
    getConversationStatus: () => ({ openState: 'closed', isRunning: false }),
  });
  const titles = () => [...container.querySelectorAll('.claudian-history-item')]
    .map(item => item.getAttribute('data-conversation-id'));

  expect(titles()).toEqual(['mine']);
  expect(within(container).queryByRole('button', { name: t('chat.bots.openChat', { name: 'Obssistant' }) })).toBeNull();

  // Picking another Bot can only be presented by a rebuild.
  current = other as BotRecord;
  expect(browser.refreshStatus(container)).toBe(false);
});
