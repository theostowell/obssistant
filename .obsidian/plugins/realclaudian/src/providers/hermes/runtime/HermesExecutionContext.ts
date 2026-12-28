import { resolveExecutionTarget } from '@/core/process/execution-target/ExecutionTargetResolver';
import { buildTargetLaunchSpec } from '@/core/process/execution-target/TargetLaunchSpec';
import type { TargetLaunchSpec } from '@/core/process/execution-target/types';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';
import { DEFAULT_INSTALLATION_SETTINGS } from '@/core/providers/settings/InstallationSettings';
import type { ProviderCLIResolutionContext } from '@/core/providers/types';

import { decodeHermesConfig } from '../config';
import { buildHermesRuntimeEnv } from './HermesRuntimeEnvironment';

/** `hermes acp` serves the profile's gateway over stdio; Hermes starts the gateway itself when none is running. */
export function buildHermesACPArgs(profile: string): string[] {
  return profile ? ['-p', profile, 'acp'] : ['acp'];
}

/**
 * Hermes runs on the host; Claudian does not launch it inside WSL. `profile` is the session's own profile (a Bot's);
 * without one, the connected profile from settings. A remote profile is never launched (`openHermesConnection`).
 */
export async function resolveHermesLaunchSpec(
  host: ProviderRuntimeHost,
  hostCwd = host.workingDirectory ?? process.cwd(),
  ownerContext?: ProviderCLIResolutionContext,
  profile?: string,
): Promise<TargetLaunchSpec> {
  const config = decodeHermesConfig(host.config, host.selection);
  const command = await host.resolveCliPath(ownerContext) ?? 'hermes';
  return buildTargetLaunchSpec({
    args: buildHermesACPArgs(profile ?? config.profile),
    command,
    env: buildHermesRuntimeEnv(host.environmentText, command),
    hostCwd,
    target: resolveExecutionTarget({ settings: DEFAULT_INSTALLATION_SETTINGS }),
  });
}
