import type {
  BotProfileServer,
  BotProfileSettingChange,
  BotProfileSettings,
  BotProfileStatus,
  ProviderBotProfiles,
} from '@/core/providers/bots/ProviderBotProfiles';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { ProviderWorkspaceServices } from '@/core/providers/types';

export const BOT_PROFILE_DEFAULTS: BotProfileSettings = {
  personality: '',
  personalities: [
    { name: 'concise', description: 'You are a concise assistant.' },
    { name: 'teacher', description: 'You are a patient teacher.' },
  ],
  showReasoning: true,
  memory: true,
  learnsAboutUser: true,
  autoCompress: true,
  maxSteps: null,
  workingDirectory: '',
};

/**
 * The Bot-profile provider port (Hermes) as features see it: each profile's status and settings, held in memory.
 * What Hermes' CLI does with them is covered by `HermesBotProfiles` against its fake `hermes`. Capabilities the
 * fake does not model throw.
 */
export class BotProfilesFake implements ProviderBotProfiles {
  readonly installCommand = 'curl -fsSL https://hermes.example/install.sh | sh';
  readonly statuses = new Map<string, BotProfileStatus>();
  readonly settings = new Map<string, BotProfileSettings>();
  /** Every settings change asked for, in order, refused ones included. */
  readonly writes: Array<{ profile: string; change: BotProfileSettingChange }> = [];
  /** Hermes' message for refusing the next change; cleared by it. */
  refuseNextWrite: string | null = null;

  /** Serves this fake as the registered provider's Bot profiles until the test ends. */
  install(providerId: string, onCleanup: (cleanup: () => Promise<void>) => void): this {
    ProviderWorkspaceRegistry.clear();
    ProviderWorkspaceRegistry.register(providerId, {
      providesBotProfiles: true,
      initialize: () => Promise.reject(new Error('The fake serves Bot profiles directly.')),
    });
    ProviderWorkspaceRegistry.setServices(providerId, { botProfiles: this } as ProviderWorkspaceServices);
    onCleanup(async () => {
      await ProviderWorkspaceRegistry.disposeInitialized();
      ProviderWorkspaceRegistry.clear();
    });
    return this;
  }

  addProfile(profile: string, status: BotProfileStatus, settings: Partial<BotProfileSettings> = {}): this {
    this.statuses.set(profile, status);
    this.settings.set(profile, { ...BOT_PROFILE_DEFAULTS, ...settings });
    return this;
  }

  servers: BotProfileServer[] = [];

  listServers(): readonly BotProfileServer[] {
    return this.servers;
  }

  /** What the provider was connected to after each disconnect. */
  readonly disconnects: Array<{ machine: string; fallback: string | null }> = [];

  async disconnect(machine: string, fallback: string | null): Promise<void> {
    this.disconnects.push({ machine, fallback });
    this.servers = this.servers.filter(server => server.name !== machine);
  }

  connectServer(): Promise<never> {
    return Promise.reject(new Error('Servers are not modeled by BotProfilesFake.'));
  }

  serverSetupCommand(): never {
    throw new Error('Servers are not modeled by BotProfilesFake.');
  }

  runServerSetupInTerminal(): Promise<never> {
    return Promise.reject(new Error('Servers are not modeled by BotProfilesFake.'));
  }

  async readStatus(profile: string): Promise<BotProfileStatus> {
    return this.statuses.get(profile) ?? { kind: 'missing' };
  }

  async readSettings(profile: string): Promise<BotProfileSettings> {
    const settings = this.settings.get(profile);
    if (!settings) throw new Error(`Profile '${profile}' does not exist.`);
    return settings;
  }

  async writeSetting(profile: string, change: BotProfileSettingChange): Promise<BotProfileSettings> {
    this.writes.push({ profile, change });
    const current = await this.readSettings(profile);
    const refusal = this.refuseNextWrite;
    this.refuseNextWrite = null;
    if (refusal) throw new Error(refusal);
    if (change.key === 'personality' && change.value
      && !current.personalities.some(option => option.name === change.value)) {
      throw new Error(`Unknown personality: \`${change.value}\`.`);
    }
    const next = { ...current, [change.key]: change.value };
    this.settings.set(profile, next);
    return next;
  }

  connectThisComputer(): never { return notModeled('connectThisComputer'); }
  checkInstallation(): never { return notModeled('checkInstallation'); }
  runInstallerInTerminal(): never { return notModeled('runInstallerInTerminal'); }
  runUpdateInTerminal(): never { return notModeled('runUpdateInTerminal'); }
  createProfile(): never { return notModeled('createProfile'); }
  duplicateProfile(): never { return notModeled('duplicateProfile'); }
  deleteProfile(): never { return notModeled('deleteProfile'); }
  readFile(): never { return notModeled('readFile'); }
  writeFile(): never { return notModeled('writeFile'); }
  ensureBotChat(): never { return notModeled('ensureBotChat'); }
  readSessions(): never { return notModeled('readSessions'); }
  watchSessions(): never { return notModeled('watchSessions'); }
  readModels(): never { return notModeled('readModels'); }
  setModel(): never { return notModeled('setModel'); }
  runModelSetupInTerminal(): never { return notModeled('runModelSetupInTerminal'); }
}

function notModeled(capability: string): never {
  throw new Error(`BotProfilesFake does not model ${capability}.`);
}
