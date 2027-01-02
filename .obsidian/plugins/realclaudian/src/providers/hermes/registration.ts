import { NOOP_TASK_RESULT_INTERPRETER } from '../../core/providers/NoopTaskResultInterpreter';
import { getProviderConfig } from '../../core/providers/providerConfig';
import { hasStoredConfigNormalization } from '../../core/providers/settings/storedSettings';
import type { ProviderModule } from '../../core/providers/types';
import {
  getHermesWorkspaceServices,
  hermesWorkspaceRegistration,
} from './app/HermesWorkspaceServices';
import { HERMES_PROVIDER_CAPABILITIES } from './capabilities';
import { hermesSettingsReconciler } from './env/HermesSettingsReconciler';
import { HermesExecutionBackend } from './execution/HermesExecutionBackend';
import { hermesModelPolicy } from './HermesModelPolicy';
import { HermesConversationHistoryService } from './history/HermesConversationHistoryService';
import { parseHermesRemotes } from './runtime/HermesRemote';
import {
  getHermesProviderSettings,
  HERMES_PROVIDER_ID,
  projectHermesModelSettings,
  updateHermesProviderSettings,
} from './settings';
import { hermesChatUIConfig } from './ui/HermesChatUIConfig';

export const hermesProviderRegistration: ProviderModule = {
  id: HERMES_PROVIDER_ID,
  // Obssistant's own agent: once enabled, new tabs open on Hermes (Claude is 20).
  blankTabOrder: 30,
  capabilities: HERMES_PROVIDER_CAPABILITIES,
  chatUIConfig: hermesChatUIConfig,
  createExecutionBackend: plugin => new HermesExecutionBackend(plugin.getRuntimeHost(HERMES_PROVIDER_ID), {
    modelSink: getHermesWorkspaceServices().modelCatalogOwner,
    deleteSession: async binding => { await getHermesWorkspaceServices().sessionArchive?.deleteSession?.(binding); },
  }),
  displayName: 'Hermes',
  environmentKeyPatterns: [/^HERMES_/i],
  historyService: new HermesConversationHistoryService(
    () => getHermesWorkspaceServices().probe,
    () => getHermesWorkspaceServices().botProfiles,
  ),
  isEnabled: settings => getHermesProviderSettings(settings).enabled,
  modelPolicy: hermesModelPolicy,
  // Inline Edit tells the connected profile where the vault is: on a server, that is the server's copy.
  resolveExecutionWorkingDirectory: (host, workingDirectory) => {
    const { profile, remotes } = getHermesProviderSettings(host.settings);
    return parseHermesRemotes(remotes).find(remote => profile.endsWith(`@${remote.name}`))?.cwd ?? workingDirectory;
  },
  setEnabled: (settings, enabled) => updateHermesProviderSettings(settings, { enabled }),
  settingsReconciler: hermesSettingsReconciler,
  settingsStorage: {
    hostScopedFields: ['cliPathsByHost', 'catalogsByHost', 'selectedModelsByHost', 'profileCatalogsByHost', 'profileModelsByHost'],
    normalizeStored(target, stored) {
      const storedConfig = getProviderConfig(stored, HERMES_PROVIDER_ID);
      updateHermesProviderSettings(target, getHermesProviderSettings(stored));
      return hasStoredConfigNormalization(storedConfig, getProviderConfig(target, HERMES_PROVIDER_ID));
    },
    projectPersistedConfig: projectHermesModelSettings,
  },
  taskResultInterpreter: NOOP_TASK_RESULT_INTERPRETER,
  workspace: hermesWorkspaceRegistration,
};
