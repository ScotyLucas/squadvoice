// Building blocks shared by the settings sections.
import { useEffect, useState } from 'react';
import { useT } from '../i18n/index.jsx';
import { Slider } from '../ui/index.jsx';

/** One setting: label (+ hint) and its control; data-setting is the search target. */
export function Row({ id, label, hint, children, stacked }) {
  return (
    <div data-setting={id} className={`rounded-lg px-3 py-2.5 transition-colors ${stacked ? 'space-y-2' : 'flex items-center gap-4'}`}>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] text-fg">{label}</div>
        {hint && <div className="mt-0.5 text-xs text-dim">{hint}</div>}
      </div>
      <div className={stacked ? '' : 'flex flex-none items-center gap-2'}>{children}</div>
    </div>
  );
}

export function Segmented({ value, onChange, options }) {
  return (
    <div className="inline-flex overflow-hidden rounded-md border border-line" role="radiogroup">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={`px-3 py-1 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-dim ${
            value === o.value ? 'bg-select text-fg' : 'bg-bg text-dim hover:text-fg'
          } [&+&]:border-l [&+&]:border-line`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/**
 * A slider row with its value shown on the right. Updates live while
 * dragging (the settings store debounces saving).
 */
export function RangeRow({ id, label, hint, value, min, max, step = 1, format, onChange, disabled }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <Row id={id} label={label} hint={hint} stacked>
      <div className="flex items-center gap-3">
        <Slider
          value={v}
          min={min}
          max={max}
          step={step}
          label={label}
          disabled={disabled}
          onChange={(x) => {
            setV(x);
            onChange(x);
          }}
        />
        <span className="w-14 flex-none text-right text-[13px] tabular-nums text-dim">{format ? format(v) : v}</span>
      </div>
    </Row>
  );
}

export function Soon({ phase, children }) {
  const t = useT();
  return (
    <div className="rounded-lg border border-dashed border-line px-4 py-5 text-[13px] text-dim">
      <div className="mb-1 font-medium text-fg">{t('settings.soonTitle', { phase })}</div>
      {children}
    </div>
  );
}

export const percent = (x) => `${Math.round(x * 100)}%`;
