// Voice: one RTCPeerConnection to the server's SFU (docs/protocol.md §7).
//
// - Sends the microphone through the audio pipeline (lib/audio/pipeline.js:
//   RNNoise, gain, voice activation). Transmission is gated by voice
//   activation, push-to-talk or continuous mode: the pipeline's gate plus
//   track.enabled (a disabled track sends silence, almost no traffic) plus
//   `voice.speaking`.
// - Plays every forwarded stream `c<client_id>-audio` through Web Audio with
//   its own gain (per-user volume 0-200 %) into the voices bus
//   (lib/audio/engine.js), which goes to the chosen output device.
// - Perfect negotiation: the client is the polite peer.
import { MicPipeline, audioContext, output, setDeafened as setOutputDeafened } from './audio/index.js';

// Screen share presets: "detail" keeps text sharp, "motion" favours frame rate.
export const SCREEN_PRESETS = {
  detail: { fps: 15, maxWidth: 1920, maxHeight: 1080, hint: 'detail', bitrates: { h: 2_500_000, m: 900_000, l: 300_000 } },
  motion: { fps: 30, maxWidth: 1920, maxHeight: 1080, hint: 'motion', bitrates: { h: 4_000_000, m: 1_200_000, l: 400_000 } },
};

// Camera: 720p simulcast. Viewers pick a layer like for screen shares.
export const CAMERA_CAPTURE = { width: 1280, height: 720, fps: 30 };
export const CAMERA_ENCODINGS = [
  { rid: 'l', scaleResolutionDownBy: 4, maxBitrate: 150_000, maxFramerate: 30 },
  { rid: 'm', scaleResolutionDownBy: 2, maxBitrate: 500_000, maxFramerate: 30 },
  { rid: 'h', scaleResolutionDownBy: 1, maxBitrate: 1_500_000, maxFramerate: 30 },
];

export function screenEncodings(preset) {
  const p = SCREEN_PRESETS[preset] || SCREEN_PRESETS.detail;
  return [
    { rid: 'l', scaleResolutionDownBy: 4, maxBitrate: p.bitrates.l, maxFramerate: p.fps },
    { rid: 'm', scaleResolutionDownBy: 2, maxBitrate: p.bitrates.m, maxFramerate: p.fps },
    { rid: 'h', scaleResolutionDownBy: 1, maxBitrate: p.bitrates.h, maxFramerate: p.fps },
  ];
}

const VAD_HANGOVER_MS = 400; // keep transmitting this long after the level drops
const PTT_RELEASE_DELAY_MS = 150; // don't cut off the last syllable

export class VoiceEngine {
  /**
   * @param {object} o
   * @param {(t:string, d?:object) => void} o.notify  sends a notification to the server
   * @param {object[]} o.iceServers
   * @param {number} o.mediaPort    server UDP media port (0 = voice unavailable)
   * @param {string|null} o.serverIp IP the signaling connection reached
   * @param {object} o.audio        audio settings (lib/audio/devices.js)
   * @param {(s:object) => void} o.onState
   */
  constructor({ notify, iceServers, mediaPort, serverIp, audio, onState }) {
    this.notify = notify;
    this.iceServers = iceServers || [];
    this.mediaPort = mediaPort;
    this.serverIp = serverIp;
    this.audio = audio;
    this.onState = onState;

    this.pc = null;
    this.mic = null; // MicPipeline
    this.micTrack = null; // the pipeline's output track (sent)
    this.micOk = false;
    this.sender = null;
    this.levelListeners = new Set();
    this.level = -100;

    this.muted = false;
    this.deafened = false;
    this.canTalk = true;
    this.pttDown = false;
    this.pttTimer = null;
    this.vadOpen = false;
    this.lastLoud = 0;
    this.transmitting = false;
    this.bitrate = 0;

    this.makingOffer = false;
    this.rev = 0;
    this.queue = Promise.resolve();
    this.extraCandidateAdded = false;
    this.players = new Map(); // stream id -> { el, track, source, gain, receiver }
    // Per-speaker playback: (clientId) => { volume: 0..2, muted: bool }.
    this.playerGain = () => ({ volume: 1, muted: false });
    this.videos = new Map(); // "kind:clientId" -> { stream, track } (received)
    this.videoListeners = new Set();
    this.videoSenders = {}; // kind -> our sendonly transceiver's sender (kept for reuse)
    this.videoContainers = {}; // kind -> MediaStream whose id is announced as stream_id
    this.closed = false;

    this.state = { status: 'starting', micError: null, transmitting: false };
  }

  _setState(patch) {
    this.state = { ...this.state, ...patch };
    this.onState(this.state);
  }

  async start() {
    if (!this.mediaPort) {
      this._setState({ status: 'unavailable' });
      return;
    }
    // Chromium does not freeze a page that holds a Web Lock; this keeps
    // voice working while the window is minimised for a long time.
    navigator.locks
      ?.request('squadvoice-voice', () => (this.closed ? null : new Promise((resolve) => (this.releaseLock = resolve))))
      .catch(() => {});
    this.mic = new MicPipeline(this.audio, {
      onLevel: (db) => this._onLevel(db),
      onMicError: (err) => {
        this.micOk = !err;
        this._setState({ micError: err });
        this._updateTx();
      },
    });
    try {
      await this.mic.start();
      this.micTrack = this.mic.track;
    } catch (e) {
      console.warn('audio pipeline unavailable', e);
      this._setState({ micError: e.name || String(e) });
    }
    if (this.closed) {
      this.mic.stop();
      return;
    }
    if (this.micTrack) this.micTrack.enabled = false;

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      iceTransportPolicy: 'all',
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    });
    this.pc = pc;
    if (this.micTrack) {
      const tr = pc.addTransceiver(this.micTrack, { direction: 'sendrecv', streams: [this.mic.outStream] });
      this.sender = tr.sender;
    } else {
      pc.addTransceiver('audio', { direction: 'recvonly' });
    }

    pc.onnegotiationneeded = async () => {
      try {
        this.makingOffer = true;
        await pc.setLocalDescription();
        if (pc.signalingState !== 'have-local-offer') return;
        this.notify('rtc.offer', { sdp: pc.localDescription.sdp, rev: ++this.rev });
      } catch (e) {
        console.error('negotiation failed', e);
      } finally {
        this.makingOffer = false;
      }
    };
    pc.onicecandidate = ({ candidate }) => {
      if (this.closed) return;
      if (!candidate) this.notify('rtc.candidate', { candidate: null });
      else this.notify('rtc.candidate', { candidate: candidate.candidate, sdp_mid: candidate.sdpMid, sdp_mline_index: candidate.sdpMLineIndex });
    };
    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === 'connected') {
        this._setState({ status: 'connected' });
        this._applyBitrate();
      } else if (s === 'failed') this._setState({ status: 'failed' });
      else if (s === 'disconnected') this._setState({ status: 'connecting' });
    };
    pc.ontrack = (ev) => this._onTrack(ev);
    this._setState({ status: 'connecting' });
  }

  // ---- signaling ----

  /** Handles rtc.offer / rtc.answer / rtc.candidate / media.tracks, in order. */
  handleSignal(m) {
    this.queue = this.queue.then(() => this._signal(m)).catch((e) => console.error('signal', m.t, e));
  }

  async _signal({ t, d }) {
    const pc = this.pc;
    if (!pc || this.closed || !d) return;
    switch (t) {
      case 'rtc.offer': {
        // Polite peer: a colliding local offer is rolled back implicitly by
        // setRemoteDescription; negotiationneeded re-offers our change later.
        await pc.setRemoteDescription({ type: 'offer', sdp: d.sdp });
        await pc.setLocalDescription();
        this.notify('rtc.answer', { sdp: pc.localDescription.sdp, rev: d.rev });
        break;
      }
      case 'rtc.answer':
        if (d.rev !== this.rev || pc.signalingState !== 'have-local-offer') return; // stale
        await pc.setRemoteDescription({ type: 'answer', sdp: d.sdp });
        await this._addServerCandidate();
        this._applyBitrate();
        break;
      case 'rtc.candidate':
        if (d.candidate && pc.remoteDescription) {
          await pc.addIceCandidate({ candidate: d.candidate, sdpMid: d.sdp_mid, sdpMLineIndex: d.sdp_mline_index }).catch(() => {});
        }
        break;
      case 'media.tracks': {
        const keep = new Set((d.tracks || []).map((x) => x.stream_id));
        for (const id of [...this.players.keys()]) if (!keep.has(id)) this._removePlayer(id);
        let changed = false;
        for (const key of [...this.videos.keys()]) {
          const [kind, id] = key.split(':');
          if (!keep.has(`c${id}-${kind}`)) {
            this.videos.delete(key);
            changed = true;
          }
        }
        if (changed) this._emitVideos();
        break;
      }
      default:
        break;
    }
  }

  // The server advertises its LAN (and, if known, public) addresses. Add the
  // address the signaling connection reached as well, so voice also works
  // through manual port forwarding or DNS names (§7.1).
  async _addServerCandidate() {
    if (this.extraCandidateAdded || !this.serverIp || !/^\d+\.\d+\.\d+\.\d+$/.test(this.serverIp)) return;
    const sdp = this.pc.remoteDescription?.sdp || '';
    this.extraCandidateAdded = true;
    if (sdp.includes(` ${this.serverIp} ${this.mediaPort} typ `)) return;
    const mid = this.pc.getTransceivers().find((t) => t.mid != null)?.mid ?? '0';
    await this.pc
      .addIceCandidate({ candidate: `candidate:svsig 1 udp 1694498815 ${this.serverIp} ${this.mediaPort} typ host`, sdpMid: mid })
      .catch((e) => console.warn('extra server candidate rejected', e));
  }

  // ---- playback ----

  _onTrack(ev) {
    const stream = ev.streams[0];
    const video = stream && ev.track.kind === 'video' && /^c(\d+)-(screen|camera)$/.exec(stream.id);
    if (video) {
      // A reused transceiver may now carry another publisher's video.
      for (const [key, v] of this.videos) if (v.track === ev.track) this.videos.delete(key);
      this.videos.set(`${video[2]}:${video[1]}`, { stream, track: ev.track });
      this._emitVideos();
      return;
    }
    if (!stream || ev.track.kind !== 'audio' || !/^c\d+-audio$/.test(stream.id)) return;
    // A transceiver can be reused for another speaker: drop any player
    // still attached to this track under its previous owner.
    for (const [id, p] of this.players) if (p.track === ev.track && id !== stream.id) this._removePlayer(id);
    if (this.players.has(stream.id)) return;
    // Chromium only feeds a remote WebRTC stream into Web Audio while it is
    // also attached to a media element, so a muted one is kept alive.
    const el = new Audio();
    el.muted = true;
    el.srcObject = stream;
    el.play().catch(() => {});
    const c = audioContext();
    const source = c.createMediaStreamSource(stream);
    const gain = c.createGain();
    source.connect(gain).connect(output().voices);
    const p = { el, track: ev.track, source, gain, receiver: ev.receiver, clientId: Number(/^c(\d+)-audio$/.exec(stream.id)[1]) };
    this._applyPlayer(p);
    this._applyJitter(p);
    this.players.set(stream.id, p);
  }

  /** The speaker's own volume (0..2), 0 if muted locally. Master, voices and deafen are on the buses. */
  _applyPlayer(p) {
    const g = this.playerGain(p.clientId) || {};
    const v = g.muted ? 0 : Math.min(2, Math.max(0, g.volume ?? 1));
    p.gain.gain.setTargetAtTime(v, audioContext().currentTime, 0.02);
  }

  /** Receive jitter buffer target (Advanced settings; 0 = automatic). */
  _applyJitter(p) {
    if (!p.receiver || !('jitterBufferTarget' in p.receiver)) return;
    try {
      p.receiver.jitterBufferTarget = this.audio.jitterBufferMs > 0 ? this.audio.jitterBufferMs : null;
    } catch (e) {
      console.warn('jitterBufferTarget', e);
    }
  }

  /** Re-applies per-speaker volumes (after a change in the local settings). */
  refreshPlayers() {
    for (const p of this.players.values()) this._applyPlayer(p);
  }

  _removePlayer(id) {
    const p = this.players.get(id);
    if (!p) return;
    p.el.pause();
    p.el.srcObject = null;
    p.source.disconnect();
    p.gain.disconnect();
    this.players.delete(id);
  }

  // ---- video (screen sharing, camera) ----

  _emitVideos() {
    for (const fn of this.videoListeners) fn(this.videos);
  }

  /** Subscribes to the received videos (Map "kind:clientId" -> { stream }). */
  onVideos(fn) {
    this.videoListeners.add(fn);
    fn(this.videos);
    return () => this.videoListeners.delete(fn);
  }

  /**
   * The msid stream id our video of this kind is sent with. It is announced
   * in screen.start / camera.start so the server can tell the kinds apart.
   */
  videoStreamId(kind) {
    if (!this.videoContainers[kind]) this.videoContainers[kind] = new MediaStream();
    return this.videoContainers[kind].id;
  }

  /**
   * Sends a video track. The first time adds a sendonly transceiver with
   * simulcast layers (rids l/m/h); later starts reuse it via replaceTrack, so
   * no renegotiation is needed.
   */
  async startVideo(kind, track, encodings) {
    if (!this.pc) throw new Error('voice is not connected');
    const sender = this.videoSenders[kind];
    if (!sender) {
      this.videoStreamId(kind);
      const tr = this.pc.addTransceiver(track, { direction: 'sendonly', streams: [this.videoContainers[kind]], sendEncodings: encodings });
      this.videoSenders[kind] = tr.sender;
      return;
    }
    await sender.replaceTrack(track);
    const p = sender.getParameters();
    (p.encodings || []).forEach((e) => {
      const want = encodings.find((x) => x.rid === e.rid) || encodings[encodings.length - 1];
      e.maxBitrate = want.maxBitrate;
      e.maxFramerate = want.maxFramerate;
      e.active = true;
    });
    await sender.setParameters(p).catch((e) => console.warn(kind + ' setParameters', e));
  }

  async stopVideo(kind) {
    const sender = this.videoSenders[kind];
    if (sender && !this.closed) await sender.replaceTrack(null).catch(() => {});
  }

  // ---- transmission ----

  _onLevel(db) {
    this.level = db;
    for (const fn of this.levelListeners) fn(db);
    if (this.audio.mode !== 'vad') return;
    const now = performance.now();
    if (db >= this.audio.vadThreshold) {
      this.lastLoud = now;
      if (!this.vadOpen) {
        this.vadOpen = true;
        this._updateTx();
      }
    } else if (this.vadOpen && now - this.lastLoud > VAD_HANGOVER_MS) {
      this.vadOpen = false;
      this._updateTx();
    }
  }

  /** Subscribes to the microphone level in dBFS (~50 updates/s). */
  onLevel(fn) {
    this.levelListeners.add(fn);
    return () => this.levelListeners.delete(fn);
  }

  _updateTx() {
    const mode = this.audio.mode;
    const open = mode === 'ptt' ? this.pttDown : mode === 'continuous' ? true : this.vadOpen;
    const want = !!this.micTrack && this.micOk && !this.muted && !this.deafened && this.canTalk && open && !this.closed;
    if (want === this.transmitting) return;
    this.transmitting = want;
    this.mic?.setOpen(want);
    if (this.micTrack) this.micTrack.enabled = want;
    this.notify('voice.speaking', { speaking: want });
    this._setState({ transmitting: want });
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
    this.muted = b;
    this._updateTx();
  }

  setDeafened(b) {
    this.deafened = b;
    setOutputDeafened(b);
    this._updateTx();
  }

  setCanTalk(b) {
    this.canTalk = b;
    this._updateTx();
  }

  /** Opus bitrate of the current channel (bits/s). */
  setBitrate(bps) {
    this.bitrate = bps || 0;
    this._applyBitrate();
  }

  /** Channel bitrate, capped by Advanced > max Opus bitrate if set. */
  _applyBitrate() {
    if (!this.sender || !this.bitrate) return;
    const cap = this.audio.maxBitrate > 0 ? this.audio.maxBitrate : Infinity;
    const want = Math.min(this.bitrate, cap);
    const p = this.sender.getParameters();
    if (!p.encodings || !p.encodings.length) return; // not negotiated yet; retried later
    if (p.encodings[0].maxBitrate === want) return;
    p.encodings[0].maxBitrate = want;
    this.sender.setParameters(p).catch((e) => console.warn('setParameters', e));
  }

  /** Applies changed audio settings without reconnecting. */
  async applySettings(audio) {
    const prev = this.audio;
    this.audio = audio;
    if (prev.mode !== audio.mode) {
      this.vadOpen = false;
      this.pttDown = false;
      this._updateTx();
    }
    if (prev.maxBitrate !== audio.maxBitrate) this._applyBitrate();
    if (prev.jitterBufferMs !== audio.jitterBufferMs) for (const p of this.players.values()) this._applyJitter(p);
    await this.mic?.apply(audio);
  }

  stop() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.pttTimer);
    for (const id of [...this.players.keys()]) this._removePlayer(id);
    this.videos.clear();
    this._emitVideos();
    this.videoListeners.clear();
    this.pc?.close();
    this.pc = null;
    this.mic?.stop();
    this.mic = null;
    this.micTrack = null;
    setOutputDeafened(false);
    this.levelListeners.clear();
    this.releaseLock?.();
  }
}
