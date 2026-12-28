/** @vitest-environment jsdom */
import { axe } from '@test/helpers/accessibility';
import { createFeatureHostFixture } from '@test/helpers/FeatureHostFixture';
import { BotProfilesFake } from '@test/helpers/features/chat/BotProfilesFake';
import { controlChangeSettled } from '@test/helpers/ObsidianHost';
import { createObsidianPlugin, mountSettingTab } from '@test/helpers/ObsidianSettingsHost';
import { createGrokBotApp, createSecrets, createSessionToken, GrokBotBackend } from '@test/helpers/providers/grokbot/GrokBotBackend';
import { fireEvent, screen, waitFor, within } from '@testing-library/dom';
import { Notice } from 'obsidian';

import { ProjectService } from '@/app/projects/ProjectService';
import { ProjectStore } from '@/app/projects/ProjectStore';
import { findProfileBot, isProfileBot } from '@/core/bots/botChat';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { BotStatusBoard } from '@/features/chat/bots/BotStatusBoard';
import { GrokBotSignInModal } from '@/features/chat/bots/GrokBotSignIn';
import type { ChatViewHost } from '@/features/chat/ChatFeatureHost';
import type { ConversationLifecycle } from '@/features/chat/conversation/ConversationLifecycle';
import { ClaudianSettingTab } from '@/features/settings/ClaudianSettings';
import { t } from '@/i18n/i18n';
import { BUILT_IN_PROVIDER_MODULES } from '@/providers';
import { createGrokBotWorkspaceServices } from '@/providers/grokbot/app/GrokBotWorkspaceServices';

registerProviderModules(BUILT_IN_PROVIDER_MODULES);

afterEach(() => {
  document.body.replaceChildren();
  vi.mocked(Notice).mockClear();
});

/** Deleting a Bot's sessions is covered by the roster's own tests. */
const conversationLifecycle = new Proxy({}, {
  get: () => { throw new Error('The Bots tab test does not model session lifecycles.'); },
}) as ConversationLifecycle;

/** The settings pane over real Bots (the project store) and real statuses, with Hermes' profiles in memory. */
async function openBotsTab() {
  const fixture = await createFeatureHostFixture();
  onTestFinished(() => fixture.dispose());
  const vault = fixture.providerHost.workingDirectory!;
  const profiles = new BotProfilesFake().install('hermes', onTestFinished)
    .addProfile('obssistant', { kind: 'ready', provider: 'anthropic', model: 'claude-opus-5-5' }, {
      personality: 'concise', memory: true, maxSteps: 40, workingDirectory: '/somewhere/else',
    })
    .addProfile('helper', { kind: 'no-model' });
  const projects = new ProjectService([], { store: new ProjectStore(fixture.vault.files), memory: fixture.vault.files });
  onTestFinished(() => projects.dispose());
  const grok = new GrokBotBackend();
  const { source } = await createGrokBotApp();
  ProviderWorkspaceRegistry.register('grokbot', {
    providesChatOnlyBots: true,
    initialize: async ({ plugin }) => createGrokBotWorkspaceServices(plugin, {
      loginSource: source, transport: grok.transport, secrets: createSecrets(),
    }),
  });
  const createBot = async (name: string, profile: string, hidden = false) => {
    const record = await projects.create({
      name, instructions: '', memoryPath: `.obssistant/bots/${profile}/${profile}.md`,
      bot: { title: name, description: `${name} helps.`, profile: { providerId: 'hermes', name: profile } },
    });
    if (hidden) await projects.setBotHidden(record.id, true);
    if (!isProfileBot(record)) throw new Error('Expected a profile Bot');
    return record;
  };
  const helper = await createBot('Helper', 'helper', true);
  const main = await createBot('Obssistant', 'obssistant');
  const botStatus = new BotStatusBoard({
    providerHost: fixture.providerHost,
    projects,
    getConversationMetadata: () => null,
    onChanged: () => undefined,
  });
  onTestFinished(() => botStatus.dispose());

  const container = document.body.createEl('main');
  const tab = new ClaudianSettingTab(fixture.host.app, createObsidianPlugin(fixture.host.app), fixture.host, {
    app: fixture.host.app,
    providerHost: fixture.providerHost,
    projects,
    botStatus,
    getConversationList: () => [],
    getAllViews: () => [],
    // No view of a Bot is open here.
    conversationLifecycle: { ...conversationLifecycle, adoptNativeChanges: async () => undefined } as unknown as ConversationLifecycle,
  });
  onTestFinished(mountSettingTab(tab, container));
  const ui = within(container);
  fireEvent.click(ui.getByRole('button', { name: t('settings.tabs.bots') }));
  return { ui, container, profiles, projects, main, helper, vault, grok, fixture };
}

function rowOf(control: HTMLElement): HTMLElement {
  return control.closest<HTMLElement>('.setting-item')!;
}

it('lists every Bot with its status, visible ones first, and opens a Bot\'s page from its row', async () => {
  const { ui, container } = await openBotsTab();
  const open = ui.getAllByRole('button', { name: /settings$/ }).filter(button => button.textContent === t('settings.botsTab.open'));
  expect(open.map(button => button.getAttribute('aria-label'))).toEqual([
    t('settings.botsTab.openLabel', { name: 'Obssistant' }),
    t('settings.botsTab.openLabel', { name: 'Helper' }),
  ]);
  const ready = rowOf(open[0]);
  await waitFor(() => expect(within(ready).getByText(t('chat.bots.status.ready', { model: 'claude-opus-5-5' }))).toBeDefined());
  const hidden = rowOf(open[1]);
  expect(within(hidden).getByText(`Helper (${t('chat.bots.roster.hidden')})`)).toBeDefined();
  await waitFor(() => expect(within(hidden).getByText(t('chat.bots.status.noModel'))).toBeDefined());
  expect(ui.getByRole('button', { name: t('settings.botsTab.new') })).toBeDefined();
  expect(await axe(container)).toHaveNoViolations();

  fireEvent.click(open[0]);
  const back = ui.getByRole('button', { name: `‹ ${t('settings.botsTab.back')}` });
  expect(document.activeElement).toBe(back);
  expect(ui.getByRole('heading', { name: 'Obssistant' })).toBeDefined();
  fireEvent.click(back);
  expect(document.activeElement).toBe(ui.getByRole('button', { name: t('settings.botsTab.openLabel', { name: 'Obssistant' }) }));
});

it('shows a Bot\'s Hermes settings and writes each change to its own profile', async () => {
  const { ui, container, profiles } = await openBotsTab();
  fireEvent.click(ui.getByRole('button', { name: t('settings.botsTab.openLabel', { name: 'Obssistant' }) }));

  const personality = await ui.findByRole<HTMLSelectElement>('combobox', { name: t('settings.botsTab.personality.name') });
  expect(personality.value).toBe('concise');
  expect(Array.from(personality.options, option => option.value)).toEqual(['', 'concise', 'teacher']);
  const memory = ui.getByRole<HTMLInputElement>('switch', { name: t('settings.botsTab.memory.name') });
  expect(memory.checked).toBe(true);
  const steps = ui.getByRole<HTMLInputElement>('textbox', { name: t('settings.botsTab.maxSteps.name') });
  expect(steps.value).toBe('40');
  expect(await axe(container)).toHaveNoViolations();

  fireEvent.change(personality, { target: { value: 'teacher' } });
  await controlChangeSettled(personality);
  fireEvent.click(memory);
  await controlChangeSettled(memory);
  expect(memory.checked).toBe(false);
  fireEvent.input(steps, { target: { value: '' } });
  fireEvent.blur(steps);
  await waitFor(() => expect(profiles.writes).toHaveLength(3));
  expect(profiles.writes).toEqual([
    { profile: 'obssistant', change: { key: 'personality', value: 'teacher' } },
    { profile: 'obssistant', change: { key: 'memory', value: false } },
    { profile: 'obssistant', change: { key: 'maxSteps', value: null } },
  ]);
  expect(profiles.settings.get('obssistant')).toMatchObject({ personality: 'teacher', memory: false, maxSteps: null });
  expect(profiles.writes.every(write => write.profile === 'obssistant')).toBe(true);
});

it('returns a refused change to what Hermes kept, and says why', async () => {
  const { ui, profiles } = await openBotsTab();
  fireEvent.click(ui.getByRole('button', { name: t('settings.botsTab.openLabel', { name: 'Obssistant' }) }));
  const compression = await ui.findByRole<HTMLInputElement>('switch', { name: t('settings.botsTab.compression.name') });
  profiles.refuseNextWrite = 'Config is managed by Nix';
  fireEvent.click(compression);
  await controlChangeSettled(compression);
  expect(compression.checked).toBe(true);
  expect(vi.mocked(Notice)).toHaveBeenCalledWith(
    t('settings.botsTab.saveFailed', { message: 'Config is managed by Nix' }), 10_000,
  );

  const steps = ui.getByRole<HTMLInputElement>('textbox', { name: t('settings.botsTab.maxSteps.name') });
  fireEvent.input(steps, { target: { value: 'many' } });
  fireEvent.blur(steps);
  await waitFor(() => expect(steps.value).toBe('40'));
  expect(vi.mocked(Notice)).toHaveBeenCalledWith(t('settings.botsTab.maxSteps.invalid'));
  expect(profiles.writes.map(write => write.change.key)).toEqual(['autoCompress']);
});

it('points a Bot that works elsewhere back at the vault', async () => {
  const { ui, profiles, vault } = await openBotsTab();
  fireEvent.click(ui.getByRole('button', { name: t('settings.botsTab.openLabel', { name: 'Obssistant' }) }));
  const elsewhere = await ui.findByText(t('settings.botsTab.workingFolder.other', { path: '/somewhere/else' }));
  const reset = within(rowOf(elsewhere)).getByRole('button', { name: t('settings.botsTab.workingFolder.reset') });
  fireEvent.click(reset);
  await ui.findByText(t('settings.botsTab.workingFolder.vault'));
  expect(profiles.settings.get('obssistant')?.workingDirectory).toBe(vault);
  expect(reset.closest('.claudian-hidden')).not.toBeNull();
});

it('pins and hides a Bot from its page, keeping the page open as the Bots change', async () => {
  const { ui, projects, main } = await openBotsTab();
  fireEvent.click(ui.getByRole('button', { name: t('settings.botsTab.openLabel', { name: 'Obssistant' }) }));
  fireEvent.click(ui.getByRole('button', { name: t('chat.bots.roster.pin') }));
  await ui.findByRole('button', { name: t('chat.bots.roster.unpin') });
  expect(projects.get(main.id)?.isPinned).toBe(true);
  fireEvent.click(ui.getByRole('button', { name: t('chat.bots.roster.hide') }));
  await ui.findByRole('button', { name: t('chat.bots.roster.show') });
  expect(projects.get(main.id)).toMatchObject({ bot: { hidden: true } });
  expect(ui.getByRole('heading', { name: 'Obssistant' })).toBeDefined();
});

const grokBots = (projects: ProjectService) => projects.list().filter(isProfileBot)
  .filter(bot => bot.bot.profile.providerId === 'grokbot');

const tabButton = (ui: Awaited<ReturnType<typeof openBotsTab>>['ui'], id: 'bots' | 'grok' | 'hermes') => (
  ui.getByRole('button', { name: t(`settings.tabs.${id}`) })
);

it('lists the machines the bots run on, and disconnects one without touching Hermes', async () => {
  const { ui, container, profiles, projects, main, helper } = await openBotsTab();
  profiles.servers = [{ name: 'vps', folder: '/root/vault' }];
  const remote = await projects.create({
    name: 'Remote', instructions: '', memoryPath: '.obssistant/bots/default@vps/default@vps.md',
    bot: { title: '', description: '', profile: { providerId: 'hermes', name: 'default@vps' } },
  });
  // A server's Bot is the vault's main one, ahead of this computer's.
  expect(findProfileBot(projects)?.id).toBe(remote.id);

  fireEvent.click(tabButton(ui, 'hermes'));
  await ui.findByText(`/root/vault · ${t('settings.hermes.machines.bots', { count: '1' })}`);
  expect(ui.getByRole('button', { name: t('chat.bots.setup.connectServer') })).toBeDefined();
  expect(await axe(container)).toHaveNoViolations();

  const thisComputer = t('chat.bots.setup.thisComputer');
  fireEvent.click(ui.getByRole('button', { name: t('settings.hermes.machines.disconnectLabel', { machine: thisComputer }) }));
  const dialog = await screen.findByRole('dialog', { name: t('common.confirm') });
  fireEvent.click(within(dialog).getByRole('button', { name: t('settings.hermes.machines.disconnect') }));
  await ui.findByRole('button', { name: t('settings.hermes.machines.use') });
  expect(projects.get(main.id)).toBeNull();
  expect(projects.get(helper.id)).toBeNull();
  expect(projects.get(remote.id)).not.toBeNull();
  // Chats without a Bot move off this computer too. The fake would throw had a profile been deleted.
  await waitFor(() => expect(profiles.disconnects).toEqual([{ machine: '', fallback: 'default@vps' }]));
});

it('signs in to Grok Bots in the browser from their own tab, lists them, and takes them out on sign-out', async () => {
  const { ui, container, projects, main, grok } = await openBotsTab();
  const openPage = vi.spyOn(window, 'open').mockReturnValue(null);
  onTestFinished(() => openPage.mockRestore());
  const agentId = grok.addBot('Personal');
  fireEvent.click(tabButton(ui, 'grok'));
  const signIn = await ui.findByRole('button', { name: t('settings.grokTab.signIn') });
  expect(ui.getByText(t('settings.grokTab.signedOut'))).toBeDefined();
  expect(await axe(container)).toHaveNoViolations();
  expect(grok.requests).toEqual([]);

  fireEvent.click(signIn);
  await ui.findByText(t('settings.grokTab.waiting'));
  // The page can be opened again, should the browser not have.
  expect(ui.getByRole<HTMLAnchorElement>('link', { name: t('settings.grokTab.openPage') }).href).toBe(openPage.mock.calls[0][0]);
  grok.signedIn = { accessToken: createSessionToken(3_600_000), refreshToken: 'renew' };
  await ui.findByText(t('settings.grokTab.connected', { count: '1' }), {}, { timeout: 3_000 });
  expect(grokBots(projects)).toMatchObject([{ name: 'Personal', bot: { profile: { name: agentId } } }]);
  // The vault still lands on Obssistant's own agent.
  expect(findProfileBot(projects)?.id).toBe(main.id);
  expect(await axe(container)).toHaveNoViolations();

  // Its page on the Bots tab has nothing of Hermes' on it.
  fireEvent.click(tabButton(ui, 'bots'));
  fireEvent.click(await ui.findByRole('button', { name: t('settings.botsTab.openLabel', { name: 'Personal' }) }));
  expect(ui.getByRole('button', { name: t('chat.bots.roster.pin') })).toBeDefined();
  for (const name of [t('chat.bots.model.menu'), t('chat.bots.profile.menuSoul'), t('chat.bots.delete.menu')]) {
    expect(ui.queryByRole('button', { name })).toBeNull();
  }

  fireEvent.click(tabButton(ui, 'grok'));
  fireEvent.click(ui.getByRole('button', { name: t('settings.grokTab.signOut') }));
  const dialog = await screen.findByRole('dialog', { name: t('common.confirm') });
  fireEvent.click(within(dialog).getByRole('button', { name: t('settings.grokTab.signOut') }));
  await ui.findByRole('button', { name: t('settings.grokTab.signIn') });
  expect(grokBots(projects)).toEqual([]);
  expect(projects.list()).toHaveLength(2);
});

it('signs in to Grok Bots from the welcome\'s window, which closes on the first bot\'s chat', async () => {
  const { fixture, projects, grok } = await openBotsTab();
  const landOnBot = vi.fn();
  const modal = new GrokBotSignInModal({
    app: fixture.host.app, providerHost: fixture.providerHost, projects, getConversationList: () => [], conversationLifecycle,
    getAllViews: () => [{ landOnBot }] as unknown as ChatViewHost[],
  });
  modal.open();
  onTestFinished(() => modal.close());
  const dialog = await screen.findByRole('dialog', { name: t('chat.bots.setup.openGrok') });
  // An account without bots keeps the window open, saying so.
  fireEvent.click(await within(dialog).findByRole('button', { name: t('settings.grokTab.useApp') }));
  await within(dialog).findByText(t('settings.grokTab.connectedApp', { count: '0' }));
  expect(landOnBot).not.toHaveBeenCalled();

  grok.addBot('Personal');
  fireEvent.click(within(dialog).getByRole('button', { name: t('settings.grokTab.check') }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: t('chat.bots.setup.openGrok') })).toBeNull());
  expect(grokBots(projects)).toMatchObject([{ name: 'Personal' }]);
  expect(landOnBot).toHaveBeenCalledOnce();
});

it('goes back to signed out when the sign-in is cancelled', async () => {
  const { ui, grok } = await openBotsTab();
  const openPage = vi.spyOn(window, 'open').mockReturnValue(null);
  onTestFinished(() => openPage.mockRestore());
  fireEvent.click(tabButton(ui, 'grok'));
  fireEvent.click(await ui.findByRole('button', { name: t('settings.grokTab.signIn') }));
  fireEvent.click(await ui.findByRole('button', { name: t('common.cancel') }));
  await ui.findByText(t('settings.grokTab.cancelled'));
  expect(ui.getByRole('button', { name: t('settings.grokTab.signIn') })).toBeDefined();
  expect(grok.requests).toEqual([]);
});

it('can use the Grok Bot app\'s sign-in, and says why when it no longer works', async () => {
  const { ui, projects, grok } = await openBotsTab();
  grok.addBot('Personal');
  grok.failWith({ status: 401, message: 'unauthenticated' });
  fireEvent.click(tabButton(ui, 'grok'));
  fireEvent.click(await ui.findByRole('button', { name: t('settings.grokTab.useApp') }));
  await ui.findByText(t('chat.bots.grok.signedOut'));
  expect(grokBots(projects)).toEqual([]);

  grok.failWith(null);
  fireEvent.click(ui.getByRole('button', { name: t('settings.grokTab.check') }));
  await ui.findByText(t('settings.grokTab.connectedApp', { count: '1' }));
  expect(grokBots(projects)).toHaveLength(1);
});
