// Private call UI: the call panel (status, videos, controls) and the
// incoming call popup.
import { useEffect, useRef, useState } from 'react';
import { Phone, PhoneOff } from 'lucide-react';
import { useT } from '../i18n/index.jsx';
import { Slider } from '../ui/index.jsx';
import { IconCamera, IconHeadphones, IconHeadphonesOff, IconMic, IconMicOff, IconScreen, IconFullscreen } from './icons.jsx';
import { formatDuration, friendName } from './FriendsPanel.jsx';

function Video({ stream, track, mirror, className = '', contain }) {
  const el = useRef(null);
  useEffect(() => {
    if (!el.current) return;
    el.current.srcObject = stream || (track ? new MediaStream([track]) : null);
    el.current.play?.().catch(() => {});
  }, [stream, track]);
  return <video ref={el} autoPlay playsInline muted className={`bg-black ${contain ? 'object-contain' : 'object-cover'} ${mirror ? '-scale-x-100' : ''} ${className}`} />;
}

function useNow(active) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

export function callStatusText(t, cs, now) {
  if (cs.phase === 'ringing') return t(cs.outgoing ? 'call.ringingOut' : 'call.ringingIn');
  if (cs.phase === 'connecting') return t('call.connecting');
  if (cs.phase === 'connected') return formatDuration(now - cs.startedAt);
  return t('call.ended.' + (cs.endReason || 'hangup'));
}

/**
 * @param cs     call state (friends snapshot .call)
 * @param call   the PrivateCall (controls), null once ended
 * @param friend the friend record
 */
export function CallPanel({ cs, call, friend, onHangup, onShareScreen, onCamera, canVideo }) {
  const t = useT();
  const now = useNow(cs.phase === 'connected');
  const box = useRef(null);
  const [volume, setVolume] = useState(cs.volume);
  const remote = call?.remoteVideos() || { camera: null, screen: null };
  const live = cs.phase === 'connected' || cs.phase === 'connecting';
  const big = remote.screen || remote.camera;
  const small = remote.screen && remote.camera ? remote.camera : null;
  const localCam = cs.camera ? call?.localTrack('camera') : null;
  const status = callStatusText(t, cs, now);
  const name = friendName(friend);

  return (
    <div ref={box} className="relative flex h-full min-h-0 flex-col bg-bg">
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {big ? (
          <Video stream={big} contain className="absolute inset-0 h-full w-full" />
        ) : (
          <div className="grid h-full place-items-center">
            <div className="flex flex-col items-center gap-3 text-center">
              <div
                className={`grid size-20 place-items-center rounded-full bg-bg3 text-2xl font-semibold text-fg transition-shadow ${
                  cs.remote.speaking && !cs.remote.muted ? 'shadow-[0_0_0_3px_var(--accent)]' : ''
                }`}
              >
                {name.slice(0, 1).toUpperCase()}
              </div>
              <div>
                <div className="text-[15px] font-semibold text-fg">{name}</div>
                <div className={`text-[13px] tabular-nums ${cs.phase === 'ended' && cs.endReason !== 'hangup' && cs.endReason !== 'remote' ? 'text-danger' : 'text-dim'}`}>{status}</div>
                {cs.phase === 'ended' && cs.endReason === 'failed' && <div className="mt-1 max-w-72 text-[12px] text-dim">{t('call.failedHint')}</div>}
                {live && (cs.remote.muted || cs.remote.deafened) && (
                  <div className="mt-1 text-[12px] text-dim">{t(cs.remote.deafened ? 'call.remoteDeafened' : 'call.remoteMuted', { name })}</div>
                )}
              </div>
            </div>
          </div>
        )}
        {big && (
          <div className="absolute left-2 top-2 rounded bg-black/60 px-2 py-0.5 text-[12px] text-white tabular-nums">
            {name} · {status}
          </div>
        )}
        <div className="absolute bottom-2 right-2 flex gap-2">
          {small && <Video stream={small} className="h-24 w-36 rounded-md border border-line" />}
          {localCam && <Video track={localCam} mirror className="h-24 w-36 rounded-md border border-accent-dim" />}
        </div>
        {big && (
          <button type="button" className="icon-btn absolute right-2 top-2 bg-black/50 text-white" title={t('screen.fullscreen')} onClick={() => box.current?.requestFullscreen?.()}>
            <IconFullscreen />
          </button>
        )}
      </div>
      <div className="flex flex-none flex-wrap items-center justify-center gap-2 border-t border-line px-3 py-2">
        {cs.error && <span className="mr-2 text-[12px] text-danger">{cs.error}</span>}
        <button
          className={`icon-btn ${cs.muted ? 'toggled' : ''}`}
          disabled={!live}
          title={cs.muted ? t('voice.unmute') : t('voice.mute')}
          onClick={() => call?.setMuted(!cs.muted)}
        >
          {cs.muted ? <IconMicOff /> : <IconMic />}
        </button>
        <button
          className={`icon-btn ${cs.deafened ? 'toggled' : ''}`}
          disabled={!live}
          title={cs.deafened ? t('voice.undeafen') : t('voice.deafen')}
          onClick={() => call?.setDeafened(!cs.deafened)}
        >
          {cs.deafened ? <IconHeadphonesOff /> : <IconHeadphones />}
        </button>
        {canVideo && (
          <>
            <button className={`icon-btn ${cs.camera ? 'sharing' : ''}`} disabled={cs.phase !== 'connected'} title={cs.camera ? t('camera.stop') : t('camera.start')} onClick={onCamera}>
              <IconCamera />
            </button>
            <button className={`icon-btn ${cs.screen ? 'sharing' : ''}`} disabled={cs.phase !== 'connected'} title={cs.screen ? t('screen.stop') : t('screen.start')} onClick={onShareScreen}>
              <IconScreen />
            </button>
          </>
        )}
        <div className="flex w-36 items-center gap-2" title={t('call.volume', { name })}>
          <Slider
            value={volume}
            min={0}
            max={2}
            step={0.05}
            label={t('call.volume', { name })}
            disabled={!live}
            onChange={(v) => {
              setVolume(v);
              call?.setVolume(v);
            }}
          />
          <span className="w-9 text-right text-[11px] tabular-nums text-dim">{Math.round(volume * 100)}%</span>
        </div>
        {cs.phase !== 'ended' && (
          <button type="button" className="btn btn-sm !border-danger !bg-danger !text-white hover:opacity-90" onClick={onHangup}>
            <PhoneOff size={14} /> {t(cs.phase === 'ringing' && cs.outgoing ? 'call.cancel' : 'call.hangup')}
          </button>
        )}
      </div>
    </div>
  );
}

/** Popup for an incoming call (top right, over everything). */
export function IncomingCall({ friend, onAccept, onReject }) {
  const t = useT();
  return (
    <div role="alertdialog" aria-label={t('call.incoming', { name: friendName(friend) })} className="fixed right-4 top-14 z-50 w-72 rounded-lg border border-line bg-bg2 p-4 shadow-2xl">
      <div className="mb-3 flex items-center gap-3">
        <div className="grid size-10 flex-none animate-pulse place-items-center rounded-full bg-accent text-accent-ink">
          <Phone size={18} />
        </div>
        <div className="min-w-0">
          <div className="truncate text-[14px] font-semibold text-fg">{friendName(friend)}</div>
          <div className="text-[12px] text-dim">{t('call.ringingIn')}</div>
        </div>
      </div>
      <div className="flex gap-2">
        <button type="button" className="btn btn-primary flex-1 justify-center" onClick={onAccept} autoFocus>
          <Phone size={14} /> {t('call.accept')}
        </button>
        <button type="button" className="btn flex-1 justify-center !text-danger" onClick={onReject}>
          <PhoneOff size={14} /> {t('call.decline')}
        </button>
      </div>
    </div>
  );
}
