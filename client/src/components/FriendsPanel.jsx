// Friends panel: your friend code, adding friends, requests, the friend list
// with presence, and the private conversation with one friend.
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Check, Copy, MessageSquare, MoreHorizontal, Phone, PhoneIncoming, PhoneMissed, PhoneOff, PhoneOutgoing, UserPlus, X } from 'lucide-react';
import { useLanguage, useT } from '../i18n/index.jsx';
import { openExternal } from '../lib/platform.js';
import { DropdownContent, DropdownItem, DropdownMenu, DropdownTrigger, IconButton } from '../ui/index.jsx';

const URL_RE = /\bhttps?:\/\/[^\s<>"']+/gi;

function Linkified({ text }) {
  const parts = [];
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    let url = m[0].replace(/[.,;:!?)\]}'"]+$/, '');
    if (m.index > last) parts.push(text.slice(last, m.index));
    parts.push(
      <a key={m.index} href={url} onClick={(e) => { e.preventDefault(); openExternal(url); }} title={url}>
        {url}
      </a>,
    );
    last = m.index + url.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

export const friendName = (f) => (f ? f.alias || f.nick || f.pub.slice(0, 8) : '');

const STATUS_ORDER = { busy: 0, online: 1, offline: 2 };
const DOT = { online: 'bg-accent', busy: 'bg-warn', offline: 'bg-line' };

function StatusDot({ status }) {
  return <span className={`inline-block h-2.5 w-2.5 flex-none rounded-full ${DOT[status] || DOT.offline}`} />;
}

function CopyButton({ text, label }) {
  const t = useT();
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-sm flex-none"
      onClick={() => {
        navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        });
      }}
    >
      {done ? <Check size={14} /> : <Copy size={14} />} {done ? t('friends.copied') : label}
    </button>
  );
}

function AddFriend({ fstate, onAdd, onClose }) {
  const t = useT();
  const [code, setCode] = useState('');
  const [msg, setMsg] = useState(null);
  const input = useRef(null);
  useEffect(() => input.current?.focus(), []);
  const submit = (e) => {
    e.preventDefault();
    const r = onAdd(code);
    setMsg({ r, ok: r === 'sent' || r === 'accepted' });
    if (r === 'sent' || r === 'accepted') setCode('');
  };
  return (
    <div className="space-y-2 border-b border-line px-3 py-3">
      <div className="text-[12px] text-dim">{t('friends.yourCode')}</div>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded bg-bg2 px-2 py-1 font-mono text-[11px] text-fg select-all" title={fstate.myCode}>
          {fstate.myCode}
        </code>
        <CopyButton text={fstate.myCode} label={t('friends.copy')} />
      </div>
      <form onSubmit={submit} className="flex items-center gap-2 pt-1">
        <input ref={input} value={code} onChange={(e) => setCode(e.target.value)} placeholder={t('friends.codePlaceholder')} className="min-w-0 flex-1 font-mono !text-[12px]" aria-label={t('friends.codePlaceholder')} />
        <button type="submit" className="btn btn-sm btn-primary flex-none" disabled={!code.trim()}>
          {t('friends.send')}
        </button>
        <IconButton label={t('friends.close')} onClick={onClose}>
          <X size={14} />
        </IconButton>
      </form>
      {msg && <div className={`text-[12px] ${msg.ok ? 'text-accent' : 'text-danger'}`}>{t('friends.add.' + msg.r)}</div>}
    </div>
  );
}

function RequestRow({ req, incoming, onAccept, onDecline, onCancel }) {
  const t = useT();
  return (
    <div className="flex items-center gap-2 px-3 py-1.5 text-[13px]">
      <UserPlus size={14} className="flex-none text-dim" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-fg">{incoming ? req.nick || req.pub.slice(0, 8) : req.pub.slice(0, 12) + '…'}</div>
        <div className="text-[11px] text-dim">{t(incoming ? 'friends.incoming' : 'friends.outgoing')}</div>
      </div>
      {incoming ? (
        <>
          <button type="button" className="btn btn-sm btn-primary" onClick={onAccept}>{t('friends.accept')}</button>
          <IconButton label={t('friends.decline')} onClick={onDecline}><X size={14} /></IconButton>
        </>
      ) : (
        <IconButton label={t('friends.cancelRequest')} onClick={onCancel}><X size={14} /></IconButton>
      )}
    </div>
  );
}

function FriendRow({ f, status, unread, inCall, onOpen, onCall, onRemove, onRename }) {
  const t = useT();
  return (
    <div className="group flex items-center gap-2 px-3 py-1.5 text-[13px] hover:bg-hover">
      <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none focus-visible:underline" onClick={onOpen}>
        <StatusDot status={status} />
        <span className={`truncate ${status === 'offline' ? 'text-dim' : 'text-fg'}`}>{friendName(f)}</span>
        {status === 'busy' && <span className="flex-none text-[11px] text-dim">{t('friends.status.busy')}</span>}
        {unread > 0 && <span className="ml-auto flex-none rounded-full bg-accent px-1.5 text-[11px] font-semibold text-accent-ink">{unread}</span>}
      </button>
      <IconButton label={t('friends.chat')} onClick={onOpen}><MessageSquare size={14} /></IconButton>
      <IconButton label={t('friends.call')} onClick={onCall} disabled={inCall || status === 'offline'}>
        <Phone size={14} />
      </IconButton>
      <DropdownMenu>
        <DropdownTrigger asChild>
          <button type="button" className="icon-btn" aria-label={t('friends.more')}><MoreHorizontal size={14} /></button>
        </DropdownTrigger>
        <DropdownContent>
          <DropdownItem onSelect={onRename}>{t('friends.rename')}</DropdownItem>
          <DropdownItem danger onSelect={onRemove}>{t('friends.remove')}</DropdownItem>
        </DropdownContent>
      </DropdownMenu>
    </div>
  );
}

function callLine(t, m, fmtDuration) {
  const c = m.call;
  if (c.duration) return { icon: m.mine ? PhoneOutgoing : PhoneIncoming, text: t('friends.callLine.done', { duration: fmtDuration(c.duration) }) };
  const key = c.reason === 'missed' ? 'missed' : c.reason === 'rejected' ? (m.mine ? 'declinedByThem' : 'declined') : c.reason === 'busy' ? 'busy' : c.reason === 'failed' ? 'failed' : 'noAnswer';
  return { icon: key === 'missed' ? PhoneMissed : PhoneOff, text: t('friends.callLine.' + key), warn: key === 'missed' || key === 'failed' };
}

export function formatDuration(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, '0');
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function Conversation({ f, status, messages, myName, inCall, onBack, onSend, onCall }) {
  const t = useT();
  const lang = useLanguage();
  const [text, setText] = useState('');
  const list = useRef(null);
  const stick = useRef(true);
  const timeFmt = useMemo(() => new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit' }), [lang]);
  const dayFmt = useMemo(() => new Intl.DateTimeFormat(lang, { month: 'long', day: 'numeric', weekday: 'long' }), [lang]);
  useLayoutEffect(() => {
    if (stick.current && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [messages.length]);
  const send = () => {
    if (!text.trim()) return;
    onSend(text);
    setText('');
    stick.current = true;
  };
  let lastDay = '';
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex flex-none items-center gap-2 border-b border-line px-2 py-1.5">
        <IconButton label={t('friends.back')} onClick={onBack}><ArrowLeft size={15} /></IconButton>
        <StatusDot status={status} />
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-fg">{friendName(f)}</span>
        <IconButton label={t('friends.call')} onClick={onCall} disabled={inCall || status === 'offline'}><Phone size={15} /></IconButton>
      </header>
      <div
        ref={list}
        className="chat-body min-h-0 flex-1"
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {!messages.length && <div className="muted small center">{t('friends.noMessages')}</div>}
        {messages.map((m, i) => {
          const day = new Date(m.at).toDateString();
          const newDay = day !== lastDay;
          lastDay = day;
          const prev = messages[i - 1];
          const grouped = !newDay && prev && !prev.call && !m.call && prev.mine === m.mine && m.at - prev.at < 5 * 60_000;
          if (m.call) {
            const l = callLine(t, m, formatDuration);
            const Icon = l.icon;
            return (
              <Fragment key={m.mid}>
                {newDay && <div className="chat-day"><span>{dayFmt.format(m.at)}</span></div>}
                <div className={`flex items-center gap-2 px-3.5 py-1 text-[12px] ${l.warn ? 'text-danger' : 'text-dim'}`}>
                  <Icon size={13} /> {l.text} · {timeFmt.format(m.at)}
                </div>
              </Fragment>
            );
          }
          return (
            <Fragment key={m.mid}>
              {newDay && <div className="chat-day"><span>{dayFmt.format(m.at)}</span></div>}
              <div className={`msg ${grouped ? 'grouped' : ''} ${m.mine && !m.delivered ? 'pending' : ''}`}>
                <span className="msg-time">{timeFmt.format(m.at)}</span>
                <div className="msg-main">
                  {!grouped && <div className={`msg-author ${m.mine ? 'own' : ''}`}>{m.mine ? myName : friendName(f)}</div>}
                  <div className="msg-text"><Linkified text={m.text} /></div>
                </div>
                {m.mine && <span className="flex-none self-end pb-0.5 text-[10px] text-dim" title={t(m.delivered ? 'friends.delivered' : 'friends.sending')}>{m.delivered ? '✓' : '…'}</span>}
              </div>
            </Fragment>
          );
        })}
      </div>
      <div className="composer">
        <textarea
          rows={1}
          value={text}
          maxLength={4000}
          placeholder={t('friends.messagePlaceholder', { name: friendName(f) })}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
        />
        <button type="button" className="btn btn-primary" onClick={send} disabled={!text.trim()}>{t('chat.send')}</button>
      </div>
    </div>
  );
}

/**
 * @param fstate  the friends service snapshot
 * @param api     { addFriend, acceptRequest, declineRequest, cancelRequest, removeFriend, renameFriend, sendMessage, startCall, setViewing }
 */
export function FriendsPanel({ fstate, api, myName, openPub, onOpenPub, onRename, onConfirmRemove }) {
  const t = useT();
  const [adding, setAdding] = useState(false);
  const inCall = !!fstate.call && fstate.call.phase !== 'ended';

  useEffect(() => {
    api.setViewing(openPub || null);
    return () => api.setViewing(null);
  }, [openPub, api]);

  const friends = useMemo(() => {
    const list = Object.values(fstate.friends).map((f) => ({ f, status: fstate.presence[f.pub]?.status || 'offline' }));
    list.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || friendName(a.f).localeCompare(friendName(b.f)));
    return list;
  }, [fstate.friends, fstate.presence]);

  if (!fstate.ready) return <div className="grid h-full place-items-center text-[13px] text-dim">{t('friends.starting')}</div>;

  const open = openPub && fstate.friends[openPub];
  if (open) {
    return (
      <Conversation
        f={open}
        status={fstate.presence[openPub]?.status || 'offline'}
        messages={fstate.messages[openPub] || []}
        myName={myName}
        inCall={inCall}
        onBack={() => onOpenPub(null)}
        onSend={(text) => api.sendMessage(openPub, text)}
        onCall={() => api.startCall(openPub)}
      />
    );
  }

  const incoming = Object.values(fstate.incoming);
  const outgoing = Object.values(fstate.outgoing);
  const relaysUp = fstate.relays.filter((r) => r.open).length;
  const online = friends.filter((x) => x.status !== 'offline');
  const offline = friends.filter((x) => x.status === 'offline');
  const section = (title, n) => (
    <div className="px-3 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-wide text-dim">
      {title} {n != null && <span className="font-normal">— {n}</span>}
    </div>
  );
  const row = ({ f, status }) => (
    <FriendRow
      key={f.pub}
      f={f}
      status={status}
      unread={fstate.unread[f.pub] || 0}
      inCall={inCall}
      onOpen={() => onOpenPub(f.pub)}
      onCall={() => api.startCall(f.pub)}
      onRemove={() => onConfirmRemove(f)}
      onRename={() => onRename(f)}
    />
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex flex-none items-center gap-2 border-b border-line px-3 py-1.5">
        <span className={`text-[11px] ${relaysUp ? 'text-dim' : 'text-warn'}`} title={fstate.relays.map((r) => `${r.open ? '●' : '○'} ${r.url}`).join('\n')}>
          {relaysUp ? t('friends.relays', { n: relaysUp, total: fstate.relays.length }) : t('friends.noRelays')}
        </span>
        <span className="flex-1" />
        <button type="button" className={`btn btn-sm ${adding ? '' : 'btn-primary'}`} onClick={() => setAdding((a) => !a)}>
          <UserPlus size={14} /> {t('friends.add')}
        </button>
      </header>
      {adding && <AddFriend fstate={fstate} onAdd={api.addFriend} onClose={() => setAdding(false)} />}
      <div className="min-h-0 flex-1 overflow-auto pb-2">
        {(incoming.length > 0 || outgoing.length > 0) && (
          <>
            {section(t('friends.requests'), incoming.length + outgoing.length)}
            {incoming.map((r) => (
              <RequestRow key={r.pub} req={r} incoming onAccept={() => api.acceptRequest(r.pub)} onDecline={() => api.declineRequest(r.pub)} />
            ))}
            {outgoing.map((r) => (
              <RequestRow key={r.pub} req={r} onCancel={() => api.cancelRequest(r.pub)} />
            ))}
          </>
        )}
        {!friends.length && !incoming.length && !outgoing.length && (
          <div className="px-4 py-6 text-center text-[13px] text-dim">
            <p className="m-0 mb-3">{t('friends.empty')}</p>
            {!adding && (
              <button type="button" className="btn btn-sm btn-primary" onClick={() => setAdding(true)}>
                <UserPlus size={14} /> {t('friends.add')}
              </button>
            )}
          </div>
        )}
        {online.length > 0 && section(t('friends.online'), online.length)}
        {online.map(row)}
        {offline.length > 0 && section(t('friends.offline'), offline.length)}
        {offline.map(row)}
      </div>
    </div>
  );
}
