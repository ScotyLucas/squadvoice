// A private 1:1 call: one RTCPeerConnection straight to the friend (no
// server), set up through Nostr signaling (friends.js).
//
// - ICE through public STUN servers. There is no TURN relay: behind strict
//   NAT / CGNAT on both sides the connection can fail ("failed").
// - The offerer creates three transceivers in a fixed order: audio, camera,
//   screen. Both sides send on all three from the start (video with no track
//   until shared), so starting / stopping the camera or a screen share is a
//   replaceTrack, no renegotiation.
// - Non-trickle ICE: the offer / answer is sent once gathering is done
//   (or after a few seconds), which keeps the number of relay messages low.
// - A negotiated data channel carries in-call state (mute, deafen, which
//   video is on) and hang-up once connected.
// - Microphone: the same pipeline as server voice (RNNoise, gain, voice
//   activation / push-to-talk / continuous).
import { MicPipeline, audioContext, output } from '../audio/index.js';
import { CAMERA_CAPTURE, SCREEN_PRESETS } from '../voice.js';

export const ICE_SERVERS = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }, { urls: 'stun:stun.cloudflare.com:3478' }];

const GATHER_TIMEOUT_MS = 3000;
const DISCONNECT_GRACE_MS = 15000;
const VAD_HANGOVER_MS = 400;
const PTT_RELEASE_DELAY_MS = 150;
const AUDIO_BITRATE = 64000;
const CAMERA_BITRATE = 1_500_000;
const KINDS = ['audio', 'camera', 'screen'];

function waitGathering(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => pc.iceGatheringState === 'complete' && done();
    const timer = setTimeout(done, GATHER_TIMEOUT_MS);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

export class PrivateCall {
  /**
   * @param {object} o
   * @param {string} o.id        call id
   * @param {string} o.peer      friend's pubkey
   * @param {boolean} o.outgoing we called
   * @param {object} o.audio     audio settings
   * @param {(m:object) => void} o.signal sends a signaling message over Nostr
   * @param {(s:object) => void} o.onState
   */
  constructor({ id, peer, outgoing, audio, signal, onState }) {
    this.id = id;
    this.peer = peer;
    this.outgoing = outgoing;
    this.audio = audio;
    this.signal = signal;
    this.onState = onState;
    this.pc = null;
    this.dc = null;
    this.mic = null;
    this.senders = {};
    this.local = { camera: null, screen: null }; // MediaStreamTracks we send
    this.remoteStreams = { camera: null, screen: null };
    this.player = null;
    this.pttDown = false;
    this.vadOpen = false;
    this.lastLoud = 0;
    this.closed = false;
    this.levelListeners = new Set();
    this.state = {
      id,
      peer,
      outgoing,
      phase: 'ringing', // ringing | connecting | connected | ended
      startedAt: 0,
      endReason: null,
      muted: false,
      deafened: false,
      transmitting: false,
      micError: null,
      camera: false,
      screen: false,
      remote: { muted: false, deafened: false, camera: false, screen: false, speaking: false },
      volume: 1,
    };
  }

  _set(patch) {
    this.state = { ...this.state, ...patch };
    this.onState(this.state);
  }

  _setRemote(patch) {
    this._set({ remote: { ...this.state.remote, ...patch } });
  }

  /** Accepted (either side): opens the microphone and the peer connection. */
  async start() {
    if (this.pc || this.closed) return;
    this._set({ phase: 'connecting' });
    navigator.locks
      ?.request('squadvoice-call', () => (this.closed ? null : new Promise((r) => (this.releaseLock = r))))
      .catch(() => {});
    this.mic = new MicPipeline(this.audio, {
      onLevel: (db) => this._onLevel(db),
      onMicError: (err) => {
        this._set({ micError: err });
        this._updateTx();
      },
    });
    try {
      await this.mic.start();
    } catch (e) {
      this._set({ micError: e.name || String(e) });
    }
    if (this.closed) return this.mic.stop();
    if (this.mic.track) this.mic.track.enabled = false;

    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS, bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' });
    this.pc = pc;
    this.dc = pc.createDataChannel('ctl', { negotiated: true, id: 0 });
    this.dc.onopen = () => this._sendState();
    this.dc.onmessage = (m) => this._onControl(m.data);
    pc.ontrack = (ev) => this._onTrack(ev);
    pc.onconnectionstatechange = () => this._onConnState();
    if (this.outgoing) {
      const tr = pc.addTransceiver(this.mic.track || 'audio', { direction: 'sendrecv' });
      this.senders.audio = tr.sender;
      this.senders.camera = pc.addTransceiver('video', { direction: 'sendrecv' }).sender;
      this.senders.screen = pc.addTransceiver('video', { direction: 'sendrecv' }).sender;
      await pc.setLocalDescription(await pc.createOffer());
      await waitGathering(pc);
      if (this.closed) return;
      this.signal({ t: 'call.sdp', type: 'offer', sdp: pc.localDescription.sdp });
    }
  }

  /** call.sdp from the friend. */
  async handleSdp({ type, sdp }) {
    const pc = this.pc;
    if (!pc || this.closed) return;
    if (type === 'offer' && !this.outgoing && !pc.remoteDescription) {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      // Send on the transceivers the offer created, in its order.
      const trs = pc.getTransceivers().filter((t) => t.mid != null).sort((a, b) => Number(a.mid) - Number(b.mid));
      trs.forEach((tr, i) => {
        const kind = KINDS[i];
        if (!kind) return;
        tr.direction = 'sendrecv';
        this.senders[kind] = tr.sender;
      });
      if (this.mic.track) await this.senders.audio?.replaceTrack(this.mic.track);
      await pc.setLocalDescription(await pc.createAnswer());
      await waitGathering(pc);
      if (this.closed) return;
      this.signal({ t: 'call.sdp', type: 'answer', sdp: pc.localDescription.sdp });
    } else if (type === 'answer' && this.outgoing && pc.signalingState === 'have-local-offer') {
      await pc.setRemoteDescription({ type: 'answer', sdp });
    }
    this._applyBitrates();
  }

  _onConnState() {
    const s = this.pc?.connectionState;
    clearTimeout(this.lostTimer);
    if (s === 'connected') {
      this._set({ phase: 'connected', startedAt: this.state.startedAt || Date.now() });
      this._applyBitrates();
    } else if (s === 'failed') this.end(this.state.startedAt ? 'lost' : 'failed');
    else if (s === 'disconnected') this.lostTimer = setTimeout(() => this.end('lost'), DISCONNECT_GRACE_MS);
  }

  _applyBitrates() {
    const set = (sender, bps) => {
      if (!sender) return;
      const p = sender.getParameters();
      if (!p.encodings?.length) return;
      p.encodings[0].maxBitrate = bps;
      sender.setParameters(p).catch(() => {});
    };
    set(this.senders.audio, Math.min(AUDIO_BITRATE, this.audio.maxBitrate > 0 ? this.audio.maxBitrate : Infinity));
    set(this.senders.camera, CAMERA_BITRATE);
    const sp = SCREEN_PRESETS[this.screenPreset] || SCREEN_PRESETS.detail;
    set(this.senders.screen, sp.bitrates.h);
  }

  // ---- in-call control (data channel) ----

  _sendCtl(m) {
    if (this.dc?.readyState === 'open') this.dc.send(JSON.stringify(m));
  }

  _sendState() {
    const s = this.state;
    this._sendCtl({ t: 'state', muted: s.muted, deafened: s.deafened, camera: s.camera, screen: s.screen });
  }

  _onControl(data) {
    let m;
    try {
      m = JSON.parse(data);
    } catch {
      return;
    }
    if (m.t === 'state') {
      this._setRemote({ muted: !!m.muted, deafened: !!m.deafened, camera: !!m.camera, screen: !!m.screen });
      this._emitVideo();
    } else if (m.t === 'hangup') this.end('remote');
  }

  // ---- playback ----

  _onTrack(ev) {
    const tr = this.pc.getTransceivers().filter((t) => t.mid != null).sort((a, b) => Number(a.mid) - Number(b.mid));
    const kind = KINDS[tr.indexOf(ev.transceiver)];
    if (kind === 'camera' || kind === 'screen') {
      this.remoteStreams[kind] = new MediaStream([ev.track]);
      this._emitVideo();
      return;
    }
    if (kind !== 'audio' || this.player) return;
    const stream = new MediaStream([ev.track]);
    // Chromium feeds a remote stream into Web Audio only while it is also
    // attached to a (muted) media element.
    const el = new Audio();
    el.muted = true;
    el.srcObject = stream;
    el.play().catch(() => {});
    const c = audioContext();
    const source = c.createMediaStreamSource(stream);
    const gain = c.createGain();
    const analyser = c.createAnalyser();
    analyser.fftSize = 512;
    source.connect(gain).connect(output().voices);
    source.connect(analyser);
    this.player = { el, source, gain, analyser };
    this._applyVolume();
    const buf = new Float32Array(analyser.fftSize);
    this.speakTimer = setInterval(() => {
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const x of buf) sum += x * x;
      const speaking = Math.sqrt(sum / buf.length) > 0.01;
      if (speaking !== this.state.remote.speaking) this._setRemote({ speaking });
    }, 120);
  }

  _applyVolume() {
    if (!this.player) return;
    const v = this.state.deafened ? 0 : this.state.volume;
    this.player.gain.gain.setTargetAtTime(v, audioContext().currentTime, 0.02);
  }

  /** The friend's volume, 0..2. */
  setVolume(v) {
    this._set({ volume: Math.min(2, Math.max(0, v)) });
    this._applyVolume();
  }

  /** Remote videos currently on: { camera: MediaStream|null, screen: ... }. */
  remoteVideos() {
    const r = this.state.remote;
    return { camera: r.camera ? this.remoteStreams.camera : null, screen: r.screen ? this.remoteStreams.screen : null };
  }

  _emitVideo() {
    this._set({ videoRev: (this.state.videoRev || 0) + 1 });
  }

  // ---- transmission ----

  _onLevel(db) {
    for (const fn of this.levelListeners) fn(db);
    if (this.audio.mode !== 'vad') return;
    const t = performance.now();
    if (db >= this.audio.vadThreshold) {
      this.lastLoud = t;
      if (!this.vadOpen) {
        this.vadOpen = true;
        this._updateTx();
      }
    } else if (this.vadOpen && t - this.lastLoud > VAD_HANGOVER_MS) {
      this.vadOpen = false;
      this._updateTx();
    }
  }

  onLevel(fn) {
    this.levelListeners.add(fn);
    return () => this.levelListeners.delete(fn);
  }

  _updateTx() {
    const mode = this.audio.mode;
    const open = mode === 'ptt' ? this.pttDown : mode === 'continuous' ? true : this.vadOpen;
    const s = this.state;
    const want = !!this.mic?.track && !s.micError && !s.muted && !s.deafened && open && !this.closed;
    if (want === s.transmitting) return;
    this.mic?.setOpen(want);
    if (this.mic?.track) this.mic.track.enabled = want;
    this._set({ transmitting: want });
  }

  setPTT(down) {
    clearTimeout(this.pttTimer);
    if (down) {
      this.pttDown = true;
      this._updateTx();
    } else {
      this.pttTimer = setTimeout(() => {
        this.pttDown = false;
        this._updateTx();
      }, PTT_RELEASE_DELAY_MS);
    }
  }

  setMuted(b) {
    this._set({ muted: !!b });
    this._updateTx();
    this._sendState();
  }

  setDeafened(b) {
    this._set({ deafened: !!b });
    this._applyVolume();
    this._updateTx();
    this._sendState();
  }

  async applySettings(audio) {
    const prev = this.audio;
    this.audio = audio;
    if (prev.mode !== audio.mode) {
      this.vadOpen = false;
      this.pttDown = false;
      this._updateTx();
    }
    await this.mic?.apply(audio);
  }

  // ---- video ----

  async _startVideo(kind, stream) {
    const track = stream.getVideoTracks()[0];
    const sender = this.senders[kind];
    if (!sender || this.closed) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error('call is not connected');
    }
    this.local[kind]?.stop();
    this.local[kind] = track;
    // Keep the stream itself referenced: Chromium may end a capture track
    // once its MediaStream is garbage collected.
    this.localStreams = { ...this.localStreams, [kind]: stream };
    track.onended = () => this.local[kind] === track && this.stopVideo(kind);
    await sender.replaceTrack(track);
    this._applyBitrates();
    this._set({ [kind]: true });
    this._sendState();
  }

  async startCamera(deviceId) {
    const c = CAMERA_CAPTURE;
    const constraints = (id) => ({
      video: { deviceId: id ? { exact: id } : undefined, width: { ideal: c.width }, height: { ideal: c.height }, frameRate: { ideal: c.fps, max: c.fps } },
      audio: false,
    });
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(constraints(deviceId));
    } catch (e) {
      if (!deviceId || (e.name !== 'OverconstrainedError' && e.name !== 'NotFoundError')) throw e;
      stream = await navigator.mediaDevices.getUserMedia(constraints('')); // saved camera unplugged
    }
    const track = stream.getVideoTracks()[0];
    if ('contentHint' in track) track.contentHint = 'motion';
    await this._startVideo('camera', stream);
  }

  /** Must be called from a click (the screen picker needs a user gesture). */
  async startScreen(preset = 'detail') {
    const p = SCREEN_PRESETS[preset] || SCREEN_PRESETS.detail;
    this.screenPreset = preset;
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: p.fps, max: p.fps }, width: { max: p.maxWidth }, height: { max: p.maxHeight } },
      audio: false,
    });
    const track = stream.getVideoTracks()[0];
    if ('contentHint' in track) track.contentHint = p.hint;
    await this._startVideo('screen', stream);
  }

  /** Local preview of what we send. */
  localTrack(kind) {
    return this.local[kind];
  }

  async stopVideo(kind) {
    const track = this.local[kind];
    this.local[kind] = null;
    if (this.localStreams) this.localStreams = { ...this.localStreams, [kind]: null };
    track?.stop();
    if (!this.closed) await this.senders[kind]?.replaceTrack(null).catch(() => {});
    if (this.state[kind]) {
      this._set({ [kind]: false });
      this._sendState();
    }
  }

  // ---- end ----

  /** Ends the call locally (reason: hangup | remote | rejected | busy | noanswer | missed | failed | lost | cancelled). */
  end(reason) {
    if (this.closed) return;
    if (reason === 'hangup') this._sendCtl({ t: 'hangup' });
    this.closed = true;
    clearTimeout(this.pttTimer);
    clearTimeout(this.lostTimer);
    clearInterval(this.speakTimer);
    for (const k of ['camera', 'screen']) this.local[k]?.stop();
    if (this.player) {
      this.player.el.pause();
      this.player.el.srcObject = null;
      this.player.source.disconnect();
      this.player.gain.disconnect();
      this.player = null;
    }
    try {
      this.dc?.close();
    } catch {
      /* ignore */
    }
    this.pc?.close();
    this.pc = null;
    this.mic?.stop();
    this.mic = null;
    this.levelListeners.clear();
    this.releaseLock?.();
    this._set({ phase: 'ended', endReason: reason, transmitting: false });
  }
}
