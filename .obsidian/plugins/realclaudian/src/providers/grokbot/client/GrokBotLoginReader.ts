import { execFile } from 'node:child_process';
import { createDecipheriv, pbkdf2Sync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { GrokBotError } from './GrokBotError';

/** The app release whose calls Obssistant makes. */
export const GROK_BOT_CLIENT_VERSION = '1.14.0';

/** What a request needs from a sign-in. Never logged or shown. */
export interface GrokBotLogin {
  readonly accessToken: string;
  readonly clientVersion: string;
  readonly teamId?: string;
}

export interface GrokBotLoginSource {
  readonly platform: NodeJS.Platform;
  /** The Grok Bot app's data folder. */
  readonly folder: string;
  readKeychainPassword(): Promise<string>;
}

const KEYCHAIN_TIMEOUT_MS = 120_000;

function appLoginSource(): GrokBotLoginSource {
  return {
    platform: process.platform,
    folder: join(homedir(), 'Library', 'Application Support', 'Grok Bot'),
    // Asynchronous: macOS may show a permission prompt, and Obsidian must stay usable behind it.
    readKeychainPassword: () => new Promise((resolve, reject) => {
      execFile(
        '/usr/bin/security',
        ['find-generic-password', '-w', '-s', 'Grok Bot Safe Storage'],
        { encoding: 'utf8', timeout: KEYCHAIN_TIMEOUT_MS },
        // The error is replaced: its text can carry the command's output.
        (error, stdout) => { if (error) reject(new GrokBotError('keychain')); else resolve(stdout.trimEnd()); },
      );
    }),
  };
}

/**
 * Reads the signed-in Grok Bot app's session, as gbot does (https://github.com/ScriptedAlchemy/grok-bot-cli, MIT).
 * The token is read from the app's file for every request, so the app's own refreshes are picked up; it is never
 * refreshed from here, which could sign the app out. Only the derived keychain key is kept, in memory.
 *
 * shortcut: macOS only; add the Windows (DPAPI) and Linux (libsecret) stores when someone needs Grok Bots there.
 */
export class GrokBotLoginReader {
  #key: Promise<Buffer> | null = null;
  #keyFailed = false;

  constructor(private readonly source: GrokBotLoginSource = appLoginSource()) {}

  get isSupported(): boolean {
    return this.source.platform === 'darwin';
  }

  /** Lets the next read ask the keychain again after a refusal; until then polling never re-prompts. */
  retryKeychain(): void {
    if (!this.#keyFailed) return;
    this.#key = null;
    this.#keyFailed = false;
  }

  async read(): Promise<GrokBotLogin> {
    if (!this.isSupported) throw new GrokBotError('unsupported');
    const [secrets, status] = await Promise.all([
      this.#readJSON('sand-secrets.json'),
      this.#readJSON('desktop-status.json').catch((): Record<string, unknown> => ({})),
    ]);
    const account = activeAccount(secrets);
    const encryptedToken = account['cursor-access-token'];
    if (typeof encryptedToken !== 'string' || !encryptedToken) throw new GrokBotError('signed-out');
    const key = await this.#readKey();
    const accessToken = this.#decrypt(encryptedToken, key).trim();
    // The token becomes a header value; anything but plain token characters means the decoding went wrong.
    if (!/^[\w.~+/=-]+$/.test(accessToken)) throw this.#keyRejected();
    const encryptedTeam = account['cursor-selected-team-id'];
    const teamId = typeof encryptedTeam === 'string' ? this.#decrypt(encryptedTeam, key).trim() : undefined;
    const version = status.appVersion;
    return {
      accessToken,
      clientVersion: typeof version === 'string' && /^[\w.+-]+$/.test(version) ? version : GROK_BOT_CLIENT_VERSION,
      ...(teamId && /^[1-9]\d*$/.test(teamId) ? { teamId } : {}),
    };
  }

  async #readJSON(file: string): Promise<Record<string, unknown>> {
    try {
      const parsed: unknown = JSON.parse(await readFile(join(this.source.folder, file), 'utf8'));
      if (isRecord(parsed)) return parsed;
    } catch {
      // Missing or unreadable: the app isn't installed, or nobody has signed in to it yet.
    }
    throw new GrokBotError('not-installed');
  }

  #readKey(): Promise<Buffer> {
    this.#key ??= this.source.readKeychainPassword()
      .then(password => pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1'))
      .catch(() => { throw this.#keyRejected(); });
    return this.#key;
  }

  /** Chromium's macOS safeStorage format: `v10`, then AES-128-CBC with an all-spaces IV. */
  #decrypt(encrypted: string, key: Buffer): string {
    const data = Buffer.from(encrypted, 'base64');
    if (data.subarray(0, 3).toString('latin1') !== 'v10') throw new GrokBotError('signed-out');
    try {
      const decipher = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
      return Buffer.concat([decipher.update(data.subarray(3)), decipher.final()]).toString('utf8');
    } catch {
      throw this.#keyRejected();
    }
  }

  #keyRejected(): GrokBotError {
    this.#keyFailed = true;
    return new GrokBotError('keychain');
  }
}

/** Only the account the app has selected; never a guess from the others. */
function activeAccount(secrets: Record<string, unknown>): Record<string, unknown> {
  let accounts: unknown;
  try {
    const stored = secrets['cursor-accounts'];
    accounts = typeof stored === 'string' ? JSON.parse(stored) : null;
  } catch {
    accounts = null;
  }
  if (isRecord(accounts) && typeof accounts.active === 'string' && isRecord(accounts.accounts)
    && Object.hasOwn(accounts.accounts, accounts.active)) {
    const account = accounts.accounts[accounts.active];
    if (isRecord(account)) return account;
  }
  throw new GrokBotError('signed-out');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
