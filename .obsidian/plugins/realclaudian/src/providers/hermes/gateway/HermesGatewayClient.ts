import WebSocket from 'ws';

import { JSONRPCErrorResponse } from '@/core/rpc/JSONRPCTransport';

import type { HermesRemote } from '../runtime/HermesRemote';
import { type HermesGatewayLease, leaseHermesGatewayLink } from './HermesGatewayLink';

const PROTOCOL = 'hermes-gateway-v1';
/** A resumed session arrives as one frame with its whole transcript. */
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const DIAL_TIMEOUT_MS = 15_000;
const RPC_TIMEOUT_MS = 60_000;

/** The connection ended. A turn it was showing carries on in the gateway. */
export class HermesGatewayClosedError extends Error {
  constructor() {
    super('Hermes transport closed. If a reply was in progress it carries on there, and appears here once it is done.');
    this.name = 'HermesGatewayClosedError';
  }
}

export interface HermesGatewayEvent {
  readonly type: string;
  readonly sessionId: string;
  readonly admissionId: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
}

interface PendingCall {
  readonly method: string;
  readonly resolve: (result: Record<string, unknown>) => void;
  readonly reject: (error: Error) => void;
  readonly timer: number;
}

type HeldLink = Pick<HermesGatewayLease, 'release' | 'retire'> & {
  readonly link: Pick<HermesGatewayLease['link'], 'origin' | 'ticket'>;
};
type OpenLease = (remote: HermesRemote) => Promise<HeldLink>;

/** One WebSocket to a box's gateway: JSON-RPC calls out, session events in. It never reconnects or resends. */
export class HermesGatewayClient {
  private closed = false;
  private nextId = 1;
  private readonly closeListeners = new Set<(error: Error) => void>();
  private readonly eventListeners = new Set<(event: HermesGatewayEvent) => void>();
  private readonly pending = new Map<number, PendingCall>();

  private constructor(private readonly socket: WebSocket, private readonly lease: Pick<HermesGatewayLease, 'release'>) {
    socket.on('message', data => this.#receive(data));
    socket.on('close', () => this.#end());
    socket.on('error', () => this.#end());
  }

  static async open(
    remote: HermesRemote,
    lease: OpenLease = leaseHermesGatewayLink,
  ): Promise<HermesGatewayClient> {
    const { held, ticket } = await leaseWithTicket(remote, lease);
    try {
      // Node's client sends no Origin: the gateway takes a socket with one for a web page and refuses this handshake.
      const socket = new WebSocket(`ws://${held.link.origin}/api/ws`, [PROTOCOL, `hermes-gateway-ticket.${ticket}`], {
        handshakeTimeout: DIAL_TIMEOUT_MS,
        maxPayload: MAX_FRAME_BYTES,
      });
      const client = new HermesGatewayClient(socket, held);
      await new Promise<void>((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', () => reject(new Error('Hermes\' gateway did not accept the connection.')));
        socket.once('close', () => reject(new Error('Hermes\' gateway closed the connection.')));
      });
      return client;
    } catch (error) {
      held.release();
      throw error;
    }
  }

  /** Calls the gateway; its refusal rejects with the reason in `data.details`, as `hermes acp` reports one. */
  call(method: string, params: Record<string, unknown>, timeoutMs = RPC_TIMEOUT_MS): Promise<Record<string, unknown>> {
    if (!this.isAlive()) return Promise.reject(new HermesGatewayClosedError());
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Hermes did not answer in time (${method}).`));
      }, timeoutMs);
      this.pending.set(id, { method, reject, resolve, timer });
      this.socket.send(JSON.stringify({ id, jsonrpc: '2.0', method, params }));
    });
  }

  isAlive(): boolean {
    return !this.closed && this.socket.readyState === WebSocket.OPEN;
  }

  onClose(listener: (error: Error) => void): () => void {
    this.closeListeners.add(listener);
    return () => { this.closeListeners.delete(listener); };
  }

  onEvent(listener: (event: HermesGatewayEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }

  /** The gateway stops sending this socket's sessions; the sessions themselves are untouched. */
  close(): void {
    this.socket.close();
    this.#end();
  }

  #receive(data: WebSocket.RawData): void {
    let frame: unknown;
    try {
      frame = JSON.parse((Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer)).toString('utf8'));
    } catch {
      return;
    }
    if (!isRecord(frame)) return;
    if (typeof frame.method === 'string') {
      // Requests the gateway makes of a viewer (a sudo password) stay open for its other viewers.
      if (frame.id !== undefined || !isRecord(frame.params) || typeof frame.params.type !== 'string') return;
      const { admission_id: admissionId, payload, session_id: sessionId, type } = frame.params;
      const event: HermesGatewayEvent = {
        admissionId: typeof admissionId === 'string' ? admissionId : null,
        payload: isRecord(payload) ? payload : {},
        sessionId: typeof sessionId === 'string' ? sessionId : '',
        type,
      };
      for (const listener of [...this.eventListeners]) listener(event);
      return;
    }
    const call = typeof frame.id === 'number' ? this.pending.get(frame.id) : undefined;
    if (!call) return;
    this.pending.delete(frame.id as number);
    window.clearTimeout(call.timer);
    if (isRecord(frame.error)) call.reject(toRefusal(call.method, frame.error));
    else call.resolve(isRecord(frame.result) ? frame.result : {});
  }

  #end(): void {
    if (this.closed) return;
    this.closed = true;
    this.lease.release();
    const error = new HermesGatewayClosedError();
    for (const call of this.pending.values()) {
      window.clearTimeout(call.timer);
      call.reject(error);
    }
    this.pending.clear();
    for (const listener of [...this.closeListeners]) listener(error);
    this.closeListeners.clear();
    this.eventListeners.clear();
  }
}

/** A link is refused every ticket once the gateway it was opened to restarts (an update), so a refusal tries a new link once. */
async function leaseWithTicket(remote: HermesRemote, lease: OpenLease, isRetry = false): Promise<{ held: HeldLink; ticket: string }> {
  const held = await lease(remote);
  try {
    return { held, ticket: await held.link.ticket() };
  } catch (error) {
    held.retire();
    if (isRetry) throw error;
  }
  return leaseWithTicket(remote, lease, true);
}

function toRefusal(method: string, error: Record<string, unknown>): JSONRPCErrorResponse {
  const data = isRecord(error.data) ? error.data : {};
  const message = typeof error.message === 'string' ? error.message : 'Hermes refused the request.';
  const details = typeof data.reason === 'string' ? data.reason : message;
  const explained = typeof data.detail === 'string' && data.detail ? data.detail : message;
  return new JSONRPCErrorResponse(method, typeof error.code === 'number' ? error.code : 0, explained, { details });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
