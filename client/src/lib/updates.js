// Self-update: checks GitHub releases for a newer signed version.
import { check } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import { isTauri } from './platform.js';

/** Resolves an update handle ({ version, notes, install(onProgress) }) or null. */
export async function checkForUpdate() {
  if (!isTauri || import.meta.env.DEV) return null;
  const u = await check();
  if (!u) return null;
  return {
    version: u.version,
    notes: u.body || '',
    async install(onProgress) {
      let total = 0;
      let done = 0;
      await u.downloadAndInstall((ev) => {
        if (ev.event === 'Started') total = ev.data.contentLength || 0;
        else if (ev.event === 'Progress') {
          done += ev.data.chunkLength;
          if (total) onProgress?.(Math.min(1, done / total));
        }
      });
      // On Windows the installer closes the app itself; elsewhere restart.
      await relaunch();
    },
  };
}
