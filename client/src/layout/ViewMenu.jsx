// Top bar "View" menu: show/hide panels, layout presets, reset.
import { LayoutDashboard, RotateCcw } from 'lucide-react';
import { useT } from '../i18n/index.jsx';
import { PANELS, PRESETS, useLayout } from '../store/layout.js';
import {
  DropdownCheck,
  DropdownContent,
  DropdownItem,
  DropdownLabel,
  DropdownMenu,
  DropdownRadio,
  DropdownSeparator,
  DropdownTrigger,
} from '../ui/index.jsx';

export function ViewMenu() {
  const t = useT();
  const layout = useLayout((s) => s.layout);
  const setHidden = useLayout((s) => s.setHidden);
  const applyPreset = useLayout((s) => s.applyPreset);
  const reset = useLayout((s) => s.reset);
  return (
    <DropdownMenu>
      <DropdownTrigger asChild>
        <button type="button" className="btn btn-sm" title={t('layout.viewHint')}>
          <LayoutDashboard size={15} /> {t('layout.view')}
        </button>
      </DropdownTrigger>
      <DropdownContent align="start">
        <DropdownLabel>{t('layout.panels')}</DropdownLabel>
        {PANELS.map((p) => (
          <DropdownCheck key={p} checked={!layout.hidden[p]} onChange={(on) => setHidden(p, !on)}>
            {t('panel.' + p)}
          </DropdownCheck>
        ))}
        <DropdownSeparator />
        <DropdownLabel>{t('layout.presets')}</DropdownLabel>
        <DropdownRadio
          value={layout.preset || ''}
          onChange={applyPreset}
          options={Object.keys(PRESETS).map((k) => ({ value: k, label: t('layout.preset.' + k) }))}
        />
        <DropdownSeparator />
        <DropdownItem icon={<RotateCcw size={14} />} onSelect={reset}>
          {t('layout.reset')}
        </DropdownItem>
      </DropdownContent>
    </DropdownMenu>
  );
}
