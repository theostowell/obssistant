import { t } from '@/i18n/i18n';

/**
 * Why a Grok Bot request failed. `unconfirmed` is the only kind where the request may still have taken effect: it left
 * this machine and no usable answer came back.
 */
export type GrokBotErrorKind =
  | 'off'
  | 'unsupported'
  | 'not-installed'
  | 'keychain'
  | 'signed-out'
  | 'sign-in-timeout'
  | 'offline'
  | 'rejected'
  | 'unconfirmed';

export class GrokBotError extends Error {
  constructor(readonly kind: GrokBotErrorKind, detail = '') {
    super(describe(kind, detail));
    this.name = 'GrokBotError';
  }
}

function describe(kind: GrokBotErrorKind, message: string): string {
  switch (kind) {
    case 'off': return t('chat.bots.grok.off');
    case 'unsupported': return t('chat.bots.grok.unsupported');
    case 'not-installed': return t('chat.bots.grok.notInstalled');
    case 'keychain': return t('chat.bots.grok.keychain');
    case 'signed-out': return t('chat.bots.grok.signedOut');
    case 'sign-in-timeout': return t('chat.bots.grok.signInTimeout');
    case 'offline':
    case 'rejected':
    case 'unconfirmed': return t('chat.bots.grok.unreachable', { message });
  }
}
