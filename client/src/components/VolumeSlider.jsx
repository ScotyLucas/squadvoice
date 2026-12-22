import { useState } from 'react';
import { useT } from '../i18n/index.jsx';

/**
 * 0–200 % slider for one speaker (above 100 % amplifies). Changes apply live while dragging
 * (onChange(v, false)) and are saved when released (onChange(v, true)).
 */
export function VolumeSlider({ initial, onChange }) {
  const t = useT();
  const [v, setV] = useState(initial);
  const commit = () => onChange(v, true);
  return (
    <label className="volume-slider" title={t('local.volume')}>
      <input
        type="range"
        min="0"
        max="2"
        step="0.05"
        value={v}
        onChange={(e) => {
          const x = Number(e.target.value);
          setV(x);
          onChange(x, false);
        }}
        onPointerUp={commit}
        onKeyUp={commit}
        aria-label={t('local.volume')}
      />
      <span>{Math.round(v * 100)}%</span>
    </label>
  );
}
