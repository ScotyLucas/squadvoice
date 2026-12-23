// All user settings in one Zustand store, persisted (lib/persist.js) and
// applied instantly by the components that read them.
import { create } from 'zustand';
import { persistGet, persistSet } from '../lib/persist.js';
import { loadJSON } from '../lib/storage.js';
import { DEFAULT_AUDIO } from '../lib/audio/index.js';
import { DEFAULT_RELAYS } from '../lib/p2p/nostr.js';

export const DEFAULT_SETTINGS = {
  language: null, // null = system language
  lastNickname: '',
  appearance: {
    theme: 'dark', // dark | light | system
    accent: '#3ddc97',
    scale: 100, // UI scale in percent (80-150)
    fontSize: 13, // base font size in px
    compact: false,
    showAvatars: true,
  },
  audio: { ...DEFAULT_AUDIO },
  video: { cameraDeviceId: '' },
  userAudio: {}, // uid -> { volume (0..2), muted, hideVideo, nick }
  screenShare: { preset: 'detail' },
  connection: { autoConnect: false, autoConnectBookmark: '', autoReconnect: true },
  notifications: {},
  friends: { displayName: '', appearOffline: false, relays: DEFAULT_RELAYS }, // lib/p2p/friends.js
  hotkeys: {}, // action -> [binding, binding] (lib/hotkey.js)
  advanced: { maxBitrate: 0, jitterBufferMs: 0 }, // 0 = channel bitrate / automatic
};

const SECTIONS = Object.keys(DEFAULT_SETTINGS).filter((k) => DEFAULT_SETTINGS[k] && typeof DEFAULT_SETTINGS[k] === 'object' && !Array.isArray(DEFAULT_SETTINGS[k]));

/** Fills missing keys from the defaults (one level deep for sections). */
export function withDefaults(s) {
  const out = { ...DEFAULT_SETTINGS, ...(s || {}) };
  for (const k of SECTIONS) {
    if (k === 'userAudio' || k === 'hotkeys') out[k] = { ...(s?.[k] || {}) };
    else out[k] = { ...DEFAULT_SETTINGS[k], ...(s?.[k] || {}) };
  }
  // 0.4: the push-to-talk key moved into the hotkey editor (also for imported 0.3 exports).
  if ('pttKey' in out.audio) {
    const { pttKey, ...audio } = out.audio;
    out.audio = audio;
    if (pttKey && !out.hotkeys.pushToTalk?.some(Boolean)) out.hotkeys = { ...out.hotkeys, pushToTalk: [pttKey, ''] };
  }
  return out;
}

export const useSettings = create((set, get) => ({
  settings: withDefaults(null),
  loaded: false,

  /** Shallow top-level merge: update({ language: 'hu' }). */
  update(patch) {
    const next = { ...get().settings, ...patch };
    set({ settings: next });
    persistSet('settings', next);
  },

  /** Merge into one section: setIn('appearance', { theme: 'light' }). */
  setIn(section, patch) {
    const cur = get().settings;
    get().update({ [section]: { ...cur[section], ...patch } });
  },

  /** Replaces everything (import). */
  replaceAll(s) {
    const next = withDefaults(s);
    set({ settings: next });
    persistSet('settings', next);
  },
}));

/** Loads the settings; migrates the 0.1/0.2 settings.json on first start. */
export async function loadSettings() {
  let s = await persistGet('settings');
  if (!s) {
    const old = await loadJSON('settings.json', null);
    if (old) {
      s = { ...old };
      if (old.screenPreset) s.screenShare = { preset: old.screenPreset };
      delete s.screenPreset;
      persistSet('settings', withDefaults(s));
    }
  }
  // 0.3: RNNoise replaces the browser's noise suppression (both would be too much).
  if (s?.audio && s.audio.rnnoise === undefined) {
    s = { ...s, audio: { ...s.audio, rnnoise: s.audio.noiseSuppression !== false, noiseSuppression: false } };
    persistSet('settings', withDefaults(s));
  }
  if (s?.audio && 'pttKey' in s.audio) persistSet('settings', withDefaults(s)); // 0.4 migration, see withDefaults
  useSettings.setState({ settings: withDefaults(s), loaded: true });
}
