// Settings > Audio input, Audio output and Per-user.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Headphones, Play, Square, Trash2 } from 'lucide-react';
import { useT } from '../i18n/index.jsx';
import { useSettings } from '../store/settings.js';
import { MicPipeline, canSelectOutput, listDevices, playTestSound } from '../lib/audio/index.js';
import { formatShortcut, shortcutFromEvent } from '../lib/hotkey.js';
import { LevelMeter } from '../components/LevelMeter.jsx';
import { Slider, Switch } from '../ui/index.jsx';
import { RangeRow, Row, Segmented, percent } from './controls.jsx';

function useAudio() {
  const audio = useSettings((s) => s.settings.audio);
  const setIn = useSettings((s) => s.setIn);
  return [audio, useCallback((patch) => setIn('audio', patch), [setIn])];
}

function useDevices() {
  const [devices, setDevices] = useState({ inputs: [], outputs: [], cameras: [] });
  const refresh = useCallback(() => listDevices().then(setDevices).catch(() => {}), []);
  useEffect(() => {
    refresh();
    navigator.mediaDevices?.addEventListener?.('devicechange', refresh);
    return () => navigator.mediaDevices?.removeEventListener?.('devicechange', refresh);
  }, [refresh]);
  return [devices, refresh];
}

function DeviceSelect({ value, onChange, devices, kind, disabled }) {
  const t = useT();
  return (
    <select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} className="!w-72">
      <option value="">{t('audio.systemDefault')}</option>
      {devices.map((d, i) => (
        <option key={d.deviceId} value={d.deviceId}>
          {d.label || `${t(kind === 'in' ? 'audio.inputN' : 'audio.outputN')} ${i + 1}`}
        </option>
      ))}
    </select>
  );
}

/** Push-to-talk key capture (phase C replaces this with the hotkey editor). */
function PttKey({ value, onChange, error }) {
  const t = useT();
  const [listening, setListening] = useState(false);
  useEffect(() => {
    if (!listening) return undefined;
    const onKey = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.code === 'Escape') return setListening(false);
      const s = shortcutFromEvent(e);
      if (!s) return; // only modifiers so far
      setListening(false);
      onChange(s);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [listening, onChange]);
  return (
    <Row id="pttKey" label={t('audio.pttKey')} hint={error ? <span className="text-danger">{t('audio.pttRegisterError', { error })}</span> : t('audio.pttHint')}>
      <button type="button" className={`btn ${listening ? 'listening' : ''}`} onClick={() => setListening((l) => !l)}>
        {listening ? t('audio.pressKey') : value ? formatShortcut(value) : t('audio.setKey')}
      </button>
      {value && !listening && (
        <button type="button" className="btn" onClick={() => onChange('')}>
          {t('audio.clearKey')}
        </button>
      )}
    </Row>
  );
}

export function AudioInputSection({ pttError }) {
  const t = useT();
  const [audio, set] = useAudio();
  const [devices, refreshDevices] = useDevices();
  const [micError, setMicError] = useState(null);
  const [loopback, setLoopback] = useState(false);
  const pipeline = useRef(null);
  const listeners = useRef(new Set());
  const subscribe = useCallback((fn) => {
    listeners.current.add(fn);
    return () => listeners.current.delete(fn);
  }, []);

  // A private pipeline with the same processing as the real one: drives the
  // level meter and the loopback test. Nothing is sent.
  useEffect(() => {
    const p = new MicPipeline(useSettings.getState().settings.audio, {
      onLevel: (db) => listeners.current.forEach((fn) => fn(db)),
      onMicError: (e) => {
        setMicError(e);
        if (!e) refreshDevices(); // labels appear once permission was granted
      },
    });
    pipeline.current = p;
    p.start().catch((e) => setMicError(e.name || String(e)));
    return () => {
      p.stop();
      pipeline.current = null;
    };
  }, [refreshDevices]);
  useEffect(() => {
    pipeline.current?.apply(audio);
  }, [audio]);
  useEffect(() => {
    pipeline.current?.setLoopback(loopback);
  }, [loopback]);

  return (
    <>
      <Row id="inputDevice" label={t('settings.item.inputDevice')}>
        <DeviceSelect value={audio.inputDeviceId} onChange={(v) => set({ inputDeviceId: v })} devices={devices.inputs} kind="in" />
      </Row>
      {micError && <div className="mx-3 rounded-md bg-[color-mix(in_srgb,var(--danger)_14%,transparent)] px-3 py-2 text-[13px] text-danger">{t('audio.micError', { error: micError })}</div>}

      <RangeRow
        id="inputGain"
        label={t('settings.item.inputGain')}
        hint={t('audio.inputGainHint')}
        value={audio.inputGain}
        min={-20}
        max={20}
        format={(v) => `${v > 0 ? '+' : ''}${v} dB`}
        onChange={(v) => set({ inputGain: v })}
      />

      <Row id="mode" label={t('settings.item.mode')}>
        <Segmented
          value={audio.mode}
          onChange={(mode) => set({ mode })}
          options={[
            { value: 'ptt', label: t('audio.modePtt') },
            { value: 'vad', label: t('audio.modeVad') },
            { value: 'continuous', label: t('audio.modeContinuous') },
          ]}
        />
      </Row>

      <Row
        id="threshold"
        label={audio.mode === 'vad' ? t('audio.threshold', { value: audio.vadThreshold }) : t('audio.level')}
        hint={audio.mode === 'vad' ? t('audio.thresholdHint') : t('audio.levelHint')}
        stacked
      >
        <LevelMeter subscribe={subscribe} threshold={audio.mode === 'vad' ? audio.vadThreshold : undefined} className="!h-3" />
        {audio.mode === 'vad' && (
          <Slider value={audio.vadThreshold} min={-70} max={0} onChange={(v) => set({ vadThreshold: v })} label={t('settings.item.threshold')} />
        )}
      </Row>

      {audio.mode === 'ptt' && <PttKey value={audio.pttKey} onChange={(pttKey) => set({ pttKey })} error={pttError} />}

      <Row id="micTest" label={t('settings.item.micTest')} hint={t('audio.micTestHint')}>
        <button type="button" className={`btn ${loopback ? 'btn-primary' : ''}`} onClick={() => setLoopback((l) => !l)} aria-pressed={loopback}>
          {loopback ? <Square size={14} /> : <Headphones size={14} />} {loopback ? t('audio.micTestStop') : t('audio.micTest')}
        </button>
      </Row>

      <div className="px-3 pb-1 pt-4 text-[11px] font-semibold uppercase tracking-wide text-dim" data-setting="processing">{t('audio.processing')}</div>
      <Row id="rnnoise" label={t('settings.item.rnnoise')} hint={t('audio.rnnoiseHint')}>
        <Switch checked={audio.rnnoise} onChange={(rnnoise) => set({ rnnoise })} />
      </Row>
      {audio.rnnoise && (
        <RangeRow
          id="rnnoiseStrength"
          label={t('settings.item.rnnoiseStrength')}
          value={audio.rnnoiseStrength}
          min={0}
          max={100}
          step={5}
          format={(v) => `${v}%`}
          onChange={(v) => set({ rnnoiseStrength: v })}
        />
      )}
      <Row id="echoCancellation" label={t('audio.echoCancellation')} hint={t('audio.echoHint')}>
        <Switch checked={audio.echoCancellation} onChange={(echoCancellation) => set({ echoCancellation })} />
      </Row>
      <Row id="autoGainControl" label={t('audio.autoGainControl')} hint={t('audio.agcHint')}>
        <Switch checked={audio.autoGainControl} onChange={(autoGainControl) => set({ autoGainControl })} />
      </Row>
      <Row id="browserNs" label={t('audio.browserNs')} hint={t('audio.browserNsHint')}>
        <Switch checked={audio.noiseSuppression} onChange={(noiseSuppression) => set({ noiseSuppression })} />
      </Row>
    </>
  );
}

export function AudioOutputSection() {
  const t = useT();
  const [audio, set] = useAudio();
  const [devices] = useDevices();
  return (
    <>
      <Row id="outputDevice" label={t('settings.item.outputDevice')} hint={canSelectOutput ? null : t('audio.outputUnsupported')}>
        <DeviceSelect value={audio.outputDeviceId} onChange={(v) => set({ outputDeviceId: v })} devices={devices.outputs} kind="out" disabled={!canSelectOutput} />
      </Row>
      <RangeRow id="outputVolume" label={t('settings.item.outputVolume')} value={audio.outputVolume} min={0} max={1} step={0.01} format={percent} onChange={(v) => set({ outputVolume: v })} />
      <RangeRow id="voiceVolume" label={t('settings.item.voiceVolume')} hint={t('audio.voiceVolumeHint')} value={audio.voiceVolume} min={0} max={1} step={0.01} format={percent} onChange={(v) => set({ voiceVolume: v })} />
      <RangeRow id="soundboardVolume" label={t('settings.item.soundboardVolume')} hint={t('audio.soundboardVolumeHint')} value={audio.soundboardVolume} min={0} max={1} step={0.01} format={percent} onChange={(v) => set({ soundboardVolume: v })} />
      <RangeRow id="notificationVolume" label={t('settings.item.notificationVolume')} hint={t('audio.notificationVolumeHint')} value={audio.notificationVolume} min={0} max={1} step={0.01} format={percent} onChange={(v) => set({ notificationVolume: v })} />
      <Row id="testSound" label={t('settings.item.testSound')} hint={t('audio.testSoundHint')}>
        <button type="button" className="btn" onClick={() => playTestSound()}>
          <Play size={14} /> {t('audio.testSound')}
        </button>
      </Row>
    </>
  );
}

export function PerUserSection() {
  const t = useT();
  const userAudio = useSettings((s) => s.settings.userAudio);
  const update = useSettings((s) => s.update);
  const setUser = (uid, patch) => {
    const cur = { volume: 1, muted: false, hideVideo: false, ...userAudio[uid], ...patch };
    const next = { ...userAudio, [uid]: cur };
    if (cur.volume === 1 && !cur.muted && !cur.hideVideo) delete next[uid];
    update({ userAudio: next });
  };
  const forget = (uid) => {
    const next = { ...userAudio };
    delete next[uid];
    update({ userAudio: next });
  };
  const entries = Object.entries(userAudio);
  return (
    <>
      <Row id="perUser" label={t('settings.item.perUser')} hint={t('perUser.hint')} stacked>
        {entries.length === 0 ? (
          <div className="text-[13px] text-dim">{t('perUser.empty')}</div>
        ) : (
          <div className="divide-y divide-line rounded-lg border border-line">
            {entries.map(([uid, u]) => (
              <div key={uid} className="space-y-2 px-3 py-2.5">
                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] text-fg">{u.nick || t('perUser.unknown')}</div>
                    <div className="truncate font-mono text-[11px] text-dim">{uid}</div>
                  </div>
                  <button type="button" className="btn btn-sm" onClick={() => forget(uid)}>
                    <Trash2 size={13} /> {t('perUser.reset')}
                  </button>
                </div>
                <div className="flex items-center gap-3">
                  <span className="w-20 flex-none text-xs text-dim">{t('local.volume')}</span>
                  <Slider value={u.volume ?? 1} min={0} max={2} step={0.05} onChange={(v) => setUser(uid, { volume: v })} label={t('local.volume')} disabled={u.muted} />
                  <span className="w-12 flex-none text-right text-[13px] tabular-nums text-dim">{percent(u.volume ?? 1)}</span>
                </div>
                <div className="flex flex-wrap gap-x-6 gap-y-1.5 text-[13px]">
                  <label className="flex items-center gap-2">
                    <Switch checked={u.muted} onChange={(muted) => setUser(uid, { muted })} /> {t('local.mute')}
                  </label>
                  <label className="flex items-center gap-2">
                    <Switch checked={u.hideVideo} onChange={(hideVideo) => setUser(uid, { hideVideo })} /> {t('local.hideVideo')}
                  </label>
                </div>
              </div>
            ))}
          </div>
        )}
      </Row>
    </>
  );
}
