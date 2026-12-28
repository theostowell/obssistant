import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { createGrokBotApp, createSecrets, createSessionToken, GROK_BOT_TOKEN, GrokBotBackend } from '@test/helpers/providers/grokbot/GrokBotBackend';

import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { createGrokBotWorkspaceServices } from '@/providers/grokbot/app/GrokBotWorkspaceServices';
import { grokBotProviderRegistration } from '@/providers/grokbot/registration';

registerProviderModules([claudeProviderRegistration, grokBotProviderRegistration]);

async function setup() {
  const { host } = await createProviderHostFixture();
  const backend = new GrokBotBackend();
  const { source, readKeychainPassword } = await createGrokBotApp();
  const secrets = createSecrets();
  const { botChats, client, dispose } = createGrokBotWorkspaceServices(host, { loginSource: source, transport: backend.transport, secrets });
  return { backend, botChats, client, dispose: dispose!, readKeychainPassword, secrets };
}

it('touches neither the keychain nor the server until the user signs in', async () => {
  const { backend, botChats, client, readKeychainPassword } = await setup();
  const agentId = backend.addBot('Personal');

  await expect(botChats.listProfiles!()).resolves.toEqual([]);
  await expect(botChats.readStatus(agentId)).resolves.toMatchObject({ kind: 'unknown' });
  await expect(client.sendMessage(agentId, 'id', 'hi')).rejects.toMatchObject({ kind: 'off' });
  expect(readKeychainPassword).not.toHaveBeenCalled();
  expect(backend.requests).toEqual([]);

  await botChats.signInWithApp();
  await expect(botChats.listProfiles!()).resolves.toMatchObject([{ profile: agentId, title: 'Personal' }]);
  await expect(botChats.readStatus(agentId)).resolves.toMatchObject({ kind: 'ready' });
});

it('sends the app\'s sign-in to Grok Bot\'s backend only, never with a picture request', async () => {
  const { backend, botChats } = await setup();
  const agentId = backend.addBot('CEO', { url: 'https://pictures.example/ceo.png?signature=1', version: 'v3' });
  await botChats.signInWithApp();
  await expect(botChats.listProfiles!()).resolves.toMatchObject([{ avatarRevision: 'v3' }]);
  await expect(botChats.readAvatar!(agentId)).resolves.toEqual(Buffer.from('picture'));

  const withLogin = backend.requests.filter(request => request.authorization);
  expect(withLogin.length).toBeGreaterThan(0);
  for (const request of withLogin) {
    expect(request.authorization).toBe(`Bearer ${GROK_BOT_TOKEN}`);
    expect(new URL(request.url).host).toBe('api2.cursor.sh');
  }
  expect(backend.requests.filter(request => request.url.includes('pictures.example'))).toEqual([
    { url: 'https://pictures.example/ceo.png?signature=1', authorization: undefined },
  ]);
});

it('asks a refused keychain again only when the user checks or signs in', async () => {
  const { backend, botChats, readKeychainPassword } = await setup();
  backend.addBot('Personal');
  readKeychainPassword.mockRejectedValueOnce(new Error('denied'));

  await expect(botChats.signInWithApp()).rejects.toMatchObject({ kind: 'keychain' });
  expect(botChats.signedInWith()).toBeNull();
  expect(readKeychainPassword).toHaveBeenCalledTimes(1);
  await botChats.signInWithApp();
  await expect(botChats.check()).resolves.toBe(1);
  expect(botChats.signedInWith()).toBe('app');
  expect(readKeychainPassword).toHaveBeenCalledTimes(2);
});

it('reports an expired sign-in and a bot that is gone', async () => {
  const { backend, botChats } = await setup();
  const agentId = backend.addBot('Personal');
  await botChats.signInWithApp();
  await expect(botChats.ensureBotChat(agentId, '/vault')).resolves.toBe(agentId);
  await expect(botChats.ensureBotChat('gone', '/vault')).rejects.toThrow();
  backend.failWith({ status: 401, message: 'unauthenticated' });
  await expect(botChats.readStatus(agentId)).resolves.toMatchObject({ kind: 'signed-out', provider: 'Grok Bot' });
});

it('ignores a bot whose id could not be a folder name', async () => {
  const { backend, botChats } = await setup();
  backend.bots.push({ agentId: '../../outside', name: 'Odd' });
  await botChats.signInWithApp();
  await expect(botChats.listProfiles!()).resolves.toEqual([]);
});

describe('signing in with the browser', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  /** Starts a sign-in whose rejection is awaited later. */
  const failure = (botChats: Awaited<ReturnType<typeof setup>>['botChats'], signal = new AbortController().signal): Promise<unknown> => (
    botChats.signInWithBrowser(() => undefined, signal).then(() => null, (error: unknown) => error)
  );

  async function signIn(fixture: Awaited<ReturnType<typeof setup>>, accessToken: string) {
    const openPage = vi.fn<(url: string) => void>();
    const signingIn = fixture.botChats.signInWithBrowser(openPage, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fixture.botChats.signedInWith()).toBeNull();
    fixture.backend.signedIn = { accessToken, refreshToken: 'renew-1', selectedTeamId: 7 };
    await vi.advanceTimersByTimeAsync(5_000);
    await signingIn;
    return new URL(openPage.mock.calls[0][0]);
  }

  it('opens the sign-in page, waits for the user, and never needs the app or its keychain', async () => {
    const fixture = await setup();
    fixture.backend.addBot('Personal');
    const token = createSessionToken(3_600_000);
    const page = await signIn(fixture, token);

    expect(page.origin + page.pathname).toBe('https://cursor.com/loginDeepControl');
    const polled = new URL(fixture.backend.requests[0].url);
    expect(polled.origin + polled.pathname).toBe('https://api2.cursor.sh/auth/poll');
    expect(polled.searchParams.get('uuid')).toBe(page.searchParams.get('uuid'));
    // The page only ever sees the challenge; the secret that collects the session stays here.
    expect(page.href).not.toContain(polled.searchParams.get('verifier'));

    expect(fixture.botChats.signedInWith()).toBe('browser');
    await expect(fixture.botChats.check()).resolves.toBe(1);
    expect(fixture.backend.requests.at(-1)?.authorization).toBe(`Bearer ${token}`);
    expect(fixture.readKeychainPassword).not.toHaveBeenCalled();
  });

  it('keeps nothing when cancelled, or when the plugin unloads first', async () => {
    const { backend, botChats, dispose, secrets } = await setup();
    const cancel = new AbortController();
    const cancelled = failure(botChats, cancel.signal);
    const unloaded = failure(botChats);
    cancel.abort();
    expect(await cancelled).toMatchObject({ name: 'AbortError' });
    await dispose();
    expect(await unloaded).toMatchObject({ name: 'AbortError' });
    backend.signedIn = { accessToken: createSessionToken(3_600_000), refreshToken: 'renew-1' };
    await vi.advanceTimersByTimeAsync(20_000);
    expect(secrets.values.size).toBe(0);
    expect(botChats.signedInWith()).toBeNull();
  });

  it('gives up when the user never finishes, or the service keeps refusing', async () => {
    const { backend, botChats } = await setup();
    const late = failure(botChats);
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    expect(await late).toMatchObject({ kind: 'sign-in-timeout' });
    backend.signedIn = { unexpected: true };
    const refused = failure(botChats);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await refused).toMatchObject({ kind: 'rejected' });
  });

  it('renews a session about to run out, once for simultaneous requests', async () => {
    const fixture = await setup();
    const agentId = fixture.backend.addBot('Personal');
    await signIn(fixture, createSessionToken(60_000, 'old'));
    const renewed = createSessionToken(3_600_000, 'new');
    fixture.backend.renewal = { status: 200, body: { access_token: renewed, refresh_token: 'renew-2' } };

    await Promise.all([fixture.botChats.check(), fixture.client.listEntries(agentId, 1)]);
    expect(fixture.backend.requests.filter(({ url }) => url.endsWith('/oauth/token'))).toHaveLength(1);
    expect(fixture.backend.requests.at(-1)?.authorization).toBe(`Bearer ${renewed}`);
    expect([...fixture.secrets.values.values()][0]).toContain('renew-2');
  });

  it('uses a session to its end when renewing fails, and then asks to sign in rather than use the app\'s account', async () => {
    const fixture = await setup();
    fixture.backend.addBot('Personal');
    await signIn(fixture, createSessionToken(300_000));
    await expect(fixture.botChats.check()).resolves.toBe(1);

    fixture.backend.renewal = { status: 200, body: { shouldLogout: true } };
    await expect(fixture.botChats.check()).rejects.toMatchObject({ kind: 'signed-out' });
    expect(fixture.readKeychainPassword).not.toHaveBeenCalled();
  });

  it('forgets the session on sign-out and contacts nothing after', async () => {
    const fixture = await setup();
    fixture.backend.addBot('Personal');
    await signIn(fixture, createSessionToken(3_600_000));
    await fixture.botChats.signOut();
    expect(fixture.botChats.signedInWith()).toBeNull();
    expect([...fixture.secrets.values.values()]).toEqual(['']);
    const { length } = fixture.backend.requests;
    await expect(fixture.botChats.listProfiles!()).resolves.toEqual([]);
    expect(fixture.backend.requests).toHaveLength(length);
  });
});
