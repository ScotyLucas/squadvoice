// Server bookmarks stored locally (bookmarks.json).
import { loadJSON, saveJSON } from './storage.js';

const FILE = 'bookmarks.json';
export const DEFAULT_PORT = 9988;

export async function loadBookmarks() {
  const data = await loadJSON(FILE, { bookmarks: [] });
  return Array.isArray(data.bookmarks) ? data.bookmarks : [];
}

export async function saveBookmarks(list) {
  await saveJSON(FILE, { version: 1, bookmarks: list });
}

/** Parses "host", "host:port", "[v6]:port" or a bare IPv6 address. */
export function parseAddress(input) {
  const s = input.trim().replace(/^wss?:\/\//, '').replace(/\/.*$/, '');
  if (!s) return null;
  let host = s;
  let port = DEFAULT_PORT;
  const v6 = s.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (v6) {
    host = v6[1];
    if (v6[2]) port = Number(v6[2]);
  } else if ((s.match(/:/g) || []).length === 1) {
    const [h, p] = s.split(':');
    host = h;
    port = Number(p);
  }
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

export function formatAddress({ host, port }) {
  const h = host.includes(':') ? `[${host}]` : host;
  return port === DEFAULT_PORT ? h : `${h}:${port}`;
}

export function newBookmarkId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}
