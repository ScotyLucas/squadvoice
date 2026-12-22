import { useState } from 'react';
import { Dialog } from './Dialog.jsx';
import { LANGUAGES, useT } from '../i18n/index.jsx';
import { exportIdentity, importIdentity } from '../lib/identity.js';
import { AudioSettings } from './AudioSettings.jsx';

const LANGUAGE_NAMES = { hu: 'Magyar', en: 'English' };

export function SettingsDialog({ settings, audio, onAudio, video, onVideo, pttError, identity, onSettings, onIdentity, onClose, initialTab = 'general' }) {
  const t = useT();
  const [tab, setTab] = useState(initialTab);
  const [exported, setExported] = useState('');
  const [copied, setCopied] = useState(false);
  const [importText, setImportText] = useState('');
  const [importMsg, setImportMsg] = useState('');

  const copy = async () => {
    await navigator.clipboard.writeText(exported);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const doImport = async () => {
    try {
      const id = await importIdentity(importText);
      onIdentity(id);
      setImportText('');
      setImportMsg(t('settings.imported'));
    } catch (e) {
      setImportMsg(e.message);
    }
  };

  return (
    <Dialog
      title={t('settings.title')}
      onClose={onClose}
      width={600}
      footer={<button className="btn btn-primary" onClick={onClose}>{t('settings.close')}</button>}
    >
      <div className="tabs">
        <button className={`tab ${tab === 'general' ? 'active' : ''}`} onClick={() => setTab('general')}>{t('settings.general')}</button>
        <button className={`tab ${tab === 'audio' ? 'active' : ''}`} onClick={() => setTab('audio')}>{t('settings.audio')}</button>
        <button className={`tab ${tab === 'identity' ? 'active' : ''}`} onClick={() => setTab('identity')}>{t('settings.identity')}</button>
      </div>

      {tab === 'general' && (
        <div className="form">
          <label className="field">
            <span>{t('settings.language')}</span>
            <select value={settings.language || ''} onChange={(e) => onSettings({ language: e.target.value || null })}>
              <option value="">{t('settings.languageSystem')}</option>
              {LANGUAGES.map((l) => <option key={l} value={l}>{LANGUAGE_NAMES[l]}</option>)}
            </select>
          </label>
        </div>
      )}

      {tab === 'audio' && <AudioSettings audio={audio} onAudio={onAudio} video={video} onVideo={onVideo} pttError={pttError} />}

      {tab === 'identity' && (
        <div className="form">
          <p className="muted small">{t('settings.identityHint')}</p>
          <label className="field">
            <span>{t('settings.uid')}</span>
            <code className="fingerprint">{identity?.uid}</code>
          </label>
          <div className="field">
            <span>{t('settings.export')}</span>
            {!exported ? (
              <button className="btn" onClick={() => setExported(exportIdentity(identity))}>{t('settings.export')}</button>
            ) : (
              <>
                <textarea readOnly value={exported} rows={2} className="mono" onFocus={(e) => e.target.select()} />
                <small className="warn-text">{t('settings.exportHint')}</small>
                <button className="btn" onClick={copy}>{copied ? t('settings.copied') : t('settings.copy')}</button>
              </>
            )}
          </div>
          <div className="field">
            <span>{t('settings.import')}</span>
            <textarea rows={2} className="mono" value={importText} placeholder={t('settings.importPlaceholder')} onChange={(e) => setImportText(e.target.value)} spellCheck={false} />
            <button className="btn btn-danger-ghost" disabled={!importText.trim()} onClick={doImport}>{t('settings.importConfirm')}</button>
            {importMsg && <small>{importMsg}</small>}
          </div>
        </div>
      )}
    </Dialog>
  );
}
