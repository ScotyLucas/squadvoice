import { useEffect, useRef } from 'react';
import { levelToFraction } from '../lib/audio/index.js';

/**
 * Horizontal input level meter. `subscribe(fn)` delivers dBFS values and
 * returns an unsubscribe function. Updates the DOM directly (no React
 * re-render per sample). With `threshold` (dB) a marker is drawn and the bar
 * turns green above it.
 */
export function LevelMeter({ subscribe, threshold, className = '' }) {
  const bar = useRef(null);
  useEffect(() => {
    let level = -100;
    let raf = 0;
    const paint = () => {
      raf = 0;
      if (!bar.current) return;
      bar.current.style.transform = `scaleX(${levelToFraction(level)})`;
      bar.current.classList.toggle('open', threshold != null && level >= threshold);
    };
    const unsub = subscribe((db) => {
      level = db;
      if (!raf) raf = requestAnimationFrame(paint);
    });
    return () => {
      unsub();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [subscribe, threshold]);

  return (
    <div className={`level-meter ${className}`}>
      <div ref={bar} className="level-bar" />
      {threshold != null && <div className="level-threshold" style={{ left: `${levelToFraction(threshold) * 100}%` }} />}
    </div>
  );
}
