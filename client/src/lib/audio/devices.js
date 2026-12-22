// Audio settings, devices and microphone capture.

export const DEFAULT_AUDIO = {
  inputDeviceId: '',
  outputDeviceId: '',
  mode: 'vad', // 'vad' (voice activation) | 'ptt' (push-to-talk) | 'continuous'
  vadThreshold: -50, // dBFS, measured after noise suppression and gain
  pttKey: '',
  inputGain: 0, // dB, -20..+20
  rnnoise: true, // RNNoise noise suppression (WASM)
  rnnoiseStrength: 100, // percent
  echoCancellation: true,
  noiseSuppression: false, // the browser's built-in suppression
  autoGainControl: true,
  outputVolume: 1, // master, 0..1
  voiceVolume: 1, // other people's voices, 0..1
  soundboardVolume: 0.8,
  notificationVolume: 0.6,
};

export function audioSettings(settings) {
  return { ...DEFAULT_AUDIO, ...(settings?.audio || {}) };
}

export const dbToGain = (db) => Math.pow(10, (db || 0) / 20);

/** Lists audio devices. Labels are empty until microphone permission was granted once. */
export async function listDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return { inputs: [], outputs: [], cameras: [] };
  const all = await navigator.mediaDevices.enumerateDevices();
  const pick = (kind) => all.filter((d) => d.kind === kind && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
  return { inputs: pick('audioinput'), outputs: pick('audiooutput'), cameras: pick('videoinput') };
}

/** True if this webview can route playback to a chosen output device. */
export const canSelectOutput =
  (typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype) ||
  (typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype);

/**
 * Opens the microphone. Falls back to the default device if the saved one is
 * gone (unplugged headset).
 */
export async function captureMic(a) {
  const constraints = (deviceId) => ({
    audio: {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      echoCancellation: a.echoCancellation,
      noiseSuppression: a.noiseSuppression,
      autoGainControl: a.autoGainControl,
      channelCount: 1,
    },
    video: false,
  });
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('microphone access is not available');
  try {
    return await navigator.mediaDevices.getUserMedia(constraints(a.inputDeviceId));
  } catch (e) {
    if (a.inputDeviceId && (e.name === 'OverconstrainedError' || e.name === 'NotFoundError')) {
      return navigator.mediaDevices.getUserMedia(constraints(''));
    }
    throw e;
  }
}

/** dBFS (-100..0) → 0..1 for meters, showing the useful -70..0 dB range. */
export function levelToFraction(db) {
  return Math.min(1, Math.max(0, (db + 70) / 70));
}
