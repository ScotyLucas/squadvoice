// Signaling client: request/response + events over a transport
// (envelope format: docs/protocol.md §1.1).
import { openTransport } from './transport.js';
import { signAuth } from './identity.js';
import { CLIENT_VERSION, platformName } from './platform.js';

export const PROTOCOL_VERSION = 1;
const REQUEST_TIMEOUT_MS = 15000;
const PING_INTERVAL_MS = 15000;

export class ProtocolError extends Error {
  constructor(code, message, data = {}) {
    super(message || code);
    this.code = code;
    this.data = data;
  }
}

export class SignalingClient {
  constructor() {
    this.transport = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventHandler = null;
    this.buffered = [];
    this.closeHandler = null;
    this.pingTimer = null;
    this.closed = false;
  }

  async open({ host, port, fingerprint }) {
    this.transport = await openTransport({
      host,
      port,
      fingerprint,
      onMessage: (text) => this._onMessage(text),
      onClose: (code, reason) => this._onClose(code, reason),
    });
    this.pingTimer = setInterval(() => this.notify('ping'), PING_INTERVAL_MS);
  }

  _onMessage(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      console.warn('invalid message from server', text);
      return;
    }
    if (msg.re) {
      const p = this.pending.get(msg.re);
      if (!p) return;
      this.pending.delete(msg.re);
      clearTimeout(p.timer);
      if (msg.t === 'error') p.reject(new ProtocolError(msg.d?.code, msg.d?.message, msg.d));
      else p.resolve(msg);
      return;
    }
    if (msg.t === 'pong') return;
    if (this.eventHandler) this.eventHandler(msg);
    else this.buffered.push(msg);
  }

  _onClose(code, reason) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.pingTimer);
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new ProtocolError('disconnected', reason || 'connection closed', { close_code: code }));
    }
    this.pending.clear();
    this.closeHandler?.(code, reason);
  }

  /** Starts delivering events (buffered ones first). */
  startEvents(handler) {
    this.eventHandler = handler;
    const queued = this.buffered;
    this.buffered = [];
    for (const m of queued) handler(m);
  }

  onClose(fn) {
    this.closeHandler = fn;
  }

  /** Sends a request; resolves with the full response message ({t, re, d}). */
  requestRaw(t, d) {
    if (this.closed) return Promise.reject(new ProtocolError('disconnected', 'not connected'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ProtocolError('timeout', `request ${t} timed out`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.transport.send(JSON.stringify(d === undefined ? { t, id } : { t, id, d }));
    });
  }

  /** Sends a request; resolves with the response payload. */
  async request(t, d) {
    const msg = await this.requestRaw(t, d);
    return msg.d ?? {};
  }

  notify(t, d) {
    if (this.closed || !this.transport) return;
    this.transport.send(JSON.stringify(d === undefined ? { t } : { t, d }));
  }

  close() {
    if (this.closed) return;
    this.transport?.close();
  }
}

/**
 * Opens a connection and performs the identity handshake (§3).
 * Resolves with { client, welcome, insecure }.
 */
export async function connectAndAuthenticate({ host, port, fingerprint, identity, nickname, serverPassword }) {
  const client = new SignalingClient();
  await client.open({ host, port, fingerprint });
  try {
    const challenge = await client.requestRaw('hello', {
      protocol: PROTOCOL_VERSION,
      client: 'SquadVoice',
      client_version: CLIENT_VERSION,
      platform: platformName(),
      public_key: identity.publicKeyB64,
      nickname,
    });
    if (challenge.t !== 'auth.challenge') throw new ProtocolError('bad_response', 'unexpected handshake response');
    const ch = challenge.d;

    // Bind the signature to the certificate we verified ourselves. Only the
    // dev transport (absent from production builds) has no verified
    // fingerprint and falls back to the advertised one.
    let boundFingerprint = client.transport.fingerprint;
    if (import.meta.env.DEV && client.transport.insecure) boundFingerprint = ch.cert_fingerprint;
    if (!boundFingerprint) throw new ProtocolError('tls', 'no verified certificate fingerprint');

    const signature = signAuth(identity, { serverId: ch.server_id, nonce: ch.nonce, fingerprint: boundFingerprint });
    const welcome = await client.requestRaw('auth', {
      signature,
      tls_fingerprint: boundFingerprint,
      server_password: serverPassword || '',
    });
    if (welcome.t !== 'welcome') throw new ProtocolError('bad_response', 'unexpected handshake response');
    return {
      client,
      welcome: welcome.d,
      insecure: !!client.transport.insecure,
      serverIp: client.transport.serverIp || null,
      passwordRequired: ch.password_required,
    };
  } catch (e) {
    client.close();
    throw e;
  }
}
