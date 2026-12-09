import { useMemo } from 'react';

import Avatar from '@mui/material/Avatar';
import Box from '@mui/material/Box';
import CircularProgress from '@mui/material/CircularProgress';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { varAlpha } from 'minimal-shared/utils';

import { resolveCitations } from '@/lib/chat/citations';
import type { LocaleKeys } from '@/lib/i18n';
import { useTranslation } from '@/lib/i18n/use-translation';
import { citationHref } from './chat-citation';
import { ChatMarkdown } from './chat-markdown';
import { ChatMessageActions, MESSAGE_ACTIONS_SLOT } from './chat-message-actions';
import { ChatTypingIndicator } from './chat-typing-indicator';
import { SourceCards } from './source-card';
import type { ChatDisplayMessage, ChatSource, ToolActivity } from './use-chat-agent';

/** Minimal's bubble cap. Questions are short; answers are not — see below. */
const USER_BUBBLE_MAX_WIDTH = 320;

type Translate = (key: LocaleKeys, params?: Record<string, string | number>) => string;

interface ChatMessageItemProps {
  message: ChatDisplayMessage;
  /** Live tool state for the streaming turn; rendered above the answer. */
  activity?: ToolActivity | null;
  /** The streaming turn has produced no text yet. */
  pending?: boolean;
  /** The turn is still streaming: no actions or reference list until it settles. */
  streaming?: boolean;
  /**
   * Every source retrieved in the conversation up to this turn. Markers resolve
   * against all of it, not only this turn's search: a follow-up answered from
   * `getItemContent` alone cites items found turns ago.
   */
  citationPool?: readonly ChatSource[];
}

const NO_SOURCES: readonly ChatSource[] = [];

/**
 * One turn, in Minimal's message geometry. The user question takes Minimal's
 * outgoing bubble (`p 1.5`, `maxWidth 320`, `borderRadius 1`) washed with 16%
 * brand. The answer takes Minimal's incoming frame — 32px avatar, a caption
 * line with the sender's name, hover-revealed actions — but deliberately **not**
 * its bubble (user decision 2026-09-04, docs/25 Step 9): it is markdown with
 * tables, code blocks and source cards, which 320px cannot hold, and
 * `chat-markdown.tsx` already paints code on `background.neutral` — a neutral
 * bubble under it would swallow the code block. Answers stay frameless.
 */
export function ChatMessageItem({
  message,
  activity,
  pending,
  streaming,
  citationPool = NO_SOURCES,
}: ChatMessageItemProps) {
  const { t } = useTranslation();
  const isUser = message.role === 'user';
  const activityText = activityLabel(activity ?? null, t);

  const { text, cited } = useMemo(
    () => resolveCitations(message.content, citationPool, (n) => `[${n}](${citationHref(n)})`),
    [message.content, citationPool],
  );
  const citations = useMemo(() => new Map(cited.map((source, i) => [i + 1, source])), [cited]);

  if (isUser) {
    return (
      <Box
        component="article"
        aria-label={t('chat.userMessage')}
        data-role="user"
        sx={{ display: 'flex', minWidth: 0, justifyContent: 'flex-end' }}
      >
        <Box
          sx={(theme) => ({
            p: 1.5,
            minWidth: 48,
            maxWidth: USER_BUBBLE_MAX_WIDTH,
            borderRadius: 1,
            typography: 'body2',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            color: theme.vars.palette.text.primary,
            bgcolor: varAlpha(theme.vars.palette.primary.mainChannel, 0.16),
          })}
        >
          {message.content}
        </Box>
      </Box>
    );
  }

  const settled = !streaming && message.content.length > 0;
  const citedIds = new Set(cited.map((source) => source.itemId));
  const others = (message.sources ?? []).filter((source) => !citedIds.has(source.itemId));

  return (
    <Box
      component="article"
      aria-label={t('chat.assistantMessage')}
      data-role="assistant"
      sx={(theme) => ({
        display: 'flex',
        minWidth: 0,
        [`& [data-slot="${MESSAGE_ACTIONS_SLOT}"]`]: {
          opacity: 0,
          transition: theme.transitions.create(['opacity'], {
            duration: theme.transitions.duration.shorter,
          }),
        },
        [`&:hover [data-slot="${MESSAGE_ACTIONS_SLOT}"], &:focus-within [data-slot="${MESSAGE_ACTIONS_SLOT}"]`]:
          { opacity: 1 },
        '@media (hover: none)': { [`& [data-slot="${MESSAGE_ACTIONS_SLOT}"]`]: { opacity: 1 } },
      })}
    >
      <Avatar
        aria-hidden
        src="/icon/128.png"
        alt=""
        sx={(theme) => ({
          width: 32,
          height: 32,
          mr: 2,
          flexShrink: 0,
          bgcolor: theme.vars.palette.background.neutral,
        })}
      />

      <Stack sx={{ minWidth: 0, flex: '1 1 auto', alignItems: 'flex-start' }}>
        <Typography variant="caption" noWrap sx={{ mb: 1, color: 'text.secondary' }}>
          {t('chat.assistantName')}
        </Typography>

        {activityText && (
          <Stack
            direction="row"
            spacing={0.75}
            role="status"
            aria-live="polite"
            data-slot="tool-activity"
            sx={(theme) => ({
              alignItems: 'center',
              minHeight: 30,
              mb: 1,
              px: 1,
              py: 0.375,
              borderRadius: 0.75,
              bgcolor: theme.vars.palette.background.neutral,
            })}
          >
            {pending && <CircularProgress size={12} color="inherit" />}
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>
              {activityText}
            </Typography>
          </Stack>
        )}

        {/* The markdown owns its own spacing and needs the full track. */}
        <Box sx={{ width: 1, minWidth: 0, wordBreak: 'break-word', color: 'text.primary' }}>
          {pending && !activityText ? (
            <ChatTypingIndicator />
          ) : (
            <ChatMarkdown citations={citations}>{text}</ChatMarkdown>
          )}
        </Box>

        {settled && <SourceCards cited={cited} others={others} />}

        {settled && <ChatMessageActions content={copyText(message.content, citationPool, t)} />}
      </Stack>
    </Box>
  );
}

/**
 * What "copy answer" puts on the clipboard: the answer with markers as plain
 * `[n]`, followed by the numbered references with their links — the raw
 * `[cite:<uuid>]` markers mean nothing outside the app.
 */
function copyText(content: string, pool: readonly ChatSource[], t: Translate): string {
  const { text, cited } = resolveCitations(content, pool, (n) => `[${n}]`);
  if (cited.length === 0) return text;
  const references = cited.map(
    (source, i) => `[${i + 1}] ${source.title || source.url}${source.url ? ` ${source.url}` : ''}`,
  );
  return `${text}\n\n${t('chat.referencesTitle')}\n${references.join('\n')}`;
}

/** Tool four-state → the one line the user reads while the agent works. */
function activityLabel(activity: ToolActivity | null, t: Translate): string | null {
  if (!activity) return null;
  if (activity.phase === 'output-error') return t('chat.toolError');
  switch (activity.kind) {
    case 'search':
      if (activity.phase === 'output-available') {
        return t('chat.toolSearched', { n: activity.count ?? 0 });
      }
      if (activity.phase === 'input-streaming') return t('chat.toolThinking');
      return t('chat.toolSearching');
    case 'read':
      return t('chat.toolReading');
    case 'listTags':
      return t('chat.toolListingTags');
    default:
      return null;
  }
}
