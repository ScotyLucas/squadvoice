// Ed25519 identity (docs/protocol.md §3.1). Generated locally on first launch,
// stored in the app data directory, exportable as a text string.
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { loadJSON, saveJSON } from './storage.js';

const FILE = 'identity.json';
const EXPORT_PREFIX = 'squadvoice-identity-v1:';

export function bytesToB64(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function b64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function b64url(bytes) {
  return bytesToB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** uid = first 27 chars of base64url_nopad(sha256(raw public key)). */
export function uidFromPublicKey(pub) {
  return b64url(sha256(pub)).slice(0, 27);
}

function fromSecret(secretKey) {
  const publicKey = ed25519.getPublicKey(secretKey);
  return {
    secretKey,
    publicKey,
    publicKeyB64: bytesToB64(publicKey),
    uid: uidFromPublicKey(publicKey),
  };
}

let loading = null;

/** Loads the identity, creating it on first launch. Concurrent calls share one result. */
export function loadOrCreateIdentity() {
  loading ??= loadOrCreate().catch((e) => {
    loading = null;
    throw e;
  });
  return loading;
}

async function loadOrCreate() {
  const stored = await loadJSON(FILE, null);
  if (stored?.secret_key) {
    try {
      const sk = b64ToBytes(stored.secret_key);
      if (sk.length === 32) return fromSecret(sk);
    } catch (e) {
      console.error('identity file is corrupt, keeping it and refusing to overwrite', e);
      throw new Error('identity.json is corrupt');
    }
  }
  const id = fromSecret(ed25519.utils.randomSecretKey());
  await saveIdentity(id);
  return id;
}

async function saveIdentity(id) {
  await saveJSON(FILE, {
    version: 1,
    algorithm: 'ed25519',
    secret_key: bytesToB64(id.secretKey),
    public_key: id.publicKeyB64,
    uid: id.uid,
  });
}

/** Creates a brand-new identity (the old one is lost unless exported). */
export async function regenerateIdentity() {
  const id = fromSecret(ed25519.utils.randomSecretKey());
  await saveIdentity(id);
  loading = Promise.resolve(id);
  return id;
}

export function exportIdentity(id) {
  return EXPORT_PREFIX + bytesToB64(id.secretKey);
}

/** Parses an exported identity string, saves it and returns the identity. */
export async function importIdentity(text) {
  const t = text.trim();
  if (!t.startsWith(EXPORT_PREFIX)) throw new Error('invalid identity');
  let sk;
  try {
    sk = b64ToBytes(t.slice(EXPORT_PREFIX.length));
  } catch {
    throw new Error('invalid identity');
  }
  if (sk.length !== 32) throw new Error('invalid identity');
  const id = fromSecret(sk);
  await saveIdentity(id);
  loading = Promise.resolve(id);
  return id;
}

/** Signature for the `auth` message (docs/protocol.md §3.2). */
export function signAuth(id, { serverId, nonce, fingerprint }) {
  const msg = ['SQUADVOICE-AUTH-V1', serverId, nonce, fingerprint, id.publicKeyB64].join('\n');
  return bytesToB64(ed25519.sign(new TextEncoder().encode(msg), id.secretKey));
}
