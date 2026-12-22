// Audio devices, microphone capture and level metering.

export const DEFAULT_AUDIO = {
  inputDeviceId: '',
  outputDeviceId: '',
  mode: 'vad', // 'vad' (voice activation) | 'ptt' (push-to-talk)
  vadThreshold: -50, // dBFS
  pttKey: '',
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  outputVolume: 1,
};

export function audioSettings(settings) {
  return { ...DEFAULT_AUDIO, ...(settings?.audio || {}) };
}

/** Lists audio devices. Labels are empty until microphone permission was granted once. */
export async function listDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return { inputs: [], outputs: [], cameras: [] };
  const all = await navigator.mediaDevices.enumerateDevices();
  const pick = (kind) => all.filter((d) => d.kind === kind && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
  return { inputs: pick('audioinput'), outputs: pick('audiooutput'), cameras: pick('videoinput') };
}

/** True if this webview can route playback to a chosen output device. */
export const canSelectOutput = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;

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

/**
 * Measures the level of a track on the audio thread. onLevel(dB) is called
 * every ~20 ms. The track is cloned, so disabling the sent track (mute / PTT
 * released) does not silence the meter or voice activation.
 */
export class LevelMonitor {
  constructor(onLevel) {
    this.onLevel = onLevel;
    this.ctx = null;
    this.source = null;
    this.node = null;
    this.track = null;
  }

  async start(track) {
    if (!this.ctx) {
      this.ctx = new AudioContext({ latencyHint: 'interactive' });
      await this.ctx.audioWorklet.addModule('/level-worklet.js');
      this.node = new AudioWorkletNode(this.ctx, 'sv-level', { numberOfInputs: 1, numberOfOutputs: 1 });
      this.node.port.onmessage = (e) => this.onLevel(e.data);
      // A silent sink keeps the graph pulling audio through the worklet.
      const sink = this.ctx.createGain();
      sink.gain.value = 0;
      this.node.connect(sink).connect(this.ctx.destination);
    }
    this.setTrack(track);
    if (this.ctx.state === 'suspended') await this.ctx.resume().catch(() => {});
  }

  setTrack(track) {
    if (!this.ctx) return;
    this.source?.disconnect();
    this.track?.stop();
    this.source = null;
    this.track = null;
    if (!track) return;
    this.track = track.clone();
    this.track.enabled = true;
    this.source = this.ctx.createMediaStreamSource(new MediaStream([this.track]));
    this.source.connect(this.node);
  }

  stop() {
    this.source?.disconnect();
    this.track?.stop();
    this.node?.port.close();
    this.ctx?.close().catch(() => {});
    this.ctx = this.source = this.node = this.track = null;
  }
}
