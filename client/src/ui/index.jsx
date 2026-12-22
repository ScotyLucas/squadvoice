// Small UI primitives on Radix UI + Tailwind, shared by the new components.
import { forwardRef } from 'react';
import * as Tooltip from '@radix-ui/react-tooltip';
import * as RSwitch from '@radix-ui/react-switch';
import * as RSlider from '@radix-ui/react-slider';
import * as Menu from '@radix-ui/react-dropdown-menu';
import { Check, ChevronRight } from 'lucide-react';

export const TooltipProvider = ({ children }) => (
  <Tooltip.Provider delayDuration={350} skipDelayDuration={200}>
    {children}
  </Tooltip.Provider>
);

/** Wraps a child element with a tooltip. */
export function Tip({ label, side = 'top', children }) {
  if (!label) return children;
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          side={side}
          sideOffset={6}
          className="z-[60] max-w-72 rounded-md border border-line bg-bg3 px-2 py-1 text-xs text-fg shadow-lg"
        >
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

/** Square icon button with a tooltip (the label is also the accessible name). */
export const IconButton = forwardRef(function IconButton({ label, active, className = '', children, ...rest }, ref) {
  return (
    <Tip label={label}>
      <button
        ref={ref}
        type="button"
        aria-label={label}
        className={`inline-grid size-7 place-items-center rounded-md text-dim outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-accent-dim disabled:opacity-40 ${active ? 'bg-select text-fg' : ''} ${className}`}
        {...rest}
      >
        {children}
      </button>
    </Tip>
  );
});

export function Switch({ checked, onChange, id, disabled }) {
  return (
    <RSwitch.Root
      id={id}
      checked={!!checked}
      disabled={disabled}
      onCheckedChange={onChange}
      className="relative h-5 w-9 shrink-0 rounded-full bg-hover outline-none transition-colors focus-visible:ring-2 focus-visible:ring-accent-dim disabled:opacity-40 data-[state=checked]:bg-accent"
    >
      <RSwitch.Thumb className="block size-4 translate-x-0.5 rounded-full bg-fg shadow transition-transform data-[state=checked]:translate-x-[18px] data-[state=checked]:bg-accent-ink" />
    </RSwitch.Root>
  );
}

export function Slider({ value, min, max, step = 1, onChange, onCommit, label, disabled }) {
  return (
    <RSlider.Root
      className="relative flex h-5 w-full touch-none select-none items-center"
      value={[value]}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      onValueChange={(v) => onChange?.(v[0])}
      onValueCommit={(v) => onCommit?.(v[0])}
    >
      <RSlider.Track className="relative h-1.5 grow rounded-full bg-hover">
        <RSlider.Range className="absolute h-full rounded-full bg-accent" />
      </RSlider.Track>
      <RSlider.Thumb
        aria-label={label}
        className="block size-4 rounded-full border-2 border-accent bg-bg2 shadow outline-none focus-visible:ring-2 focus-visible:ring-accent-dim"
      />
    </RSlider.Root>
  );
}

// ---- dropdown menu ----

export const DropdownMenu = Menu.Root;
export const DropdownTrigger = Menu.Trigger;

const itemCls =
  'flex cursor-default select-none items-center gap-2 rounded px-2 py-1.5 text-[13px] text-fg outline-none data-[disabled]:opacity-40 data-[highlighted]:bg-select';

export function DropdownContent({ children, align = 'end' }) {
  return (
    <Menu.Portal>
      <Menu.Content align={align} sideOffset={4} className="z-50 min-w-52 rounded-lg border border-line bg-bg3 p-1 shadow-xl">
        {children}
      </Menu.Content>
    </Menu.Portal>
  );
}

export function DropdownItem({ children, onSelect, danger, disabled, icon }) {
  return (
    <Menu.Item className={`${itemCls} ${danger ? 'text-danger' : ''}`} onSelect={onSelect} disabled={disabled}>
      <span className="inline-grid w-4 place-items-center text-dim">{icon}</span>
      {children}
    </Menu.Item>
  );
}

export function DropdownCheck({ children, checked, onChange, disabled }) {
  return (
    <Menu.CheckboxItem className={itemCls} checked={checked} onCheckedChange={onChange} disabled={disabled} onSelect={(e) => e.preventDefault()}>
      <span className="inline-grid w-4 place-items-center text-accent">
        <Menu.ItemIndicator>
          <Check size={14} />
        </Menu.ItemIndicator>
      </span>
      {children}
    </Menu.CheckboxItem>
  );
}

export function DropdownRadio({ value, onChange, options }) {
  return (
    <Menu.RadioGroup value={value} onValueChange={onChange}>
      {options.map((o) => (
        <Menu.RadioItem key={o.value} value={o.value} className={itemCls} disabled={o.disabled}>
          <span className="inline-grid w-4 place-items-center text-accent">
            <Menu.ItemIndicator>
              <Check size={14} />
            </Menu.ItemIndicator>
          </span>
          {o.label}
        </Menu.RadioItem>
      ))}
    </Menu.RadioGroup>
  );
}

export function DropdownSub({ label, icon, children }) {
  return (
    <Menu.Sub>
      <Menu.SubTrigger className={itemCls}>
        <span className="inline-grid w-4 place-items-center text-dim">{icon}</span>
        {label}
        <ChevronRight size={14} className="ml-auto text-dim" />
      </Menu.SubTrigger>
      <Menu.Portal>
        <Menu.SubContent sideOffset={4} className="z-50 min-w-44 rounded-lg border border-line bg-bg3 p-1 shadow-xl">
          {children}
        </Menu.SubContent>
      </Menu.Portal>
    </Menu.Sub>
  );
}

export const DropdownSeparator = () => <Menu.Separator className="my-1 h-px bg-line" />;
export const DropdownLabel = ({ children }) => (
  <Menu.Label className="px-2 pb-1 pt-2 text-[10.5px] font-medium uppercase tracking-wide text-dim">{children}</Menu.Label>
);
