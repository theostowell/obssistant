import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { type GrokBotTransport, isRecord, parseJSON } from './GrokBotClient';
import { GrokBotError } from './GrokBotError';
import { GROK_BOT_CLIENT_VERSION, type GrokBotLogin } from './GrokBotLoginReader';

/** Obsidian's own secret store: encrypted by the system, on this device only, never in the vault or its settings. */
export interface GrokBotSecrets {
  getSecret(id: string): string | null;
  setSecret(id: string, secret: string): void;
}

interface GrokBotSession {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly teamId?: string;
}

const SECRET_ID = 'obssistant-grok-bot-session';
const SIGN_IN_PAGE = 'https://cursor.com/loginDeepControl';
const AUTH_SERVICE = 'https://api2.cursor.sh';
const SIGN_IN_TIMEOUT_MS = 15 * 60_000;
const RENEW_BEFORE_MS = 10 * 60_000;
const MAX_POLL_FAILURES = 3;
const HEADERS = {
  'content-type': 'application/json',
  'x-cursor-client-type': 'sand',
  'x-cursor-client-version': GROK_BOT_CLIENT_VERSION,
};

/**
 * Obssistant's own Grok Bot sign-in, made the way the desktop app makes its own: the user signs in on a web page, and
 * the session is collected with a secret only this side knows. It is separate from the app's, so renewing it or
 * signing out leaves the app signed in.
 */
export class GrokBotAccount {
  #renewal: Promise<GrokBotSession> | null = null;

  constructor(private readonly secrets: () => GrokBotSecrets, private readonly transport: GrokBotTransport) {}

  isSignedIn(): boolean {
    return this.#session() !== null;
  }

  /** `openPage` gets the sign-in page's address; the promise settles once the user finishes there. */
  async signIn(openPage: (url: string) => void, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const verifier = randomBytes(32).toString('base64url');
    const uuid = randomUUID();
    openPage(`${SIGN_IN_PAGE}?${new URLSearchParams({
      challenge: createHash('sha256').update(verifier).digest('base64url'),
      uuid,
      mode: 'login',
      redirectTarget: 'sand',
      supportsSelectedTeamLogin: 'true',
    })}`);
    const poll = `${AUTH_SERVICE}/auth/poll?${new URLSearchParams({ uuid, verifier })}`;
    const deadline = Date.now() + SIGN_IN_TIMEOUT_MS;
    let failures = 0;
    for (let delay = 1_000; Date.now() < deadline; delay = Math.min(delay * 1.2, 5_000)) {
      await wait(delay, signal);
      let session: GrokBotSession | null;
      try {
        session = await this.#collect(poll);
        failures = 0;
      } catch (error) {
        failures += 1;
        if (failures >= MAX_POLL_FAILURES) throw error;
        continue;
      }
      // Cancelled while the answer was on its way: nothing is kept.
      signal.throwIfAborted();
      if (!session) continue;
      this.#save(session);
      return;
    }
    throw new GrokBotError('sign-in-timeout');
  }

  /** The session, renewed first when it is about to run out. */
  async read(): Promise<GrokBotLogin> {
    let session = this.#session();
    if (!session) throw new GrokBotError('signed-out');
    const expiresAt = readExpiry(session.accessToken);
    if (expiresAt !== null && expiresAt - Date.now() < RENEW_BEFORE_MS) {
      const current = session;
      this.#renewal ??= this.#renew(current).finally(() => { this.#renewal = null; });
      session = await this.#renewal.catch((error: unknown) => {
        const isRefused = error instanceof GrokBotError && error.kind === 'signed-out';
        if (isRefused || expiresAt <= Date.now()) throw error;
        return current;
      });
    }
    return {
      accessToken: session.accessToken,
      clientVersion: GROK_BOT_CLIENT_VERSION,
      ...(session.teamId ? { teamId: session.teamId } : {}),
    };
  }

  signOut(): void {
    const session = this.#session();
    this.#save(null);
    if (!session) return;
    // Best effort: the session is already gone from this device.
    void this.transport({
      url: `${AUTH_SERVICE}/auth/logout`,
      method: 'POST',
      headers: { ...HEADERS, authorization: `Bearer ${session.accessToken}` },
    }).catch(() => undefined);
  }

  /** Null while the user hasn't finished signing in. */
  async #collect(url: string): Promise<GrokBotSession | null> {
    const response = await this.transport({ url, method: 'GET', headers: HEADERS });
    if (response.status === 404) return null;
    const result = response.status === 200 ? parseJSON(response.body) : null;
    if (!result || !isToken(result.accessToken) || !isToken(result.refreshToken)) {
      throw new GrokBotError('rejected', `HTTP ${response.status}`);
    }
    const team = result.selectedTeamId;
    return {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      ...(typeof team === 'number' && Number.isSafeInteger(team) && team > 0 ? { teamId: String(team) } : {}),
    };
  }

  async #renew(session: GrokBotSession): Promise<GrokBotSession> {
    const response = await this.transport({
      url: `${AUTH_SERVICE}/oauth/token`,
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: session.refreshToken }),
    });
    const result = parseJSON(response.body);
    if (result?.shouldLogout === true || response.status === 401) throw new GrokBotError('signed-out');
    if (response.status !== 200 || !isToken(result?.access_token)) {
      throw new GrokBotError('rejected', `HTTP ${response.status}`);
    }
    const renewed = {
      ...session,
      accessToken: result.access_token,
      refreshToken: isToken(result.refresh_token) ? result.refresh_token : session.refreshToken,
    };
    // Signed out, or in as someone else, meanwhile: that choice stands.
    if (this.#session()?.accessToken !== session.accessToken) throw new GrokBotError('signed-out');
    this.#save(renewed);
    return renewed;
  }

  #session(): GrokBotSession | null {
    const stored = this.secrets().getSecret(SECRET_ID);
    const session = stored ? parseJSON(Buffer.from(stored)) : null;
    if (!session || !isToken(session.accessToken) || !isToken(session.refreshToken)) return null;
    return {
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      ...(typeof session.teamId === 'string' ? { teamId: session.teamId } : {}),
    };
  }

  /** The store has no delete, so signing out leaves an empty value. */
  #save(session: GrokBotSession | null): void {
    this.secrets().setSecret(SECRET_ID, session ? JSON.stringify(session) : '');
  }
}

/** Tokens become header values, so only plain token characters are accepted. */
function isToken(value: unknown): value is string {
  return typeof value === 'string' && /^[\w.~+/=-]+$/.test(value);
}

/** When a JWT runs out, or null if it doesn't say; the server then has the last word. */
function readExpiry(token: string): number | null {
  const payload = parseJSON(Buffer.from(token.split('.')[1] ?? '', 'base64url'));
  return isRecord(payload) && typeof payload.exp === 'number' ? payload.exp * 1_000 : null;
}

function wait(delay: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = (): void => {
      window.clearTimeout(timer);
      reject(signal.reason as Error);
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, delay);
    signal.addEventListener('abort', cancel, { once: true });
  });
}
