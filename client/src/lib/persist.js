// Persistent key/value storage: the Tauri store plugin (a JSON file in the
// app data directory) in the app, localStorage in browser dev mode.
// Writes are debounced and coalesced per key.
import { isTauri } from './platform.js';

const FILE = 'squadvoice-settings.json';
let storePromise = null;

function store() {
  storePromise ??= import('@tauri-apps/plugin-store').then((m) => m.load(FILE, { autoSave: false, defaults: {} }));
  return storePromise;
}

export async function persistGet(key) {
  try {
    if (isTauri) return (await (await store()).get(key)) ?? null;
    const v = localStorage.getItem('sv-store:' + key);
    return v == null ? null : JSON.parse(v);
  } catch (e) {
    console.error('persistGet', key, e);
    return null;
  }
}

const pending = new Map();
let timer = null;

/** Saves value under key (debounced ~250 ms). */
export function persistSet(key, value) {
  pending.set(key, value);
  clearTimeout(timer);
  timer = setTimeout(flush, 250);
}

export async function flush() {
  clearTimeout(timer);
  if (!pending.size) return;
  const items = [...pending];
  pending.clear();
  try {
    if (isTauri) {
      const s = await store();
      for (const [k, v] of items) await s.set(k, v);
      await s.save();
    } else {
      for (const [k, v] of items) localStorage.setItem('sv-store:' + k, JSON.stringify(v));
    }
  } catch (e) {
    console.error('persist flush', e);
  }
}

if (typeof window !== 'undefined') window.addEventListener('beforeunload', () => flush());
