import type { LocaleKeys } from '@/lib/i18n';
import type { IconifyName } from '@/entrypoints/app/components/iconify';
import type { CollectionPlatform } from '@/lib/collections/platforms';

import { useState } from 'react';
import { AnimatePresence } from 'motion/react';

import Box from '@mui/material/Box';
import Grid from '@mui/material/Grid';
import Button from '@mui/material/Button';
import Typography from '@mui/material/Typography';
import { varAlpha } from 'minimal-shared/utils';

import { useTranslation } from '@/lib/i18n/use-translation';
import { Iconify } from '@/entrypoints/app/components/iconify';
import {
  collectionPlatformRegistry,
  PLATFORM_META,
} from '@/entrypoints/app/collection-platform-registry';

import { readinessFor } from '../landing';
import { FadeIn } from '../components/fade-in';
import { varFade, hoverLift, MotionViewport, HOVER_LIFT_TRANSITION } from '../components/animate';
import { MotionBox, MotionButtonBase } from '../components/motion-box';
import { useOnboardingExit } from '../use-onboarding-exit';
import { FloatLine, FloatPlusIcon } from '../components/svg-elements';
import {
  ctaGlowShadow,
  Headline,
  SectionCaption,
  WelcomeSection,
} from '../components/section-shell';

/** What the user has to do before this platform can sync, at a glance. */
function readiness(platform: CollectionPlatform): { labelKey: LocaleKeys; icon: IconifyName } {
  const state = readinessFor(platform);
  if (state === 'credentials') {
    return { labelKey: 'welcome.picker.needsKey', icon: 'solar:shield-keyhole-bold-duotone' };
  }
  if (state === 'local') {
    return { labelKey: 'welcome.picker.readyNow', icon: 'eva:done-all-fill' };
  }
  return { labelKey: 'welcome.picker.needsLogin', icon: 'solar:global-bold-duotone' };
}

function PlatformCard({
  platform,
  selected,
  onToggle,
}: {
  platform: (typeof collectionPlatformRegistry)[number];
  selected: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const state = readiness(platform.id);

  return (
    <MotionButtonBase
      onClick={onToggle}
      aria-pressed={selected}
      whileHover={hoverLift}
      whileTap={{ scale: 0.98 }}
      transition={HOVER_LIFT_TRANSITION}
      sx={(theme) => ({
        position: 'relative',
        width: 1,
        height: 1,
        p: 2.5,
        gap: 1.75,
        borderRadius: '20px',
        textAlign: 'left',
        alignItems: 'flex-start',
        justifyContent: 'flex-start',
        bgcolor: 'background.paper',
        // Unselected cards separate from the page by surface + z1 shadow alone;
        // the 2px slot stays reserved so selecting never shifts layout.
        border: `2px solid ${selected ? theme.vars.palette.primary.main : 'transparent'}`,
        boxShadow: selected ? theme.vars.customShadows.card : theme.vars.customShadows.z1,
        transition: theme.transitions.create(['border-color', 'box-shadow']),
        // No local focus ring: the card is a `<button>`, so the theme
        // baseline's `button:focus-visible` ring (CssBaseline) reaches it.
      })}
    >
      {/* Unselected: the platform's identity glyph on `background.neutral`,
          the ground its 3:1 floor is validated against (a translucent grey
          wash over paper is not). Selected: `text.accent` on the 8% brand wash.
          That is no longer the app nav's active glyph (`primary.main` since
          docs/31 Step 7); whether the tile should follow is undecided. */}
      <Box
        sx={(theme) => ({
          width: 44,
          height: 44,
          flexShrink: 0,
          borderRadius: '30%',
          display: 'grid',
          placeItems: 'center',
          color: selected
            ? theme.vars.palette.text.accent
            : theme.vars.palette.platform[platform.id],
          bgcolor: selected
            ? varAlpha(theme.vars.palette.primary.mainChannel, 0.08)
            : theme.vars.palette.background.neutral,
        })}
      >
        <Iconify icon={platform.icon} width={24} />
      </Box>

      <Box sx={{ minWidth: 0 }}>
        <Typography variant="subtitle1">{t(platform.title)}</Typography>
        <Typography variant="body2" sx={{ mt: 0.5, color: 'text.secondary' }}>
          {t(PLATFORM_META[platform.id].hint)}
        </Typography>

        <Box
          sx={{
            mt: 1.5,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 0.5,
            color: 'text.secondary',
          }}
        >
          <Iconify icon={state.icon} width={14} />
          <Typography variant="caption" sx={{ fontWeight: 600 }}>
            {t(state.labelKey)}
          </Typography>
        </Box>
      </Box>

      <AnimatePresence>
        {selected && (
          <MotionBox
            initial={{ scale: 0, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={{ scale: 0, opacity: 0 }}
            transition={{ type: 'spring', stiffness: 420, damping: 22 }}
            sx={{
              position: 'absolute',
              top: 12,
              right: 12,
              display: 'flex',
              color: 'primary.main',
            }}
          >
            <Iconify icon="solar:check-circle-bold" width={22} />
          </MotionBox>
        )}
      </AnimatePresence>
    </MotionButtonBase>
  );
}

/**
 * Minimal `home-highlight-features`' lines, value for value: a `+` mark and a
 * rule 80px from the top edge, crossing the spine — inside the band's 160px
 * top padding, clear of the heading.
 */
const renderLines = () => (
  <>
    <FloatPlusIcon sx={{ top: 72, left: 72 }} />
    <FloatLine sx={{ top: 80, left: 0 }} />
    <FloatLine vertical sx={{ top: 0, left: 80 }} />
  </>
);

export function PlatformPicker() {
  const { t } = useTranslation();
  const { exit, leaving } = useOnboardingExit();
  const [picked, setPicked] = useState<CollectionPlatform[]>([]);

  const toggle = (id: CollectionPlatform) =>
    setPicked((prev) => (prev.includes(id) ? prev.filter((p) => p !== id) : [...prev, id]));

  return (
    <WelcomeSection id="welcome-picker" sx={{ scrollMarginTop: 80 }} lines={renderLines()}>
      <Box sx={{ maxWidth: 720 }}>
        <FadeIn y={-12}>
          <SectionCaption>{t('welcome.picker.eyebrow')}</SectionCaption>
        </FadeIn>
        <FadeIn delay={0.08} sx={{ mt: 3 }}>
          <Headline tail={t('welcome.picker.headingTail')}>{t('welcome.picker.heading')}</Headline>
        </FadeIn>
        <FadeIn delay={0.16}>
          <Typography
            sx={{ mt: 2.5, color: 'text.secondary', lineHeight: 1.75, textWrap: 'pretty' }}
          >
            {t('welcome.picker.desc')}
          </Typography>
        </FadeIn>
      </Box>

      {/* Homogeneous list: `varContainer` staggers the cards, no per-index delay. */}
      <MotionViewport viewport={{ amount: 0.2 }} sx={{ mt: { xs: 4, md: 6 } }}>
        <Grid container spacing={2}>
          {collectionPlatformRegistry.map((platform) => (
            <Grid key={platform.id} size={{ xs: 12, sm: 6, md: 4 }} sx={{ display: 'flex' }}>
              <MotionBox variants={varFade('inUp', { distance: 22 })} sx={{ width: 1, display: 'flex' }}>
                <PlatformCard
                  platform={platform}
                  selected={picked.includes(platform.id)}
                  onToggle={() => toggle(platform.id)}
                />
              </MotionBox>
            </Grid>
          ))}
        </Grid>
      </MotionViewport>

      <FadeIn
        delay={0.1}
        sx={{
          mt: { xs: 5, md: 7 },
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 1.5,
        }}
      >
        <Button
          size="large"
          variant="contained"
          color="primary"
          disabled={leaving}
          onClick={() => exit(picked)}
          endIcon={<Iconify icon="eva:arrow-ios-forward-fill" width={18} />}
          sx={(theme) => ({ px: 4, py: 1.5, fontSize: 16, boxShadow: ctaGlowShadow(theme) })}
        >
          {picked.length ? t('welcome.picker.cta') : t('welcome.picker.ctaNone')}
        </Button>

        <Typography variant="caption" sx={{ color: 'text.secondary' }}>
          {picked.length
            ? t('welcome.picker.selected', { count: picked.length })
            : t('welcome.picker.selectedNone')}
        </Typography>

        <Typography
          variant="caption"
          sx={{ mt: 2, maxWidth: 460, textAlign: 'center', color: 'text.secondary' }}
        >
          {t('welcome.picker.footnote')}
        </Typography>
      </FadeIn>
    </WelcomeSection>
  );
}
