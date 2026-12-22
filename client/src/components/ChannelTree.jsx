import { useMemo, useState } from 'react';
import { useT } from '../i18n/index.jsx';
import { buildTree, clientsByChannel } from '../lib/session.js';
import { IconChannel, IconChevron, IconHeadphonesOff, IconHome, IconLock, IconMicOff, IconMoon, IconCamera, IconScreen, IconServer, IconUser, IconVolumeOff } from './icons.jsx';

/**
 * TeamSpeak-style tree: server → channels → clients.
 * Double-click a channel to join it.
 */
export function ChannelTree({ state, selectedChannelId, onSelect, onJoin, onWatch, onContextMenu, userAudio = {}, showAvatars = true }) {
  const t = useT();
  const tree = useMemo(() => buildTree(state.channels), [state.channels]);
  const members = useMemo(() => clientsByChannel(state.clients), [state.clients]);
  const [collapsed, setCollapsed] = useState(() => new Set());
  const myChannel = state.clients[state.selfId]?.channel_id;

  const toggle = (id) =>
    setCollapsed((s) => {
      const n = new Set(s);
      n.has(id) ? n.delete(id) : n.add(id);
      return n;
    });

  const renderClient = (c, depth) => {
    const self = c.client_id === state.selfId;
    let statusIcon = null;
    const local = self ? null : userAudio[c.uid];
    if (local?.muted) statusIcon = <IconVolumeOff className="status-icon off" title={t('local.mutedHint')} />;
    else if (c.deafened) statusIcon = <IconHeadphonesOff className="status-icon off" />;
    else if (c.muted) statusIcon = <IconMicOff className="status-icon off" />;
    else if (c.away) statusIcon = <IconMoon className="status-icon away" />;
    return (
      <div
        key={'c' + c.client_id}
        className={`tree-row client ${self ? 'self' : ''} ${c.speaking ? 'speaking' : ''}`}
        onContextMenu={(e) => { e.preventDefault(); onContextMenu?.(e, 'client', c); }}
        style={{ paddingLeft: 12 + (depth + 1) * 16 }}
        title={`${c.nickname} — ${t('group.' + c.server_group)}${c.away && c.away_message ? ' — ' + c.away_message : ''}`}
      >
        <span className={`talk-dot ${c.speaking ? 'on' : ''} ${!c.can_talk ? 'no-talk' : ''}`}>
          {showAvatars && <IconUser />}
        </span>
        <span className="row-name">{c.nickname}</span>
        {c.server_group !== 'guest' && <span className={`badge badge-${c.server_group}`}>{t('group.' + c.server_group)}</span>}
        {self && <span className="muted small">({t('tree.you')})</span>}
        <span className="spacer" />
        {local && !local.muted && local.volume != null && local.volume !== 1 && (
          <span className="muted small" title={t('local.volumeHint')}>{Math.round(local.volume * 100)}%</span>
        )}
        {c.camera_sharing && !local?.hideVideo && (
          <button
            className={`screen-badge ${state.watch?.kind === 'camera' && state.watch.clientId === c.client_id ? 'active' : ''}`}
            title={self ? t('camera.youShare') : t('camera.watch', { nick: c.nickname })}
            disabled={self || c.channel_id !== myChannel}
            onClick={(e) => { e.stopPropagation(); onWatch?.('camera', c.client_id); }}
          >
            <IconCamera />
          </button>
        )}
        {c.screen_sharing && !local?.hideVideo && (
          <button
            className={`screen-badge ${state.watch?.kind === 'screen' && state.watch.clientId === c.client_id ? 'active' : ''}`}
            title={self ? t('screen.youShare') : t('screen.watch', { nick: c.nickname })}
            disabled={self || c.channel_id !== myChannel}
            onClick={(e) => { e.stopPropagation(); onWatch?.('screen', c.client_id); }}
          >
            <IconScreen />
          </button>
        )}
        {statusIcon}
      </div>
    );
  };

  const renderNode = ({ channel: ch, children }, depth) => {
    const list = members.get(ch.id) || [];
    const hasKids = children.length > 0 || list.length > 0;
    const open = !collapsed.has(ch.id);
    const full = ch.max_clients > 0 && list.length >= ch.max_clients;
    return (
      <div key={ch.id}>
        <div
          className={`tree-row channel ${selectedChannelId === ch.id ? 'selected' : ''} ${myChannel === ch.id ? 'current' : ''}`}
          style={{ paddingLeft: 12 + depth * 16 }}
          onClick={() => onSelect(ch.id)}
          onDoubleClick={() => onJoin(ch)}
          onContextMenu={(e) => { e.preventDefault(); onSelect(ch.id); onContextMenu?.(e, 'channel', ch); }}
          title={ch.topic || ch.name}
        >
          <span className="chevron" onClick={(e) => { e.stopPropagation(); hasKids && toggle(ch.id); }}>
            {hasKids ? <IconChevron open={open} /> : null}
          </span>
          {ch.is_default ? <IconHome className="ch-icon" /> : <IconChannel className={`ch-icon ${full ? 'full' : ''}`} />}
          <span className="row-name">{ch.name}</span>
          {ch.topic && <span className="row-topic">{ch.topic}</span>}
          <span className="spacer" />
          {state.unread[ch.id] > 0 && (
            <span className="unread-badge" title={t('chat.unread', { count: state.unread[ch.id] })}>
              {state.unread[ch.id] > 99 ? '99+' : state.unread[ch.id]}
            </span>
          )}
          {ch.has_password && <IconLock className="status-icon" />}
          {ch.max_clients > 0 && <span className="muted small">{list.length}/{ch.max_clients}</span>}
        </div>
        {open && (
          <>
            {list.map((c) => renderClient(c, depth))}
            {children.map((n) => renderNode(n, depth + 1))}
          </>
        )}
      </div>
    );
  };

  return (
    <div className="tree" role="tree">
      <div className="tree-row server" onContextMenu={(e) => { e.preventDefault(); onContextMenu?.(e, 'server'); }}>
        <IconServer className="ch-icon" />
        <span className="row-name">{state.server?.name}</span>
        <span className="spacer" />
        <span className="muted small">{Object.keys(state.clients).length}/{state.server?.max_clients}</span>
      </div>
      {tree.map((n) => renderNode(n, 0))}
    </div>
  );
}
