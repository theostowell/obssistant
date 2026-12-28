import type { ProviderCommandDiscoveryResult } from '@/core/providers/commands/ProviderCommandDiscoveryResult';
import { loadRuntimeCommands } from '@/core/providers/commands/RuntimeCommandLoader';
import type {
  ProviderCommandLoader,
  ProviderCommandLoaderContext,
} from '@/core/providers/types';
import type { SlashCommand } from '@/core/types';

import { filterHermesCommands } from '../commands/HermesCommandCatalog';
import { getHermesProviderSettings } from '../settings';
import type { HermesProbe } from './HermesProbe';

export class HermesCommandLoader implements ProviderCommandLoader {
  constructor(private readonly probe: Pick<HermesProbe, 'loadMetadata'>) {}

  getCacheFingerprint(settings: Record<string, unknown>): string {
    const current = getHermesProviderSettings(settings);
    const configuredCli = current.cliPath.length > 0
      || Object.values(current.cliPathsByHost).some(path => path.trim().length > 0);
    return [
      'hermes:commands:v1',
      current.enabled ? 'enabled' : 'disabled',
      configuredCli ? 'configured-cli' : 'auto-cli',
      current.profile ? `profile=${current.profile}` : 'active-profile',
    ].join(':');
  }

  isAvailable(settings: Record<string, unknown>): boolean {
    return getHermesProviderSettings(settings).enabled;
  }

  loadCommands(context: ProviderCommandLoaderContext): Promise<ProviderCommandDiscoveryResult<SlashCommand>> {
    return loadRuntimeCommands({
      allowIsolatedMetadataCreation: context.allowIsolatedMetadataCreation,
      discover: async signal => (await this.probe.loadMetadata(signal)).commands,
      errorMessage: 'Could not load Hermes commands.',
      projectItems: commands => filterHermesCommands(commands),
      readyCommandSnapshot: context.readyCommandSnapshot,
      requiresSessionMessage: 'Hermes command metadata has not been loaded for this tab.',
      signal: context.signal,
    });
  }
}
