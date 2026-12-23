// Call sounds on the notification bus: ringing (incoming), ringback
// (outgoing, while the friend's app rings).
import { audioContext, output } from '../audio/index.js';

function tone(c, bus, freq, at, dur, level) {
  const o = c.createOscillator();
  const env = c.createGain();
  o.type = 'sine';
  o.frequency.value = freq;
  env.gain.setValueAtTime(0, at);
  env.gain.linearRampToValueAtTime(level, at + 0.02);
  env.gain.setValueAtTime(level, at + dur - 0.05);
  env.gain.linearRampToValueAtTime(0, at + dur);
  o.connect(env).connect(bus);
  o.start(at);
  o.stop(at + dur + 0.02);
  o.onended = () => env.disconnect();
}

const PATTERNS = {
  // Two short rising chimes every 2 s.
  incoming: { every: 2000, play: (c, bus, t) => [[660, 0], [880, 0.18], [660, 0.5], [880, 0.68]].forEach(([f, dt]) => tone(c, bus, f, t + dt, 0.16, 0.35)) },
  // A soft long tone every 3 s.
  outgoing: { every: 3000, play: (c, bus, t) => tone(c, bus, 440, t, 1.0, 0.12) },
};

class Ringtone {
  start(kind) {
    this.stop();
    const p = PATTERNS[kind];
    let c;
    try {
      c = audioContext();
    } catch (e) {
      console.warn('ringtone', e);
      return;
    }
    if (c.state !== 'running') c.resume().catch(() => {});
    const run = () => {
      try {
        p.play(c, output().notifications, c.currentTime + 0.02);
      } catch (e) {
        console.warn('ringtone', e);
      }
    };
    run();
    this.timer = setInterval(run, p.every);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }
}

export const ringtone = new Ringtone();
