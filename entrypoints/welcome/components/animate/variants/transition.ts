import type { Transition, TargetAndTransition } from 'motion/react';

/**
 * House easing for every one-shot motion on the page: entrances, exits and
 * hover. easeOutQuint — fast start, long settle — replaced Minimal's
 * `[0.43, 0.13, 0.23, 0.96]` ease-in-out (user decision 2026-11-02). Content
 * arriving should already be moving when the eye finds it, not wind up first.
 *
 * Infinite loops (yoyo drift, constant spin) keep their own `easeInOut` /
 * `linear`: an ease-out loop stalls at the end of every lap.
 */
export const EASE_OUT = [0.22, 1, 0.36, 1] as const;

/**
 * Enter is slower than exit on purpose: content arriving deserves to be
 * noticed, content leaving does not.
 */
export const transitionEnter = (props?: Transition): Transition => ({
  duration: 0.64,
  ease: EASE_OUT,
  ...props,
});

export const transitionExit = (props?: Transition): Transition => ({
  duration: 0.48,
  ease: EASE_OUT,
  ...props,
});

/**
 * Hover lift for clickable cards only — a card that rises promises a click, so
 * static demo surfaces do not get it. app.html mirrors these values in CSS
 * (it may not import `motion`): same 4px, same curve.
 */
export const HOVER_LIFT_TRANSITION: Transition = { duration: 0.24, ease: EASE_OUT };

/**
 * Pair it with `transition={HOVER_LIFT_TRANSITION}` on the same element: motion
 * animates hover-*end* with the component's own `transition`, so without it
 * the card would settle back on the default spring.
 */
export const hoverLift: TargetAndTransition = { y: -4, transition: HOVER_LIFT_TRANSITION };
