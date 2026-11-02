import { useState, useEffect, useRef } from 'react';

const DURATION_MS = 1200;

/** easeOutQuint, the same curve as welcome's house easing and app's hover lift. */
const easeOut = (t: number) => 1 - (1 - t) ** 5;

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false;
}

/**
 * Rolls a displayed number toward `target`: from 0 on the first snapshot, from
 * whatever is on screen when a later snapshot changes the target (a sync landing
 * while the Dashboard is open). Reduced motion jumps straight to the target.
 *
 * Hand-written on `requestAnimationFrame` because app.html may not import
 * `motion` (`tests/ui-vendor-boundaries.test.ts`). The returned value is for the
 * eye only: callers keep the final figure in the DOM for assistive tech and
 * probes (`analytics-widget-summary.tsx`).
 */
export function useCountUp(target: number): number {
  const [display, setDisplay] = useState(0);
  const shown = useRef(0);

  useEffect(() => {
    const from = shown.current;
    if (from === target || prefersReducedMotion()) {
      shown.current = target;
      setDisplay(target);
      return undefined;
    }

    let frame = 0;
    let start: number | undefined;
    const step = (now: number) => {
      start ??= now;
      const progress = Math.min(1, (now - start) / DURATION_MS);
      shown.current = from + (target - from) * easeOut(progress);
      setDisplay(shown.current);
      if (progress < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [target]);

  return display;
}
