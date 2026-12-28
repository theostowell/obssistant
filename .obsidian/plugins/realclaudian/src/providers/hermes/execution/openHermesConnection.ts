import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';

import { decodeHermesConfig } from '../config';
import { HermesGatewayConnection } from '../gateway/HermesGatewayConnection';
import { resolveHermesLaunchSpec } from '../runtime/HermesExecutionContext';
import { resolveHermesProfile } from '../runtime/HermesRemote';
import { type HermesConnection, type HermesConnectionHandlers, HermesNativeConnection } from './HermesNativeConnection';

export interface OpenHermesConnectionOptions extends HermesConnectionHandlers {
  readonly cwd?: string;
  /** The session's own profile (its Bot's); without one, the connected profile from settings. */
  readonly profile?: string;
  readonly replayHistory: boolean;
}

/** A profile's sessions: over a server's gateway for `<profile>@<remote>`, else through `hermes acp` on this machine. */
export async function openHermesConnection(
  host: ProviderRuntimeHost,
  options: OpenHermesConnectionOptions,
): Promise<HermesConnection> {
  const config = decodeHermesConfig(host.config, host.selection);
  const { profile, remote } = resolveHermesProfile(options.profile ?? config.profile, config.remotes);
  if (remote) return new HermesGatewayConnection({ ...options, profile: profile || 'default', remote });
  return new HermesNativeConnection({
    launch: await resolveHermesLaunchSpec(host, options.cwd, undefined, options.profile),
    requestPermission: options.requestPermission,
    version: host.clientVersion ?? '0.0.0',
  });
}
