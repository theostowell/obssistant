/** @vitest-environment jsdom */
import { App, Notice } from 'obsidian';

import type { ProfileBotRecord } from '@/core/bots/botChat';
import type { BotProfileCreation, BotProfileInstallation, BotProfileServer, ProviderBotProfiles } from '@/core/providers/bots/ProviderBotProfiles';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { ProviderWorkspaceServices } from '@/core/providers/types';
import type { ProjectCreateInput, ProjectRecord } from '@/core/types';
import { DEFAULT_BOT_SOUL } from '@/features/chat/bots/BotEditorModal';
import { type BotSetupHost, type BotSetupStart, openBotSetup } from '@/features/chat/bots/BotSetupModal';
import { t } from '@/i18n/i18n';
import { BUILT_IN_PROVIDER_MODULES } from '@/providers';

const VAULT = '/vaults/notes';

/** A Hermes stand-in: installation answers in order, profile creation is recorded or fails as told. */
function fakeProfiles(installations: BotProfileInstallation['status'][], failure?: Error, refusals: string[] = []) {
  const created: BotProfileCreation[] = [];
  const servers: BotProfileServer[] = [];
  const profiles: ProviderBotProfiles = {
    listServers: () => servers,
    connectThisComputer: vi.fn(async () => undefined),
    disconnect: async () => { throw new Error('Disconnecting is not modeled by this test.'); },
    connectServer: vi.fn(async (ssh: string, folder: string) => {
      const [refusal] = refusals.splice(0, 1);
      if (refusal) throw new Error(refusal);
      const server = { folder, isFolderEmpty: true, name: ssh.split('@')[1]! };
      servers.push(server);
      return server;
    }),
    serverSetupCommand: (ssh, folder) => `setup ${ssh} ${folder}`,
    runServerSetupInTerminal: vi.fn(async () => undefined),
    installCommand: 'curl -fsSL https://example.invalid/install.sh | bash',
    checkInstallation: vi.fn(async () => ({ status: installations.shift() ?? 'ready' }) as BotProfileInstallation),
    runInstallerInTerminal: vi.fn(async () => undefined),
    createProfile: vi.fn(async (creation: BotProfileCreation) => {
      if (failure) throw failure;
      created.push(creation);
    }),
    readFile: vi.fn(async () => ''),
    writeFile: vi.fn(async () => undefined),
    ensureBotChat: vi.fn(async () => 'local-bot'),
    readSessions: vi.fn(async () => ({ recent: [], known: new Map() })),
    watchSessions: () => () => undefined,
    readStatus: async () => ({ kind: 'ready', provider: 'anthropic', model: 'claude-sonnet-5-5' }),
    readModels: async () => { throw new Error('Model listing is not modeled by this test.'); },
    setModel: async () => { throw new Error('Model switching is not modeled by this test.'); },
    runModelSetupInTerminal: async () => { throw new Error('Terminal launch is not modeled by this test.'); },
    runUpdateInTerminal: async () => { throw new Error('Terminal launch is not modeled by this test.'); },
    readSettings: async () => { throw new Error('Profile settings are not modeled by this test.'); },
    writeSetting: async () => { throw new Error('Profile settings are not modeled by this test.'); },
    duplicateProfile: async () => { throw new Error('Copying profiles is not modeled by this test.'); },
    deleteProfile: async () => { throw new Error('Deleting profiles is not modeled by this test.'); },
  };
  return { profiles, created };
}

function useBotProfileProvider(profiles: ProviderBotProfiles): void {
  ProviderWorkspaceRegistry.clear();
  ProviderWorkspaceRegistry.register('hermes', {
    providesBotProfiles: true,
    initialize: () => Promise.reject(new Error('the test seeds Hermes services directly')),
  });
  ProviderWorkspaceRegistry.setServices('hermes', { botProfiles: profiles } as unknown as ProviderWorkspaceServices);
  onTestFinished(async () => {
    await ProviderWorkspaceRegistry.disposeInitialized();
    ProviderWorkspaceRegistry.clear();
    for (const registration of BUILT_IN_PROVIDER_MODULES) {
      ProviderWorkspaceRegistry.register(registration.id, registration.workspace);
    }
  });
}

function projectsRecorder() {
  const created: ProjectCreateInput[] = [];
  const records: ProjectRecord[] = [];
  return {
    created,
    list: () => records,
    create: vi.fn(async (input: ProjectCreateInput): Promise<ProjectRecord> => {
      created.push(input);
      const record = {
        id: `bot-${records.length + 1}`, name: input.name, instructions: input.instructions, memoryPath: input.memoryPath ?? '',
        isPinned: false, isArchived: false, createdAt: 1, updatedAt: 1, bot: input.bot,
      } as ProjectRecord;
      records.push(record);
      return record;
    }),
  };
}

function open(profiles: ProviderBotProfiles, start?: BotSetupStart) {
  useBotProfileProvider(profiles);
  const projects = projectsRecorder();
  const onCreated = vi.fn<(bot: ProfileBotRecord) => void>();
  const host = { app: new App(), projects, providerHost: { workingDirectory: VAULT } } as unknown as BotSetupHost;
  openBotSetup(host, onCreated, start);
  const modal = document.body.querySelector<HTMLElement>('.claudian-bot-setup-modal')!;
  const button = (label: string) => [...modal.querySelectorAll('button')].find(b => b.textContent === label)!;
  const input = (label: string) => modal.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  const status = () => modal.querySelector('.claudian-bot-setup-status')!.textContent;
  return { modal, projects, onCreated, button, input, status };
}

function type(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event('input'));
}

afterEach(() => {
  document.body.empty();
  vi.mocked(Notice).mockClear();
});

it('installs, checks and creates a Hermes profile rooted at the vault, then hands over the new Bot', async () => {
  const { profiles, created } = fakeProfiles(['not-installed', 'ready']);
  const { modal, projects, onCreated, button, input, status } = open(profiles);
  const create = button(t('chat.bots.setup.create'));

  await vi.waitFor(() => expect(status()).toBe(t('chat.bots.setup.serverDesc')));
  button(t('chat.bots.setup.useThisComputer')).click();
  await vi.waitFor(() => expect(status()).toBe(t('chat.bots.setup.notInstalled')));
  expect(modal.querySelector('.claudian-hermes-install-command code')?.textContent).toBe(profiles.installCommand);
  expect(create.disabled).toBe(true);
  expect(input(t('chat.bots.editor.name')).disabled).toBe(true);

  button(t('chat.bots.setup.checkAgain')).click();
  await vi.waitFor(() => expect(status()).toBe(t('chat.bots.setup.ready')));
  expect(create.disabled).toBe(false);
  expect(modal.querySelector('.claudian-hermes-install-command')).toBeNull();
  expect(modal.querySelector('.claudian-bot-setup-folder')?.textContent).toContain(VAULT);

  type(input(t('chat.bots.editor.name')), 'Sage Owl');
  expect(input(t('chat.bots.setup.profile')).value).toBe('sage-owl');
  type(input(t('chat.bots.editor.description')), 'Keeps my reading notes');
  create.click();

  await vi.waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
  expect(created).toEqual([{
    name: 'sage-owl', description: 'Keeps my reading notes', soul: DEFAULT_BOT_SOUL, workingDirectory: VAULT,
  }]);
  expect(projects.created).toEqual([expect.objectContaining({
    name: 'Sage Owl',
    memoryPath: '.obssistant/bots/sage-owl/sage-owl.md',
    bot: expect.objectContaining({
      description: 'Keeps my reading notes',
      profile: { providerId: 'hermes', name: 'sage-owl' },
    }),
  })]);
  expect(onCreated.mock.calls[0][0].bot.profile).toEqual({ providerId: 'hermes', name: 'sage-owl' });
  expect(document.body.contains(modal)).toBe(false);
});

it('keeps the profile id once edited, and rejects an id Hermes would refuse', async () => {
  const { profiles } = fakeProfiles(['ready']);
  const { button, input, status } = open(profiles, 'this-computer');
  await vi.waitFor(() => expect(status()).toBe(t('chat.bots.setup.ready')));

  type(input(t('chat.bots.setup.profile')), 'Not Valid!');
  type(input(t('chat.bots.editor.name')), 'Another Name');
  expect(input(t('chat.bots.setup.profile')).value).toBe('Not Valid!');

  button(t('chat.bots.setup.create')).click();
  expect(Notice).toHaveBeenCalledWith(t('chat.bots.setup.profileInvalid'));
  expect(profiles.createProfile).not.toHaveBeenCalled();
});

it('stays open with Hermes\'s error and no Bot when the profile cannot be created', async () => {
  const { profiles } = fakeProfiles(['ready'], new Error('Profile already exists: obssistant'));
  const { modal, projects, onCreated, button, status } = open(profiles, 'this-computer');
  await vi.waitFor(() => expect(status()).toBe(t('chat.bots.setup.ready')));

  button(t('chat.bots.setup.create')).click();

  await vi.waitFor(() => expect(Notice).toHaveBeenCalledWith('Profile already exists: obssistant', 10_000));
  expect(projects.create).not.toHaveBeenCalled();
  expect(onCreated).not.toHaveBeenCalled();
  expect(document.body.contains(modal)).toBe(true);
  expect(button(t('chat.bots.setup.create')).disabled).toBe(false);
});

it('offers the server first, sets one up that is not ready, and opens the bot found there', async () => {
  const { profiles } = fakeProfiles(['not-installed'], undefined, ["Hermes isn't installed on vps."]);
  profiles.listProfiles = async () => profiles.listServers().flatMap(({ name }) => ['job-search', 'default'].map(profile => ({
    avatarRevision: null, description: '', hidden: false, pinned: false, profile: `${profile}@${name}`, title: '',
  })));
  const { modal, onCreated, button, input } = open(profiles);
  await vi.waitFor(() => expect(input(t('chat.bots.setup.serverAddress'))).not.toBeNull());
  expect(input(t('chat.bots.setup.serverFolder')).value).toBe('~/notes');
  expect(button(t('chat.bots.setup.serverSetupCopy'))).toBeUndefined();

  type(input(t('chat.bots.setup.serverAddress')), 'root@vps');
  button(t('chat.bots.setup.connect')).click();
  await vi.waitFor(() => expect(modal.querySelector('[role="alert"]')?.textContent).toBe("Hermes isn't installed on vps."));
  expect(input(t('chat.bots.setup.serverAddress')).value).toBe('root@vps');

  const writeText = vi.fn(async () => undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  button(t('chat.bots.setup.serverSetupCopy')).click();
  expect(writeText).toHaveBeenCalledWith('setup root@vps ~/notes');

  button(t('chat.bots.setup.connect')).click();
  await vi.waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
  expect(onCreated.mock.calls[0][0].bot.profile).toEqual({ providerId: 'hermes', name: 'default@vps' });
  // A bot that can't see any notes is the one thing a new server's owner has to fix next.
  expect(Notice).toHaveBeenCalledWith(t('chat.bots.setup.serverFolderEmpty', { path: '~/notes' }), 0);
});

const listing = (profile: string) => ({ avatarRevision: null, description: '', hidden: false, pinned: false, profile, title: '' });

it('leaves Hermes on this computer alone until it is chosen, then brings in all its bots', async () => {
  const { profiles } = fakeProfiles(['ready']);
  profiles.listProfiles = async () => [listing('writer'), listing('default')];
  const { onCreated, projects, button, status } = open(profiles);
  await vi.waitFor(() => expect(status()).toBe(t('chat.bots.setup.serverDesc')));
  expect(profiles.checkInstallation).not.toHaveBeenCalled();
  expect(projects.created).toEqual([]);

  button(t('chat.bots.setup.useThisComputer')).click();
  await vi.waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
  expect(profiles.connectThisComputer).toHaveBeenCalledOnce();
  expect(projects.created.map(({ bot }) => bot?.profile?.name)).toEqual(['writer', 'default']);
  expect(onCreated.mock.calls[0][0].bot.profile.name).toBe('default');
});

it('brings in every bot on the server, and none from this computer', async () => {
  const { profiles } = fakeProfiles([]);
  profiles.listProfiles = async () => ['default', 'local-only', 'default@vps', 'writer@vps', 'coach@vps'].map(listing);
  const { onCreated, projects, button, input } = open(profiles, 'server');
  await vi.waitFor(() => expect(input(t('chat.bots.setup.serverAddress'))).not.toBeNull());
  type(input(t('chat.bots.setup.serverAddress')), 'root@vps');
  button(t('chat.bots.setup.connect')).click();
  await vi.waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
  expect(projects.created.map(({ bot }) => bot?.profile?.name)).toEqual(['default@vps', 'writer@vps', 'coach@vps']);
});

it('creates a bot on a connected server when Hermes is not installed here', async () => {
  const { profiles, created } = fakeProfiles(['not-installed']);
  await profiles.connectServer('root@vps', '/root/vault');
  const { modal, onCreated, button, status } = open(profiles);
  await vi.waitFor(() => expect(status()).toBe(t('chat.bots.setup.serverReady', { server: 'vps' })));
  expect(modal.querySelector('.claudian-bot-setup-folder')?.textContent).toContain('/root/vault');

  button(t('chat.bots.setup.create')).click();
  await vi.waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
  expect(created).toEqual([expect.objectContaining({ name: 'obssistant@vps', workingDirectory: '/root/vault' })]);
});
