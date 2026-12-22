import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useT, useLanguage, errorText } from '../i18n/index.jsx';
import { openExternal } from '../lib/platform.js';
import { IconChannel, IconLock, IconTrash } from './icons.jsx';

const GROUP_GAP_MS = 5 * 60 * 1000; // consecutive messages within 5 min are grouped
const URL_RE = /\bhttps?:\/\/[^\s<>"']+/gi;

/** Plain text with http(s) links (trailing punctuation is not part of a link). */
function Linkified({ text }) {
  const parts = [];
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    let url = m[0];
    const trail = url.match(/[.,;:!?)\]}'"]+$/);
    if (trail && !(trail[0].startsWith(')') && url.includes('('))) url = url.slice(0, -trail[0].length);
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

function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/** Right-hand panel: channel info and its persistent text chat. */
export function ChatPanel({ state, channelId, onSend, onLoadOlder, onDismiss, onDelete, canDelete }) {
  const t = useT();
  const lang = useLanguage();
  const ch = state.channels[channelId];
  const chat = state.chat[channelId];
  const messages = chat?.messages || [];
  const locked = chat?.error?.code === 'no_permission';
  const listRef = useRef(null);
  const stick = useRef(true); // follow new messages while scrolled to the bottom
  const prevHeight = useRef(0);
  const firstId = messages.find((m) => typeof m.id === 'number')?.id;
  const prevFirst = useRef(firstId);

  const timeFmt = useMemo(() => new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit' }), [lang]);
  const dayFmt = useMemo(() => new Intl.DateTimeFormat(lang, { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' }), [lang]);
  // Time column wide enough for the locale's longest time ("23:59" / "11:59 PM").
  const timeWidth = useMemo(() => `${timeFmt.format(new Date(2000, 0, 1, 23, 59)).length * 0.62 + 0.3}em`, [timeFmt]);
  const fullFmt = useMemo(() => new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'medium' }), [lang]);

  const dayLabel = (ts) => {
    const today = dayKey(Date.now());
    const yesterday = dayKey(Date.now() - 86400000);
    const k = dayKey(ts);
    return k === today ? t('chat.today') : k === yesterday ? t('chat.yesterday') : dayFmt.format(ts);
  };

  // Switching channels: start at the bottom.
  useLayoutEffect(() => {
    stick.current = true;
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [channelId]);

  // Keep position when older messages are prepended, follow the bottom otherwise.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (prevFirst.current !== undefined && firstId !== undefined && firstId < prevFirst.current) {
      el.scrollTop += el.scrollHeight - prevHeight.current;
    } else if (stick.current) {
      el.scrollTop = el.scrollHeight;
    }
    prevFirst.current = firstId;
    prevHeight.current = el.scrollHeight;
  }, [messages, firstId]);

  const onScroll = () => {
    const el = listRef.current;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    prevHeight.current = el.scrollHeight;
    if (el.scrollTop < 60 && chat?.hasMore && !chat.loading) onLoadOlder(channelId);
  };

  if (!ch) return <div className="chat-panel empty" />;
  const count = Object.values(state.clients).filter((c) => c.channel_id === ch.id).length;
  const max = state.server?.max_chat_length || 2000;

  let prev = null;
  const rows = messages.map((m) => {
    const newDay = !prev || dayKey(prev.ts) !== dayKey(m.ts);
    const grouped = !newDay && prev && prev.author_uid === m.author_uid && m.ts - prev.ts < GROUP_GAP_MS;
    prev = m;
    const own = m.author_uid === state.uid;
    return (
      <Fragment key={m.id}>
        {newDay && <div className="chat-day"><span>{dayLabel(m.ts)}</span></div>}
        <div className={`msg ${grouped ? 'grouped' : ''} ${m.pending ? 'pending' : ''} ${m.failed ? 'failed' : ''}`}>
          <span className="msg-time" title={fullFmt.format(m.ts)}>{timeFmt.format(m.ts)}</span>
          <div className="msg-main">
            {!grouped && <div className={`msg-author ${own ? 'own' : ''}`}>{m.author_nickname}</div>}
            <div className="msg-text"><Linkified text={m.text} /></div>
            {m.failed && (
              <div className="msg-error">
                {t('chat.failed', { error: errorText(t, m.failed) })}{' '}
                <button className="link-btn" onClick={() => onDismiss(channelId, m.id)}>{t('chat.dismiss')}</button>
              </div>
            )}
          </div>
          {canDelete && typeof m.id === 'number' && (
            <button className="msg-delete icon-btn" title={t('chat.delete')} onClick={() => onDelete(m.id)}>
              <IconTrash />
            </button>
          )}
        </div>
      </Fragment>
    );
  });

  return (
    <div className="chat-panel">
      <header className="chat-header">
        <IconChannel />
        <span className="chat-title">{ch.name}</span>
        {ch.has_password && <IconLock className="status-icon" />}
        <span className="spacer" />
        <span className="muted small">{t('channel.members', { count })}</span>
      </header>
      <div className="chat-topic">{ch.topic || <span className="muted">{t('channel.noTopic')}</span>}</div>
      {ch.description && <div className="chat-description">{ch.description}</div>}
      <div className="chat-body" ref={listRef} onScroll={onScroll} style={{ '--time-w': timeWidth }}>
        {chat?.hasMore && (
          <div className="chat-older">
            {chat.loading ? <span className="muted small">{t('chat.loading')}</span> : (
              <button className="link-btn small" onClick={() => onLoadOlder(channelId)}>{t('chat.loadOlder')}</button>
            )}
          </div>
        )}
        {state.server?.welcome_message && ch.is_default && !chat?.hasMore && <div className="welcome-msg">{state.server.welcome_message}</div>}
        {locked ? (
          <div className="chat-locked"><IconLock /> {t('chat.locked')}</div>
        ) : chat?.error ? (
          <div className="form-error small center">{errorText(t, chat.error)}</div>
        ) : !chat?.loaded ? (
          <div className="muted small center">{t('chat.loading')}</div>
        ) : messages.length === 0 ? (
          <div className="muted small center">{t('chat.empty')}</div>
        ) : null}
        {rows}
      </div>
      <Composer
        key={channelId}
        disabled={locked || !chat?.loaded}
        placeholder={t('chat.placeholder', { channel: ch.name })}
        max={max}
        onSend={(text) => {
          stick.current = true;
          onSend(channelId, text);
        }}
      />
    </div>
  );
}

function Composer({ disabled, placeholder, max, onSend }) {
  const t = useT();
  const [text, setText] = useState('');
  const ref = useRef(null);
  const length = [...text.trim()].length;
  const tooLong = length > max;

  // Auto-grow up to ~6 lines.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 140) + 'px';
  }, [text]);

  useEffect(() => {
    if (!disabled) ref.current?.focus();
  }, [disabled]);

  const send = () => {
    if (disabled || !text.trim() || tooLong) return;
    onSend(text);
    setText('');
  };

  return (
    <div className="composer">
      <textarea
        ref={ref}
        rows={1}
        value={text}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send();
          }
        }}
      />
      {length > max - 200 && <span className={`composer-count ${tooLong ? 'over' : ''}`}>{max - length}</span>}
      <button className="btn btn-primary btn-sm" disabled={disabled || !text.trim() || tooLong} onClick={send}>{t('chat.send')}</button>
    </div>
  );
}
