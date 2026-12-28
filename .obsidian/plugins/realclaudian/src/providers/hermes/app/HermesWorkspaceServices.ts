import type { ProviderCommandCatalog } from '../../../core/providers/commands/ProviderCommandCatalog';
import type { ProviderHost } from '../../../core/providers/ProviderHost';
import { ProviderWorkspaceRegistry } from '../../../core/providers/ProviderWorkspaceRegistry';
import type {
  ProviderWorkspaceRegistration,
  ProviderWorkspaceServices,
} from '../../../core/providers/types';
import { HermesCommandCatalog } from '../commands/HermesCommandCatalog';
import { HermesCLIResolver } from '../runtime/HermesCLIResolver';
import { HermesModelCatalog } from '../runtime/HermesModelCatalog';
import { createHermesModels } from '../runtime/HermesModels';
import { HERMES_PROVIDER_ID } from '../settings';
import { hermesSettingsTabRenderer } from '../ui/HermesSettingsTab';
import { HermesBotProfiles } from './HermesBotProfiles';
import { HermesCommandLoader } from './HermesCommandLoader';
import { HermesProbe } from './HermesProbe';
import { HermesSessionControls } from './HermesSessionControls';

export interface HermesWorkspaceServices extends ProviderWorkspaceServices {
  botProfiles: HermesBotProfiles;
  cliResolver: HermesCLIResolver;
  commandCatalog: ProviderCommandCatalog;
  modelCatalogOwner: HermesModelCatalog;
  probe: HermesProbe;
  dispose(): Promise<void>;
}

export async function createHermesWorkspaceServices(plugin: ProviderHost): Promise<HermesWorkspaceServices> {
  const runtimeHost = plugin.getRuntimeHost(HERMES_PROVIDER_ID);
  const probe = new HermesProbe(runtimeHost);
  const modelCatalogOwner = new HermesModelCatalog(runtimeHost, probe);
  const modelCatalog = createHermesModels(runtimeHost, modelCatalogOwner);
  const unregisterTransitionHook = plugin.executionLifecycleRegistry.registerTransitionHook(HERMES_PROVIDER_ID, {
    beforeTransition: async () => {
      modelCatalog.beginTransition();
      probe.beginEnvironmentTransition();
      await Promise.all([modelCatalog.quiesce(), probe.quiesceForEnvironmentChange()]);
    },
    afterTransition: async () => {
      try {
        await Promise.all([modelCatalog.quiesce(), probe.quiesceForEnvironmentChange()]);
      } finally {
        probe.endEnvironmentTransition();
        modelCatalog.endTransition();
      }
    },
  });

  const botProfiles = new HermesBotProfiles(plugin, profile => {
    void modelCatalogOwner.refreshProfile(profile, { force: true }).catch(() => undefined);
  });
  return {
    botProfiles,
    cliResolver: new HermesCLIResolver(),
    commandCatalog: new HermesCommandCatalog(),
    commandLoader: new HermesCommandLoader(probe),
    modelCatalog,
    modelCatalogOwner,
    probe,
    sessionArchive: new HermesSessionControls(plugin, botProfiles),
    settingsTabRenderer: hermesSettingsTabRenderer,
    async dispose() {
      unregisterTransitionHook();
      modelCatalogOwner.dispose();
      await Promise.all([modelCatalog.dispose(), probe.dispose()]);
    },
  };
}

export const hermesWorkspaceRegistration: ProviderWorkspaceRegistration<HermesWorkspaceServices> = {
  providesBotProfiles: true,
  providesSessionArchive: true,
  initialize: async ({ plugin }) => createHermesWorkspaceServices(plugin),
};

export function getHermesWorkspaceServices(): HermesWorkspaceServices {
  return ProviderWorkspaceRegistry.requireServices(HERMES_PROVIDER_ID) as HermesWorkspaceServices;
}
