import { useId, useState, type ReactNode } from 'react';

import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import ButtonBase from '@mui/material/ButtonBase';
import Collapse from '@mui/material/Collapse';
import Typography from '@mui/material/Typography';
import type { Theme } from '@mui/material/styles';

import { useTranslation } from '@/lib/i18n/use-translation';
import { Iconify } from '../../components/iconify';
import { hoverLiftSx, hoverLiftTransition } from '../../utils/hover-lift';
import { sourcePlatform } from './source-platform';
import type { ChatSource } from './use-chat-agent';

interface SourceCardsProps {
  /** Sources the answer cites, in citation order: index 0 is [1]. */
  cited: ChatSource[];
  /** Retrieved this turn but not cited. */
  others: ChatSource[];
}

/**
 * The answer's reference list, paper style: the cited sources numbered to
 * match the superscripts in the text, then whatever else the search returned
 * behind a disclosure. An answer that cites nothing (a model that ignored the
 * marker rule, or a conversation from before citations) lists everything it
 * retrieved, unnumbered and open, as the source cards always did.
 *
 * Every row opens the original `url` in a new tab: no platform has an
 * internal per-item route (`/collections/<platform>/:id` are folder routes),
 * and retrieval only surfaces the original url. The RRF `score` is not shown:
 * it only orders one search's results and means nothing to a reader.
 */
export function SourceCards({ cited, others }: SourceCardsProps) {
  const { t } = useTranslation();
  const [showOthers, setShowOthers] = useState(false);
  const othersId = useId();

  if (cited.length === 0 && others.length === 0) return null;

  if (cited.length === 0) {
    const label = t('chat.sourcesTitle', { n: others.length });
    return (
      <ReferenceSection heading={label}>
        <SourceList label={label} sources={others} />
      </ReferenceSection>
    );
  }

  const referencesLabel = t('chat.referencesTitle');

  return (
    <ReferenceSection heading={referencesLabel}>
      <SourceList label={referencesLabel} sources={cited} numbered />

      {others.length > 0 && (
        <>
          <Button
            size="small"
            color="inherit"
            aria-expanded={showOthers}
            aria-controls={othersId}
            onClick={() => setShowOthers((prev) => !prev)}
            endIcon={
              <Iconify
                width={16}
                icon={showOthers ? 'eva:arrow-ios-upward-fill' : 'eva:arrow-ios-downward-fill'}
              />
            }
            sx={{ mt: 0.5, color: 'text.secondary' }}
          >
            {t(showOthers ? 'chat.hideMoreRetrieved' : 'chat.moreRetrieved', { n: others.length })}
          </Button>

          <Collapse in={showOthers} id={othersId} unmountOnExit>
            <SourceList label={t('chat.sourcesTitle', { n: others.length })} sources={others} />
          </Collapse>
        </>
      )}
    </ReferenceSection>
  );
}

function ReferenceSection({ heading, children }: { heading: string; children: ReactNode }) {
  return (
    <Box
      data-slot="chat-references"
      sx={(theme) => ({
        mt: 2,
        pt: 1.5,
        width: 1,
        borderTop: `dashed 1px ${theme.vars.palette.divider}`,
      })}
    >
      <Typography
        variant="caption"
        component="p"
        sx={(theme) => ({
          mb: 0.5,
          fontWeight: theme.typography.fontWeightSemiBold,
          color: theme.vars.palette.text.secondary,
        })}
      >
        {heading}
      </Typography>
      {children}
    </Box>
  );
}

interface SourceListProps {
  label: string;
  sources: ChatSource[];
  numbered?: boolean;
}

function SourceList({ label, sources, numbered = false }: SourceListProps) {
  return (
    <Box
      component={numbered ? 'ol' : 'ul'}
      aria-label={label}
      sx={{ m: 0, p: 0, listStyle: 'none', display: 'grid', gap: 0.25 }}
    >
      {sources.map((source, index) => (
        <Box component="li" key={source.itemId} sx={{ minWidth: 0 }}>
          <SourceRow source={source} number={numbered ? index + 1 : undefined} />
        </Box>
      ))}
    </Box>
  );
}

function SourceRow({ source, number }: { source: ChatSource; number?: number }) {
  const { t } = useTranslation();
  const platform = sourcePlatform(source, t);
  const canOpen = Boolean(source.url);
  const title = source.title || source.url;

  const rowSx = (theme: Theme) => ({
    display: 'flex',
    width: 1,
    alignItems: 'flex-start',
    justifyContent: 'flex-start',
    gap: 1,
    px: 1,
    py: 0.75,
    borderRadius: 0.75,
    color: theme.vars.palette.text.primary,
    textAlign: 'left' as const,
    transition: hoverLiftTransition(theme, ['background-color']),
    ...(canOpen && {
      ...hoverLiftSx(theme, { distance: 2, hover: { bgcolor: theme.vars.palette.action.hover } }),
      '&.Mui-focusVisible': {
        outline: `2px solid ${theme.vars.palette.primary.main}`,
        outlineOffset: 1,
      },
    }),
  });

  const content = (
    <>
      {number !== undefined && (
        <Typography
          variant="caption"
          aria-hidden
          sx={(theme) => ({
            flexShrink: 0,
            minWidth: 24,
            lineHeight: '20px',
            fontWeight: theme.typography.fontWeightSemiBold,
            fontVariantNumeric: 'tabular-nums',
            color: theme.vars.palette.text.secondary,
          })}
        >
          [{number}]
        </Typography>
      )}
      {platform.icon && (
        <Iconify
          icon={platform.icon}
          width={16}
          sx={(theme) => ({ flexShrink: 0, mt: '2px', color: theme.vars.palette.text.secondary })}
        />
      )}
      <Box sx={{ minWidth: 0, flexGrow: 1 }}>
        <Typography
          variant="body2"
          sx={(theme) => ({
            display: '-webkit-box',
            overflow: 'hidden',
            fontWeight: theme.typography.fontWeightMedium,
            lineHeight: '20px',
            WebkitBoxOrient: 'vertical',
            WebkitLineClamp: 2,
          })}
        >
          {title}
        </Typography>
        <Typography variant="caption" noWrap sx={{ display: 'block', color: 'text.secondary' }}>
          {platform.label}
        </Typography>
      </Box>
      {canOpen && (
        <Iconify
          icon="eva:diagonal-arrow-right-up-fill"
          width={16}
          sx={(theme) => ({ flexShrink: 0, mt: '2px', color: theme.vars.palette.text.secondary })}
        />
      )}
    </>
  );

  if (!canOpen) return <Box sx={rowSx}>{content}</Box>;

  return (
    <ButtonBase
      type="button"
      aria-label={
        number !== undefined
          ? t('chat.citationLabel', { n: number, title })
          : `${t('chat.openSource')}: ${title}`
      }
      onClick={() => window.open(source.url, '_blank', 'noopener,noreferrer')}
      sx={rowSx}
    >
      {content}
    </ButtonBase>
  );
}
