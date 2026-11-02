import type { Theme, CSSObject } from '@mui/material/styles';

/**
 * Hover lift for clickable cards. A card that rises promises a click, so only
 * surfaces that open something get it.
 *
 * app.html may not import `motion` (`tests/ui-vendor-boundaries.test.ts`), so
 * this is the CSS twin of welcome's `hoverLift`
 * (`entrypoints/welcome/components/animate/variants/transition.ts`): same
 * ease-out curve and duration. Large cards rise 4px; compact rows rise 2px,
 * since 4px on a 60px row reads as a jump.
 *
 * Spread `hoverLiftSx` into the element's `sx`, passing its existing hover
 * styles as `hover`, and build its `transition` with `hoverLiftTransition`.
 */
export const HOVER_LIFT_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
export const HOVER_LIFT_MS = 240;

export function hoverLiftSx(
  theme: Theme,
  { distance = 4, hover }: { distance?: 2 | 4; hover?: CSSObject } = {},
): CSSObject {
  // `hover` carries the element's own hover styles: a second `'&:hover'` key
  // spread after the first would replace it, not merge with it.
  return {
    '&:hover': {
      ...hover,
      transform: `translateY(-${distance}px)`,
      ...(distance === 4 && { boxShadow: theme.vars.customShadows.z12 }),
    },
    '@media (prefers-reduced-motion: reduce)': {
      '&:hover': { transform: 'none' },
    },
  };
}

export function hoverLiftTransition(theme: Theme, props: string[]): string {
  return theme.transitions.create([...props, 'transform'], {
    duration: HOVER_LIFT_MS,
    easing: HOVER_LIFT_EASING,
  });
}
