import { useEffect, useMemo, useState } from 'react';
import { useT, errorText, useLanguage } from '../i18n/index.jsx';
import { buildTree } from '../lib/session.js';
import { Dialog } from './Dialog.jsx';

// ---- helpers ----

/** Runs an async submit with busy state; errors are shown in the dialog. */
function useSubmit(fn) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (...args) => {
    setBusy(true);
    setError('');
    try {
      await fn(...args);
    } catch (e) {
      setError(e?.code ? errorText(t, e) : String(e?.message || e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

/** Channels in display order with their depth: [{ channel, depth }]. */
export function flatChannels(channels) {
  const out = [];
  const walk = (nodes, depth) => {
    for (const n of nodes) {
      out.push({ channel: n.channel, depth });
      walk(n.children, depth + 1);
    }
  };
  walk(buildTree(channels), 0);
  return out;
}

const indent = (depth) => '   '.repeat(depth);
const BITRATES = [16000, 24000, 32000, 48000, 64000, 96000, 128000];

function Footer({ busy, error, submitLabel, onClose, danger }) {
  const t = useT();
  return (
    <>
      {error && <span className="form-error small footer-error">{error}</span>}
      <button type="button" className="btn" onClick={onClose}>{t('connect.cancel')}</button>
      <button type="submit" form="admin-form" className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`} disabled={busy}>{submitLabel}</button>
    </>
  );
}

// ---- channels ----

/** Create or edit a channel. */
export function ChannelDialog({ channel, parent, canSetDefault, onSubmit, onClose }) {
  const t = useT();
  const editing = !!channel;
  const [name, setName] = useState(channel?.name || '');
  const [topic, setTopic] = useState(channel?.topic || '');
  const [description, setDescription] = useState(channel?.description || '');
  const [pwMode, setPwMode] = useState(channel?.has_password ? 'keep' : 'none'); // keep | none | set
  const [password, setPassword] = useState('');
  const [maxClients, setMaxClients] = useState(channel?.max_clients ?? 0);
  const [talkPower, setTalkPower] = useState(channel?.needed_talk_power ?? 0);
  const [bitrate, setBitrate] = useState(channel?.codec_bitrate || 64000);
  const [isDefault, setIsDefault] = useState(false);
  const { busy, error, run } = useSubmit(onSubmit);

  const submit = (e) => {
    e.preventDefault();
    const p = {
      name: name.trim(),
      topic: topic.trim(),
      description,
      max_clients: Math.max(0, Number(maxClients) || 0),
      needed_talk_power: Math.max(0, Number(talkPower) || 0),
      codec_bitrate: Number(bitrate),
    };
    if (pwMode === 'set') p.password = password;
    else if (pwMode === 'none' && channel?.has_password) p.password = '';
    if (editing && isDefault) p.is_default = true;
    run(p);
  };

  const canPassword = !channel?.is_default && !isDefault;
  return (
    <Dialog
      title={editing ? t('admin.editChannel', { name: channel.name }) : parent ? t('admin.createSubchannel', { name: parent.name }) : t('admin.createChannel')}
      onClose={onClose}
      width={520}
      footer={<Footer busy={busy} error={error} onClose={onClose} submitLabel={editing ? t('admin.save') : t('admin.create')} />}
    >
      <form id="admin-form" className="form" onSubmit={submit}>
        <label className="field">
          <span>{t('admin.channelName')}</span>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} required autoFocus />
        </label>
        <label className="field">
          <span>{t('admin.topic')}</span>
          <input value={topic} onChange={(e) => setTopic(e.target.value)} maxLength={255} />
        </label>
        <label className="field">
          <span>{t('admin.description')}</span>
          <textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={4000} />
        </label>
        <div className="field">
          <span>{t('admin.password')}</span>
          {canPassword ? (
            <div className="form-row">
              <select value={pwMode} onChange={(e) => setPwMode(e.target.value)} className="narrow">
                {channel?.has_password && <option value="keep">{t('admin.passwordKeep')}</option>}
                <option value="none">{t('admin.passwordNone')}</option>
                <option value="set">{channel?.has_password ? t('admin.passwordChange') : t('admin.passwordSet')}</option>
              </select>
              {pwMode === 'set' && <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required maxLength={72} placeholder={t('admin.newPassword')} />}
            </div>
          ) : (
            <small>{t('admin.defaultNoPassword')}</small>
          )}
        </div>
        <div className="form-grid three">
          <label className="field">
            <span>{t('admin.maxClients')}</span>
            <input type="number" min="0" max="1024" value={maxClients} onChange={(e) => setMaxClients(e.target.value)} />
            <small>{t('admin.zeroUnlimited')}</small>
          </label>
          <label className="field">
            <span>{t('admin.neededTalkPower')}</span>
            <input type="number" min="0" max="1000" value={talkPower} onChange={(e) => setTalkPower(e.target.value)} />
          </label>
          <label className="field">
            <span>{t('admin.bitrate')}</span>
            <select value={bitrate} onChange={(e) => setBitrate(e.target.value)}>
              {BITRATES.map((b) => <option key={b} value={b}>{b / 1000} kbps</option>)}
            </select>
          </label>
        </div>
        {editing && !channel.is_default && canSetDefault && (
          <label className="check">
            <input type="checkbox" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} /> {t('admin.makeDefault')}
          </label>
        )}
      </form>
    </Dialog>
  );
}

/** Move a channel: choose a new parent and the position among its siblings. */
export function MoveChannelDialog({ channel, channels, onSubmit, onClose }) {
  const t = useT();
  const all = useMemo(() => flatChannels(channels), [channels]);
  // A channel can't move into itself or its subchannels.
  const banned = useMemo(() => {
    const set = new Set([channel.id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const c of Object.values(channels)) if (set.has(c.parent_id) && !set.has(c.id)) { set.add(c.id); grew = true; }
    }
    return set;
  }, [channel.id, channels]);
  const [parentId, setParentId] = useState(channel.parent_id);
  const siblings = all.filter((x) => x.channel.parent_id === Number(parentId) && x.channel.id !== channel.id).map((x) => x.channel);
  const prevSibling = () => {
    const sib = Object.values(channels).filter((c) => c.parent_id === channel.parent_id && c.id !== channel.id && c.order < channel.order).sort((a, b) => b.order - a.order);
    return sib[0]?.id || 0;
  };
  const [afterId, setAfterId] = useState(prevSibling);
  const { busy, error, run } = useSubmit(onSubmit);

  return (
    <Dialog title={t('admin.moveChannel', { name: channel.name })} onClose={onClose} width={460}
      footer={<Footer busy={busy} error={error} onClose={onClose} submitLabel={t('admin.move')} />}>
      <form id="admin-form" className="form" onSubmit={(e) => { e.preventDefault(); run(Number(parentId), Number(afterId)); }}>
        <label className="field">
          <span>{t('admin.parent')}</span>
          <select value={parentId} onChange={(e) => { setParentId(Number(e.target.value)); setAfterId(0); }}>
            <option value={0}>{t('admin.topLevel')}</option>
            {all.filter((x) => !banned.has(x.channel.id)).map(({ channel: c, depth }) => (
              <option key={c.id} value={c.id}>{indent(depth)}{c.name}</option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{t('admin.position')}</span>
          <select value={afterId} onChange={(e) => setAfterId(Number(e.target.value))}>
            <option value={0}>{t('admin.first')}</option>
            {siblings.map((c) => <option key={c.id} value={c.id}>{t('admin.after', { name: c.name })}</option>)}
          </select>
        </label>
      </form>
    </Dialog>
  );
}

export function ConfirmDialog({ title, text, confirmLabel, onConfirm, onClose }) {
  const { busy, error, run } = useSubmit(onConfirm);
  return (
    <Dialog title={title} onClose={onClose} tone="danger" width={440}
      footer={<Footer busy={busy} error={error} onClose={onClose} submitLabel={confirmLabel} danger />}>
      <form id="admin-form" onSubmit={(e) => { e.preventDefault(); run(); }}>
        <p>{text}</p>
      </form>
    </Dialog>
  );
}

// ---- clients ----

export function MoveClientDialog({ client, channels, onSubmit, onClose }) {
  const t = useT();
  const all = useMemo(() => flatChannels(channels), [channels]);
  const [target, setTarget] = useState(all.find((x) => x.channel.id !== client.channel_id)?.channel.id || 0);
  const { busy, error, run } = useSubmit(onSubmit);
  return (
    <Dialog title={t('admin.moveClient', { nick: client.nickname })} onClose={onClose} width={420}
      footer={<Footer busy={busy} error={error} onClose={onClose} submitLabel={t('admin.move')} />}>
      <form id="admin-form" className="form" onSubmit={(e) => { e.preventDefault(); run(Number(target)); }}>
        <label className="field">
          <span>{t('admin.targetChannel')}</span>
          <select value={target} onChange={(e) => setTarget(e.target.value)} size={Math.min(10, all.length)}>
            {all.map(({ channel: c, depth }) => (
              <option key={c.id} value={c.id} disabled={c.id === client.channel_id}>{indent(depth)}{c.name}</option>
            ))}
          </select>
          <small>{t('admin.moveIgnores')}</small>
        </label>
      </form>
    </Dialog>
  );
}

export function KickDialog({ client, scope, onSubmit, onClose }) {
  const t = useT();
  const [reason, setReason] = useState('');
  const { busy, error, run } = useSubmit(onSubmit);
  return (
    <Dialog title={t(scope === 'server' ? 'admin.kickServerTitle' : 'admin.kickChannelTitle', { nick: client.nickname })} onClose={onClose} tone={scope === 'server' ? 'danger' : undefined} width={420}
      footer={<Footer busy={busy} error={error} onClose={onClose} submitLabel={t('admin.kick')} danger={scope === 'server'} />}>
      <form id="admin-form" className="form" onSubmit={(e) => { e.preventDefault(); run(reason.trim()); }}>
        <p className="muted small">{t(scope === 'server' ? 'admin.kickServerText' : 'admin.kickChannelText')}</p>
        <label className="field">
          <span>{t('admin.reason')}</span>
          <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} autoFocus placeholder={t('admin.optional')} />
        </label>
      </form>
    </Dialog>
  );
}

const DURATIONS = [
  ['d10m', 600],
  ['d1h', 3600],
  ['d1d', 86400],
  ['d1w', 7 * 86400],
  ['d30d', 30 * 86400],
  ['dPerm', 0],
];

export function BanDialog({ client, onSubmit, onClose }) {
  const t = useT();
  const [reason, setReason] = useState('');
  const [duration, setDuration] = useState(86400);
  const [ip, setIp] = useState(false);
  const { busy, error, run } = useSubmit(onSubmit);
  return (
    <Dialog title={t('admin.banTitle', { nick: client.nickname })} onClose={onClose} tone="danger" width={440}
      footer={<Footer busy={busy} error={error} onClose={onClose} submitLabel={t('admin.ban')} danger />}>
      <form id="admin-form" className="form" onSubmit={(e) => { e.preventDefault(); run({ reason: reason.trim(), durationS: Number(duration), ip }); }}>
        <label className="field">
          <span>{t('admin.reason')}</span>
          <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} autoFocus placeholder={t('admin.optional')} />
        </label>
        <label className="field">
          <span>{t('admin.duration')}</span>
          <select value={duration} onChange={(e) => setDuration(e.target.value)}>
            {DURATIONS.map(([k, s]) => <option key={k} value={s}>{t('admin.' + k)}</option>)}
          </select>
        </label>
        <label className="check">
          <input type="checkbox" checked={ip} onChange={(e) => setIp(e.target.checked)} /> {t('admin.banIp')}
        </label>
        <small className="muted">{t('admin.banIpHint')}</small>
      </form>
    </Dialog>
  );
}

// ---- server administration ----

const GROUPS = ['admin', 'moderator', 'guest'];

/** Tabs: server settings, bans, groups, privilege tokens (each only with its permission). */
export function ServerAdminDialog({ state, session, initialTab, onClose }) {
  const t = useT();
  const has = (p) => state.permissions.includes(p);
  const tabs = [
    has('server.modify') && 'settings',
    has('client.ban') && 'bans',
    (has('group.modify') || has('group.assign')) && 'groups',
    has('privilege.create') && 'tokens',
  ].filter(Boolean);
  const [tab, setTab] = useState(tabs.includes(initialTab) ? initialTab : tabs[0]);
  return (
    <Dialog title={t('admin.serverTitle')} onClose={onClose} width={640}
      footer={<button className="btn btn-primary" onClick={onClose}>{t('settings.close')}</button>}>
      <div className="tabs">
        {tabs.map((x) => <button key={x} className={`tab ${tab === x ? 'active' : ''}`} onClick={() => setTab(x)}>{t('admin.tab.' + x)}</button>)}
      </div>
      {tab === 'settings' && <ServerSettingsTab state={state} session={session} />}
      {tab === 'bans' && <BansTab session={session} />}
      {tab === 'groups' && <GroupsTab state={state} session={session} canModify={has('group.modify')} canAssign={has('group.assign')} />}
      {tab === 'tokens' && <TokensTab state={state} session={session} />}
    </Dialog>
  );
}

function ServerSettingsTab({ state, session }) {
  const t = useT();
  const [name, setName] = useState(state.server?.name || '');
  const [welcome, setWelcome] = useState(state.server?.welcome_message || '');
  const [maxClients, setMaxClients] = useState(state.server?.max_clients || 64);
  const [pwMode, setPwMode] = useState('keep');
  const [password, setPassword] = useState('');
  const [saved, setSaved] = useState(false);
  const { busy, error, run } = useSubmit(async () => {
    const p = { name: name.trim(), welcome_message: welcome, max_clients: Number(maxClients) };
    if (pwMode === 'set') p.password = password;
    if (pwMode === 'none') p.password = '';
    await session.updateServer(p);
    setSaved(true);
    setPwMode('keep');
    setPassword('');
  });
  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); setSaved(false); run(); }}>
      <label className="field"><span>{t('admin.serverName')}</span><input value={name} onChange={(e) => setName(e.target.value)} maxLength={64} required /></label>
      <label className="field"><span>{t('admin.welcome')}</span><textarea rows={3} value={welcome} onChange={(e) => setWelcome(e.target.value)} maxLength={1000} /></label>
      <label className="field narrow-field"><span>{t('admin.serverMaxClients')}</span><input type="number" min="1" max="1024" value={maxClients} onChange={(e) => setMaxClients(e.target.value)} /></label>
      <div className="field">
        <span>{t('admin.serverPassword')}</span>
        <div className="form-row">
          <select value={pwMode} onChange={(e) => setPwMode(e.target.value)} className="narrow">
            <option value="keep">{t('admin.passwordKeep')}</option>
            <option value="none">{t('admin.passwordNone')}</option>
            <option value="set">{t('admin.passwordSet')}</option>
          </select>
          {pwMode === 'set' && <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required maxLength={128} />}
        </div>
        <small>{t('admin.serverPasswordHint')}</small>
      </div>
      <div className="form-row">
        <button className="btn btn-primary" disabled={busy}>{t('admin.save')}</button>
        {saved && <span className="ok-text small">{t('admin.saved')}</span>}
        {error && <span className="form-error small">{error}</span>}
      </div>
    </form>
  );
}

function BansTab({ session }) {
  const t = useT();
  const lang = useLanguage();
  const [bans, setBans] = useState(null);
  const [error, setError] = useState('');
  const fmt = useMemo(() => new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'short' }), [lang]);
  const load = () => session.listBans().then((r) => setBans(r.bans), (e) => setError(errorText(t, e)));
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const remove = async (id) => {
    try {
      await session.removeBan(id);
      load();
    } catch (e) {
      setError(errorText(t, e));
    }
  };
  if (error) return <div className="form-error">{error}</div>;
  if (!bans) return <div className="muted">{t('chat.loading')}</div>;
  if (!bans.length) return <div className="muted">{t('admin.noBans')}</div>;
  return (
    <table className="admin-table">
      <thead><tr><th>{t('admin.who')}</th><th>{t('admin.reason')}</th><th>{t('admin.until')}</th><th /></tr></thead>
      <tbody>
        {bans.map((b) => (
          <tr key={b.id}>
            <td>
              <div>{b.nickname || '—'}</div>
              <div className="muted tiny mono">{b.uid}{b.ip ? ` · IP ${b.ip}` : ''}</div>
            </td>
            <td>{b.reason || <span className="muted">—</span>}</td>
            <td className="nowrap">{b.expires_at ? fmt.format(b.expires_at) : t('admin.dPerm')}</td>
            <td><button className="btn btn-sm" onClick={() => remove(b.id)}>{t('admin.unban')}</button></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function GroupsTab({ state, session, canModify, canAssign }) {
  const t = useT();
  const [group, setGroup] = useState('admin');
  const [members, setMembers] = useState(null);
  const [tp, setTp] = useState({});
  const [msg, setMsg] = useState('');
  const groups = Object.fromEntries((state.serverGroups || []).map((g) => [g.id, g]));
  const myGroup = state.myServerGroup;
  const load = (g) => {
    setMembers(null);
    if (canAssign) session.listGroupMembers(g).then((r) => setMembers(r.members), (e) => setMsg(errorText(t, e)));
  };
  useEffect(() => { load(group); }, [group]); // eslint-disable-line react-hooks/exhaustive-deps

  const saveTp = async (g) => {
    try {
      await session.setGroupTalkPower(g, Number(tp[g]));
      setMsg(t('admin.saved'));
    } catch (e) {
      setMsg(errorText(t, e));
    }
  };
  const demote = async (uid) => {
    try {
      await session.assignServerGroup(uid, 'guest');
      load(group);
    } catch (e) {
      setMsg(errorText(t, e));
    }
  };

  return (
    <div className="form">
      <table className="admin-table">
        <thead><tr><th>{t('admin.group')}</th><th>{t('admin.talkPower')}</th><th /></tr></thead>
        <tbody>
          {GROUPS.map((g) => (
            <tr key={g}>
              <td><span className={`badge badge-${g}`}>{t('group.' + g)}</span></td>
              <td>
                <input type="number" min="0" max="1000" className="tp-input" disabled={!canModify}
                  value={tp[g] ?? groups[g]?.talk_power ?? 0} onChange={(e) => setTp({ ...tp, [g]: e.target.value })} />
              </td>
              <td>{canModify && tp[g] != null && Number(tp[g]) !== groups[g]?.talk_power && <button className="btn btn-sm" onClick={() => saveTp(g)}>{t('admin.save')}</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {msg && <small className="muted">{msg}</small>}
      {canAssign && (
        <>
          <div className="section-label">{t('admin.members')}</div>
          <div className="segmented">
            {GROUPS.slice(0, 2).map((g) => <button key={g} className={group === g ? 'active' : ''} onClick={() => setGroup(g)}>{t('group.' + g)}</button>)}
          </div>
          {!members ? <div className="muted small">{t('chat.loading')}</div> : members.length === 0 ? <div className="muted small">{t('admin.noMembers')}</div> : (
            <table className="admin-table">
              <tbody>
                {members.map((m) => (
                  <tr key={m.uid}>
                    <td><div>{m.last_nickname}</div><div className="muted tiny mono">{m.uid}</div></td>
                    <td className="right-cell">
                      {m.uid !== state.uid && (myGroup === 'admin' || group !== 'admin') && (
                        <button className="btn btn-sm" onClick={() => demote(m.uid)}>{t('admin.removeFromGroup')}</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <small className="muted">{t('admin.assignHint')}</small>
        </>
      )}
    </div>
  );
}

function TokensTab({ state, session }) {
  const t = useT();
  const [group, setGroup] = useState(state.myServerGroup === 'admin' ? 'moderator' : 'guest');
  const [uses, setUses] = useState(1);
  const [token, setToken] = useState('');
  const [copied, setCopied] = useState(false);
  const { busy, error, run } = useSubmit(async () => {
    const r = await session.createPrivilegeToken(group, Number(uses));
    setToken(r.token);
    setCopied(false);
  });
  const allowed = state.myServerGroup === 'admin' ? GROUPS : GROUPS.slice(1);
  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); run(); }}>
      <p className="muted small">{t('admin.tokenText')}</p>
      <div className="form-grid">
        <label className="field">
          <span>{t('admin.group')}</span>
          <select value={group} onChange={(e) => setGroup(e.target.value)}>
            {allowed.map((g) => <option key={g} value={g}>{t('group.' + g)}</option>)}
          </select>
        </label>
        <label className="field">
          <span>{t('admin.uses')}</span>
          <input type="number" min="1" max="1000" value={uses} onChange={(e) => setUses(e.target.value)} />
        </label>
      </div>
      <div className="form-row">
        <button className="btn btn-primary" disabled={busy}>{t('admin.createToken')}</button>
        {error && <span className="form-error small">{error}</span>}
      </div>
      {token && (
        <div className="field">
          <span>{t('admin.newToken')}</span>
          <code className="fingerprint">{token}</code>
          <div className="form-row">
            <button type="button" className="btn btn-sm" onClick={async () => { await navigator.clipboard.writeText(token); setCopied(true); }}>
              {copied ? t('settings.copied') : t('settings.copy')}
            </button>
            <small className="warn-text">{t('admin.tokenOnce')}</small>
          </div>
        </div>
      )}
    </form>
  );
}
