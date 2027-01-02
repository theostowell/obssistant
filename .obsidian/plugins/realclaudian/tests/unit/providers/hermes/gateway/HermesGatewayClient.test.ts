/** @vitest-environment node */
import type { AddressInfo } from 'node:net';

import { WebSocketServer } from 'ws';

import { HermesGatewayClient, HermesGatewayClosedError } from '@/providers/hermes/gateway/HermesGatewayClient';
import { type HermesGatewayLink, leaseHermesGatewayLink } from '@/providers/hermes/gateway/HermesGatewayLink';
import { watchHermesGatewaySessions } from '@/providers/hermes/gateway/watchHermesGatewaySessions';

const REMOTE = { cwd: '/v', name: 'vps', ssh: 'root@vps' };

beforeEach(() => { vi.stubGlobal('window', globalThis); });
afterEach(() => { vi.unstubAllGlobals(); });

it('opens with a ticket, matches replies, passes events on, and fails open calls when the socket drops', async () => {
  const server = new WebSocketServer({ handleProtocols: () => 'hermes-gateway-v1', host: '127.0.0.1', port: 0 });
  onTestFinished(() => { server.close(); });
  await new Promise(resolve => server.once('listening', resolve));
  let protocols = '';
  server.on('connection', (socket, request) => {
    protocols = String(request.headers['sec-websocket-protocol']);
    socket.on('message', (data) => {
      const { id, method } = JSON.parse((data as Buffer).toString()) as { id: number; method: string };
      if (method === 'ok') {
        socket.send(JSON.stringify({ method: 'event', params: { admission_id: 'a', payload: { text: 'x' }, session_id: 's', type: 'message.delta' } }));
        socket.send(JSON.stringify({ id, result: { fine: true } }));
      }
      if (method === 'no') socket.send(JSON.stringify({ error: { code: 4001, data: { reason: 'not_found' }, message: 'not_found' }, id }));
      if (method === 'drop') socket.terminate();
    });
  });
  const release = vi.fn();
  const origin = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = await HermesGatewayClient.open(REMOTE, async () => ({ link: { origin, ticket: async () => 'T1' }, release, retire: vi.fn() }));
  expect(protocols).toBe('hermes-gateway-v1,hermes-gateway-ticket.T1');

  const events: unknown[] = [];
  client.onEvent(event => events.push(event));
  await expect(client.call('ok', {})).resolves.toEqual({ fine: true });
  expect(events).toEqual([{ admissionId: 'a', payload: { text: 'x' }, sessionId: 's', type: 'message.delta' }]);
  await expect(client.call('no', {})).rejects.toMatchObject({ data: { details: 'not_found' } });
  await expect(client.call('drop', {})).rejects.toBeInstanceOf(HermesGatewayClosedError);
  expect(client.isAlive()).toBe(false);
  expect(release).toHaveBeenCalledOnce();
});

it('opens a new link when a restarted gateway refuses the old one, and closes the old one after its last user', async () => {
  const server = new WebSocketServer({ handleProtocols: () => 'hermes-gateway-v1', host: '127.0.0.1', port: 0 });
  onTestFinished(() => { server.close(); });
  await new Promise(resolve => server.once('listening', resolve));
  const origin = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const refusal = new Error('gateway refused the ticket: invalid_control_response');
  const buildLink = (ticket: () => Promise<string>) => ({ close: vi.fn(async () => undefined), isAlive: () => true, onClose: () => () => undefined, origin, ticket });
  let hasRestarted = false;
  const old = buildLink(async () => { if (hasRestarted) throw refusal; return 'T1'; });
  const fresh = buildLink(async () => 'T2');
  const links = [old, fresh];
  const openLink = vi.fn(async () => links.shift() as unknown as HermesGatewayLink);
  const open = () => HermesGatewayClient.open(REMOTE, remote => leaseHermesGatewayLink(remote, openLink));

  const first = await open();
  hasRestarted = true;
  const [second, third] = await Promise.all([open(), open()]);
  expect([second.isAlive(), third.isAlive()]).toEqual([true, true]);
  expect(openLink).toHaveBeenCalledTimes(2);
  expect(first.isAlive()).toBe(true);
  expect(old.close).not.toHaveBeenCalled();
  first.close();
  await vi.waitFor(() => expect(old.close).toHaveBeenCalledOnce());
  second.close();
  third.close();
  expect(fresh.close).not.toHaveBeenCalled();
});

it('reports the refusal when a new link is refused too', async () => {
  const refusal = new Error('gateway refused the ticket: TimeoutError');
  const [release, retire] = [vi.fn(), vi.fn()];
  const lease = vi.fn(async () => ({ link: { origin: '127.0.0.1:1', ticket: () => Promise.reject(refusal) }, release, retire }));
  await expect(HermesGatewayClient.open(REMOTE, lease)).rejects.toBe(refusal);
  expect(lease).toHaveBeenCalledTimes(2);
  expect(retire).toHaveBeenCalledTimes(2);
});

it('watches every bot of a box over one socket and tells only the one that changed', async () => {
  let emit!: (payload: Record<string, unknown>) => void;
  const close = vi.fn();
  const open = vi.fn(async () => ({
    close,
    isAlive: () => true,
    onClose: () => () => undefined,
    onEvent: (listener: (event: never) => void) => {
      emit = payload => listener({ admissionId: null, payload, sessionId: '', type: 'sessions.changed' } as never);
      return () => undefined;
    },
  }));
  const [first, second] = [vi.fn(), vi.fn()];
  const stops = [
    watchHermesGatewaySessions(REMOTE, 'default', first, open),
    watchHermesGatewaySessions(REMOTE, 'work', second, open),
  ];
  await vi.waitFor(() => expect(second).toHaveBeenCalledOnce());
  emit({ profiles: ['work'] });
  expect([first.mock.calls.length, second.mock.calls.length]).toEqual([1, 2]);
  stops[0]();
  expect(close).not.toHaveBeenCalled();
  stops[1]();
  expect(close).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledOnce();
});
