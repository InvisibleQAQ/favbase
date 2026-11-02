import type { LocaleKeys } from '@/lib/i18n';

import Typography from '@mui/material/Typography';

import { useTranslation } from '@/lib/i18n/use-translation';
import { Iconify } from '@/entrypoints/app/components/iconify';

import { MotionBox } from './motion-box';
import { varFade, varContainer } from './animate';

/**
 * Checkmarked bullets under a section headline, sliding in from the left one
 * after another. Shared by every showcase section so their rhythm matches.
 *
 * A homogeneous list, so the sequencing belongs to `varContainer` (docs/28
 * D6), not to per-index `FadeIn` delays. The container carries its own
 * `whileInView` label, which makes it a variant root: an enclosing
 * `MotionViewport` does not drive it.
 */
export function FeatureList({
  items,
  startDelay = 0.24,
}: {
  items: LocaleKeys[];
  /** Seconds before the first bullet moves; each next one trails by 0.1s. */
  startDelay?: number;
}) {
  const { t } = useTranslation();

  return (
    <MotionBox
      initial="initial"
      whileInView="animate"
      viewport={{ once: true, margin: '-48px' }}
      variants={varContainer({ transitionIn: { staggerChildren: 0.1, delayChildren: startDelay } })}
      sx={{ mt: 3.5, display: 'flex', flexDirection: 'column', gap: 1.5 }}
    >
      {items.map((key) => (
        <MotionBox
          key={key}
          variants={varFade('inLeft', { distance: 16 })}
          sx={{ display: 'flex', alignItems: 'flex-start', gap: 1.25 }}
        >
          <Iconify
            icon="eva:checkmark-fill"
            width={18}
            sx={{ mt: '3px', color: 'primary.main', flexShrink: 0 }}
          />
          <Typography variant="body2" sx={{ fontWeight: 500 }}>
            {t(key)}
          </Typography>
        </MotionBox>
      ))}
    </MotionBox>
  );
}
