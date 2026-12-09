import { createContext, use } from 'react';

import Box from '@mui/material/Box';
import Link from '@mui/material/Link';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';

import { useTranslation } from '@/lib/i18n/use-translation';
import { sourcePlatform } from './source-platform';
import type { ChatSource } from './use-chat-agent';

/**
 * Link target the resolver writes for citation `n`. It is only a hand-off from
 * `resolveCitations` to the markdown `a` override: no element ever carries it
 * as an `href` — under the hash router a fragment link would be a route.
 */
export const CITATION_HREF_PREFIX = '#fb-cite-';

export function citationHref(n: number): string {
  return `${CITATION_HREF_PREFIX}${n}`;
}

/** Citation number → source, for the answer being rendered. */
export const ChatCitationContext = createContext<ReadonlyMap<number, ChatSource> | null>(null);

/**
 * One inline citation, paper style: a bracketed superscript number. Hover or
 * focus names the source; click opens the original item in a new tab, the
 * same target as its row in the reference list. A number with no source in
 * context renders nothing — a citation must never point nowhere.
 */
export function ChatCitation({ n }: { n: number }) {
  const { t } = useTranslation();
  const citations = use(ChatCitationContext);
  const source = citations?.get(n);
  if (!source) return null;

  const title = source.title || source.url;
  const platform = sourcePlatform(source, t);
  const label = t('chat.citationLabel', { n, title });

  const tooltip = (
    <Box sx={{ py: 0.25 }}>
      <Typography variant="caption" component="p" sx={{ fontWeight: 600 }}>
        {title}
      </Typography>
      <Typography variant="caption" component="p" sx={{ opacity: 0.8 }}>
        {platform.label}
      </Typography>
    </Box>
  );

  return (
    <Tooltip title={tooltip} placement="top">
      <Box
        component="sup"
        data-slot="chat-citation"
        sx={{ ml: 0.25, lineHeight: 0, fontSize: '0.75em', fontWeight: 600 }}
      >
        {source.url ? (
          <Link
            href={source.url}
            target="_blank"
            rel="noopener noreferrer"
            underline="hover"
            aria-label={label}
            sx={(theme) => ({ color: theme.vars.palette.text.accent })}
          >
            [{n}]
          </Link>
        ) : (
          <Box component="span" tabIndex={0} aria-label={label} sx={{ color: 'text.secondary' }}>
            [{n}]
          </Box>
        )}
      </Box>
    </Tooltip>
  );
}
