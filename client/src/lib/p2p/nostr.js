// Nostr: the serverless signaling layer for friends and private calls.
//
// Nobody hosts anything: clients publish signed events to a few public Nostr
// relays and subscribe to the ones addressed to them. Everything is wrapped
// so a relay learns only "someone sent something to <recipient>":
//
//   outer event   kind 1059 (stored: requests, chat) or 21059 (ephemeral:
//                 presence, call signaling), signed by a fresh throwaway key,
//                 tag ["p", recipient], content = NIP-44 v2 encrypted:
//   inner event   a normal signed event by the sender's real key, kind 14,
//                 tag ["p", recipient], content = JSON { t, ...payload }.
//
// The recipient checks the inner signature and that it is addressed to them
// (so a wrapped event can't be re-sent to someone else).
//
// The Nostr key is a secp256k1 key derived from the SquadVoice Ed25519
// identity, so exporting the identity also carries your friends key.
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { hmac } from '@noble/hashes/hmac.js';
import { expand, extract, hkdf } from '@noble/hashes/hkdf.js';
import { bytesToHex, hexToBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { chacha20 } from '@noble/ciphers/chacha.js';
import { b64ToBytes, bytesToB64 } from '../identity.js';

export const KIND_STORED = 1059;
export const KIND_EPHEMERAL = 21059;
const KIND_INNER = 14;

export const DEFAULT_RELAYS = ['wss://nos.lol', 'wss://relay.primal.net', 'wss://nostr.mom', 'wss://offchain.pub'];

const enc = new TextEncoder();
const dec = new TextDecoder();
const now = () => Math.floor(Date.now() / 1000);
const N = secp256k1.Point.CURVE().n;

// ---------------- keys ----------------

/** The Nostr secret key (32 bytes) derived from the Ed25519 identity secret. */
export function deriveNostrSecret(ed25519Secret) {
  for (let i = 0; ; i++) {
    const k = hkdf(sha256, ed25519Secret, utf8ToBytes('squadvoice'), utf8ToBytes('nostr-key-v1' + (i ? `-${i}` : '')), 32);
    const n = BigInt('0x' + bytesToHex(k));
    if (n > 0n && n < N) return k;
  }
}

export function publicKeyHex(secret) {
  return bytesToHex(schnorr.getPublicKey(secret));
}

function b64url(bytes) {
  return bytesToB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(s) {
  const b = s.replace(/-/g, '+').replace(/_/g, '/');
  return b64ToBytes(b + '='.repeat((4 - (b.length % 4)) % 4));
}

/** Friend code: "svf1" + base64url(pubkey || 4-byte checksum). */
export function friendCode(pubHex) {
  const pub = hexToBytes(pubHex);
  const sum = sha256(pub).slice(0, 4);
  const all = new Uint8Array(36);
  all.set(pub);
  all.set(sum, 32);
  return 'svf1' + b64url(all);
}

/** Parses a friend code (or a 64-char hex key); returns the pubkey hex or null. */
export function parseFriendCode(code) {
  const s = (code || '').trim();
  if (/^[0-9a-f]{64}$/i.test(s)) return s.toLowerCase();
  if (!s.startsWith('svf1')) return null;
  try {
    const all = fromB64url(s.slice(4));
    if (all.length !== 36) return null;
    const pub = all.slice(0, 32);
    const sum = sha256(pub).slice(0, 4);
    if (sum.some((b, i) => b !== all[32 + i])) return null;
    // Must be a valid x-only point.
    secp256k1.Point.fromHex('02' + bytesToHex(pub));
    return bytesToHex(pub);
  } catch {
    return null;
  }
}

// ---------------- events (NIP-01) ----------------

export function eventId(e) {
  return bytesToHex(sha256(enc.encode(JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content]))));
}

export function signEvent(secret, { kind, tags = [], content = '', created_at = now() }) {
  const e = { pubkey: publicKeyHex(secret), created_at, kind, tags, content };
  e.id = eventId(e);
  e.sig = bytesToHex(schnorr.sign(hexToBytes(e.id), secret));
  return e;
}

export function verifyEvent(e) {
  try {
    if (!e || typeof e.id !== 'string' || eventId(e) !== e.id) return false;
    return schnorr.verify(hexToBytes(e.sig), hexToBytes(e.id), hexToBytes(e.pubkey));
  } catch {
    return false;
  }
}

// ---------------- NIP-44 v2 ----------------

export function conversationKey(secret, pubHex) {
  const shared = secp256k1.getSharedSecret(secret, hexToBytes('02' + pubHex));
  return extract(sha256, shared.subarray(1, 33), utf8ToBytes('nip44-v2'));
}

function paddedLen(len) {
  if (len <= 32) return 32;
  const next = 1 << (Math.floor(Math.log2(len - 1)) + 1);
  const chunk = next <= 256 ? 32 : next / 8;
  return chunk * (Math.floor((len - 1) / chunk) + 1);
}

function messageKeys(convKey, nonce) {
  const k = expand(sha256, convKey, nonce, 76);
  return { chachaKey: k.subarray(0, 32), chachaNonce: k.subarray(32, 44), hmacKey: k.subarray(44, 76) };
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function nip44Encrypt(plaintext, convKey, nonce = randomBytes(32)) {
  const data = enc.encode(plaintext);
  if (data.length < 1 || data.length > 65535) throw new Error('nip44: bad plaintext length');
  const padded = new Uint8Array(2 + paddedLen(data.length));
  padded[0] = data.length >> 8;
  padded[1] = data.length & 0xff;
  padded.set(data, 2);
  const { chachaKey, chachaNonce, hmacKey } = messageKeys(convKey, nonce);
  const ct = chacha20(chachaKey, chachaNonce, padded);
  const mac = hmac(sha256, hmacKey, concat(nonce, ct));
  return bytesToB64(concat(new Uint8Array([2]), nonce, ct, mac));
}

export function nip44Decrypt(payload, convKey) {
  const d = b64ToBytes(payload);
  if (d.length < 99 || d[0] !== 2) throw new Error('nip44: unknown version');
  const nonce = d.subarray(1, 33);
  const ct = d.subarray(33, d.length - 32);
  const mac = d.subarray(d.length - 32);
  const { chachaKey, chachaNonce, hmacKey } = messageKeys(convKey, nonce);
  const want = hmac(sha256, hmacKey, concat(nonce, ct));
  let diff = 0;
  for (let i = 0; i < 32; i++) diff |= want[i] ^ mac[i];
  if (diff) throw new Error('nip44: bad mac');
  const padded = chacha20(chachaKey, chachaNonce, ct);
  const len = (padded[0] << 8) | padded[1];
  if (len < 1 || 2 + len > padded.length || padded.length !== 2 + paddedLen(len)) throw new Error('nip44: bad padding');
  return dec.decode(padded.subarray(2, 2 + len));
}

// ---------------- wrapping ----------------

/** Wraps payload ({ t, ... }) from `secret` to `toPub`. */
export function wrap(secret, toPub, payload, kind = KIND_STORED) {
  const inner = signEvent(secret, { kind: KIND_INNER, tags: [['p', toPub]], content: JSON.stringify(payload) });
  const eph = randomBytes(32);
  const tags = [['p', toPub]];
  // Ephemeral signaling is useless after a minute: let relays drop it.
  if (kind === KIND_STORED && payload.expires) tags.push(['expiration', String(payload.expires)]);
  return signEvent(eph, { kind, tags, content: nip44Encrypt(JSON.stringify(inner), conversationKey(eph, toPub)) });
}

/** Unwraps an outer event addressed to us: { from, payload, at, id } or null. */
export function unwrap(secret, myPub, outer) {
  try {
    if (!verifyEvent(outer)) return null;
    const inner = JSON.parse(nip44Decrypt(outer.content, conversationKey(secret, outer.pubkey)));
    if (inner.kind !== KIND_INNER || !verifyEvent(inner)) return null;
    if (!inner.tags.some((t) => t[0] === 'p' && t[1] === myPub)) return null;
    const payload = JSON.parse(inner.content);
    if (!payload || typeof payload.t !== 'string') return null;
    return { from: inner.pubkey, payload, at: inner.created_at, id: inner.id };
  } catch {
    return null;
  }
}

// ---------------- relays ----------------

const BACKOFF = [1000, 2000, 5000, 10000, 30000, 60000];

/**
 * Connections to a set of relays: publishes to all, one subscription for
 * events addressed to us, deduplicated. onEvent(outer) per new event.
 */
export class RelayPool {
  constructor({ onEvent, onStatus }) {
    this.onEvent = onEvent;
    this.onStatus = onStatus || (() => {});
    this.relays = new Map(); // url -> { ws, tries, timer, open }
    this.filters = null;
    this.seen = new Set();
    this.seenOrder = [];
    this.closed = false;
  }

  setRelays(urls) {
    const want = new Set(urls.filter((u) => /^wss?:\/\/\S+$/i.test(u)));
    for (const [url, r] of this.relays) {
      if (!want.has(url)) {
        this._drop(r);
        this.relays.delete(url);
      }
    }
    for (const url of want) if (!this.relays.has(url)) this._open(url, { tries: 0 });
    this._status();
  }

  /** Sets the subscription filters (re-sent on every connection). */
  subscribe(filters) {
    this.filters = filters;
    for (const r of this.relays.values()) if (r.open) this._req(r);
  }

  publish(event) {
    const msg = JSON.stringify(['EVENT', event]);
    let sent = 0;
    for (const r of this.relays.values()) {
      if (r.open) {
        try {
          r.ws.send(msg);
          sent++;
        } catch {
          /* reconnects */
        }
      } else {
        // Not connected right now: send when it opens (stored events only matter).
        (r.queue ||= []).push(msg);
        if (r.queue.length > 50) r.queue.shift();
      }
    }
    return sent;
  }

  connectedCount() {
    let n = 0;
    for (const r of this.relays.values()) if (r.open) n++;
    return n;
  }

  status() {
    return [...this.relays].map(([url, r]) => ({ url, open: !!r.open }));
  }

  _status() {
    this.onStatus(this.status());
  }

  _open(url, r) {
    if (this.closed) return;
    r.url = url;
    r.open = false;
    this.relays.set(url, r);
    let ws;
    try {
      ws = new WebSocket(url);
    } catch {
      this._retry(r);
      return;
    }
    r.ws = ws;
    ws.onopen = () => {
      r.open = true;
      r.tries = 0;
      this._req(r);
      for (const m of r.queue || []) ws.send(m);
      r.queue = [];
      this._status();
    };
    ws.onmessage = (m) => this._message(m.data);
    ws.onclose = () => {
      if (r.ws !== ws) return;
      r.open = false;
      this._status();
      this._retry(r);
    };
    ws.onerror = () => {};
  }

  _retry(r) {
    if (this.closed || this.relays.get(r.url) !== r) return;
    clearTimeout(r.timer);
    const delay = BACKOFF[Math.min(r.tries++, BACKOFF.length - 1)];
    r.timer = setTimeout(() => this.relays.get(r.url) === r && this._open(r.url, r), delay);
  }

  _drop(r) {
    clearTimeout(r.timer);
    const ws = r.ws;
    r.ws = null;
    r.open = false;
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
  }

  _req(r) {
    if (!this.filters) return;
    try {
      r.ws.send(JSON.stringify(['CLOSE', 'sv']));
      r.ws.send(JSON.stringify(['REQ', 'sv', ...this.filters]));
    } catch {
      /* reconnects */
    }
  }

  _message(data) {
    let m;
    try {
      m = JSON.parse(data);
    } catch {
      return;
    }
    if (!Array.isArray(m) || m[0] !== 'EVENT' || m[1] !== 'sv' || !m[2]?.id) return;
    const e = m[2];
    if (this.seen.has(e.id)) return;
    this.seen.add(e.id);
    this.seenOrder.push(e.id);
    if (this.seenOrder.length > 5000) this.seen.delete(this.seenOrder.shift());
    this.onEvent(e);
  }

  close() {
    this.closed = true;
    for (const r of this.relays.values()) this._drop(r);
    this.relays.clear();
  }
}
