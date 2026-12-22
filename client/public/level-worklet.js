// Audio-thread level meter: posts the RMS level (dBFS) of the input every
// ~20 ms. Runs in an AudioWorklet so it is not throttled when the window is
// minimised (voice activation must keep working in the background).
class LevelProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.sum = 0;
    this.count = 0;
    this.window = Math.round(sampleRate / 50);
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) this.sum += ch[i] * ch[i];
      this.count += ch.length;
    }
    if (this.count >= this.window) {
      const rms = Math.sqrt(this.sum / this.count);
      this.port.postMessage(rms > 1e-5 ? 20 * Math.log10(rms) : -100);
      this.sum = 0;
      this.count = 0;
    }
    return true;
  }
}

registerProcessor('sv-level', LevelProcessor);
