// Applies the appearance settings to the document (instantly, no restart).
import { useEffect } from 'react';
import { isTauri } from './platform.js';

export const ACCENTS = ['#3ddc97', '#6cb6ff', '#b18cff', '#ff8fb1', '#ffb454', '#ef5b5b'];

function inkFor(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return '#062016';
  const n = parseInt(m[1], 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => {
    const x = c / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum > 0.35 ? '#0b1410' : '#ffffff';
}

function systemDark() {
  return !window.matchMedia || window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function useApplyAppearance(a) {
  const { theme, accent, scale, fontSize, compact } = a;

  useEffect(() => {
    const apply = () => {
      const dark = theme === 'system' ? systemDark() : theme !== 'light';
      document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    };
    apply();
    if (theme !== 'system' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [theme]);

  useEffect(() => {
    const r = document.documentElement.style;
    r.setProperty('--accent', accent);
    r.setProperty('--accent-dim', `color-mix(in srgb, ${accent} 72%, black)`);
    r.setProperty('--accent-ink', inkFor(accent));
  }, [accent]);

  useEffect(() => {
    document.documentElement.style.setProperty('--font-size', `${fontSize}px`);
  }, [fontSize]);

  useEffect(() => {
    document.documentElement.toggleAttribute('data-compact', !!compact);
  }, [compact]);

  useEffect(() => {
    const z = Math.min(150, Math.max(80, scale || 100)) / 100;
    if (isTauri) {
      import('@tauri-apps/api/webview').then(({ getCurrentWebview }) => getCurrentWebview().setZoom(z)).catch((e) => console.warn('zoom', e));
    } else {
      document.documentElement.style.zoom = String(z);
    }
  }, [scale]);
}
