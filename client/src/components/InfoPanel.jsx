// User / server info panel: the server, the selected channel and yourself.
import { Hash, Server, User } from 'lucide-react';
import { useT } from '../i18n/index.jsx';
import { formatAddress } from '../lib/bookmarks.js';

function Row({ label, children }) {
  return (
    <div className="flex gap-3 py-0.5 text-[13px]">
      <span className="w-28 flex-none text-dim">{label}</span>
      <span className="min-w-0 break-words text-fg">{children}</span>
    </div>
  );
}

function Block({ icon, title, children }) {
  return (
    <div className="border-b border-line px-3 py-2.5">
      <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-dim">
        {icon}
        {title}
      </div>
      {children}
    </div>
  );
}

export function InfoPanel({ state, channelId }) {
  const t = useT();
  if (state.status !== 'connected') {
    return <div className="grid h-full place-items-center p-4 text-center text-[13px] text-dim">{t('info.notConnected')}</div>;
  }
  const me = state.clients[state.selfId];
  const ch = state.channels[channelId];
  const clients = Object.values(state.clients);
  const inChannel = ch ? clients.filter((c) => c.channel_id === ch.id).length : 0;
  return (
    <div className="h-full overflow-auto select-text">
      <Block icon={<Server size={13} />} title={t('info.server')}>
        <Row label={t('info.name')}>{state.server?.name}</Row>
        <Row label={t('info.address')}>{state.bookmark ? formatAddress(state.bookmark) : '—'}</Row>
        <Row label={t('info.clients')}>
          {clients.length} / {state.server?.max_clients}
        </Row>
        <Row label={t('info.version')}>{state.server?.version}</Row>
      </Block>
      {ch && (
        <Block icon={<Hash size={13} />} title={t('info.channel')}>
          <Row label={t('info.name')}>{ch.name}</Row>
          {ch.topic && <Row label={t('admin.topic')}>{ch.topic}</Row>}
          <Row label={t('info.members')}>{ch.max_clients ? `${inChannel} / ${ch.max_clients}` : inChannel}</Row>
          <Row label={t('admin.neededTalkPower')}>{ch.needed_talk_power}</Row>
          <Row label={t('admin.bitrate')}>{Math.round(ch.codec_bitrate / 1000)} kbps</Row>
          {ch.description && <p className="mt-1.5 whitespace-pre-wrap text-[13px] text-dim">{ch.description}</p>}
        </Block>
      )}
      {me && (
        <Block icon={<User size={13} />} title={t('info.you')}>
          <Row label={t('connect.nickname')}>{me.nickname}</Row>
          <Row label={t('info.group')}>{t('group.' + me.server_group)}</Row>
          <Row label={t('admin.talkPower')}>{me.talk_power}</Row>
          <Row label={t('settings.uid')}>
            <code className="text-xs">{state.uid}</code>
          </Row>
        </Block>
      )}
    </div>
  );
}

export function SoundboardPlaceholder() {
  const t = useT();
  return <div className="grid h-full place-items-center p-4 text-center text-[13px] text-dim">{t('soundboard.soon')}</div>;
}
