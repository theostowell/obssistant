import type { ProviderChatUIConfig } from '../../../core/providers/types';
import { HERMES_PROVIDER_ICON } from '../../../shared/icons';
import { hermesModelPolicy } from '../HermesModelPolicy';
import { getHermesPermissionModeOptions } from '../permissionModes';

export const hermesChatUIConfig: ProviderChatUIConfig = {
  ...hermesModelPolicy,
  getPermissionModeOptions: getHermesPermissionModeOptions,
  getProviderIcon() {
    return HERMES_PROVIDER_ICON;
  },
  getBotIcon: () => HERMES_PROVIDER_ICON,
  hidesModelIcon: true,
};
