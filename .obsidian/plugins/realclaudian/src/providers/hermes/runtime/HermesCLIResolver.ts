import { CachedProviderCLIResolver } from '../../../core/providers/cli/CachedProviderCLIResolver';
import { getRuntimeEnvironmentText } from '../../../core/providers/providerEnvironment';
import { getHermesProviderSettings, HERMES_PROVIDER_ID } from '../settings';

export class HermesCLIResolver {
  private readonly resolver = new CachedProviderCLIResolver({
    binaryName: 'hermes',
    getSettingsProjection: (settings) => {
      const providerSettings = getHermesProviderSettings(settings);
      return {
        cliPathsByHost: providerSettings.cliPathsByHost,
        environmentText: getRuntimeEnvironmentText(settings, HERMES_PROVIDER_ID),
        legacyCliPath: providerSettings.cliPath,
      };
    },
    providerId: HERMES_PROVIDER_ID,
  });

  resolveFromSettings(settings: Record<string, unknown>): string | null {
    return this.resolver.resolveFromSettings(settings);
  }

  reset(): void {
    this.resolver.reset();
  }
}
