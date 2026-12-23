import { useT } from '../i18n/index.jsx';
import { formatShortcut } from '../lib/hotkey.js';
import { LevelMeter } from './LevelMeter.jsx';
import { IconHeadphones, IconHeadphonesOff, IconMic, IconMicOff, IconMoon, IconScreen, IconSettings, IconWarning, IconCamera } from './icons.jsx';

/** Bottom bar: own identity, voice status, mute / deafen / away. */
export function VoiceControls({ self, connected, voice, audio, pttError, pttKeys = [], screen, canShare, onShare, camera, canCamera, onCamera, onMicLevel, onUpdate, onSettings }) {
  const t = useT();
  const muted = !!self?.muted;
  const deafened = !!self?.deafened;
  const away = !!self?.away;

  let status = t('status.idle');
  let warn = false;
  if (connected) {
    if (voice.status === 'unavailable') [status, warn] = [t('voice.unavailable'), true];
    else if (voice.status === 'failed') [status, warn] = [t('voice.failed'), true];
    else if (voice.status !== 'connected') status = t('voice.connecting');
    else if (voice.micError) [status, warn] = [t('voice.noMic'), true];
    else if (self && !self.can_talk) [status, warn] = [t('voice.noTalkPower'), true];
    else if (deafened) status = t('voice.deafened');
    else if (muted) status = t('voice.muted');
    else if (audio.mode === 'ptt') {
      const keys = pttKeys.map(formatShortcut).join(t('voice.pttOr'));
      if (!pttKeys.length) [status, warn] = [t('voice.pttNoKey'), true];
      else if (pttError) [status, warn] = [t('voice.pttError', { key: keys }), true];
      else status = t('voice.pttHint', { key: keys });
    } else status = t(audio.mode === 'continuous' ? 'voice.continuousActive' : 'voice.vadActive');
  }
  const showMeter = connected && voice.status === 'connected' && !voice.micError && !muted && !deafened;

  return (
    <div className="voice-bar">
      <div className="voice-self">
        <span className={`talk-dot big ${voice.transmitting ? 'on' : ''}`} />
        <div className="voice-self-text">
          <div className="voice-nick">{self?.nickname || '—'}</div>
          <div className={`small ${warn ? 'warn-text' : 'muted'}`}>
            {warn && <IconWarning className="inline-icon" />} {status}
          </div>
        </div>
        {showMeter && <LevelMeter className="mini" subscribe={onMicLevel} threshold={audio.mode === 'vad' ? audio.vadThreshold : null} />}
      </div>
      <span className="spacer" />
      {screen.sharing && <span className="sharing-pill">{t('screen.youShare')}</span>}
      {canCamera && (
        <button
          className={`icon-btn ${camera.sharing ? 'sharing' : ''}`}
          disabled={!connected || voice.status !== 'connected' || camera.starting}
          title={camera.sharing ? t('camera.stop') : t('camera.start')}
          onClick={onCamera}
        >
          <IconCamera />
        </button>
      )}
      {canShare && (
        <button
          className={`icon-btn ${screen.sharing ? 'sharing' : ''}`}
          disabled={!connected || voice.status !== 'connected' || screen.starting}
          title={screen.sharing ? t('screen.stop') : t('screen.start')}
          onClick={onShare}
        >
          <IconScreen />
        </button>
      )}
      <button className={`icon-btn ${muted ? 'toggled' : ''}`} disabled={!connected} title={muted ? t('voice.unmute') : t('voice.mute')} onClick={() => onUpdate({ muted: !muted })}>
        {muted ? <IconMicOff /> : <IconMic />}
      </button>
      <button className={`icon-btn ${deafened ? 'toggled' : ''}`} disabled={!connected} title={deafened ? t('voice.undeafen') : t('voice.deafen')} onClick={() => onUpdate({ deafened: !deafened })}>
        {deafened ? <IconHeadphonesOff /> : <IconHeadphones />}
      </button>
      <button className={`icon-btn ${away ? 'toggled away' : ''}`} disabled={!connected} title={t('voice.away')} onClick={() => onUpdate({ away: !away })}>
        <IconMoon />
      </button>
      <button className="icon-btn" title={t('menu.settings')} onClick={onSettings}>
        <IconSettings />
      </button>
    </div>
  );
}
