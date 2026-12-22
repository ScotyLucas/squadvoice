import { openUrl } from '@tauri-apps/plugin-opener';

// True when running inside the Tauri shell (as opposed to a plain browser in dev).
export const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

export function platformName() {
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes('windows')) return 'windows';
  if (ua.includes('mac')) return 'macos';
  if (ua.includes('linux')) return 'linux';
  return 'unknown';
}

export const CLIENT_VERSION = '0.2.0';

/** Opens an http(s) link in the system browser. */
export function openExternal(url) {
  if (!/^https?:\/\//i.test(url)) return;
  if (isTauri) openUrl(url).catch((e) => console.error('open url', e));
  else window.open(url, '_blank', 'noopener,noreferrer');
}
