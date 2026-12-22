// The modular layout: panels in zones, resizable with splitters, collapsible,
// dockable left / center / right / bottom. Sizes are remembered per group.
import { Fragment, useRef, useState } from 'react';
import { Group, Panel, Separator } from 'react-resizable-panels';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, EyeOff, MoreHorizontal, PanelBottom, PanelLeft, PanelRight, Square } from 'lucide-react';
import { useT } from '../i18n/index.jsx';
import { DOCKABLE, useLayout, zoneOf } from '../store/layout.js';
import {
  DropdownContent,
  DropdownItem,
  DropdownMenu,
  DropdownRadio,
  DropdownSeparator,
  DropdownSub,
  DropdownTrigger,
  IconButton,
} from '../ui/index.jsx';

const HEADER_PX = 28;
const ZONE_ICONS = { left: <PanelLeft size={14} />, center: <Square size={14} />, right: <PanelRight size={14} />, bottom: <PanelBottom size={14} /> };

/** Saved sizes are only reused if they describe exactly the current panels
 *  (sizes are stored per panel combination, e.g. "cols:left,right"). */
function savedFor(sizes, ids) {
  if (!sizes) return undefined;
  const keys = Object.keys(sizes);
  return keys.length === ids.length && ids.every((id) => typeof sizes[id] === 'number') ? sizes : undefined;
}

function Splitter({ vertical }) {
  return (
    <Separator
      className={`group relative flex-none bg-line outline-none transition-colors hover:bg-accent-dim focus-visible:bg-accent data-[separator=active]:bg-accent ${
        vertical ? 'h-px' : 'w-px'
      }`}
    >
      {/* wider invisible grab area */}
      <span className={`absolute ${vertical ? '-top-1 -bottom-1 inset-x-0' : '-left-1 -right-1 inset-y-0'}`} />
    </Separator>
  );
}

/**
 * @param panels registry: id -> { title, icon, render(), minSize, defaultSize, bare }
 * @param visible (id) => bool
 */
export function AppLayout({ panels, visible }) {
  const layout = useLayout((s) => s.layout);
  const setSizes = useLayout((s) => s.setSizes);
  const zone = (z) => layout.zones[z].filter((id) => panels[id] && visible(id));
  const cols = ['left', 'center', 'right'].filter((z) => zone(z).length);
  const bottom = zone('bottom');
  const bar = zone('bar');

  const rowIds = [cols.length && 'top', bottom.length && 'bottom', bar.length && 'bar'].filter(Boolean);
  const rowDefaults = { top: 70, bottom: 30 };
  const colDefaults = { left: 30, center: 45, right: 25 };

  const zoneGroup = (z, orientation) => {
    const ids = zone(z);
    return (
      <ZoneGroup
        key={`${z}:${ids.join(',')}`}
        zone={z}
        ids={ids}
        panels={panels}
        orientation={orientation}
        sizes={savedFor(layout.sizes[`zone-${z}:${ids.join(',')}`], ids)}
        onSizes={(s) => setSizes(`zone-${z}:${ids.join(',')}`, s)}
      />
    );
  };

  return (
    <div className="layout-root">
    <Group
      key={rowIds.join(',')}
      id="rows"
      orientation="vertical"
      className="h-full"
      defaultLayout={savedFor(layout.sizes[`rows:${rowIds.join(',')}`], rowIds)}
      onLayoutChanged={(l) => setSizes(`rows:${rowIds.join(',')}`, l)}
    >
      {rowIds.map((r, i) => (
        <Fragment key={r}>
          {i > 0 && <Splitter vertical />}
          {r === 'top' && (
            <Panel id="top" minSize="120px">
              <Group
                key={cols.join(',')}
                id="cols"
                orientation="horizontal"
                className="h-full"
                defaultLayout={savedFor(layout.sizes[`cols:${cols.join(',')}`], cols)}
                onLayoutChanged={(l) => setSizes(`cols:${cols.join(',')}`, l)}
              >
                {cols.map((c, j) => (
                  <Fragment key={c}>
                    {j > 0 && <Splitter />}
                    <Panel id={c} minSize="180px" defaultSize={cols.length === 1 ? undefined : `${colDefaults[c]}%`}>
                      {zoneGroup(c, 'vertical')}
                    </Panel>
                  </Fragment>
                ))}
              </Group>
            </Panel>
          )}
          {r === 'bottom' && (
            <Panel id="bottom" minSize="90px" defaultSize={rowIds.includes('top') ? `${rowDefaults.bottom}%` : undefined}>
              {zoneGroup('bottom', 'horizontal')}
            </Panel>
          )}
          {r === 'bar' && (
            <Panel id="bar" minSize="44px" maxSize="180px" defaultSize="52px">
              {panels.voice.render()}
            </Panel>
          )}
        </Fragment>
      ))}
    </Group>
    </div>
  );
}

function ZoneGroup({ zone, ids, panels, orientation, sizes, onSizes }) {
  const refs = useRef({});
  const [collapsed, setCollapsed] = useState({});
  const vertical = orientation === 'vertical';
  const collapsible = vertical && ids.length > 1;
  return (
    <Group id={`zone-${zone}`} orientation={orientation} className="h-full" defaultLayout={sizes} onLayoutChanged={onSizes}>
      {ids.map((id, i) => {
        const p = panels[id];
        return (
          <Fragment key={id}>
            {i > 0 && <Splitter vertical={vertical} />}
            <Panel
              id={id}
              minSize={p.minSize || (vertical ? '90px' : '200px')}
              defaultSize={p.defaultSize}
              collapsible={collapsible}
              collapsedSize={`${HEADER_PX}px`}
              panelRef={(h) => (refs.current[id] = h)}
              onResize={(size) => {
                const c = collapsible && size.inPixels <= HEADER_PX + 1;
                setCollapsed((cur) => (cur[id] === c ? cur : { ...cur, [id]: c }));
              }}
            >
              <PanelFrame
                id={id}
                panel={p}
                zone={zone}
                index={i}
                count={ids.length}
                collapsible={collapsible}
                collapsed={!!collapsed[id]}
                onToggleCollapse={() => {
                  const h = refs.current[id];
                  if (!h) return;
                  if (h.isCollapsed()) h.expand();
                  else h.collapse();
                }}
              />
            </Panel>
          </Fragment>
        );
      })}
    </Group>
  );
}

function PanelFrame({ id, panel, zone, index, count, collapsible, collapsed, onToggleCollapse }) {
  const t = useT();
  const dock = useLayout((s) => s.dock);
  const move = useLayout((s) => s.move);
  const setHidden = useLayout((s) => s.setHidden);
  const Icon = panel.icon;
  return (
    <section className="flex h-full min-h-0 flex-col bg-bg" data-panel-id={id}>
      <header className="panel-header flex h-7 flex-none items-center gap-1.5 border-b border-line bg-bg2 pl-2 pr-1 text-xs text-dim">
        {collapsible ? (
          <button
            type="button"
            onClick={onToggleCollapse}
            className="flex min-w-0 items-center gap-1.5 rounded outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-accent-dim"
            aria-expanded={!collapsed}
          >
            {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
            {Icon && <Icon size={14} />}
            <span className="truncate font-medium uppercase tracking-wide">{panel.title}</span>
          </button>
        ) : (
          <span className="flex min-w-0 items-center gap-1.5">
            {Icon && <Icon size={14} />}
            <span className="truncate font-medium uppercase tracking-wide">{panel.title}</span>
          </span>
        )}
        <span className="flex-1" />
        {panel.actions}
        <DropdownMenu>
          <DropdownTrigger asChild>
            <IconButton label={t('layout.panelMenu')} className="size-6">
              <MoreHorizontal size={15} />
            </IconButton>
          </DropdownTrigger>
          <DropdownContent>
            <DropdownSub label={t('layout.dock')} icon={ZONE_ICONS[zone]}>
              <DropdownRadio
                value={zone}
                onChange={(z) => dock(id, z)}
                options={DOCKABLE[id].map((z) => ({ value: z, label: t('layout.zone.' + z) }))}
              />
            </DropdownSub>
            <DropdownItem icon={<ArrowUp size={14} />} disabled={index === 0} onSelect={() => move(id, -1)}>
              {t(zone === 'bottom' ? 'layout.moveLeft' : 'layout.moveUp')}
            </DropdownItem>
            <DropdownItem icon={<ArrowDown size={14} />} disabled={index === count - 1} onSelect={() => move(id, 1)}>
              {t(zone === 'bottom' ? 'layout.moveRight' : 'layout.moveDown')}
            </DropdownItem>
            <DropdownSeparator />
            <DropdownItem icon={<EyeOff size={14} />} onSelect={() => setHidden(id, true)}>
              {t('layout.hide')}
            </DropdownItem>
          </DropdownContent>
        </DropdownMenu>
      </header>
      <div className="relative min-h-0 flex-1 overflow-hidden">{!collapsed && panel.render()}</div>
    </section>
  );
}

export { zoneOf };
