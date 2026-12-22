// Microphone pipeline (Web Audio, on the shared 48 kHz context):
//
//   mic ─ input ─ [RNNoise] ─ gain ─┬─ level (meter + voice activation)
//                                   ├─ gate (open while transmitting) ─ mixer ─ track (sent)
//                                   └─ loopback (mic test) ─ master
//
// The sent track never changes: switching the device or the processing only
// swaps the source, so no WebRTC renegotiation or replaceTrack is needed.
// The mixer is where the soundboard joins in (phase D).
import { captureMic, dbToGain } from './devices.js';
import { audioContext, loadWorklets, output } from './engine.js';

const CAPTURE_KEYS = ['inputDeviceId', 'echoCancellation', 'noiseSuppression', 'autoGainControl'];

export class MicPipeline {
  /**
   * @param {object} audio audio settings
   * @param {object} o
   * @param {(db:number) => void} [o.onLevel] level after processing, ~50/s
   * @param {(err:string|null) => void} [o.onMicError]
   */
  constructor(audio, { onLevel, onMicError } = {}) {
    this.audio = { ...audio };
    this.onLevel = onLevel || (() => {});
    this.onMicError = onMicError || (() => {});
    this.stream = null;
    this.source = null;
    this.ns = null;
    this.closed = false;
    this.capturing = null;
  }

  /** Builds the graph and opens the microphone. Throws only if Web Audio fails. */
  async start() {
    const c = audioContext();
    await loadWorklets();
    if (this.closed) return;
    this.input = c.createGain();
    this.gain = c.createGain();
    this.gain.gain.value = dbToGain(this.audio.inputGain);
    this.level = new AudioWorkletNode(c, 'sv-level', { numberOfInputs: 1, numberOfOutputs: 1 });
    this.level.port.onmessage = (e) => this.onLevel(e.data);
    this.levelSink = c.createGain();
    this.levelSink.gain.value = 0; // keeps the meter pulled by the graph
    this.level.connect(this.levelSink).connect(c.destination);
    this.gate = c.createGain();
    this.gate.gain.value = 0;
    this.mixer = c.createGain();
    this.dest = c.createMediaStreamDestination();
    this.dest.channelCount = 1;
    this.loop = c.createGain();
    this.loop.gain.value = 0;

    this.gain.connect(this.level);
    this.gain.connect(this.gate);
    this.gain.connect(this.loop);
    this.gate.connect(this.mixer);
    this.mixer.connect(this.dest);
    this.loop.connect(output().master);
    this._linkProcessing();
    await this._capture();
  }

  /** The track to send (silence until the gate opens). */
  get track() {
    return this.dest?.stream.getAudioTracks()[0] || null;
  }

  /** The MediaStream holding the sent track. */
  get outStream() {
    return this.dest?.stream || null;
  }

  /** input → [RNNoise] → gain, rebuilt when RNNoise is switched on or off. */
  _linkProcessing() {
    const c = audioContext();
    this.input.disconnect();
    if (this.ns) {
      this.ns.port.postMessage({ destroy: true });
      this.ns.disconnect();
      this.ns = null;
    }
    if (this.audio.rnnoise) {
      try {
        this.ns = new AudioWorkletNode(c, 'sv-rnnoise', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
          channelCountMode: 'explicit',
          outputChannelCount: [1],
          processorOptions: { strength: (this.audio.rnnoiseStrength ?? 100) / 100 },
        });
        this.ns.port.onmessage = (e) => e.data?.error && console.warn('rnnoise', e.data.error);
        this.input.connect(this.ns).connect(this.gain);
        return;
      } catch (e) {
        console.warn('rnnoise unavailable', e);
        this.ns = null;
      }
    }
    this.input.connect(this.gain);
  }

  async _capture() {
    const run = async () => {
      let stream;
      try {
        stream = await captureMic(this.audio);
      } catch (e) {
        this.onMicError(e.name || String(e));
        return;
      }
      if (this.closed) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this._dropSource();
      this.stream = stream;
      const track = stream.getAudioTracks()[0];
      if (track) track.onended = () => this.onMicError('NotReadableError');
      this.source = audioContext().createMediaStreamSource(stream);
      this.source.connect(this.input);
      this.onMicError(null);
    };
    // Serialise recaptures (fast device switching).
    this.capturing = (this.capturing || Promise.resolve()).then(run, run);
    return this.capturing;
  }

  _dropSource() {
    this.source?.disconnect();
    this.source = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }

  /** Applies changed settings live. */
  async apply(audio) {
    const prev = this.audio;
    this.audio = { ...audio };
    if (this.closed || !this.gain) return;
    const now = audioContext().currentTime;
    if (prev.inputGain !== audio.inputGain) this.gain.gain.setTargetAtTime(dbToGain(audio.inputGain), now, 0.02);
    if (!!prev.rnnoise !== !!audio.rnnoise) this._linkProcessing();
    else if (this.ns && prev.rnnoiseStrength !== audio.rnnoiseStrength) {
      this.ns.port.postMessage({ strength: (audio.rnnoiseStrength ?? 100) / 100 });
    }
    if (CAPTURE_KEYS.some((k) => prev[k] !== audio[k])) await this._capture();
  }

  /** Opens / closes the transmit gate (short ramp, no clicks). */
  setOpen(open) {
    if (!this.gate) return;
    this.gate.gain.setTargetAtTime(open ? 1 : 0, audioContext().currentTime, 0.005);
  }

  /** "Test microphone": hear yourself (after processing). */
  setLoopback(on) {
    if (!this.loop) return;
    this.loop.gain.setTargetAtTime(on ? 1 : 0, audioContext().currentTime, 0.01);
  }

  stop() {
    if (this.closed) return;
    this.closed = true;
    this._dropSource();
    if (!this.gain) return;
    this.ns?.port.postMessage({ destroy: true });
    for (const n of [this.input, this.ns, this.gain, this.level, this.levelSink, this.gate, this.mixer, this.loop]) n?.disconnect();
    this.level.port.close();
    this.dest.stream.getTracks().forEach((t) => t.stop());
  }
}
