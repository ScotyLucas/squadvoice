import { useState } from 'react';
import { Dialog } from './Dialog.jsx';
import { useT } from '../i18n/index.jsx';
import { formatAddress, newBookmarkId, parseAddress } from '../lib/bookmarks.js';
import { IconServer, IconWarning } from './icons.jsx';

/**
 * Bookmark list + connect form.
 * onConnect(bookmark, save) is called with a complete bookmark object.
 */
export function ConnectDialog({ bookmarks, defaultNickname, onConnect, onDelete, onClose }) {
  const t = useT();
  const [selected, setSelected] = useState(null);
  const [address, setAddress] = useState('');
  const [nickname, setNickname] = useState(defaultNickname || '');
  const [password, setPassword] = useState('');
  const [label, setLabel] = useState('');
  const [save, setSave] = useState(true);
  const [error, setError] = useState('');

  const pick = (b) => {
    setSelected(b.id);
    setAddress(formatAddress(b));
    setNickname(b.nickname);
    setPassword(b.serverPassword || '');
    setLabel(b.label || '');
    setSave(true);
    setError('');
  };

  const submit = (e) => {
    e.preventDefault();
    const addr = parseAddress(address);
    if (!addr) return setError(t('connect.invalidAddress'));
    const nick = nickname.trim();
    if (!nick) return setError(t('connect.nicknameRequired'));
    const existing = bookmarks.find((b) => b.id === selected);
    const sameServer = existing && existing.host === addr.host && existing.port === addr.port;
    const bookmark = {
      id: existing?.id || newBookmarkId(),
      label: label.trim() || formatAddress(addr),
      host: addr.host,
      port: addr.port,
      nickname: nick,
      serverPassword: password,
      // Keep the pinned fingerprint only if the address did not change.
      fingerprint: sameServer ? existing.fingerprint : undefined,
    };
    onConnect(bookmark, save);
  };

  return (
    <Dialog title={t('connect.title')} onClose={onClose} width={640}>
      <div className="connect-grid">
        <div className="bookmark-list">
          <div className="section-label">{t('connect.bookmarks')}</div>
          {bookmarks.length === 0 && <div className="muted small">{t('connect.noBookmarks')}</div>}
          {bookmarks.map((b) => (
            <button key={b.id} type="button" className={`bookmark ${selected === b.id ? 'active' : ''}`} onClick={() => pick(b)} onDoubleClick={() => onConnect(b, true)}>
              <IconServer />
              <span className="bookmark-text">
                <span className="bookmark-label">{b.label}</span>
                <span className="bookmark-addr">{b.nickname} @ {formatAddress(b)}</span>
              </span>
            </button>
          ))}
        </div>
        <form className="form" onSubmit={submit}>
          <label className="field">
            <span>{t('connect.address')}</span>
            <input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="192.168.1.10" spellCheck={false} autoFocus />
            <small>{t('connect.addressHint')}</small>
          </label>
          <label className="field">
            <span>{t('connect.nickname')}</span>
            <input value={nickname} onChange={(e) => setNickname(e.target.value)} maxLength={32} />
          </label>
          <label className="field">
            <span>{t('connect.password')}</span>
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={t('connect.passwordHint')} />
          </label>
          <label className="field">
            <span>{t('connect.label')}</span>
            <input value={label} onChange={(e) => setLabel(e.target.value)} />
          </label>
          <label className="check">
            <input type="checkbox" checked={save} onChange={(e) => setSave(e.target.checked)} />
            <span>{t('connect.save')}</span>
          </label>
          {error && <div className="form-error">{error}</div>}
          <div className="dialog-footer inline">
            {selected && (
              <button type="button" className="btn btn-danger-ghost" onClick={() => { onDelete(selected); setSelected(null); }}>
                {t('connect.delete')}
              </button>
            )}
            <span className="spacer" />
            <button type="button" className="btn" onClick={onClose}>{t('connect.cancel')}</button>
            <button type="submit" className="btn btn-primary">{t('connect.connect')}</button>
          </div>
        </form>
      </div>
    </Dialog>
  );
}

/** Trust-on-first-use prompt, or a certificate-changed warning when `pinned` is set. */
export function TrustDialog({ address, fingerprint, pinned, onTrust, onCancel }) {
  const t = useT();
  const changed = !!pinned;
  return (
    <Dialog
      title={changed ? t('trust.changedTitle') : t('trust.firstTitle')}
      onClose={onCancel}
      width={560}
      tone={changed ? 'danger' : undefined}
      footer={
        <>
          <button className="btn" onClick={onCancel} autoFocus={changed}>{t('connect.cancel')}</button>
          <button className={`btn ${changed ? 'btn-danger' : 'btn-primary'}`} onClick={onTrust}>
            {changed ? t('trust.trustNew') : t('trust.trust')}
          </button>
        </>
      }
    >
      {changed && <IconWarning width={28} height={28} className="warn-icon" />}
      <p>{changed ? t('trust.changedText', { address }) : t('trust.firstText', { address })}</p>
      {changed && (
        <>
          <div className="section-label">{t('trust.pinned')}</div>
          <code className="fingerprint">{pinned}</code>
        </>
      )}
      <div className="section-label">{t('trust.received')}</div>
      <code className="fingerprint">{fingerprint}</code>
    </Dialog>
  );
}
