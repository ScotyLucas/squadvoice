// Settings window: sections in a sidebar, a search box on top. Every change
// is saved and applied instantly (store/settings.js).
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  Check,
  Copy,
  Keyboard,
  Mic,
  Monitor,
  Music,
  Palette,
  Plug,
  Search,
  Trash2,
  User,
  Users,
  Volume2,
  Wrench,
  X,
} from 'lucide-react';
import { LANGUAGES, useT } from '../i18n/index.jsx';
import { useSettings } from '../store/settings.js';
import { useLayout } from '../store/layout.js';
import { ACCENTS } from '../lib/appearance.js';
import { listDevices } from '../lib/audio/index.js';
import { formatShortcut } from '../lib/hotkey.js';
import { formatAddress } from '../lib/bookmarks.js';
import { exportIdentity, importIdentity, regenerateIdentity } from '../lib/identity.js';
import { SCREEN_PRESETS } from '../lib/voice.js';
import { Slider, Switch } from '../ui/index.jsx';
import { Row, Segmented, Soon } from './controls.jsx';
import { AudioInputSection, AudioOutputSection, PerUserSection } from './AudioSections.jsx';

const LANGUAGE_NAMES = { hu: 'Magyar', en: 'English' };

// Sections and their searchable settings (labels are i18n keys).
const SECTIONS = [
  { id: 'appearance', icon: Palette, items: ['theme', 'accent', 'scale', 'fontSize', 'compact', 'avatars', 'language'] },
  { id: 'audioInput', icon: Mic, items: ['inputDevice', 'inputGain', 'mode', 'threshold', 'pttKey', 'micTest', 'rnnoise', 'rnnoiseStrength', 'echoCancellation', 'autoGainControl', 'browserNs'] },
  { id: 'audioOutput', icon: Volume2, items: ['outputDevice', 'outputVolume', 'voiceVolume', 'soundboardVolume', 'notificationVolume', 'testSound'] },
  { id: 'perUser', icon: Users, items: ['perUser'] },
  { id: 'hotkeys', icon: Keyboard, items: ['hotkeysSoon'] },
  { id: 'soundboard', icon: Music, items: ['soundboardSoon'] },
  { id: 'notifications', icon: Bell, items: ['notificationsSoon'] },
  { id: 'screenShare', icon: Monitor, items: ['sharePreset', 'camera'] },
  { id: 'identity', icon: User, items: ['nickname', 'uid', 'export', 'import', 'regenerate'] },
  { id: 'connection', icon: Plug, items: ['bookmarks', 'autoConnect', 'autoReconnect'] },
  { id: 'advanced', icon: Wrench, items: ['maxBitrate', 'jitterBuffer', 'exportSettings', 'importSettings', 'resetLayout', 'resetSettings'] },
];

export function SettingsWindow({ initialSection = 'appearance', identity, onIdentity, bookmarks, onDeleteBookmark, pttError, onClose }) {
  const t = useT();
  const [section, setSection] = useState(initialSection);
  const [query, setQuery] = useState('');
  const [target, setTarget] = useState(null);
  const content = useRef(null);
  const searchBox = useRef(null);

  useEffect(() => {
    searchBox.current?.focus();
    const onKey = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Jump to a search result: scroll it into view and flash it.
  useEffect(() => {
    if (!target) return;
    const el = content.current?.querySelector(`[data-setting="${target.split(':')[0]}"]`);
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.add('setting-flash');
    const id = setTimeout(() => el.classList.remove('setting-flash'), 1600);
    return () => clearTimeout(id);
  }, [target, section]);

  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return null;
    const out = [];
    for (const s of SECTIONS) {
      const sTitle = t('settings.section.' + s.id);
      for (const item of s.items) {
        const label = t('settings.item.' + item);
        const words = `${label} ${sTitle} ${t('settings.keywords.' + item)}`.toLowerCase();
        if (words.includes(q)) out.push({ section: s.id, item, label, sTitle });
      }
    }
    return out;
  }, [query, t]);

  const S = SECTION_COMPONENTS[section];
  return (
    <div className="fixed inset-0 z-40 flex bg-bg" role="dialog" aria-modal="true" aria-label={t('settings.title')}>
      <aside className="flex w-60 flex-none flex-col border-r border-line bg-bg2">
        <div className="p-3">
          <div className="relative">
            <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-dim" />
            <input
              ref={searchBox}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('settings.search')}
              className="!pl-8"
              aria-label={t('settings.search')}
            />
          </div>
        </div>
        <nav className="min-h-0 flex-1 overflow-auto px-2 pb-3">
          {results ? (
            results.length ? (
              results.map((r) => (
                <button
                  key={r.section + r.item}
                  type="button"
                  onClick={() => {
                    setSection(r.section);
                    setTarget(r.item + ':' + Date.now());
                    setQuery('');
                  }}
                  className="block w-full rounded-md px-2.5 py-1.5 text-left outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent-dim"
                >
                  <div className="text-[13px] text-fg">{r.label}</div>
                  <div className="text-[11px] text-dim">{r.sTitle}</div>
                </button>
              ))
            ) : (
              <div className="px-2.5 py-2 text-[13px] text-dim">{t('settings.noResults')}</div>
            )
          ) : (
            SECTIONS.map((s) => {
              const Icon = s.icon;
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setSection(s.id)}
                  aria-current={section === s.id}
                  className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-accent-dim ${
                    section === s.id ? 'bg-select text-fg' : 'text-dim hover:bg-hover hover:text-fg'
                  }`}
                >
                  <Icon size={15} />
                  {t('settings.section.' + s.id)}
                </button>
              );
            })
          )}
        </nav>
      </aside>
      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 flex-none items-center border-b border-line px-6">
          <h1 className="m-0 text-base font-semibold text-fg">{t('settings.section.' + section)}</h1>
          <span className="flex-1" />
          <button type="button" onClick={onClose} className="btn btn-sm" aria-label={t('settings.close')}>
            <X size={15} /> {t('settings.close')}
          </button>
        </header>
        <div ref={content} className="min-h-0 flex-1 overflow-auto">
          <div className="mx-auto max-w-3xl space-y-1 px-6 py-5">
            <S
              target={target?.split(':')[0]}
              identity={identity}
              onIdentity={onIdentity}
              bookmarks={bookmarks}
              onDeleteBookmark={onDeleteBookmark}
              pttError={pttError}
            />
          </div>
        </div>
      </main>
    </div>
  );
}

// ---------------- sections ----------------

function useSection(name) {
  const value = useSettings((s) => s.settings[name]);
  const setIn = useSettings((s) => s.setIn);
  return [value, (patch) => setIn(name, patch)];
}

function AppearanceSection() {
  const t = useT();
  const [a, set] = useSection('appearance');
  const language = useSettings((s) => s.settings.language);
  const update = useSettings((s) => s.update);
  const [scale, setScale] = useState(a.scale);
  useEffect(() => setScale(a.scale), [a.scale]);
  return (
    <>
      <Row id="theme" label={t('settings.item.theme')}>
        <Segmented
          value={a.theme}
          onChange={(theme) => set({ theme })}
          options={[
            { value: 'dark', label: t('appearance.dark') },
            { value: 'light', label: t('appearance.light') },
            { value: 'system', label: t('appearance.system') },
          ]}
        />
      </Row>
      <Row id="accent" label={t('settings.item.accent')}>
        {ACCENTS.map((c) => (
          <button
            key={c}
            type="button"
            aria-label={c}
            onClick={() => set({ accent: c })}
            className="grid size-6 place-items-center rounded-full outline-none ring-offset-2 ring-offset-bg focus-visible:ring-2 focus-visible:ring-fg"
            style={{ background: c }}
          >
            {a.accent === c && <Check size={14} color="#0b1410" />}
          </button>
        ))}
        <input type="color" value={a.accent} onChange={(e) => set({ accent: e.target.value })} className="!h-7 !w-9 cursor-pointer !p-0.5" aria-label={t('appearance.customAccent')} />
      </Row>
      <Row id="scale" label={t('settings.item.scale')} hint={t('appearance.scaleHint')} stacked>
        <div className="flex items-center gap-3">
          <Slider value={scale} min={80} max={150} step={5} onChange={setScale} onCommit={(v) => set({ scale: v })} label={t('settings.item.scale')} />
          <span className="w-12 text-right text-[13px] tabular-nums text-dim">{scale}%</span>
        </div>
      </Row>
      <Row id="fontSize" label={t('settings.item.fontSize')} stacked>
        <div className="flex items-center gap-3">
          <Slider value={a.fontSize} min={11} max={18} onChange={(v) => set({ fontSize: v })} label={t('settings.item.fontSize')} />
          <span className="w-12 text-right text-[13px] tabular-nums text-dim">{a.fontSize}px</span>
        </div>
      </Row>
      <Row id="compact" label={t('settings.item.compact')} hint={t('appearance.compactHint')}>
        <Switch checked={a.compact} onChange={(compact) => set({ compact })} />
      </Row>
      <Row id="avatars" label={t('settings.item.avatars')}>
        <Switch checked={a.showAvatars} onChange={(showAvatars) => set({ showAvatars })} />
      </Row>
      <Row id="language" label={t('settings.item.language')}>
        <select value={language || ''} onChange={(e) => update({ language: e.target.value || null })} className="!w-48">
          <option value="">{t('settings.languageSystem')}</option>
          {LANGUAGES.map((l) => <option key={l} value={l}>{LANGUAGE_NAMES[l]}</option>)}
        </select>
      </Row>
    </>
  );
}

function HotkeysSection() {
  const t = useT();
  const audio = useSettings((s) => s.settings.audio);
  return (
    <div data-setting="hotkeysSoon">
      <Soon phase="C">
        {t('settings.hotkeysSoon')}
        <div className="mt-2">
          {t('audio.pttKey')}: <b className="text-fg">{audio.pttKey ? formatShortcut(audio.pttKey) : '—'}</b> ({t('settings.section.audioInput')})
        </div>
      </Soon>
    </div>
  );
}

function SoonSection({ id, phase, text }) {
  const t = useT();
  return (
    <div data-setting={id}>
      <Soon phase={phase}>{t(text)}</Soon>
    </div>
  );
}

function ScreenShareSection() {
  const t = useT();
  const [share, set] = useSection('screenShare');
  const [video, setVideo] = useSection('video');
  const [cameras, setCameras] = useState([]);
  useEffect(() => {
    listDevices().then((d) => setCameras(d.cameras)).catch(() => {});
  }, []);
  return (
    <>
      <Row id="sharePreset" label={t('settings.item.sharePreset')}>
        <select value={share.preset} onChange={(e) => set({ preset: e.target.value })} className="!w-64">
          {Object.keys(SCREEN_PRESETS).map((p) => <option key={p} value={p}>{t('screen.preset.' + p)}</option>)}
        </select>
      </Row>
      <Row id="camera" label={t('settings.item.camera')} hint={t('settings.cameraHint')}>
        <select value={video.cameraDeviceId || ''} onChange={(e) => setVideo({ cameraDeviceId: e.target.value })} className="!w-64">
          <option value="">{t('audio.systemDefault')}</option>
          {cameras.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || `${t('camera.device')} ${i + 1}`}</option>)}
        </select>
      </Row>
    </>
  );
}

function IdentitySection({ identity, onIdentity }) {
  const t = useT();
  const nickname = useSettings((s) => s.settings.lastNickname);
  const update = useSettings((s) => s.update);
  const [exported, setExported] = useState('');
  const [copied, setCopied] = useState(false);
  const [importText, setImportText] = useState('');
  const [msg, setMsg] = useState('');
  const [confirmRegen, setConfirmRegen] = useState(false);
  return (
    <>
      <Row id="nickname" label={t('settings.item.nickname')} hint={t('settings.nicknameHint')}>
        <input value={nickname || ''} maxLength={32} onChange={(e) => update({ lastNickname: e.target.value })} className="!w-56" />
      </Row>
      <Row id="uid" label={t('settings.item.uid')} hint={t('settings.identityHint')} stacked>
        <code className="fingerprint">{identity?.uid}</code>
      </Row>
      <Row id="export" label={t('settings.item.export')} hint={t('settings.exportHint')} stacked>
        {!exported ? (
          <button type="button" className="btn" onClick={() => setExported(exportIdentity(identity))}>{t('settings.export')}</button>
        ) : (
          <div className="space-y-2">
            <textarea readOnly value={exported} rows={2} className="mono" onFocus={(e) => e.target.select()} />
            <button type="button" className="btn" onClick={async () => { await navigator.clipboard.writeText(exported); setCopied(true); }}>
              <Copy size={14} /> {copied ? t('settings.copied') : t('settings.copy')}
            </button>
          </div>
        )}
      </Row>
      <Row id="import" label={t('settings.item.import')} hint={t('settings.importWarn')} stacked>
        <textarea rows={2} className="mono" value={importText} placeholder={t('settings.importPlaceholder')} onChange={(e) => setImportText(e.target.value)} spellCheck={false} />
        <button
          type="button"
          className="btn btn-danger-ghost"
          disabled={!importText.trim()}
          onClick={async () => {
            try {
              onIdentity(await importIdentity(importText));
              setImportText('');
              setMsg(t('settings.imported'));
            } catch (e) {
              setMsg(e.message);
            }
          }}
        >
          {t('settings.importConfirm')}
        </button>
      </Row>
      <Row id="regenerate" label={t('settings.item.regenerate')} hint={t('settings.regenerateHint')}>
        {confirmRegen ? (
          <>
            <button
              type="button"
              className="btn btn-danger"
              onClick={async () => {
                onIdentity(await regenerateIdentity());
                setConfirmRegen(false);
                setMsg(t('settings.regenerated'));
              }}
            >
              {t('settings.regenerateConfirm')}
            </button>
            <button type="button" className="btn" onClick={() => setConfirmRegen(false)}>{t('connect.cancel')}</button>
          </>
        ) : (
          <button type="button" className="btn btn-danger-ghost" onClick={() => setConfirmRegen(true)}>{t('settings.regenerate')}</button>
        )}
      </Row>
      {msg && <div className="px-3 text-[13px] text-accent">{msg}</div>}
    </>
  );
}

function ConnectionSection({ bookmarks, onDeleteBookmark }) {
  const t = useT();
  const [c, set] = useSection('connection');
  return (
    <>
      <Row id="bookmarks" label={t('settings.item.bookmarks')} hint={t('settings.bookmarksHint')} stacked>
        {bookmarks.length === 0 ? (
          <div className="text-[13px] text-dim">{t('connect.noBookmarks')}</div>
        ) : (
          <div className="divide-y divide-line rounded-lg border border-line">
            {bookmarks.map((b) => (
              <div key={b.id} className="flex items-center gap-3 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] text-fg">{b.label}</div>
                  <div className="truncate text-xs text-dim">{b.nickname} @ {formatAddress(b)}</div>
                </div>
                <button type="button" className="btn btn-sm btn-danger-ghost" onClick={() => onDeleteBookmark(b.id)}>
                  <Trash2 size={13} /> {t('connect.delete')}
                </button>
              </div>
            ))}
          </div>
        )}
      </Row>
      <Row id="autoConnect" label={t('settings.item.autoConnect')} hint={t('settings.autoConnectHint')}>
        <select
          value={c.autoConnect ? c.autoConnectBookmark : ''}
          onChange={(e) => set({ autoConnect: !!e.target.value, autoConnectBookmark: e.target.value })}
          className="!w-56"
        >
          <option value="">{t('settings.autoConnectOff')}</option>
          {bookmarks.map((b) => <option key={b.id} value={b.id}>{b.label}</option>)}
        </select>
      </Row>
      <Row id="autoReconnect" label={t('settings.item.autoReconnect')} hint={t('settings.autoReconnectHint')}>
        <Switch checked={c.autoReconnect} onChange={(autoReconnect) => set({ autoReconnect })} />
      </Row>
    </>
  );
}

function AdvancedSection() {
  const t = useT();
  const settings = useSettings((s) => s.settings);
  const replaceAll = useSettings((s) => s.replaceAll);
  const resetLayout = useLayout((s) => s.reset);
  const [exported, setExported] = useState('');
  const [importText, setImportText] = useState('');
  const [msg, setMsg] = useState('');
  const advanced = settings.advanced;
  const setIn = useSettings((s) => s.setIn);
  return (
    <>
      <Row id="maxBitrate" label={t('settings.item.maxBitrate')} hint={t('advanced.maxBitrateHint')}>
        <select value={advanced.maxBitrate} onChange={(e) => setIn('advanced', { maxBitrate: Number(e.target.value) })} className="!w-48">
          <option value={0}>{t('advanced.channelDefault')}</option>
          {[16, 24, 32, 48, 64, 96].map((k) => <option key={k} value={k * 1000}>{k} kbps</option>)}
        </select>
      </Row>
      <Row id="jitterBuffer" label={t('settings.item.jitterBuffer')} hint={t('advanced.jitterBufferHint')}>
        <select value={advanced.jitterBufferMs} onChange={(e) => setIn('advanced', { jitterBufferMs: Number(e.target.value) })} className="!w-48">
          <option value={0}>{t('advanced.auto')}</option>
          {[20, 40, 60, 100, 150, 250].map((ms) => <option key={ms} value={ms}>{ms} ms</option>)}
        </select>
      </Row>
      <Row id="exportSettings" label={t('settings.item.exportSettings')} hint={t('settings.exportSettingsHint')} stacked>
        {!exported ? (
          <button type="button" className="btn" onClick={() => setExported(JSON.stringify({ squadvoice: 'settings', version: 1, settings }, null, 2))}>
            {t('settings.exportSettings')}
          </button>
        ) : (
          <div className="space-y-2">
            <textarea readOnly rows={6} value={exported} className="mono" onFocus={(e) => e.target.select()} />
            <button type="button" className="btn" onClick={() => navigator.clipboard.writeText(exported).then(() => setMsg(t('settings.copied')))}>
              <Copy size={14} /> {t('settings.copy')}
            </button>
          </div>
        )}
      </Row>
      <Row id="importSettings" label={t('settings.item.importSettings')} stacked>
        <textarea rows={3} className="mono" value={importText} onChange={(e) => setImportText(e.target.value)} placeholder='{ "squadvoice": "settings", ... }' spellCheck={false} />
        <button
          type="button"
          className="btn"
          disabled={!importText.trim()}
          onClick={() => {
            try {
              const o = JSON.parse(importText);
              if (o?.squadvoice !== 'settings' || typeof o.settings !== 'object') throw new Error();
              replaceAll(o.settings);
              setImportText('');
              setMsg(t('settings.importedSettings'));
            } catch {
              setMsg(t('settings.importSettingsInvalid'));
            }
          }}
        >
          {t('settings.importSettings')}
        </button>
      </Row>
      <Row id="resetLayout" label={t('settings.item.resetLayout')}>
        <button type="button" className="btn" onClick={() => { resetLayout(); setMsg(t('settings.layoutReset')); }}>{t('layout.reset')}</button>
      </Row>
      <Row id="resetSettings" label={t('settings.item.resetSettings')} hint={t('settings.resetSettingsHint')}>
        <button type="button" className="btn btn-danger-ghost" onClick={() => { replaceAll({ lastNickname: settings.lastNickname }); setMsg(t('settings.settingsReset')); }}>
          {t('settings.resetSettings')}
        </button>
      </Row>
      {msg && <div className="px-3 text-[13px] text-accent">{msg}</div>}
    </>
  );
}

const SECTION_COMPONENTS = {
  appearance: AppearanceSection,
  audioInput: AudioInputSection,
  audioOutput: AudioOutputSection,
  perUser: PerUserSection,
  hotkeys: HotkeysSection,
  soundboard: () => <SoonSection id="soundboardSoon" phase="D" text="settings.soundboardSoon" />,
  notifications: () => <SoonSection id="notificationsSoon" phase="F" text="settings.notificationsSoon" />,
  screenShare: ScreenShareSection,
  identity: IdentitySection,
  connection: ConnectionSection,
  advanced: AdvancedSection,
};

