// Panel layout: which panel sits in which zone, which are hidden, and the
// splitter sizes of every group. Persisted (lib/persist.js) and restored on start.
//
// Zones: left / center / right (panels stacked vertically, side by side as
// columns), bottom (panels side by side under the columns) and bar (the voice
// controls strip at the very bottom).
import { create } from 'zustand';
import { persistGet, persistSet } from '../lib/persist.js';

export const ZONES = ['left', 'center', 'right', 'bottom', 'bar'];
export const PANELS = ['tree', 'friends', 'chat', 'call', 'screen', 'info', 'soundboard', 'voice'];

// Where each panel may be docked.
export const DOCKABLE = {
  tree: ['left', 'center', 'right'],
  friends: ['left', 'center', 'right', 'bottom'],
  call: ['left', 'center', 'right', 'bottom'],
  chat: ['left', 'center', 'right', 'bottom'],
  screen: ['left', 'center', 'right', 'bottom'],
  info: ['left', 'center', 'right', 'bottom'],
  soundboard: ['left', 'center', 'right', 'bottom'],
  voice: ['bar'],
};

const empty = () => ({ left: [], center: [], right: [], bottom: [], bar: [] });

export const PRESETS = {
  // Channel tree left, info right, chat across the bottom (TeamSpeak 3 style).
  classic: {
    zones: { ...empty(), left: ['tree', 'friends'], center: ['call', 'screen'], right: ['info', 'soundboard'], bottom: ['chat'], bar: ['voice'] },
    hidden: { soundboard: true },
    sizes: { 'cols:left,right': { left: 32, right: 68 }, 'cols:left,center,right': { left: 26, center: 46, right: 28 }, 'rows:top,bottom,bar': { top: 60, bottom: 33, bar: 7 } },
  },
  // Chat takes the space; the tree on the left (the 0.1/0.2 layout).
  chat: {
    zones: { ...empty(), left: ['tree', 'friends', 'info'], center: ['call', 'screen', 'chat'], right: ['soundboard'], bar: ['voice'] },
    hidden: { info: true, soundboard: true },
    sizes: { 'cols:left,center': { left: 34, center: 66 } },
  },
  // Just the tree and the voice bar (chat, info hidden); watching a screen
  // share still opens the viewer.
  compact: {
    zones: { ...empty(), left: ['tree', 'friends'], center: ['call', 'screen', 'chat', 'info'], right: ['soundboard'], bar: ['voice'] },
    hidden: { chat: true, info: true, soundboard: true },
    sizes: {},
  },
};

export const DEFAULT_PRESET = 'chat';

function fromPreset(name) {
  const p = PRESETS[name] || PRESETS[DEFAULT_PRESET];
  return { v: 1, preset: name, zones: structuredClone(p.zones), hidden: { ...p.hidden }, sizes: structuredClone(p.sizes) };
}

/** Repairs a stored layout: every panel exactly once, in an allowed zone. */
function sanitize(l) {
  if (!l || l.v !== 1 || !l.zones) return fromPreset(DEFAULT_PRESET);
  const zones = empty();
  const seen = new Set();
  for (const z of ZONES) {
    for (const p of l.zones[z] || []) {
      if (PANELS.includes(p) && !seen.has(p) && DOCKABLE[p].includes(z)) {
        zones[z].push(p);
        seen.add(p);
      }
    }
  }
  const def = fromPreset(DEFAULT_PRESET);
  for (const p of PANELS) {
    if (!seen.has(p)) {
      const z = ZONES.find((zz) => def.zones[zz].includes(p));
      zones[z].push(p);
    }
  }
  return { v: 1, preset: l.preset || null, zones, hidden: { ...(l.hidden || {}) }, sizes: { ...(l.sizes || {}) } };
}

function save(layout) {
  persistSet('layout', layout);
  return { layout };
}

export const useLayout = create((set, get) => ({
  layout: fromPreset(DEFAULT_PRESET),

  applyPreset(name) {
    set(save(fromPreset(name)));
  },

  reset() {
    set(save(fromPreset(DEFAULT_PRESET)));
  },

  /** Moves a panel to another zone (appended at the end). */
  dock(panel, zone) {
    if (!DOCKABLE[panel]?.includes(zone)) return;
    const l = get().layout;
    const zones = Object.fromEntries(ZONES.map((z) => [z, l.zones[z].filter((p) => p !== panel)]));
    zones[zone] = [...zones[zone], panel];
    set(save({ ...l, preset: null, zones, hidden: { ...l.hidden, [panel]: false } }));
  },

  /** Moves a panel one step earlier (-1) or later (+1) within its zone. */
  move(panel, dir) {
    const l = get().layout;
    const z = ZONES.find((zz) => l.zones[zz].includes(panel));
    const list = [...l.zones[z]];
    const i = list.indexOf(panel);
    const j = i + dir;
    if (j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    set(save({ ...l, preset: null, zones: { ...l.zones, [z]: list } }));
  },

  setHidden(panel, hidden) {
    const l = get().layout;
    set(save({ ...l, hidden: { ...l.hidden, [panel]: hidden } }));
  },

  /** Stores the splitter sizes of one group ({ panelId: percent }). */
  setSizes(group, sizes) {
    const l = get().layout;
    set(save({ ...l, sizes: { ...l.sizes, [group]: sizes } }));
  },
}));

export async function loadLayout() {
  const l = await persistGet('layout');
  useLayout.setState({ layout: l ? sanitize(l) : fromPreset(DEFAULT_PRESET) });
}

/** The zone a panel is docked in. */
export function zoneOf(layout, panel) {
  return ZONES.find((z) => layout.zones[z].includes(panel));
}
