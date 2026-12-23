// Settings > Friends: display name, appear offline, Nostr relays.
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useT } from '../i18n/index.jsx';
import { useSettings } from '../store/settings.js';
import { DEFAULT_RELAYS } from '../lib/p2p/nostr.js';
import { friends } from '../lib/p2p/friends.js';
import { Switch } from '../ui/index.jsx';
import { Row } from './controls.jsx';

export function FriendsSection() {
  const t = useT();
  const f = useSettings((s) => s.settings.friends);
  const lastNickname = useSettings((s) => s.settings.lastNickname);
  const setIn = useSettings((s) => s.setIn);
  const set = (patch) => setIn('friends', patch);
  const fstate = useSyncExternalStore(friends.subscribe, friends.getSnapshot);
  const [name, setName] = useState(f.displayName);
  const [relays, setRelays] = useState(f.relays.join('\n'));
  useEffect(() => setRelays(f.relays.join('\n')), [f.relays]);
  const parsed = relays
    .split(/\s+/)
    .map((x) => x.trim())
    .filter(Boolean);
  const invalid = parsed.filter((u) => !/^wss:\/\/[^\s/]+/i.test(u));

  return (
    <>
      <p className="mx-3 mb-3 mt-0 text-[13px] text-dim">{t('friends.settingsIntro')}</p>
      <Row id="friendName" label={t('settings.item.friendName')} hint={t('friends.nameHint')}>
        <input
          value={name}
          maxLength={32}
          placeholder={lastNickname || 'SquadVoice'}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => set({ displayName: name.trim() })}
          onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
          className="!w-56"
        />
      </Row>
      <Row id="friendCode" label={t('settings.item.friendCode')} hint={t('friends.codeHint')}>
        <code className="max-w-72 truncate rounded bg-bg2 px-2 py-1 font-mono text-[11px] text-fg select-all" title={fstate.myCode}>
          {fstate.myCode}
        </code>
      </Row>
      <Row id="appearOffline" label={t('settings.item.appearOffline')} hint={t('friends.appearOfflineHint')}>
        <Switch checked={f.appearOffline} onChange={(appearOffline) => set({ appearOffline })} />
      </Row>
      <Row id="relays" label={t('settings.item.relays')} hint={t('friends.relaysHint')} stacked>
        <textarea rows={4} value={relays} onChange={(e) => setRelays(e.target.value)} className="w-full font-mono !text-[12px]" spellCheck={false} />
        {invalid.length > 0 && <div className="text-[12px] text-danger">{t('friends.relaysInvalid', { list: invalid.join(', ') })}</div>}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn btn-sm btn-primary" disabled={!parsed.length || invalid.length > 0} onClick={() => set({ relays: [...new Set(parsed)] })}>
            {t('friends.relaysSave')}
          </button>
          <button type="button" className="btn btn-sm" onClick={() => set({ relays: DEFAULT_RELAYS })}>
            {t('friends.relaysReset')}
          </button>
          <span className="text-[12px] text-dim">
            {fstate.relays.map((r) => (
              <span key={r.url} className="mr-3 whitespace-nowrap">
                <span className={r.open ? 'text-accent' : 'text-danger'}>●</span> {r.url.replace(/^wss:\/\//, '')}
              </span>
            ))}
          </span>
        </div>
      </Row>
    </>
  );
}
