// The app's single AudioContext and its output side:
//
//   speaker gain (per user, 0..2) ─┐
//                                  ├─ voices ───────┐
//   soundboard (phase D) ──────────── soundboard ───┼─ master ─ destination (output device)
//   notification / test sounds ────── notifications ┘
//
// Deafen silences voices and soundboard, not notifications.
import rnnoiseWorklet from './rnnoise.worklet.js?worker&url';
import levelWorklet from './level.worklet.js?worker&url';

let ctx = null;
let worklets = null;
let out = null;
let levels = { outputVolume: 1, voiceVolume: 1, soundboardVolume: 0.8, notificationVolume: 0.6 };
let deafened = false;
let sinkId = '';

/** The shared AudioContext (48 kHz: RNNoise and Opus both run at 48 kHz). */
export function audioContext() {
  if (ctx) return ctx;
  ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
  // Autoplay rules may start the context suspended: resume on the first input.
  const resume = () => {
    if (ctx.state !== 'running') ctx.resume().catch(() => {});
  };
  ['pointerdown', 'keydown'].forEach((ev) => window.addEventListener(ev, resume, true));
  ctx.addEventListener('statechange', () => {
    if (ctx.state === 'suspended') resume();
  });
  resume();
  return ctx;
}

/** Loads the audio-thread processors once. */
export function loadWorklets() {
  const c = audioContext();
  worklets ||= Promise.all([c.audioWorklet.addModule(rnnoiseWorklet), c.audioWorklet.addModule(levelWorklet)]);
  return worklets;
}

/** The output buses (created on first use). */
export function output() {
  if (out) return out;
  const c = audioContext();
  const g = () => c.createGain();
  out = { master: g(), voices: g(), soundboard: g(), notifications: g() };
  out.voices.connect(out.master);
  out.soundboard.connect(out.master);
  out.notifications.connect(out.master);
  out.master.connect(c.destination);
  applyLevels();
  return out;
}

function ramp(param, v) {
  param.setTargetAtTime(v, audioContext().currentTime, 0.015);
}

function applyLevels() {
  if (!out) return;
  ramp(out.master.gain, levels.outputVolume ?? 1);
  ramp(out.voices.gain, deafened ? 0 : (levels.voiceVolume ?? 1));
  ramp(out.soundboard.gain, deafened ? 0 : (levels.soundboardVolume ?? 0.8));
  ramp(out.notifications.gain, levels.notificationVolume ?? 0.6);
}

/** Master / voices / soundboard / notification volumes (audio settings). */
export function setOutputLevels(audio) {
  levels = { ...levels, ...audio };
  applyLevels();
}

export function setDeafened(b) {
  deafened = !!b;
  applyLevels();
}

/** Routes all playback to an output device ('' = system default). */
export async function setOutputDevice(id) {
  id = id || '';
  if (id === sinkId) return;
  sinkId = id;
  const c = audioContext();
  if (c.setSinkId) await c.setSinkId(id).catch((e) => console.warn('setSinkId', e));
}

/** A short two-tone chime on the notification bus ("Play test sound"). */
export async function playTestSound() {
  const c = audioContext();
  if (c.state !== 'running') await c.resume().catch(() => {});
  const bus = output().notifications;
  const t0 = c.currentTime + 0.02;
  [
    [660, 0],
    [880, 0.16],
  ].forEach(([f, dt]) => {
    const o = c.createOscillator();
    const env = c.createGain();
    o.type = 'sine';
    o.frequency.value = f;
    env.gain.setValueAtTime(0, t0 + dt);
    env.gain.linearRampToValueAtTime(0.5, t0 + dt + 0.015);
    env.gain.exponentialRampToValueAtTime(0.001, t0 + dt + 0.45);
    o.connect(env).connect(bus);
    o.start(t0 + dt);
    o.stop(t0 + dt + 0.5);
    o.onended = () => env.disconnect();
  });
}
