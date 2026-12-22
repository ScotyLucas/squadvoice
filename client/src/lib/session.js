// Connection state for one server, kept as an immutable snapshot for React
// (useSyncExternalStore). All server state changes come in as events.
import { connectAndAuthenticate } from './signaling.js';
import { CAMERA_CAPTURE, CAMERA_ENCODINGS, SCREEN_PRESETS, VoiceEngine, screenEncodings } from './voice.js';
import { DEFAULT_AUDIO } from './audio/index.js';

const initial = {
  status: 'idle', // idle | connecting | connected | disconnected
  error: null, // { code, message }
  disconnectReason: null, // { reason, message }
  insecure: false,
  bookmark: null,
  server: null,
  selfId: 0,
  uid: '',
  permissions: [],
  serverGroups: [],
  myServerGroup: 'guest',
  channels: {}, // id -> Channel
  clients: {}, // client_id -> Client
  // Voice engine state: status = starting | connecting | connected | failed | unavailable
  voice: { status: 'idle', micError: null, transmitting: false },
  // Chat per channel id: { messages, hasMore, loaded, loading, error }. Own
  // unsent messages have a string id ("p…"), pending: true, or failed: {code}.
  chat: {},
  unread: {}, // channel id -> number of unread messages
  // Own videos.
  screen: { sharing: false, starting: false },
  camera: { sharing: false, starting: false, stream: null },
  // The video being watched: { kind: 'screen'|'camera', clientId, quality } or null.
  watch: null,
  videoStreams: {}, // "kind:clientId" -> MediaStream (received)
};

const HISTORY_PAGE = 50;
let nonceCounter = 0;
const newNonce = () => `${Date.now().toString(36)}-${(++nonceCounter).toString(36)}`;

/** Merges message lists: server messages by id, own unsent messages last. */
function mergeMessages(a, b) {
  const byId = new Map();
  const pending = [];
  for (const m of [...a, ...b]) {
    if (typeof m.id === 'number') byId.set(m.id, m);
    else if (!pending.some((p) => p.id === m.id)) pending.push(m);
  }
  return [...[...byId.values()].sort((x, y) => x.id - y.id), ...pending];
}

export class Session {
  constructor() {
    this.state = initial;
    this.listeners = new Set();
    this.client = null;
    this.voice = null;
    this.audio = DEFAULT_AUDIO;
    this.viewing = 0; // channel whose chat is on screen
    this.userAudio = {}; // uid -> { volume, muted }: local per-speaker playback
    this.localScreen = null; // own captured screen stream
    this.localCamera = null; // own camera stream
    this.videoSettings = {}; // { cameraDeviceId }
    this.lastQuality = 'auto';
    this.noticeHandler = null; // (kind, data) => void, for toasts
    this.generation = 0;
    this.subscribe = this.subscribe.bind(this);
    this.getSnapshot = this.getSnapshot.bind(this);
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  getSnapshot() {
    return this.state;
  }

  _set(patch) {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  async connect({ bookmark, identity, fingerprint }) {
    this.disconnect();
    const gen = ++this.generation;
    this._set({ ...initial, status: 'connecting', bookmark });
    try {
      const { client, welcome, insecure, serverIp } = await connectAndAuthenticate({
        host: bookmark.host,
        port: bookmark.port,
        fingerprint,
        identity,
        nickname: bookmark.nickname,
        serverPassword: bookmark.serverPassword,
      });
      if (gen !== this.generation) {
        // Cancelled (disconnect or a newer connect) while the handshake ran.
        client.close();
        return;
      }
      this.client = client;
      client.onClose((code, reason) => this._onClosed(client, code, reason));
      this._applyWelcome(welcome, insecure);
      this._startVoice(client, welcome, serverIp);
      client.startEvents((m) => this._onEvent(m));
    } catch (e) {
      if (gen !== this.generation) return;
      this._set({ status: 'disconnected', error: { code: e.code || 'connect_failed', message: e.message } });
      throw e;
    }
  }

  disconnect() {
    this.generation++;
    this._stopLocalScreen();
    this._stopLocalCamera();
    this._stopVoice();
    const c = this.client;
    this.client = null;
    c?.close();
    if (this.state.status !== 'idle') this._set({ status: 'idle', clients: {}, channels: {}, voice: initial.voice, chat: {}, unread: {}, screen: initial.screen, camera: initial.camera, watch: null, videoStreams: {} });
  }

  _onClosed(client, code, reason) {
    if (client !== this.client) return;
    this._stopLocalScreen();
    this._stopLocalCamera();
    this._stopVoice();
    this._set({ screen: initial.screen, camera: initial.camera, watch: null, videoStreams: {}, voice: initial.voice });
    this.client = null;
    this._set({
      status: 'disconnected',
      error: this.state.disconnectReason ? null : { code: 'disconnected', message: reason || `connection closed (${code})` },
    });
  }

  _applyWelcome(w, insecure) {
    const channels = {};
    for (const c of w.channels) channels[c.id] = c;
    const clients = {};
    for (const c of w.clients) clients[c.client_id] = c;
    this._set({
      status: 'connected',
      error: null,
      insecure,
      server: w.server,
      selfId: w.client_id,
      uid: w.uid,
      permissions: w.permissions,
      serverGroups: w.server_groups,
      myServerGroup: w.my_server_group,
      channels,
      clients,
    });
  }

  // ---- voice ----

  _startVoice(client, welcome, serverIp) {
    const voice = new VoiceEngine({
      notify: (t, d) => client.notify(t, d),
      iceServers: welcome.ice?.servers,
      mediaPort: welcome.ice?.media_port || 0,
      serverIp,
      audio: this.audio,
      onState: (v) => {
        if (this.voice === voice) this._set({ voice: v });
      },
    });
    this.voice = voice;
    voice.playerGain = (clientId) => this.userAudio[this.state.clients[clientId]?.uid] || {};
    this._set({ voice: voice.state });
    voice.onVideos((m) => {
      if (this.voice === voice) this._set({ videoStreams: Object.fromEntries([...m].map(([key, v]) => [key, v.stream])) });
    });
    this._syncVoice();
    voice.start().catch((e) => {
      console.error('voice start failed', e);
      if (this.voice === voice) this._set({ voice: { ...voice.state, status: 'failed' } });
    });
  }

  _stopVoice() {
    this.voice?.stop();
    this.voice = null;
  }

  /** Pushes own mute/deafen/talk power and the channel's bitrate into the engine. */
  _syncVoice() {
    const v = this.voice;
    const me = this.self;
    if (!v || !me) return;
    v.setMuted(!!me.muted);
    v.setDeafened(!!me.deafened);
    v.setCanTalk(me.can_talk !== false);
    v.setBitrate(this.state.channels[me.channel_id]?.codec_bitrate || 0);
  }

  /** Audio settings changed (devices, mode, threshold, ...). */
  setAudioSettings(audio) {
    this.audio = audio;
    this.voice?.applySettings(audio);
  }

  /** Local per-speaker volume / mute, keyed by uid (persisted by the app). */
  setUserAudio(map) {
    this.userAudio = map || {};
    this.voice?.refreshPlayers();
  }

  /** Push-to-talk key pressed / released. */
  setPushToTalk(down) {
    this.voice?.setPTT(down);
  }

  /** Subscribes to the live microphone level (dBFS); returns unsubscribe. */
  onMicLevel(fn) {
    return this.voice ? this.voice.onLevel(fn) : () => {};
  }

  _patchClient(id, patch) {
    const cur = this.state.clients[id];
    if (!cur) return;
    this._set({ clients: { ...this.state.clients, [id]: { ...cur, ...patch } } });
  }

  _onEvent(m) {
    const d = m.d || {};
    if (m.t.startsWith('rtc.') || m.t === 'media.tracks') {
      this.voice?.handleSignal(m);
      return;
    }
    this._applyEvent(m.t, d);
    if (m.t !== 'client.speaking') this._syncVoice();
  }

  _notice(kind, data) {
    this.noticeHandler?.(kind, data);
  }

  /** Receives moderation notices (moved, kicked from channel, ...). */
  setNoticeHandler(fn) {
    this.noticeHandler = fn;
  }

  _nick(id) {
    return this.state.clients[id]?.nickname || '?';
  }

  _applyEvent(t, d) {
    // Notices about what others did to us (before the state changes).
    const me = this.state.selfId;
    if (t === 'client.moved' && d.client_id === me && d.by && d.by !== me && d.reason !== 'kicked_channel') {
      this._notice(d.reason === 'channel_deleted' ? 'channelDeleted' : 'movedBy', { by: this._nick(d.by) });
    } else if (t === 'notice' && d.kind === 'kicked_channel') {
      this._notice('kickedChannel', { by: this._nick(d.by), message: d.message || '' });
    } else if (t === 'client.moved' && d.client_id === me && d.reason === 'kicked_channel') {
      this._notice('kickedChannel', { by: this._nick(d.by), message: '' });
    } else if (t === 'client.left' && (d.reason === 'kicked' || d.reason === 'banned') && d.by) {
      this._notice(d.reason === 'kicked' ? 'otherKicked' : 'otherBanned', { nick: this._nick(d.client_id), by: this._nick(d.by), message: d.message || '' });
    }
    switch (t) {
      case 'chat.message':
        this._onChatMessage(d.message, d.client_nonce);
        break;
      case 'chat.deleted': {
        const e = this.state.chat[d.channel_id];
        if (e) this._patchChat(d.channel_id, { messages: e.messages.filter((m) => m.id !== d.message_id) });
        break;
      }
      case 'client.joined':
        this._set({ clients: { ...this.state.clients, [d.client.client_id]: d.client } });
        break;
      case 'client.left': {
        const clients = { ...this.state.clients };
        delete clients[d.client_id];
        this._set({ clients });
        break;
      }
      case 'client.moved':
        this._patchClient(d.client_id, { channel_id: d.to_channel_id, speaking: false });
        // The server ends subscriptions when we change channel (§7.4).
        if (d.client_id === this.state.selfId && this.state.watch) this._set({ watch: null });
        break;
      case 'screen.started':
      case 'camera.started': {
        const kind = t.split('.')[0];
        this._patchClient(d.client_id, {
          [kind + '_sharing']: true,
          [kind]: { simulcast: d.simulcast, width: d.width, height: d.height, fps: d.fps },
        });
        break;
      }
      case 'screen.stopped':
      case 'camera.stopped': {
        const kind = t.split('.')[0];
        this._patchClient(d.client_id, { [kind + '_sharing']: false, [kind]: null });
        const w = this.state.watch;
        if (w && w.kind === kind && w.clientId === d.client_id) this._set({ watch: null });
        if (d.client_id === this.state.selfId) {
          if (kind === 'screen') this._stopLocalScreen();
          else this._stopLocalCamera();
        }
        break;
      }
      case 'client.updated': {
        const { client_id, ...rest } = d;
        this._patchClient(client_id, rest);
        if (client_id === this.state.selfId && rest.server_group) this._set({ myServerGroup: rest.server_group });
        break;
      }
      case 'client.speaking':
        this._patchClient(d.client_id, { speaking: d.speaking });
        break;
      case 'channel.created':
      case 'channel.updated':
        this._set({ channels: { ...this.state.channels, [d.channel.id]: d.channel } });
        break;
      case 'channel.deleted': {
        const channels = { ...this.state.channels };
        delete channels[d.channel_id];
        const chat = { ...this.state.chat };
        const unread = { ...this.state.unread };
        delete chat[d.channel_id];
        delete unread[d.channel_id];
        this._set({ channels, chat, unread });
        break;
      }
      case 'channel.reordered': {
        const channels = { ...this.state.channels };
        d.order.forEach((id, i) => {
          if (channels[id]) channels[id] = { ...channels[id], parent_id: d.parent_id, order: i };
        });
        this._set({ channels });
        break;
      }
      case 'permissions.updated':
        this._set({ permissions: d.permissions });
        break;
      case 'groups.updated':
        this._set({ serverGroups: d.server_groups });
        break;
      case 'server.updated':
        this._set({ server: { ...this.state.server, ...d } });
        break;
      case 'disconnect':
        this._set({ disconnectReason: { reason: d.reason, message: d.message } });
        break;
      default:
        // Unknown events are ignored (forward compatibility).
        break;
    }
  }

  // ---- chat ----

  _patchChat(channelId, patch) {
    const cur = this.state.chat[channelId] || { messages: [], hasMore: false, loaded: false, loading: false, error: null };
    this._set({ chat: { ...this.state.chat, [channelId]: { ...cur, ...patch } } });
  }

  _onChatMessage(m, nonce) {
    const e = this.state.chat[m.channel_id];
    if (e) {
      // Replace our optimistic copy, or append (also while history is loading:
      // the history result is merged with what arrived in the meantime).
      const rest = nonce ? e.messages.filter((x) => x.nonce !== nonce) : e.messages;
      this._patchChat(m.channel_id, { messages: mergeMessages(rest, [m]) });
    }
    if (m.channel_id !== this.viewing && m.author_uid !== this.state.uid) {
      this._set({ unread: { ...this.state.unread, [m.channel_id]: (this.state.unread[m.channel_id] || 0) + 1 } });
    }
  }

  /** The chat of channelId is on screen: mark read, load history once. */
  setViewedChannel(channelId) {
    this.viewing = channelId || 0;
    if (!channelId || this.state.status !== 'connected') return;
    if (this.state.unread[channelId]) {
      const unread = { ...this.state.unread };
      delete unread[channelId];
      this._set({ unread });
    }
    const e = this.state.chat[channelId];
    if (!e || (!e.loaded && !e.loading)) this.loadHistory(channelId);
  }

  /** Loads the newest page (or, with older=true, the page before the oldest loaded message). */
  async loadHistory(channelId, older = false) {
    const e = this.state.chat[channelId];
    if (e?.loading) return;
    const oldest = older ? e?.messages.find((m) => typeof m.id === 'number') : null;
    if (older && (!oldest || !e.hasMore)) return;
    this._patchChat(channelId, { loading: true, error: null });
    const gen = this.generation;
    try {
      const d = { channel_id: channelId, limit: HISTORY_PAGE };
      if (oldest) d.before_id = oldest.id;
      const r = await this._req('chat.history', d);
      if (gen !== this.generation) return;
      const cur = this.state.chat[channelId]?.messages || [];
      this._patchChat(channelId, {
        messages: mergeMessages(r.messages || [], cur),
        hasMore: older || !e?.loaded ? !!r.has_more : this.state.chat[channelId].hasMore,
        loaded: true,
        loading: false,
      });
    } catch (err) {
      if (gen !== this.generation) return;
      this._patchChat(channelId, { loading: false, error: { code: err.code, message: err.message } });
    }
  }

  /** Sends a chat message; shows it at once and marks it failed on error. */
  async sendChat(channelId, text) {
    const me = this.self;
    if (!me) return;
    const nonce = newNonce();
    const optimistic = {
      id: 'p' + nonce,
      nonce,
      pending: true,
      channel_id: channelId,
      author_uid: this.state.uid,
      author_nickname: me.nickname,
      text: text.trim(),
      ts: Date.now(),
    };
    const e = this.state.chat[channelId];
    this._patchChat(channelId, { messages: [...(e?.messages || []), optimistic] });
    try {
      await this._req('chat.send', { channel_id: channelId, text, client_nonce: nonce });
    } catch (err) {
      const cur = this.state.chat[channelId];
      if (!cur) return;
      this._patchChat(channelId, {
        messages: cur.messages.map((m) => (m.nonce === nonce && m.pending ? { ...m, pending: false, failed: { code: err.code, message: err.message } } : m)),
      });
    }
  }

  /** Removes a failed own message from the list (it was never stored). */
  dismissChat(channelId, id) {
    const e = this.state.chat[channelId];
    if (e) this._patchChat(channelId, { messages: e.messages.filter((m) => m.id !== id) });
  }

  deleteChat(messageId) {
    return this._req('chat.delete', { message_id: messageId });
  }

  // ---- screen sharing ----

  _setScreen(patch) {
    this._set({ screen: { ...this.state.screen, ...patch } });
  }

  /**
   * Starts sharing. Must be called from a click handler (the screen picker
   * needs a user gesture). Resolves false if the user cancelled the picker.
   */
  async startScreenShare(preset = 'detail') {
    if (this.state.screen.sharing || this.state.screen.starting || !this.voice) return false;
    const p = SCREEN_PRESETS[preset] || SCREEN_PRESETS.detail;
    this._setScreen({ starting: true });
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: p.fps, max: p.fps }, width: { max: p.maxWidth }, height: { max: p.maxHeight } },
        audio: false,
      });
    } catch (e) {
      this._setScreen({ starting: false });
      if (e.name === 'NotAllowedError' || e.name === 'AbortError') return false; // picker cancelled
      throw e;
    }
    const track = stream.getVideoTracks()[0];
    const s = track.getSettings();
    track.contentHint = p.hint;
    let announced = false;
    try {
      await this._req('screen.start', {
        simulcast: true,
        width: Math.min(7680, s.width || p.maxWidth),
        height: Math.min(4320, s.height || p.maxHeight),
        fps: Math.max(1, Math.min(60, Math.round(s.frameRate || p.fps))),
        stream_id: this.voice.videoStreamId('screen'),
      });
      announced = true;
      await this.voice.startVideo('screen', track, screenEncodings(preset));
    } catch (e) {
      stream.getTracks().forEach((t) => t.stop());
      this._setScreen({ starting: false });
      if (announced) this._req('screen.stop').catch(() => {});
      throw e;
    }
    this.localScreen = stream;
    // "Stop sharing" in the system UI, or the shared window closed.
    track.onended = () => this.stopScreenShare();
    this._setScreen({ sharing: true, starting: false });
    return true;
  }

  stopScreenShare() {
    if (!this.localScreen) return;
    this._stopLocalScreen();
    this._req('screen.stop').catch(() => {});
  }

  _stopLocalScreen() {
    const s = this.localScreen;
    if (!s) return;
    this.localScreen = null;
    s.getTracks().forEach((t) => t.stop());
    this.voice?.stopVideo('screen');
    if (this.state.screen.sharing || this.state.screen.starting) this._setScreen({ sharing: false, starting: false });
  }

  // ---- camera ----

  /** Camera device etc. ({ cameraDeviceId }). */
  setVideoSettings(v) {
    this.videoSettings = v || {};
  }

  _setCamera(patch) {
    this._set({ camera: { ...this.state.camera, ...patch } });
  }

  async startCamera() {
    if (this.state.camera.sharing || this.state.camera.starting || !this.voice) return;
    this._setCamera({ starting: true });
    const c = CAMERA_CAPTURE;
    const constraints = (deviceId) => ({
      video: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        width: { ideal: c.width },
        height: { ideal: c.height },
        frameRate: { ideal: c.fps, max: c.fps },
      },
      audio: false,
    });
    let stream;
    try {
      try {
        stream = await navigator.mediaDevices.getUserMedia(constraints(this.videoSettings.cameraDeviceId));
      } catch (e) {
        if (!this.videoSettings.cameraDeviceId || (e.name !== 'OverconstrainedError' && e.name !== 'NotFoundError')) throw e;
        stream = await navigator.mediaDevices.getUserMedia(constraints('')); // saved camera unplugged
      }
    } catch (e) {
      this._setCamera({ starting: false });
      throw e;
    }
    const track = stream.getVideoTracks()[0];
    track.contentHint = 'motion';
    const s = track.getSettings();
    let announced = false;
    try {
      await this._req('camera.start', {
        simulcast: true,
        width: Math.min(7680, s.width || c.width),
        height: Math.min(4320, s.height || c.height),
        fps: Math.max(1, Math.min(60, Math.round(s.frameRate || c.fps))),
        stream_id: this.voice.videoStreamId('camera'),
      });
      announced = true;
      await this.voice.startVideo('camera', track, CAMERA_ENCODINGS);
    } catch (e) {
      stream.getTracks().forEach((t) => t.stop());
      this._setCamera({ starting: false });
      if (announced) this._req('camera.stop').catch(() => {});
      throw e;
    }
    this.localCamera = stream;
    track.onended = () => this.stopCamera(); // camera unplugged
    this._setCamera({ sharing: true, starting: false, stream });
  }

  stopCamera() {
    if (!this.localCamera) return;
    this._stopLocalCamera();
    this._req('camera.stop').catch(() => {});
  }

  _stopLocalCamera() {
    const s = this.localCamera;
    if (!s) return;
    this.localCamera = null;
    s.getTracks().forEach((t) => t.stop());
    this.voice?.stopVideo('camera');
    this._setCamera({ sharing: false, starting: false, stream: null });
  }

  // ---- watching videos ----

  /** Watches one video (a screen share or a camera); one at a time. */
  async watch(kind, clientId, quality = this.lastQuality) {
    const cur = this.state.watch;
    if (cur && cur.kind === kind && cur.clientId === clientId) return;
    if (cur) await this.unwatch();
    await this._req(kind + '.subscribe', { client_id: clientId, quality });
    this._set({ watch: { kind, clientId, quality } });
  }

  async unwatch() {
    const w = this.state.watch;
    if (!w) return;
    this._set({ watch: null });
    await this._req(w.kind + '.unsubscribe', { client_id: w.clientId }).catch(() => {});
  }

  async setWatchQuality(quality) {
    const w = this.state.watch;
    this.lastQuality = quality;
    if (!w) return;
    this._set({ watch: { ...w, quality } });
    await this._req(w.kind + '.quality', { client_id: w.clientId, quality });
  }

  /** The viewer shows no picture: ask the publisher for a keyframe. */
  requestKeyframe(kind, clientId) {
    this.client?.notify(kind + '.keyframe', { client_id: clientId });
  }

  // ---- administration (§4.3, §9) ----

  createChannel(props) {
    return this._req('channel.create', props);
  }

  updateChannel(channelId, props) {
    return this._req('channel.update', { channel_id: channelId, ...props });
  }

  moveChannel(channelId, parentId, afterId) {
    return this._req('channel.move', { channel_id: channelId, parent_id: parentId, after_id: afterId });
  }

  deleteChannel(channelId) {
    return this._req('channel.delete', { channel_id: channelId });
  }

  moveClient(clientId, channelId) {
    return this._req('client.move', { client_id: clientId, channel_id: channelId });
  }

  kickClient(clientId, scope, reason) {
    return this._req('client.kick', { client_id: clientId, scope, reason: reason || '' });
  }

  banClient({ clientId, uid, ip, reason, durationS }) {
    const d = { reason: reason || '', duration_s: durationS || 0, ip: !!ip };
    if (clientId) d.client_id = clientId;
    else d.uid = uid;
    return this._req('ban.add', d);
  }

  listBans() {
    return this._req('ban.list', {});
  }

  removeBan(banId) {
    return this._req('ban.remove', { ban_id: banId });
  }

  assignServerGroup(uid, group) {
    return this._req('group.assign', { uid, server_group: group });
  }

  listGroupMembers(group) {
    return this._req('group.list_members', { server_group: group });
  }

  setGroupTalkPower(group, talkPower) {
    return this._req('group.update', { group_id: group, talk_power: talkPower });
  }

  assignChannelGroup(uid, channelId, group) {
    return this._req('channel_group.assign', { uid, channel_id: channelId, channel_group: group });
  }

  createPrivilegeToken(group, uses) {
    return this._req('privilege.create', { server_group: group, uses });
  }

  updateServer(props) {
    return this._req('server.update', props);
  }

  // ---- actions ----

  _req(t, d) {
    if (!this.client) return Promise.reject(new Error('not connected'));
    return this.client.request(t, d);
  }

  joinChannel(channelId, password) {
    return this._req('channel.join', password ? { channel_id: channelId, password } : { channel_id: channelId });
  }

  updateSelf(fields) {
    // Apply mute/deafen locally at once; the server confirms via client.updated.
    if (this.voice && 'muted' in fields) this.voice.setMuted(fields.muted);
    if (this.voice && 'deafened' in fields) this.voice.setDeafened(fields.deafened);
    return this._req('client.update', fields).catch((e) => {
      this._syncVoice();
      throw e;
    });
  }

  redeemToken(token) {
    return this._req('privilege.redeem', { token: token.trim() });
  }

  get self() {
    return this.state.clients[this.state.selfId];
  }
}

/** Channels as a nested tree: [{ channel, children: [...] }] sorted by order. */
export function buildTree(channels) {
  const byParent = new Map();
  for (const c of Object.values(channels)) {
    if (!byParent.has(c.parent_id)) byParent.set(c.parent_id, []);
    byParent.get(c.parent_id).push(c);
  }
  const build = (pid) =>
    (byParent.get(pid) || [])
      .sort((a, b) => a.order - b.order || a.id - b.id)
      .map((c) => ({ channel: c, children: build(c.id) }));
  return build(0);
}

/** Clients grouped by channel id, sorted by nickname. */
export function clientsByChannel(clients) {
  const m = new Map();
  for (const c of Object.values(clients)) {
    if (!m.has(c.channel_id)) m.set(c.channel_id, []);
    m.get(c.channel_id).push(c);
  }
  for (const list of m.values()) list.sort((a, b) => a.nickname.localeCompare(b.nickname));
  return m;
}
