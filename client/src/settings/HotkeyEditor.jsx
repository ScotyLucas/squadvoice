// Settings > Hotkeys: two bindings per action, keys, combinations and mouse
// buttons. Also used for the push-to-talk row in Audio input.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { X } from 'lucide-react';
import { useT } from '../i18n/index.jsx';
import { useSettings } from '../store/settings.js';
import {
  BINDINGS_PER_ACTION,
  HOTKEY_ACTIONS,
  HOTKEY_GROUPS,
  assignShortcut,
  formatShortcut,
  hotkeys as manager,
  isModifierCode,
  shortcutFromEvent,
  shortcutFromMouse,
} from '../lib/hotkey.js';
import { Row } from './controls.jsx';

const subscribeErrors = (fn) => manager.subscribe(fn);
const getErrors = () => manager.getErrors();

/** Registration errors of the active bindings: { [shortcut]: message }. */
export function useHotkeyErrors() {
  return useSyncExternalStore(subscribeErrors, getErrors);
}

/**
 * One binding button. Click, then press a key, a combination, a lone
 * modifier (released without another key) or the middle / back / forward
 * mouse button. Esc or a left click cancels.
 */
function BindingSlot({ value, onChange, error }) {
  const t = useT();
  const [listening, setListening] = useState(false);
  const button = useRef(null);
  const changed = useRef(onChange);
  changed.current = onChange;

  useEffect(() => {
    if (!listening) return undefined;
    // Active hotkeys would fire while you press them here.
    manager.suspend(true);
    let lone = null; // a modifier pressed with nothing else (yet)
    const finish = (s) => {
      setListening(false);
      if (s) changed.current(s);
    };
    const stop = (e) => {
      e.preventDefault();
      e.stopPropagation();
    };
    const keydown = (e) => {
      stop(e);
      if (e.repeat) return;
      if (e.code === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) return finish(null);
      if (isModifierCode(e.code)) {
        lone = e.code;
        return;
      }
      lone = null;
      finish(shortcutFromEvent(e));
    };
    const keyup = (e) => {
      stop(e);
      if (lone && e.code === lone) finish(lone);
    };
    const mousedown = (e) => {
      if (e.button === 0 || e.button === 2) {
        // Left / right click: cancel (they are needed for the UI itself).
        // A left click on this button cancels through its own onClick.
        if (e.button === 0 && button.current?.contains(e.target)) return undefined;
        if (e.button === 2) stop(e);
        return finish(null);
      }
      stop(e);
      finish(shortcutFromMouse(e));
    };
    const swallow = (e) => e.button !== 0 && stop(e); // no back/forward navigation, no context menu
    window.addEventListener('keydown', keydown, true);
    window.addEventListener('keyup', keyup, true);
    window.addEventListener('mousedown', mousedown, true);
    window.addEventListener('mouseup', swallow, true);
    window.addEventListener('auxclick', swallow, true);
    window.addEventListener('contextmenu', swallow, true);
    const blur = () => finish(null);
    window.addEventListener('blur', blur);
    return () => {
      manager.suspend(false);
      window.removeEventListener('keydown', keydown, true);
      window.removeEventListener('keyup', keyup, true);
      window.removeEventListener('mousedown', mousedown, true);
      window.removeEventListener('mouseup', swallow, true);
      window.removeEventListener('auxclick', swallow, true);
      window.removeEventListener('contextmenu', swallow, true);
      window.removeEventListener('blur', blur);
    };
  }, [listening]);

  return (
    <div className="flex items-center">
      <button
        type="button"
        className={`btn !w-44 justify-center font-mono !text-[12px] ${listening ? 'listening !border-accent !text-accent' : ''} ${error && !listening ? '!border-danger' : ''} ${value ? '' : 'text-dim'} ${value && !listening ? '!rounded-r-none' : ''}`}
        ref={button}
        title={error && !listening ? t('hotkeys.error', { error }) : undefined}
        onClick={() => setListening((l) => !l)}
      >
        {listening ? t('hotkeys.press') : value ? formatShortcut(value) : t('hotkeys.notSet')}
      </button>
      {value && !listening && (
        <button type="button" className="btn !rounded-l-none !border-l-0 !px-1.5" aria-label={t('hotkeys.clear')} title={t('hotkeys.clear')} onClick={() => onChange('')}>
          <X size={13} />
        </button>
      )}
    </div>
  );
}

/** The two binding slots of one action; reassigning a used shortcut moves it. */
export function BindingSlots({ action, onMoved }) {
  const t = useT();
  const map = useSettings((s) => s.settings.hotkeys);
  const update = useSettings((s) => s.update);
  const errors = useHotkeyErrors();
  const list = map[action] || [];
  return (
    <div className="flex flex-wrap items-center gap-2">
      {Array.from({ length: BINDINGS_PER_ACTION }, (_, slot) => (
        <BindingSlot
          key={slot}
          value={list[slot] || ''}
          error={list[slot] ? errors[list[slot]] : null}
          onChange={(s) => {
            const r = assignShortcut(map, action, slot, s);
            update({ hotkeys: r.hotkeys });
            onMoved?.(r.movedFrom ? t('hotkeys.moved', { key: formatShortcut(s), action: t('settings.item.' + r.movedFrom) }) : '');
          }}
        />
      ))}
    </div>
  );
}

function errorHint(t, list, errors) {
  const failed = list.filter((s) => s && errors[s]);
  if (!failed.length) return null;
  const e = errors[failed[0]];
  return <span className="text-danger">{e === 'unsupported' ? t('hotkeys.unsupported') : t('hotkeys.error', { error: e })}</span>;
}

/** Row with label, hint and the two slots (also used by Audio input). */
export function HotkeyRow({ action, label, hint, onMoved }) {
  const t = useT();
  const list = useSettings((s) => s.settings.hotkeys[action]) || [];
  const errors = useHotkeyErrors();
  return (
    <Row id={action} label={label || t('settings.item.' + action)} hint={errorHint(t, list, errors) || hint}>
      <BindingSlots action={action} onMoved={onMoved} />
    </Row>
  );
}

const HINTS = { pushToTalk: 'hotkeys.hint.pushToTalk', pushToMute: 'hotkeys.hint.pushToMute', toggleScreenShare: 'hotkeys.hint.toggleScreenShare', showWindow: 'hotkeys.hint.showWindow' };

export function HotkeysSection() {
  const t = useT();
  const map = useSettings((s) => s.settings.hotkeys);
  const mode = useSettings((s) => s.settings.audio.mode);
  const update = useSettings((s) => s.update);
  const [msg, setMsg] = useState('');
  useEffect(() => {
    if (!msg) return undefined;
    const id = setTimeout(() => setMsg(''), 5000);
    return () => clearTimeout(id);
  }, [msg]);
  const any = Object.values(map).some((l) => l?.some(Boolean));

  return (
    <>
      <p className="mx-3 mb-3 mt-0 text-[13px] text-dim">{t('hotkeys.intro')}</p>
      {HOTKEY_GROUPS.map((g) => (
        <section key={g} className="pb-3">
          <h2 className="mx-3 mb-1 mt-2 text-[11px] font-semibold uppercase tracking-wide text-dim">{t('hotkeys.group.' + g)}</h2>
          {HOTKEY_ACTIONS.filter((a) => a.group === g).map((a) => (
            <HotkeyRow
              key={a.id}
              action={a.id}
              hint={a.id === 'pushToTalk' && mode !== 'ptt' ? t('hotkeys.pttModeOff') : HINTS[a.id] && t(HINTS[a.id])}
              onMoved={setMsg}
            />
          ))}
        </section>
      ))}
      {msg && <div className="mx-3 mb-2 text-[13px] text-accent" role="status">{msg}</div>}
      <div className="mx-3 flex items-center gap-4 border-t border-line pt-3">
        <p className="m-0 flex-1 text-xs text-dim">{t('hotkeys.elevatedNote')}</p>
        <button type="button" className="btn btn-danger-ghost flex-none" disabled={!any} onClick={() => update({ hotkeys: {} })}>
          {t('hotkeys.clearAll')}
        </button>
      </div>
    </>
  );
}
