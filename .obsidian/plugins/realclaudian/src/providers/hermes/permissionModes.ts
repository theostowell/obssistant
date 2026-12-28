import {
  buildPermissionModeOptions,
  createPermissionModePolicy,
  type ProviderPermissionModeDefinition,
} from '../../core/providers/permissionModes';
import type { ProviderPermissionModeOption } from '../../core/providers/types';

const HERMES_PERMISSION_MODES: readonly ProviderPermissionModeDefinition[] = Object.freeze([
  { value: 'normal', label: 'Ask', description: 'Ask before edits and risky commands' },
  {
    value: 'acceptEdits',
    label: 'Accept edits',
    description: 'Approve file edits in the workspace without asking',
  },
  {
    value: 'yolo',
    label: 'YOLO',
    description: 'Accept all permissions without asking',
    bypassesApprovals: true,
  },
]);

export const HERMES_PERMISSION_MODE_POLICY = createPermissionModePolicy(HERMES_PERMISSION_MODES, {
  fallbackValue: 'normal',
  defaultValue: 'normal',
});

export function getHermesPermissionModeOptions(): ProviderPermissionModeOption[] {
  return buildPermissionModeOptions(HERMES_PERMISSION_MODES);
}

/**
 * Hermes' native edit approval policy for a Claudian permission mode. Hermes asks only before edits and commands it
 * judges risky; its `session` policy still asks for sensitive paths, which YOLO approves client-side.
 */
export function resolveHermesEditPolicy(permissionMode: string | undefined): 'ask' | 'session' | 'workspace_session' {
  if (permissionMode === 'yolo') return 'session';
  return permissionMode === 'acceptEdits' ? 'workspace_session' : 'ask';
}

export function shouldAutoApproveHermesPermission(permissionMode: string | undefined): boolean {
  return permissionMode === 'yolo';
}
