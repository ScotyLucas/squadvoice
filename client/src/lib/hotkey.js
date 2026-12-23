// Global hotkeys.
//
// Every action can have two bindings; a binding is a key, a key combination
// or a mouse button (middle, back, forward), optionally with modifiers.
// Shortcut strings use KeyboardEvent.code names: "F8", "Control+KeyV",
// "ControlRight" (a lone modifier), "Mouse4", "Shift+Mouse5".
//
// Backends:
//   - Windows app: a low-level hook in Rust (src-tauri/src/input.rs). It only
//     listens, so the key still reaches the focused app (push-to-talk on a
//     key you also use in a game works), and it sees mouse buttons.
//   - Other desktop builds: the global-shortcut plugin (keyboard only, and
//     the key is reserved for SquadVoice while bound).
//   - Browser dev mode: window listeners, only while the page is focused.
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { register, unregister } from '@tauri-apps/plugin-global-shortcut';
import { isTauri } from './platform.js';

/**
 * The actions that can be bound, in the order the editor shows them.
 * hold: active while held (push-to-talk); otherwise triggers on press.
 * Phase D adds one action per soundboard sound ("sound:<id>").
 */
export const HOTKEY_ACTIONS = [
  { id: 'pushToTalk', group: 'voice', hold: true },
  { id: 'pushToMute', group: 'voice', hold: true },
  { id: 'toggleMute', group: 'voice' },
  { id: 'toggleDeafen', group: 'voice' },
  { id: 'toggleAway', group: 'voice' },
  { id: 'toggleScreenShare', group: 'share' },
  { id: 'toggleCamera', group: 'share' },
  { id: 'showWindow', group: 'app' },
];
export const HOTKEY_GROUPS = ['voice', 'share', 'app'];
export const BINDINGS_PER_ACTION = 2;

const MODIFIER_CODES = new Set(['ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight']);
const MOUSE_BUTTONS = { 1: 'Mouse3', 3: 'Mouse4', 4: 'Mouse5' }; // MouseEvent.button -> name

function modifierPrefix(e) {
  const parts = [];
  if (e.ctrlKey) parts.push('Control');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  if (e.metaKey) parts.push('Super');
  return parts;
}

/** Shortcut from a keydown event, or null while only modifiers are held. */
export function shortcutFromEvent(e) {
  if (MODIFIER_CODES.has(e.code) || !e.code) return null;
  return [...modifierPrefix(e), e.code].join('+');
}

/** Shortcut from a mousedown event (middle / back / forward), or null. */
export function shortcutFromMouse(e) {
  const name = MOUSE_BUTTONS[e.button];
  return name ? [...modifierPrefix(e), name].join('+') : null;
}

export const isModifierCode = (code) => MODIFIER_CODES.has(code);
export const isMouseShortcut = (s) => /(^|\+)Mouse\d$/.test(s || '');

const SIDE = { Left: 'L', Right: 'R' };

/** Human-readable form: "Control+KeyV" -> "Ctrl + V", "Mouse4" -> "Mouse 4". */
export function formatShortcut(s) {
  if (!s) return '';
  return s
    .split('+')
    .map((p) => {
      if (p === 'Control') return 'Ctrl';
      if (p === 'Super') return 'Win';
      const mod = p.match(/^(Control|Alt|Shift|Meta)(Left|Right)$/);
      if (mod) return `${SIDE[mod[2]]} ${mod[1] === 'Control' ? 'Ctrl' : mod[1] === 'Meta' ? 'Win' : mod[1]}`;
      return p
        .replace(/^Key([A-Z])$/, '$1')
        .replace(/^Digit(\d)$/, '$1')
        .replace(/^Numpad/, 'Num ')
        .replace(/^Mouse(\d)$/, 'Mouse $1')
        .replace(/^Arrow/, '');
    })
    .join(' + ');
}

/** Flattens the settings ({ action: [s1, s2] }) to a binding list. */
export function bindingList(hotkeys, include = () => true) {
  const out = [];
  for (const a of HOTKEY_ACTIONS) {
    if (!include(a.id)) continue;
    for (const s of hotkeys?.[a.id] || []) if (s) out.push({ action: a.id, shortcut: s });
  }
  return out;
}

/** Puts `shortcut` on action/slot; returns the new map and the action it was taken from. */
export function assignShortcut(hotkeys, action, slot, shortcut) {
  const next = {};
  let movedFrom = null;
  for (const [id, list] of Object.entries(hotkeys || {})) {
    next[id] = (list || []).map((s) => {
      if (shortcut && s === shortcut && !(id === action)) {
        movedFrom = id;
        return '';
      }
      return s;
    });
  }
  const list = [...(next[action] || [])];
  while (list.length < BINDINGS_PER_ACTION) list.push('');
  list[slot] = shortcut;
  // The same shortcut twice on one action is pointless: keep it in this slot.
  for (let i = 0; i < list.length; i++) if (i !== slot && shortcut && list[i] === shortcut) list[i] = '';
  next[action] = list;
  for (const id of Object.keys(next)) if (!next[id].some(Boolean)) delete next[id];
  return { hotkeys: next, movedFrom };
}

// ---------------- matching (browser backend) ----------------

function parse(s) {
  const parts = s.split('+');
  const main = parts.pop();
  return { main, mods: new Set(parts) };
}

function heldMods(e) {
  return new Set(modifierPrefix(e));
}

/** Indexes of the most specific bindings for this main key (extra modifiers allowed). */
function bestMatches(parsed, main, held) {
  let best = -1;
  const hits = [];
  parsed.forEach((b, i) => {
    if (b.main !== main || [...b.mods].some((m) => !held.has(m))) return;
    if (b.mods.size > best) {
      best = b.mods.size;
      hits.length = 0;
    }
    if (b.mods.size === best) hits.push(i);
  });
  return hits;
}

// ---------------- backends ----------------
// set(list, emit) applies a list of shortcut strings; emit(index, pressed).
// Resolves with { [shortcut]: error } for bindings that could not be bound.

function nativeBackend() {
  let emit = () => {};
  const ready = listen('hotkey', (e) => emit(e.payload.index, e.payload.pressed));
  return {
    async set(list, fn) {
      await ready;
      emit = fn;
      try {
        await invoke('input_set_bindings', { bindings: list.map((shortcut) => ({ shortcut })) });
        return {};
      } catch (e) {
        const msg = String(e?.message || e);
        return Object.fromEntries(list.map((s) => [s, msg]));
      }
    },
  };
}

function pluginBackend() {
  let registered = [];
  return {
    async set(list, emit) {
      await Promise.all(registered.map((s) => unregister(s).catch(() => {})));
      registered = [];
      const errors = {};
      const byShortcut = new Map();
      list.forEach((s, i) => byShortcut.set(s, [...(byShortcut.get(s) || []), i]));
      for (const [s, indexes] of byShortcut) {
        if (isMouseShortcut(s) || isModifierCode(parse(s).main)) {
          errors[s] = 'unsupported';
          continue;
        }
        let down = false;
        try {
          await register(s, (ev) => {
            const pressed = ev.state === 'Pressed';
            if (pressed === down) return; // key repeat
            down = pressed;
            indexes.forEach((i) => emit(i, pressed));
          });
          registered.push(s);
        } catch (e) {
          errors[s] = String(e?.message || e);
        }
      }
      return errors;
    },
  };
}

function browserBackend() {
  let parsed = [];
  let emit = () => {};
  const down = new Set(); // main keys held
  const active = []; // [main, index]
  const press = (main, held) => {
    if (down.has(main)) return;
    down.add(main);
    for (const i of bestMatches(parsed, main, held)) {
      active.push([main, i]);
      emit(i, true);
    }
  };
  const release = (main) => {
    down.delete(main);
    for (let k = active.length - 1; k >= 0; k--) {
      if (active[k][0] === main) {
        emit(active[k][1], false);
        active.splice(k, 1);
      }
    }
  };
  // A lone modifier key reports itself as held: drop it from the set.
  const keyHeld = (e) => {
    const held = heldMods(e);
    const m = e.code.match(/^(Control|Alt|Shift|Meta)/);
    if (m) held.delete(m[1] === 'Meta' ? 'Super' : m[1]);
    return held;
  };
  window.addEventListener('keydown', (e) => e.code && press(e.code, keyHeld(e)));
  window.addEventListener('keyup', (e) => e.code && release(e.code));
  window.addEventListener('mousedown', (e) => MOUSE_BUTTONS[e.button] && press(MOUSE_BUTTONS[e.button], heldMods(e)));
  window.addEventListener('mouseup', (e) => MOUSE_BUTTONS[e.button] && release(MOUSE_BUTTONS[e.button]));
  window.addEventListener('blur', () => [...down].forEach(release));
  return {
    async set(list, fn) {
      [...down].forEach(release);
      down.clear();
      parsed = list.map(parse);
      emit = fn;
      return {};
    },
  };
}

// ---------------- manager ----------------

/**
 * Owns the active bindings. configure() sets them, suspend() pauses them
 * (while the editor captures a new key), onAction(action, pressed) gets the
 * press / release of whole actions: with two bindings held, the action is
 * released when the last one is let go.
 */
class HotkeyManager {
  constructor() {
    this.list = [];
    this.suspended = 0;
    this.handler = null;
    this.errors = {};
    this.listeners = new Set();
    this.chain = Promise.resolve();
    this.backend = null;
    this.held = new Map(); // action -> number of its bindings held
    this.applied = []; // list currently in the backend
    this.generation = 0;
  }

  _backend() {
    if (this.backend) return this.backend;
    if (!isTauri) return (this.backend = Promise.resolve(browserBackend()));
    // Probe the native hook; "unsupported" means not Windows.
    this.backend = invoke('input_set_bindings', { bindings: [] }).then(
      () => nativeBackend(),
      (e) => (String(e?.message || e) === 'unsupported' ? pluginBackend() : nativeBackend()),
    );
    return this.backend;
  }

  /** list: [{ action, shortcut }]; handler(action, pressed). */
  configure(list, handler) {
    this.handler = handler;
    const same = list.length === this.list.length && list.every((b, i) => b.action === this.list[i].action && b.shortcut === this.list[i].shortcut);
    if (same) return;
    this.list = list;
    this._apply();
  }

  suspend(on) {
    this.suspended = Math.max(0, this.suspended + (on ? 1 : -1));
    this._apply();
  }

  /** Errors of the active bindings: { [shortcut]: message }. */
  getErrors() {
    return this.errors;
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _releaseAll() {
    for (const [action, n] of this.held) if (n > 0) this.handler?.(action, false);
    this.held.clear();
  }

  _apply() {
    const list = this.suspended ? [] : this.list;
    const suspended = !!this.suspended;
    this.chain = this.chain
      .then(async () => {
        const backend = await this._backend();
        const gen = ++this.generation;
        this._releaseAll();
        this.applied = list;
        const errors = await backend.set(
          list.map((b) => b.shortcut),
          (index, pressed) => {
            if (gen !== this.generation) return;
            const b = this.applied[index];
            if (b) this._event(b.action, pressed);
          },
        );
        if (!suspended) {
          this.errors = errors;
          this.listeners.forEach((fn) => fn(errors));
        }
      })
      .catch((e) => console.warn('hotkeys', e));
  }

  _event(action, pressed) {
    const n = this.held.get(action) || 0;
    if (pressed) {
      this.held.set(action, n + 1);
      if (n === 0) this.handler?.(action, true);
    } else if (n > 0) {
      this.held.set(action, n - 1);
      if (n === 1) this.handler?.(action, false);
    }
  }
}

export const hotkeys = new HotkeyManager();
