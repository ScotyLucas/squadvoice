// RNNoise noise suppression on the audio thread (AudioWorklet, 48 kHz mono).
//
// RNNoise works on 480-sample frames (10 ms); the audio thread delivers 128
// samples at a time, so input is collected into frames and the output is
// delayed by one frame (10 ms). Strength mixes the denoised frame with the
// original frame (same samples, so no comb filtering): 1 = fully denoised.
import createRNNWasmModuleSync from '@jitsi/rnnoise-wasm/dist/rnnoise-sync.js';

const FRAME = 480;
const RING = 4096; // output ring buffer (power of two)
const SCALE = 32768; // RNNoise expects 16-bit sample values as floats

class RnnoiseProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.strength = options.processorOptions?.strength ?? 1;
    this.alive = true;
    try {
      this.m = createRNNWasmModuleSync();
      this.st = this.m._rnnoise_create(0);
      this.ptr = this.m._malloc(FRAME * 4);
    } catch (e) {
      this.m = null; // pass the audio through unchanged
      this.port.postMessage({ error: String(e) });
    }
    this.frame = new Float32Array(FRAME);
    this.fill = 0;
    this.out = new Float32Array(RING);
    this.w = FRAME; // one frame of silence = the fixed 10 ms delay
    this.r = 0;
    this.port.onmessage = (e) => {
      if (e.data.strength != null) this.strength = Math.min(1, Math.max(0, e.data.strength));
      if (e.data.destroy) this._destroy();
    };
  }

  _destroy() {
    if (!this.alive) return;
    this.alive = false;
    if (this.m) {
      this.m._free(this.ptr);
      this.m._rnnoise_destroy(this.st);
      this.m = null;
    }
  }

  _processFrame() {
    const f = this.frame;
    const s = this.strength;
    if (this.m && s > 0) {
      const heap = this.m.HEAPF32.subarray(this.ptr >> 2, (this.ptr >> 2) + FRAME);
      for (let i = 0; i < FRAME; i++) heap[i] = f[i] * SCALE;
      this.m._rnnoise_process_frame(this.st, this.ptr, this.ptr);
      // HEAPF32 may have been replaced if memory grew.
      const out = this.m.HEAPF32.subarray(this.ptr >> 2, (this.ptr >> 2) + FRAME);
      for (let i = 0; i < FRAME; i++) {
        this.out[(this.w + i) & (RING - 1)] = (out[i] / SCALE) * s + f[i] * (1 - s);
      }
    } else {
      for (let i = 0; i < FRAME; i++) this.out[(this.w + i) & (RING - 1)] = f[i];
    }
    this.w += FRAME;
  }

  process(inputs, outputs) {
    if (!this.alive) return false;
    const input = inputs[0] && inputs[0][0];
    const output = outputs[0][0];
    const n = output.length;
    for (let i = 0; i < n; i++) {
      this.frame[this.fill++] = input ? input[i] : 0;
      if (this.fill === FRAME) {
        this._processFrame();
        this.fill = 0;
      }
    }
    for (let i = 0; i < n; i++) output[i] = this.out[(this.r + i) & (RING - 1)];
    this.r += n;
    return true;
  }
}

registerProcessor('sv-rnnoise', RnnoiseProcessor);
