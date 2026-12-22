// Small inline SVG icon set (currentColor).
const base = { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' };

export const IconServer = (p) => (
  <svg {...base} {...p}><rect x="2" y="2.5" width="12" height="4.5" rx="1" /><rect x="2" y="9" width="12" height="4.5" rx="1" /><path d="M4.5 4.75h.01M4.5 11.25h.01" /></svg>
);
export const IconChannel = (p) => (
  <svg {...base} {...p}><path d="M3 5.5h10M3 10.5h10M6.5 2.5l-1 11M10.5 2.5l-1 11" /></svg>
);
export const IconLock = (p) => (
  <svg {...base} {...p}><rect x="3.5" y="7" width="9" height="6.5" rx="1" /><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" /></svg>
);
export const IconHome = (p) => (
  <svg {...base} {...p}><path d="M2.5 7.5 8 3l5.5 4.5M4 6.5V13h8V6.5" /></svg>
);
export const IconUser = (p) => (
  <svg {...base} {...p}><circle cx="8" cy="5.5" r="2.5" /><path d="M3 13.5c.6-2.6 2.6-4 5-4s4.4 1.4 5 4" /></svg>
);
export const IconMic = (p) => (
  <svg {...base} {...p}><rect x="5.75" y="1.75" width="4.5" height="8" rx="2.25" /><path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.5" /></svg>
);
export const IconMicOff = (p) => (
  <svg {...base} {...p}><path d="M10.25 6.5V4a2.25 2.25 0 0 0-4.4-.7M5.75 6.5v1.25a2.25 2.25 0 0 0 3.6 1.8M3.5 7.5a4.5 4.5 0 0 0 7.3 3.5M12.5 7.5c0 .6-.1 1.1-.3 1.6M8 12v2.5M2 2l12 12" /></svg>
);
export const IconHeadphones = (p) => (
  <svg {...base} {...p}><path d="M2.5 11V8.5a5.5 5.5 0 0 1 11 0V11" /><rect x="2" y="10" width="3" height="4" rx="1" /><rect x="11" y="10" width="3" height="4" rx="1" /></svg>
);
export const IconHeadphonesOff = (p) => (
  <svg {...base} {...p}><path d="M2.5 11V8.5a5.5 5.5 0 0 1 8.9-4.3M13.3 7.2c.1.4.2.9.2 1.3V11" /><rect x="2" y="10" width="3" height="4" rx="1" /><rect x="11" y="10" width="3" height="4" rx="1" /><path d="M2 2l12 12" /></svg>
);
export const IconMoon = (p) => (
  <svg {...base} {...p}><path d="M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5Z" /></svg>
);
export const IconSettings = (p) => (
  <svg {...base} {...p}><circle cx="8" cy="8" r="2" /><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4" /></svg>
);
export const IconPlug = (p) => (
  <svg {...base} {...p}><path d="M6 2v3M10 2v3M4.5 5h7v2.5a3.5 3.5 0 0 1-7 0V5ZM8 11v3" /></svg>
);
export const IconKey = (p) => (
  <svg {...base} {...p}><circle cx="5" cy="11" r="2.5" /><path d="m6.8 9.2 6.2-6.2M11 5l1.5 1.5M9.5 6.5 11 8" /></svg>
);
export const IconWarning = (p) => (
  <svg {...base} {...p}><path d="M8 2 1.5 13.5h13L8 2ZM8 6.5v3M8 11.5h.01" /></svg>
);
export const IconVolumeOff = (p) => (
  <svg {...base} {...p}><path d="M2.5 6v4h2.5L8.5 13V3L5 6H2.5ZM11 6l3 4M14 6l-3 4" /></svg>
);
export const IconCamera = (p) => (
  <svg {...base} {...p}><rect x="1.75" y="4" width="9" height="8" rx="1.5" /><path d="m10.75 7 3.5-2v6l-3.5-2" /></svg>
);
export const IconScreen = (p) => (
  <svg {...base} {...p}><rect x="1.75" y="2.5" width="12.5" height="8.5" rx="1" /><path d="M5.5 13.5h5M8 11v2.5" /></svg>
);
export const IconFullscreen = (p) => (
  <svg {...base} {...p}><path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" /></svg>
);
export const IconClose = (p) => (
  <svg {...base} {...p}><path d="m4 4 8 8M12 4l-8 8" /></svg>
);
export const IconTrash = (p) => (
  <svg {...base} {...p}><path d="M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5h6.6L12 4M6.75 6.5v4.5M9.25 6.5v4.5" /></svg>
);
export const IconChevron = ({ open, ...p }) => (
  <svg {...base} {...p} style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform .12s' }}><path d="m6 4 4 4-4 4" /></svg>
);
