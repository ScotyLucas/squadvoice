import { useEffect, useRef, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useT } from '../i18n/index.jsx';
import { isTauri } from '../lib/platform.js';
import { SCREEN_PRESETS } from '../lib/voice.js';
import { Dialog } from './Dialog.jsx';
import { IconCamera, IconClose, IconFullscreen, IconScreen } from './icons.jsx';

const NO_PICTURE_KEYFRAME_MS = 2500;

/** Viewer for one screen share or camera; replaces the chat panel while open. */
export function ScreenShareView({ state, watch, onClose, onQuality, onKeyframe }) {
  const t = useT();
  const { kind, clientId } = watch;
  const sharer = state.clients[clientId];
  const stream = state.videoStreams[`${kind}:${clientId}`];
  const video = useRef(null);
  const box = useRef(null);
  const [size, setSize] = useState(null);
  const [full, setFull] = useState(false);

  useEffect(() => {
    const v = video.current;
    if (!v) return;
    v.srcObject = stream || null;
    setSize(null);
    if (stream) v.play().catch(() => {});
  }, [stream]);

  // No picture yet (e.g. a keyframe got lost): ask the sharer for one.
  useEffect(() => {
    if (!stream) return;
    const id = setInterval(() => {
      if (!video.current?.videoWidth) onKeyframe(kind, clientId);
    }, NO_PICTURE_KEYFRAME_MS);
    return () => clearInterval(id);
  }, [stream, kind, clientId, onKeyframe]);

  // Fullscreen = the element fills the screen; in the app the window too.
  useEffect(() => {
    const onChange = () => {
      const on = document.fullscreenElement === box.current;
      setFull(on);
      if (isTauri) getCurrentWindow().setFullscreen(on).catch(() => {});
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);
  const toggleFull = () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else box.current?.requestFullscreen().catch(() => {});
  };

  return (
    <div className="screen-view">
      <header className="chat-header">
        {kind === 'camera' ? <IconCamera /> : <IconScreen />}
        <span className="chat-title">{t(kind === 'camera' ? 'camera.viewTitle' : 'screen.viewTitle', { nick: sharer?.nickname || '?' })}</span>
        {size && <span className="muted small">{size}</span>}
        <span className="spacer" />
        <label className="screen-quality">
          <span className="muted small">{t('screen.quality')}</span>
          <select value={watch.quality} onChange={(e) => onQuality(e.target.value)}>
            {['auto', 'high', 'medium', 'low'].map((q) => <option key={q} value={q}>{t('screen.q.' + q)}</option>)}
          </select>
        </label>
        <button className="icon-btn" title={t('screen.fullscreen')} onClick={toggleFull}><IconFullscreen /></button>
        <button className="icon-btn" title={t('screen.close')} onClick={onClose}><IconClose /></button>
      </header>
      <div className={`screen-stage ${full ? 'full' : ''}`} ref={box} onDoubleClick={toggleFull}>
        <video
          ref={video}
          autoPlay
          muted
          playsInline
          onResize={(e) => setSize(`${e.currentTarget.videoWidth}×${e.currentTarget.videoHeight}`)}
        />
        {!size && <div className="screen-wait muted">{t('screen.waiting')}</div>}
      </div>
    </div>
  );
}

/** Small mirrored preview of the own camera (bottom right). */
export function CameraPreview({ stream, onStop }) {
  const t = useT();
  const v = useRef(null);
  useEffect(() => {
    if (v.current) v.current.srcObject = stream || null;
  }, [stream]);
  if (!stream) return null;
  return (
    <div className="camera-preview" title={t('camera.preview')}>
      <video ref={v} autoPlay muted playsInline />
      <button className="icon-btn" title={t('camera.stop')} onClick={onStop}><IconClose /></button>
    </div>
  );
}

/** Asks for the share preset; the click on "Start" opens the system picker. */
export function ShareDialog({ preset, onPreset, onStart, onClose }) {
  const t = useT();
  return (
    <Dialog
      title={t('screen.startTitle')}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>{t('connect.cancel')}</button>
          <button className="btn btn-primary" onClick={() => onStart(preset)}>{t('screen.start')}</button>
        </>
      }
    >
      <div className="preset-list">
        {Object.entries(SCREEN_PRESETS).map(([id, p]) => (
          <label key={id} className={`preset ${preset === id ? 'active' : ''}`}>
            <input type="radio" name="preset" checked={preset === id} onChange={() => onPreset(id)} />
            <div>
              <div className="preset-title">{t('screen.preset.' + id)}</div>
              <div className="muted small">{t('screen.preset.' + id + 'Hint', { fps: p.fps })}</div>
            </div>
          </label>
        ))}
      </div>
      <p className="muted small">{t('screen.startHint')}</p>
    </Dialog>
  );
}
