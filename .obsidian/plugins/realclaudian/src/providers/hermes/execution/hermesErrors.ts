import { JSONRPCErrorResponse } from '@/core/rpc/JSONRPCTransport';

/** Hermes' gateway reports why a request failed in `error.data.details` (`not_found`, `admitted_turn_failed`). */
export function readHermesErrorDetail(error: unknown): string | null {
  if (!(error instanceof JSONRPCErrorResponse)) return null;
  const data = error.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const details = (data as Record<string, unknown>).details;
  return typeof details === 'string' && details.trim() ? details.trim() : null;
}

export function isHermesSessionMissing(error: unknown): boolean {
  return readHermesErrorDetail(error) === 'not_found';
}

export function describeHermesError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const detail = readHermesErrorDetail(error);
  if (detail === 'not_found') return 'Hermes no longer has this session.';
  if (detail === 'admitted_turn_failed') {
    return 'Hermes could not run this turn. Check that the selected model has a working provider (run `hermes model` in a terminal), then try again.';
  }
  if (/gateway could not start/i.test(message)) {
    return `${message}\nRun \`hermes gateway status\` in a terminal for details.`;
  }
  if (/ENOENT|not found|command not found/i.test(message) && !detail) {
    return `${message}\nInstall Hermes Agent, or set its path in Settings → Hermes.`;
  }
  return detail && detail !== message ? `${message} (${detail})` : message;
}
