import { useCallback, useEffect, useRef, useState } from 'react';
import { useT } from '../i18n/index.jsx';
import { LevelMonitor, canSelectOutput, captureMic, listDevices } from '../lib/audio.js';
import { formatShortcut, shortcutFromEvent } from '../lib/hotkey.js';
import { LevelMeter } from './LevelMeter.jsx';

/**
 * Audio tab: devices, input processing, voice activation threshold (with a
 * live level meter from a private test capture) and the push-to-talk key.
 */
export function AudioSettings({ audio, onAudio, video = {}, onVideo, pttError }) {
  const t = useT();
  const [devices, setDevices] = useState({ inputs: [], outputs: [], cameras: [] });
  const [micError, setMicError] = useState('');
  const [listening, setListening] = useState(false);
  const listeners = useRef(new Set());
  const subscribe = useCallback((fn) => {
    listeners.current.add(fn);
    return () => listeners.current.delete(fn);
  }, []);

  // Private microphone test; restarted when the device or processing changes.
  const { inputDeviceId, echoCancellation, noiseSuppression, autoGainControl } = audio;
  useEffect(() => {
    let cancelled = false;
    let stream = null;
    const monitor = new LevelMonitor((db) => listeners.current.forEach((fn) => fn(db)));
    (async () => {
      try {
        stream = await captureMic({ inputDeviceId, echoCancellation, noiseSuppression, autoGainControl });
        if (cancelled) return;
        setMicError('');
        await monitor.start(stream.getAudioTracks()[0]);
        // Labels become available once permission was granted.
        setDevices(await listDevices());
      } catch (e) {
        if (!cancelled) setMicError(e.name || String(e));
      }
    })();
    return () => {
      cancelled = true;
      monitor.stop();
      stream?.getTracks().forEach((tr) => tr.stop());
    };
  }, [inputDeviceId, echoCancellation, noiseSuppression, autoGainControl]);

  useEffect(() => {
    const refresh = () => listDevices().then(setDevices).catch(() => {});
    refresh();
    navigator.mediaDevices?.addEventListener?.('devicechange', refresh);
    return () => navigator.mediaDevices?.removeEventListener?.('devicechange', refresh);
  }, []);

  // Push-to-talk key capture: the next key (with modifiers) becomes the hotkey.
  useEffect(() => {
    if (!listening) return;
    const onKey = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.code === 'Escape') {
        setListening(false);
        return;
      }
      const s = shortcutFromEvent(e);
      if (!s) return; // only modifiers so far
      setListening(false);
      onAudio({ pttKey: s });
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [listening, onAudio]);

  const deviceLabel = (d, i, kind) => d.label || `${t(kind === 'in' ? 'audio.inputN' : 'audio.outputN')} ${i + 1}`;

  return (
    <div className="form">
      <div className="form-grid">
        <label className="field">
          <span>{t('audio.input')}</span>
          <select value={audio.inputDeviceId} onChange={(e) => onAudio({ inputDeviceId: e.target.value })}>
            <option value="">{t('audio.systemDefault')}</option>
            {devices.inputs.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{deviceLabel(d, i, 'in')}</option>)}
          </select>
        </label>
        <label className="field">
          <span>{t('audio.output')}</span>
          <select value={audio.outputDeviceId} disabled={!canSelectOutput} onChange={(e) => onAudio({ outputDeviceId: e.target.value })}>
            <option value="">{t('audio.systemDefault')}</option>
            {devices.outputs.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{deviceLabel(d, i, 'out')}</option>)}
          </select>
        </label>
      </div>
      {micError && <div className="form-error small">{t('audio.micError', { error: micError })}</div>}

      <label className="field">
        <span>{t('audio.outputVolume', { value: Math.round((audio.outputVolume ?? 1) * 100) })}</span>
        <input type="range" min="0" max="1" step="0.01" value={audio.outputVolume ?? 1} onChange={(e) => onAudio({ outputVolume: Number(e.target.value) })} />
      </label>

      <div className="field">
        <span>{t('audio.mode')}</span>
        <div className="segmented">
          <button className={audio.mode === 'vad' ? 'active' : ''} onClick={() => onAudio({ mode: 'vad' })}>{t('audio.modeVad')}</button>
          <button className={audio.mode === 'ptt' ? 'active' : ''} onClick={() => onAudio({ mode: 'ptt' })}>{t('audio.modePtt')}</button>
        </div>
      </div>

      {audio.mode === 'vad' ? (
        <div className="field threshold-row">
          <span>{t('audio.threshold', { value: audio.vadThreshold })}</span>
          <LevelMeter subscribe={subscribe} threshold={audio.vadThreshold} />
          <input type="range" min="-70" max="0" step="1" value={audio.vadThreshold} onChange={(e) => onAudio({ vadThreshold: Number(e.target.value) })} />
          <small>{t('audio.thresholdHint')}</small>
        </div>
      ) : (
        <div className="field">
          <span>{t('audio.pttKey')}</span>
          <div className="key-capture">
            <button className={`btn ${listening ? 'listening' : ''}`} onClick={() => setListening((l) => !l)}>
              {listening ? t('audio.pressKey') : audio.pttKey ? formatShortcut(audio.pttKey) : t('audio.setKey')}
            </button>
            {audio.pttKey && !listening && <button className="btn" onClick={() => onAudio({ pttKey: '' })}>{t('audio.clearKey')}</button>}
          </div>
          {pttError ? <small className="form-error">{t('audio.pttRegisterError', { error: pttError })}</small> : <small>{t('audio.pttHint')}</small>}
          <LevelMeter subscribe={subscribe} />
        </div>
      )}

      {onVideo && (
        <label className="field">
          <span>{t('camera.device')}</span>
          <select value={video.cameraDeviceId || ''} onChange={(e) => onVideo({ cameraDeviceId: e.target.value })}>
            <option value="">{t('audio.systemDefault')}</option>
            {devices.cameras.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || `${t('camera.device')} ${i + 1}`}</option>)}
          </select>
        </label>
      )}

      <div className="section-label">{t('audio.processing')}</div>
      <label className="check"><input type="checkbox" checked={audio.echoCancellation} onChange={(e) => onAudio({ echoCancellation: e.target.checked })} /> {t('audio.echoCancellation')}</label>
      <label className="check"><input type="checkbox" checked={audio.noiseSuppression} onChange={(e) => onAudio({ noiseSuppression: e.target.checked })} /> {t('audio.noiseSuppression')}</label>
      <label className="check"><input type="checkbox" checked={audio.autoGainControl} onChange={(e) => onAudio({ autoGainControl: e.target.checked })} /> {t('audio.autoGainControl')}</label>
    </div>
  );
}
