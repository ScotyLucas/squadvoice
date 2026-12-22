// Push-to-talk hotkey.
//
// In the desktop app the key is registered as a global shortcut (works while
// SquadVoice is not focused) with press and release events. Shortcut strings
// use KeyboardEvent.code names, optionally with modifiers: "F8",
// "Control+Space", "Alt+KeyV". Note: a global shortcut is reserved for
// SquadVoice while registered, other apps don't receive it, so pick a key you
// don't type with (F-keys, Pause, Numpad keys, or a combination).
import { register, unregister } from '@tauri-apps/plugin-global-shortcut';
import { isTauri } from './platform.js';

const MODIFIER_CODES = new Set(['ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight']);

/**
 * Builds a shortcut string from a keydown event, or null while only
 * modifiers are held.
 */
export function shortcutFromEvent(e) {
  if (MODIFIER_CODES.has(e.code) || !e.code) return null;
  const parts = [];
  if (e.ctrlKey) parts.push('Control');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  if (e.metaKey) parts.push('Super');
  parts.push(e.code);
  return parts.join('+');
}

/** Human-readable form: "Control+KeyV" -> "Ctrl + V". */
export function formatShortcut(s) {
  if (!s) return '';
  return s
    .split('+')
    .map((p) =>
      p === 'Control' ? 'Ctrl' : p === 'Super' ? 'Win' : p.replace(/^Key([A-Z])$/, '$1').replace(/^Digit(\d)$/, '$1').replace(/^Numpad/, 'Num '),
    )
    .join(' + ');
}

function matches(shortcut, e) {
  return shortcutFromEvent(e) === shortcut;
}

/**
 * Binds the push-to-talk key. onChange(true) on press, onChange(false) on
 * release. Resolves with an unbind function; rejects if the key could not be
 * registered (e.g. another application already owns it).
 */
export async function bindPushToTalk(shortcut, onChange) {
  if (isTauri) {
    let down = false;
    await register(shortcut, (ev) => {
      const pressed = ev.state === 'Pressed';
      if (pressed === down) return; // key repeat
      down = pressed;
      onChange(pressed);
    });
    return async () => {
      if (down) onChange(false);
      await unregister(shortcut).catch(() => {});
    };
  }

  // Browser dev mode: only while the page is focused.
  let down = false;
  const keydown = (e) => {
    if (!down && matches(shortcut, e)) {
      down = true;
      onChange(true);
    }
  };
  const keyup = (e) => {
    // Release on the main key even if modifiers were let go first.
    if (down && e.code === shortcut.split('+').pop()) {
      down = false;
      onChange(false);
    }
  };
  const blur = () => {
    if (down) {
      down = false;
      onChange(false);
    }
  };
  window.addEventListener('keydown', keydown);
  window.addEventListener('keyup', keyup);
  window.addEventListener('blur', blur);
  return async () => {
    blur();
    window.removeEventListener('keydown', keydown);
    window.removeEventListener('keyup', keyup);
    window.removeEventListener('blur', blur);
  };
}
