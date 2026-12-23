import { useEffect, useRef, useState } from 'react';
import { useT } from '../i18n/index.jsx';

/** Modal dialog. Escape and backdrop click call onClose (if given). */
export function Dialog({ title, onClose, children, footer, width = 460, tone }) {
  const ref = useRef(null);
  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose?.();
    window.addEventListener('keydown', onKey);
    ref.current?.querySelector('input, textarea, select, button')?.focus();
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose?.()}>
      <div className={`dialog ${tone ? 'dialog-' + tone : ''}`} style={{ width }} ref={ref} role="dialog" aria-modal="true" aria-label={title}>
        <div className="dialog-title">{title}</div>
        <div className="dialog-body">{children}</div>
        {footer && <div className="dialog-footer">{footer}</div>}
      </div>
    </div>
  );
}

/** Simple one-field prompt. onSubmit may return a promise; a rejection shows its message. */
export function PromptDialog({ title, text, label, type = 'text', submitLabel, initial = '', onSubmit, onClose }) {
  const t = useT();
  const [value, setValue] = useState(initial);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await onSubmit(value);
    } catch (err) {
      setError(err.message || String(err));
      setBusy(false);
    }
  };
  return (
    <Dialog title={title} onClose={onClose}>
      <form onSubmit={submit} className="form">
        {text && <p className="muted">{text}</p>}
        <label className="field">
          <span>{label}</span>
          <input type={type} value={value} onChange={(e) => setValue(e.target.value)} autoFocus spellCheck={false} />
        </label>
        {error && <div className="form-error">{error}</div>}
        <div className="dialog-footer inline">
          <button type="button" className="btn" onClick={onClose}>{t('connect.cancel')}</button>
          <button type="submit" className="btn btn-primary" disabled={busy || !value}>{submitLabel}</button>
        </div>
      </form>
    </Dialog>
  );
}
