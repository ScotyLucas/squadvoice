// Friends, presence, private chat and private calls over Nostr (nostr.js),
// without any SquadVoice server.
//
// Messages (wrapped, see nostr.js):
//   stored (relays keep them, delivered when the friend comes online):
//     friend.request { nick, ed }   friend.accept { nick, ed }   friend.remove
//     dm { mid, text }              dm.ack { mids }
//   ephemeral (live only):
//     presence { status, nick, ask }   online | busy | offline; ask = please answer
//     call.ring / call.accept / call.reject / call.busy / call.cancel /
//     call.hangup / call.sdp { call, ... }
//
// `ed` binds the Nostr key to the sender's SquadVoice identity:
// { pub: Ed25519 public key (base64), sig: Ed25519 signature of the Nostr pubkey }.
import { ed25519 } from '@noble/curves/ed25519.js';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import { b64ToBytes, uidFromPublicKey } from '../identity.js';
import { loadJSON, saveJSON } from '../storage.js';
import {
  DEFAULT_RELAYS,
  KIND_EPHEMERAL,
  KIND_STORED,
  RelayPool,
  deriveNostrSecret,
  friendCode,
  parseFriendCode,
  publicKeyHex,
  unwrap,
  wrap,
} from './nostr.js';
import { PrivateCall } from './call.js';
import { ringtone } from './sounds.js';

const FILE = 'friends.json';
const DM_FILE = 'friend-messages.json';
const MAX_MESSAGES = 500; // per friend, kept locally
const MAX_TEXT = 4000;
const PRESENCE_EVERY_MS = 60_000;
const PRESENCE_TIMEOUT_MS = 150_000;
const RING_EVERY_MS = 4000;
const RING_TIMEOUT_MS = 45_000;
const EPHEMERAL_MAX_AGE_S = 60;
const STORED_TTL_S = 30 * 24 * 3600; // relays may drop requests / messages after this

const nowS = () => Math.floor(Date.now() / 1000);
const randomId = () => bytesToHex(randomBytes(12));

export class Friends {
  constructor() {
    this.state = {
      ready: false,
      myPub: '',
      myCode: '',
      relays: [],
      friends: {}, // pub -> { pub, nick, uid, addedAt }
      incoming: {}, // pub -> { pub, nick, uid, at }
      outgoing: {}, // pub -> { pub, at }
      presence: {}, // pub -> { status, at }
      messages: {}, // pub -> [{ mid, mine, text, at, delivered }]
      unread: {}, // pub -> count
      call: null, // PrivateCall state
      notice: null, // { kind, pub, at } for the UI (toast)
    };
    this.listeners = new Set();
    this.call = null;
    this.settings = { relays: DEFAULT_RELAYS, appearOffline: false, displayName: '' };
    this.audio = null;
    this.viewing = null; // pub whose conversation is on screen
    this.lastSync = 0;
    this.saveTimer = null;
    this.ringTimer = null;
  }

  subscribe = (fn) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = () => this.state;

  _set(patch) {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  // ---------------- start / settings ----------------

  /** identity: lib/identity.js object; settings: { relays, appearOffline, displayName }. */
  async start(identity, settings, audio) {
    if (this.pool) return;
    this.audio = audio;
    this.settings = { ...this.settings, ...settings };
    this.edSecret = identity.secretKey;
    this.edPub = identity.publicKeyB64;
    this.secret = deriveNostrSecret(identity.secretKey);
    this.myPub = publicKeyHex(this.secret);
    const saved = await loadJSON(FILE, null);
    const msgs = await loadJSON(DM_FILE, {});
    // A regenerated identity has a new key: the old friends can't reach it.
    const same = saved?.myPub === this.myPub;
    this.lastSync = same ? saved.lastSync || 0 : 0;
    this._set({
      ready: true,
      myPub: this.myPub,
      myCode: friendCode(this.myPub),
      friends: same ? saved.friends || {} : {},
      incoming: same ? saved.incoming || {} : {},
      outgoing: same ? saved.outgoing || {} : {},
      unread: same ? saved.unread || {} : {},
      messages: same ? msgs || {} : {},
    });
    this.pool = new RelayPool({
      onEvent: (e) => this._onEvent(e),
      onStatus: (relays) => {
        const wasOffline = !this.state.relays.some((r) => r.open);
        this._set({ relays });
        if (wasOffline && relays.some((r) => r.open)) this._announce(true);
      },
    });
    this._subscribe();
    this.pool.setRelays(this.settings.relays);
    this.presenceTimer = setInterval(() => {
      this._announce(false);
      this._expirePresence();
    }, PRESENCE_EVERY_MS);
    window.addEventListener('beforeunload', () => this._sayOffline());
  }

  /** Identity regenerated / imported: start over with the new key. */
  async restart(identity) {
    this.stop();
    this.pool = null;
    await this.start(identity, this.settings, this.audio);
  }

  stop() {
    this._sayOffline();
    this.call?.end('hangup');
    clearInterval(this.presenceTimer);
    this.pool?.close();
  }

  applySettings(s) {
    const prev = this.settings;
    this.settings = { ...this.settings, ...s };
    if (!this.pool) return;
    if (JSON.stringify(prev.relays) !== JSON.stringify(this.settings.relays)) this.pool.setRelays(this.settings.relays);
    if (prev.appearOffline !== this.settings.appearOffline) {
      if (this.settings.appearOffline) this._sayOffline();
      else this._announce(true);
    }
    if (prev.displayName !== this.settings.displayName) this._announce(false);
  }

  applyAudio(audio) {
    this.audio = audio;
    this.call?.applySettings(audio);
  }

  _subscribe() {
    const since = this.lastSync ? this.lastSync - 600 : nowS() - 7 * 24 * 3600;
    this.pool.subscribe([
      { kinds: [KIND_STORED], '#p': [this.myPub], since },
      { kinds: [KIND_EPHEMERAL], '#p': [this.myPub], since: nowS() - 30 },
    ]);
  }

  _nick() {
    return (this.settings.displayName || '').trim().slice(0, 32) || 'SquadVoice';
  }

  _edProof() {
    return { pub: this.edPub, sig: bytesToHex(ed25519.sign(hexToBytes(this.myPub), this.edSecret)) };
  }

  /** The SquadVoice uid of a friend if their ed proof checks out. */
  _uidFrom(ed, nostrPub) {
    try {
      const pub = b64ToBytes(ed.pub);
      if (!ed25519.verify(hexToBytes(ed.sig), hexToBytes(nostrPub), pub)) return '';
      return uidFromPublicKey(pub);
    } catch {
      return '';
    }
  }

  _send(to, payload, stored) {
    if (!this.pool) return;
    const p = stored ? { ...payload, expires: nowS() + STORED_TTL_S } : payload;
    this.pool.publish(wrap(this.secret, to, p, stored ? KIND_STORED : KIND_EPHEMERAL));
  }

  _save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      const s = this.state;
      saveJSON(FILE, { myPub: this.myPub, lastSync: this.lastSync, friends: s.friends, incoming: s.incoming, outgoing: s.outgoing, unread: s.unread }).catch((e) =>
        console.warn('friends save', e),
      );
      saveJSON(DM_FILE, s.messages).catch((e) => console.warn('messages save', e));
    }, 400);
  }

  // ---------------- friends ----------------

  /** Sends a friend request to a code. Returns 'sent' | 'self' | 'already' | 'invalid'. */
  addFriend(code) {
    const pub = parseFriendCode(code);
    if (!pub) return 'invalid';
    if (pub === this.myPub) return 'self';
    if (this.state.friends[pub]) return 'already';
    if (this.state.incoming[pub]) {
      this.acceptRequest(pub);
      return 'accepted';
    }
    this._send(pub, { t: 'friend.request', nick: this._nick(), ed: this._edProof() }, true);
    this._set({ outgoing: { ...this.state.outgoing, [pub]: { pub, at: Date.now() } } });
    this._save();
    return 'sent';
  }

  acceptRequest(pub) {
    const req = this.state.incoming[pub];
    if (!req) return;
    const { [pub]: _, ...incoming } = this.state.incoming;
    this._send(pub, { t: 'friend.accept', nick: this._nick(), ed: this._edProof() }, true);
    this._set({ incoming, friends: { ...this.state.friends, [pub]: { pub, nick: req.nick, uid: req.uid, addedAt: Date.now() } } });
    this._save();
    this._sendPresence(pub, true);
  }

  declineRequest(pub) {
    const { [pub]: _, ...incoming } = this.state.incoming;
    this._set({ incoming });
    this._save();
  }

  cancelRequest(pub) {
    const { [pub]: _, ...outgoing } = this.state.outgoing;
    this._set({ outgoing });
    this._save();
  }

  removeFriend(pub) {
    if (this.call?.peer === pub) this.hangup();
    this._send(pub, { t: 'friend.remove' }, true);
    const { [pub]: _, ...friends } = this.state.friends;
    const { [pub]: __, ...presence } = this.state.presence;
    this._set({ friends, presence });
    this._save();
  }

  renameFriend(pub, alias) {
    const f = this.state.friends[pub];
    if (!f) return;
    this._set({ friends: { ...this.state.friends, [pub]: { ...f, alias: alias.trim().slice(0, 32) || undefined } } });
    this._save();
  }

  // ---------------- presence ----------------

  _myStatus() {
    if (this.settings.appearOffline) return 'offline';
    return this.call ? 'busy' : 'online';
  }

  _sendPresence(pub, ask) {
    if (this.settings.appearOffline) return;
    this._send(pub, { t: 'presence', status: this._myStatus(), nick: this._nick(), ask });
  }

  /** Tells every friend we're here (ask: they answer with theirs). */
  _announce(ask) {
    for (const pub of Object.keys(this.state.friends)) this._sendPresence(pub, ask);
  }

  _sayOffline() {
    for (const pub of Object.keys(this.state.friends)) this._send(pub, { t: 'presence', status: 'offline' });
  }

  _expirePresence() {
    const cut = Date.now() - PRESENCE_TIMEOUT_MS;
    let changed = false;
    const presence = { ...this.state.presence };
    for (const [pub, p] of Object.entries(presence)) {
      if (p.status !== 'offline' && p.at < cut) {
        presence[pub] = { status: 'offline', at: p.at };
        changed = true;
      }
    }
    if (changed) this._set({ presence });
  }

  // ---------------- chat ----------------

  sendMessage(pub, text) {
    text = (text || '').trim().slice(0, MAX_TEXT);
    if (!text || !this.state.friends[pub]) return;
    const mid = randomId();
    this._send(pub, { t: 'dm', mid, text }, true);
    this._addMessage(pub, { mid, mine: true, text, at: Date.now(), delivered: false });
  }

  _addMessage(pub, m) {
    const list = this.state.messages[pub] || [];
    if (list.some((x) => x.mid === m.mid)) return false;
    const next = [...list, m].sort((a, b) => a.at - b.at).slice(-MAX_MESSAGES);
    const patch = { messages: { ...this.state.messages, [pub]: next } };
    if (!m.mine && this.viewing !== pub) patch.unread = { ...this.state.unread, [pub]: (this.state.unread[pub] || 0) + 1 };
    this._set(patch);
    this._save();
    return true;
  }

  /** The conversation on screen (marks it read); null when none. */
  setViewing(pub) {
    this.viewing = pub;
    if (pub && this.state.unread[pub]) {
      const { [pub]: _, ...unread } = this.state.unread;
      this._set({ unread });
      this._save();
    }
  }

  clearConversation(pub) {
    const { [pub]: _, ...messages } = this.state.messages;
    this._set({ messages });
    this._save();
  }

  // ---------------- incoming ----------------

  _onEvent(outer) {
    const u = unwrap(this.secret, this.myPub, outer);
    if (!u) return;
    const { from, payload: m } = u;
    const ephemeral = outer.kind === KIND_EPHEMERAL;
    if (ephemeral && nowS() - outer.created_at > EPHEMERAL_MAX_AGE_S) return;
    if (!ephemeral && outer.created_at > this.lastSync) {
      this.lastSync = outer.created_at;
      this._save();
    }
    const friend = this.state.friends[from];
    switch (m.t) {
      case 'friend.request': {
        if (friend) {
          // They lost us (e.g. reinstalled): accept again silently.
          this._send(from, { t: 'friend.accept', nick: this._nick(), ed: this._edProof() }, true);
          break;
        }
        const req = { pub: from, nick: String(m.nick || '').slice(0, 32), uid: m.ed ? this._uidFrom(m.ed, from) : '', at: u.at * 1000 };
        if (this.state.outgoing[from]) {
          // Both asked each other: that's a yes.
          this._set({ incoming: { ...this.state.incoming, [from]: req } });
          this.acceptRequest(from);
          const { [from]: _, ...outgoing } = this.state.outgoing;
          this._set({ outgoing });
          break;
        }
        this._set({ incoming: { ...this.state.incoming, [from]: req }, notice: { kind: 'request', pub: from, nick: req.nick, at: Date.now() } });
        this._save();
        break;
      }
      case 'friend.accept': {
        if (!this.state.outgoing[from] && !friend) break; // never asked
        const { [from]: _, ...outgoing } = this.state.outgoing;
        const nick = String(m.nick || '').slice(0, 32);
        this._set({
          outgoing,
          friends: { ...this.state.friends, [from]: { ...(friend || {}), pub: from, nick, uid: m.ed ? this._uidFrom(m.ed, from) : friend?.uid || '', addedAt: friend?.addedAt || Date.now() } },
          notice: friend ? this.state.notice : { kind: 'accepted', pub: from, nick, at: Date.now() },
        });
        this._save();
        this._sendPresence(from, true);
        break;
      }
      case 'friend.remove': {
        if (!friend || u.at * 1000 < (friend.addedAt || 0) - 60_000) break; // older than the friendship
        const { [from]: _, ...friends } = this.state.friends;
        this._set({ friends });
        this._save();
        break;
      }
      case 'presence': {
        if (!friend) break;
        const status = ['online', 'busy', 'offline'].includes(m.status) ? m.status : 'online';
        const patch = { presence: { ...this.state.presence, [from]: { status, at: Date.now() } } };
        if (m.nick && m.nick !== friend.nick) patch.friends = { ...this.state.friends, [from]: { ...friend, nick: String(m.nick).slice(0, 32) } };
        this._set(patch);
        if (patch.friends) this._save();
        if (m.ask) this._sendPresence(from, false);
        break;
      }
      case 'dm': {
        if (!friend || typeof m.text !== 'string' || typeof m.mid !== 'string') break;
        const added = this._addMessage(from, { mid: m.mid.slice(0, 32), mine: false, text: m.text.slice(0, MAX_TEXT), at: Math.min(u.at * 1000, Date.now()) });
        // Acked as a stored event too: they may be gone by now. Repeats (a
        // relay re-delivering) are acked again in case the first ack was lost.
        this._send(from, { t: 'dm.ack', mids: [m.mid] }, true);
        if (added && this.viewing !== from) this._set({ notice: { kind: 'message', pub: from, nick: friend.alias || friend.nick, text: m.text.slice(0, 120), at: Date.now() } });
        break;
      }
      case 'dm.ack': {
        const list = this.state.messages[from];
        if (!list || !Array.isArray(m.mids)) break;
        const mids = new Set(m.mids);
        if (!list.some((x) => x.mine && !x.delivered && mids.has(x.mid))) break;
        this._set({ messages: { ...this.state.messages, [from]: list.map((x) => (x.mine && mids.has(x.mid) ? { ...x, delivered: true } : x)) } });
        this._save();
        break;
      }
      default:
        if (m.t.startsWith('call.')) this._onCallSignal(from, m, friend);
    }
  }

  // ---------------- calls ----------------

  _newCall(id, peer, outgoing) {
    const call = new PrivateCall({
      id,
      peer,
      outgoing,
      audio: this.audio,
      signal: (msg) => this._send(peer, { ...msg, call: id }),
      onState: (s) => {
        if (this.call !== call && s.phase !== 'ended') return;
        this._set({ call: s });
        if (s.phase !== 'ringing') ringtone.stop();
        if (s.phase === 'ended') this._callEnded(call, s);
      },
    });
    this.call = call;
    this._set({ call: call.state });
    this._announce(false); // busy
    return call;
  }

  _callEnded(call, s) {
    if (this.call !== call) return;
    clearInterval(this.ringTimer);
    clearTimeout(this.ringTimeout);
    ringtone.stop();
    if (['missed', 'noanswer', 'rejected', 'busy', 'failed', 'cancelled'].includes(s.endReason) || s.startedAt) {
      // A line in the conversation: "Missed call", "Call, 4:12", ...
      const dur = s.startedAt ? Date.now() - s.startedAt : 0;
      this._addMessage(call.peer, { mid: 'call-' + call.id, mine: call.outgoing, call: { reason: s.endReason, duration: dur }, text: '', at: Date.now() });
    }
    this.call = null;
    // Keep the ended state on screen for a moment ("Call ended").
    this._set({ call: s });
    clearTimeout(this.endedTimer);
    this.endedTimer = setTimeout(() => !this.call && this._set({ call: null }), 2500);
    this._announce(false);
  }

  /** Calls a friend. Returns false if a call is already going on. */
  startCall(pub) {
    if (this.call || !this.state.friends[pub]) return false;
    const id = randomId();
    const call = this._newCall(id, pub, true);
    const ring = () => this._send(pub, { t: 'call.ring', call: id, nick: this._nick() });
    ring();
    this.ringTimer = setInterval(ring, RING_EVERY_MS);
    this.ringTimeout = setTimeout(() => {
      if (call.state.phase === 'ringing') {
        this._send(pub, { t: 'call.cancel', call: id });
        call.end('noanswer');
      }
    }, RING_TIMEOUT_MS);
    ringtone.start('outgoing');
    return true;
  }

  accept() {
    const call = this.call;
    if (!call || call.outgoing || call.state.phase !== 'ringing') return;
    clearTimeout(this.ringTimeout);
    this._send(call.peer, { t: 'call.accept', call: call.id });
    call.start().catch((e) => {
      console.error('call start', e);
      call.end('failed');
    });
  }

  reject() {
    const call = this.call;
    if (!call || call.outgoing || call.state.phase !== 'ringing') return;
    this._send(call.peer, { t: 'call.reject', call: call.id });
    call.end('rejected');
  }

  hangup() {
    const call = this.call;
    if (!call) return;
    if (call.state.phase === 'ringing') {
      if (call.outgoing) {
        this._send(call.peer, { t: 'call.cancel', call: call.id });
        return call.end('cancelled');
      }
      return this.reject();
    }
    this._send(call.peer, { t: 'call.hangup', call: call.id });
    call.end('hangup');
  }

  /** The PrivateCall object (controls: mute, video, volume ...). */
  currentCall() {
    return this.call;
  }

  _onCallSignal(from, m, friend) {
    if (!friend || typeof m.call !== 'string') return;
    const call = this.call;
    const mine = call && call.id === m.call && call.peer === from;
    switch (m.t) {
      case 'call.ring': {
        if (mine) return; // repeated ring
        if (call) {
          // Both called each other at the same time: the smaller key takes the other's call.
          if (call.peer === from && call.outgoing && call.state.phase === 'ringing' && this.myPub < from) {
            clearInterval(this.ringTimer);
            clearTimeout(this.ringTimeout);
            this.call = null;
            call.end('cancelled');
            const c = this._newCall(m.call, from, false);
            this.accept();
            return c;
          }
          if (call.peer !== from || !call.outgoing) this._send(from, { t: 'call.busy', call: m.call });
          return;
        }
        const c = this._newCall(m.call, from, false);
        ringtone.start('incoming');
        this.ringTimeout = setTimeout(() => c.state.phase === 'ringing' && c.end('missed'), RING_TIMEOUT_MS);
        this._set({ notice: { kind: 'call', pub: from, nick: friend.alias || friend.nick, at: Date.now() } });
        break;
      }
      case 'call.accept':
        if (!mine || !call.outgoing || call.state.phase !== 'ringing') return;
        clearInterval(this.ringTimer);
        clearTimeout(this.ringTimeout);
        call.start().catch((e) => {
          console.error('call start', e);
          call.end('failed');
        });
        break;
      case 'call.sdp':
        if (mine && (m.type === 'offer' || m.type === 'answer') && typeof m.sdp === 'string') {
          call.handleSdp(m).catch((e) => {
            console.error('call sdp', e);
            call.end('failed');
          });
        }
        break;
      case 'call.reject':
        if (mine && call.outgoing) call.end('rejected');
        break;
      case 'call.busy':
        if (mine && call.outgoing && call.state.phase === 'ringing') call.end('busy');
        break;
      case 'call.cancel':
        if (mine && call.state.phase === 'ringing') call.end('missed');
        break;
      case 'call.hangup':
        if (mine) call.end('remote');
        break;
      default:
    }
  }
}

export const friends = new Friends();
// Dev builds only: lets the e2e tests inspect the friends service.
if (import.meta.env?.DEV && typeof window !== 'undefined') window.__friends = friends;
