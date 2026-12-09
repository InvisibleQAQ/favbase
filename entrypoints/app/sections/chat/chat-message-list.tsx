import { useEffect, useMemo, useRef } from 'react';

import Stack from '@mui/material/Stack';

import { useTranslation } from '@/lib/i18n/use-translation';
import { Scrollbar } from '../../components/scrollbar';
import { ChatEmptyState } from './chat-empty-states';
import { ChatMessageItem } from './chat-message-item';
import type { ChatDisplayMessage, ChatSource, ToolActivity } from './use-chat-agent';

/** Reading track shared by messages, the error alert and the composer. */
export const CHAT_READING_WIDTH = 760;

interface ChatMessageListProps {
  messages: ChatDisplayMessage[];
  streamingText: string;
  /** Sources the streaming turn has retrieved so far. */
  streamingSources: ChatSource[];
  toolActivity: ToolActivity | null;
  isStreaming: boolean;
  /** A starter question was picked from the empty state. */
  onSuggestion: (text: string) => void;
}

/**
 * The message log: a named live region that scrolls on its own and pins itself
 * to the bottom as tokens arrive. `Scrollbar` keeps the real overflow element,
 * so keyboard and screen-reader scrolling still work.
 */
export function ChatMessageList({
  messages,
  streamingText,
  streamingSources,
  toolActivity,
  isStreaming,
  onSuggestion,
}: ChatMessageListProps) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [messages, streamingText, toolActivity]);

  // Citation pools: for each message, every source retrieved up to and
  // including it (see `ChatMessageItem`'s `citationPool`). Memoized so a
  // settled answer's pool keeps its identity while the next turn streams.
  const pools = useMemo(() => {
    const seen = new Map<string, ChatSource>();
    return messages.map((message) => {
      for (const source of message.sources ?? []) {
        if (!seen.has(source.itemId)) seen.set(source.itemId, source);
      }
      return [...seen.values()];
    });
  }, [messages]);
  const streamingPool = useMemo(() => {
    const seen = new Map((pools.at(-1) ?? []).map((source) => [source.itemId, source]));
    for (const source of streamingSources) {
      if (!seen.has(source.itemId)) seen.set(source.itemId, source);
    }
    return [...seen.values()];
  }, [pools, streamingSources]);

  const showEmptyState = messages.length === 0 && !isStreaming;

  return (
    <Scrollbar
      ref={scrollRef}
      role="log"
      data-slot="chat-messages"
      aria-label={t('chat.messageHistory')}
      aria-busy={isStreaming}
      sx={{
        flex: '1 1 auto',
        minHeight: 0,
        overscrollBehavior: 'contain',
        px: { xs: 2, sm: 3, lg: 4 },
        pt: { xs: 3, md: 5 },
        pb: 3,
      }}
    >
      <Stack
        spacing={{ xs: 3, md: 4 }}
        sx={{ width: 1, maxWidth: CHAT_READING_WIDTH, minHeight: '100%', mx: 'auto' }}
      >
        {showEmptyState ? (
          <ChatEmptyState onSuggestion={onSuggestion} />
        ) : (
          messages.map((message, index) => (
            <ChatMessageItem key={message.id} message={message} citationPool={pools[index]} />
          ))
        )}

        {isStreaming && (
          <ChatMessageItem
            message={{ id: 'streaming', role: 'assistant', content: streamingText }}
            activity={toolActivity}
            pending={streamingText.length === 0}
            streaming
            citationPool={streamingPool}
          />
        )}
      </Stack>
    </Scrollbar>
  );
}
