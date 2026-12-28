import type { ProviderChatOnlyBots } from '@/core/providers/bots/ProviderBotProfiles';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { ProviderWorkspaceRegistration, ProviderWorkspaceServices } from '@/core/providers/types';
import { t } from '@/i18n/i18n';

import { GrokBotAccount, type GrokBotSecrets } from '../client/GrokBotAccount';
import { GrokBotClient, type GrokBotTransport, sendHTTPS } from '../client/GrokBotClient';
import { GrokBotError } from '../client/GrokBotError';
import { GrokBotLoginReader, type GrokBotLoginSource } from '../client/GrokBotLoginReader';
import { decodeGrokBotConfig, GROK_BOT_PROVIDER_ID } from '../settings';

/** shortcut: open chats are polled; use the app's WatchGrokBotTranscripts stream if replies feel slow to show up. */
const WATCH_MS = 10_000;

export interface GrokBotWorkspaceServices extends ProviderWorkspaceServices {
  readonly botChats: ProviderChatOnlyBots;
  readonly client: GrokBotClient;
}

export interface GrokBotWorkspaceOptions {
  readonly loginSource?: GrokBotLoginSource;
  readonly transport?: GrokBotTransport;
  readonly secrets?: GrokBotSecrets;
}

export function createGrokBotWorkspaceServices(
  plugin: ProviderHost,
  options: GrokBotWorkspaceOptions = {},
): GrokBotWorkspaceServices {
  const host = plugin.getRuntimeHost(GROK_BOT_PROVIDER_ID);
  const isOn = (): boolean => decodeGrokBotConfig(host.config).enabled;
  const login = new GrokBotLoginReader(options.loginSource);
  const transport = options.transport ?? sendHTTPS;
  const account = new GrokBotAccount(() => options.secrets ?? plugin.app.secretStorage, transport);
  const client = new GrokBotClient({
    isOn,
    // Obssistant's own sign-in wins; one that has run out never falls back to whoever the app is signed in as.
    readLogin: () => (account.isSignedIn() ? account.read() : login.read()),
    transport,
  });
  const setOn = (on: boolean): Promise<void> => host.updateConfig((config) => {
    if (config.enabled === on) return false;
    config.enabled = on;
    return true;
  }).then(() => undefined);
  const disposal = new AbortController();

  const botChats: ProviderChatOnlyBots = {
    signedInWith: () => (!isOn() ? null : account.isSignedIn() ? 'browser' : 'app'),
    canUseAppSignIn: login.isSupported,
    async signInWithBrowser(openPage, signal) {
      await account.signIn(openPage, AbortSignal.any([signal, disposal.signal]));
      await setOn(true);
    },
    async signInWithApp() {
      login.retryKeychain();
      await login.read();
      account.signOut();
      await setOn(true);
    },
    async check() {
      login.retryKeychain();
      return (await client.listAgents()).length;
    },
    async signOut() {
      account.signOut();
      await setOn(false);
    },
    async listProfiles() {
      if (!isOn()) return [];
      return (await client.listAgents()).map(agent => ({
        profile: agent.id,
        title: agent.name,
        description: agent.description,
        hidden: false,
        pinned: false,
        avatarRevision: agent.avatarRevision,
      }));
    },
    readAvatar: agentId => client.readAvatar(agentId),
    /** A Grok Bot has exactly one chat, so its id is the bot's; listing first turns a broken sign-in into a message. */
    async ensureBotChat(agentId) {
      await requireAgent(client, agentId);
      return agentId;
    },
    readSessions: async () => ({ recent: [], known: new Map() }),
    watchSessions(_agentId, onChange) {
      const timer = window.setInterval(() => {
        if (isOn() && activeDocument.visibilityState === 'visible') onChange();
      }, WATCH_MS);
      return () => { window.clearInterval(timer); };
    },
    async readStatus(agentId) {
      login.retryKeychain();
      try {
        await requireAgent(client, agentId);
        return { kind: 'ready', provider: 'Grok Bot', model: 'Grok Bot' };
      } catch (error) {
        if (error instanceof GrokBotError && error.kind === 'signed-out') {
          return { kind: 'signed-out', provider: 'Grok Bot', model: '' };
        }
        return { kind: 'unknown', message: error instanceof Error ? error.message : String(error) };
      }
    },
  };
  return { botChats, client, dispose: () => { disposal.abort(); } };
}

async function requireAgent(client: GrokBotClient, agentId: string): Promise<void> {
  if (!(await client.listAgents()).some(agent => agent.id === agentId)) throw new Error(t('chat.bots.grok.missing'));
}

export const grokBotWorkspaceRegistration: ProviderWorkspaceRegistration<GrokBotWorkspaceServices> = {
  providesChatOnlyBots: true,
  initialize: async ({ plugin }) => createGrokBotWorkspaceServices(plugin),
};

export function getGrokBotWorkspaceServices(): GrokBotWorkspaceServices {
  return ProviderWorkspaceRegistry.requireServices(GROK_BOT_PROVIDER_ID) as GrokBotWorkspaceServices;
}
