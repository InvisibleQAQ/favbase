import { useState } from 'react';

import Box from '@mui/material/Box';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';

import { useTranslation } from '@/lib/i18n/use-translation';
import { Iconify } from '../../components/iconify';
import { Scrollbar } from '../../components/scrollbar';
import { ChatNavItem } from './chat-nav-item';
import { CHAT_NAV_COLLAPSE_WIDTH, CHAT_NAV_WIDTH } from './layout';
import type { ConversationSummary } from './use-chat-agent';

export interface ChatNavProps {
  /** `rail` is the desktop column; `drawer` fills the mobile Drawer paper. */
  variant: 'rail' | 'drawer';
  conversations: ConversationSummary[];
  activeId: string | null;
  /** History failed to load from PGlite — show an error instead of an empty list. */
  loadError: boolean;
  collapse?: boolean;
  onToggleCollapse?: () => void;
  onClose?: () => void;
  onNew: () => void;
  onSelect: (id: string) => void;
  onDelete: (id: string) => void;
}

/**
 * Conversation list in Minimal's nav shape: a top row of icon actions, a
 * search field, then the rows. The desktop rail collapses from
 * `CHAT_NAV_WIDTH` to `CHAT_NAV_COLLAPSE_WIDTH`; the same component fills the
 * mobile Drawer, where collapsing is meaningless and the top row carries a
 * close button instead of the collapse toggle.
 *
 * Minimal's search looks up contacts to start a conversation with; ours
 * filters the existing conversations by title, in memory. Minimal's account
 * avatar (presence, profile menu) has no counterpart, so the row leads with
 * the list's name instead.
 */
export function ChatNav({
  variant,
  conversations,
  activeId,
  loadError,
  collapse = false,
  onToggleCollapse,
  onClose,
  onNew,
  onSelect,
  onDelete,
}: ChatNavProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const rail = variant === 'rail';
  const collapsed = rail && collapse;

  const untitled = t('chat.untitledConversation');
  const needle = query.trim().toLocaleLowerCase();
  const visible = needle
    ? conversations.filter((conversation) =>
        (conversation.title || untitled).toLocaleLowerCase().includes(needle),
      )
    : conversations;
  // The collapsed rail hides the search field, so it must not hide rows either.
  const rows = collapsed ? conversations : visible;

  const renderTopRow = () => (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 0.5,
        pt: 2.5,
        px: 2.5,
        pb: collapsed ? 1.5 : 0,
        ...(collapsed && { px: 1, flexDirection: 'column' }),
      }}
    >
      {!collapsed && (
        <Typography variant="subtitle1" noWrap sx={{ flexGrow: 1, minWidth: 0 }}>
          {t('chat.conversationHistory')}
        </Typography>
      )}

      {onToggleCollapse && (
        <Tooltip title={collapsed ? t('chat.expandNav') : t('chat.collapseNav')}>
          <IconButton
            aria-label={collapsed ? t('chat.expandNav') : t('chat.collapseNav')}
            aria-expanded={!collapsed}
            onClick={onToggleCollapse}
          >
            <Iconify icon={collapsed ? 'eva:arrow-ios-forward-fill' : 'eva:arrow-ios-back-fill'} />
          </IconButton>
        </Tooltip>
      )}

      <Tooltip title={t('chat.newConversation')}>
        <IconButton aria-label={t('chat.newConversation')} onClick={onNew}>
          <Iconify icon="mingcute:add-line" />
        </IconButton>
      </Tooltip>

      {onClose && (
        <Tooltip title={t('chat.closeHistory')}>
          <IconButton aria-label={t('chat.closeHistory')} onClick={onClose}>
            <Iconify icon="mingcute:close-line" />
          </IconButton>
        </Tooltip>
      )}
    </Box>
  );

  const renderSearch = () => (
    <Box sx={{ p: 2.5, pt: 2 }}>
      <TextField
        fullWidth
        value={query}
        placeholder={t('chat.searchConversations')}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          // Escape clears a live query first; only an empty field lets it
          // through to close the mobile Drawer.
          if (event.key === 'Escape' && query) {
            event.stopPropagation();
            setQuery('');
          }
        }}
        slotProps={{
          htmlInput: { 'aria-label': t('chat.searchConversations') },
          input: {
            startAdornment: (
              <InputAdornment position="start">
                <Iconify icon="eva:search-fill" sx={{ color: 'text.secondary' }} />
              </InputAdornment>
            ),
          },
        }}
      />
    </Box>
  );

  const renderNotice = (message: string, error?: boolean) => (
    <Typography
      variant="body2"
      sx={{ display: 'block', px: 2.5, py: 1, color: error ? 'error.main' : 'text.secondary' }}
    >
      {message}
    </Typography>
  );

  // Notices are prose: at 96px there is nowhere to read them.
  const renderNotices = () => {
    if (collapsed) return null;
    if (loadError) return renderNotice(t('chat.historyLoadFailed'), true);
    if (conversations.length === 0) return renderNotice(t('chat.noConversations'));
    if (visible.length === 0) return renderNotice(t('chat.noSearchResults', { query: query.trim() }));
    return null;
  };

  return (
    <Box
      component="nav"
      data-slot="chat-nav"
      aria-label={t('chat.conversationHistory')}
      sx={(theme) => ({
        minHeight: 0,
        flexDirection: 'column',
        ...(rail
          ? {
              // Minimal's rail sizing. The parent column is vertical, so this is
              // height: fill the card (the border runs its full height) and
              // shrink to it (a long history scrolls instead of overflowing).
              flex: '1 1 auto',
              display: { xs: 'none', lg: 'flex' },
              width: collapsed ? CHAT_NAV_COLLAPSE_WIDTH : CHAT_NAV_WIDTH,
              borderRight: `solid 1px ${theme.vars.palette.divider}`,
              transition: theme.transitions.create(['width'], {
                duration: theme.transitions.duration.shorter,
              }),
            }
          : { display: 'flex', width: 1, height: 1 }),
      })}
    >
      {renderTopRow()}

      {/* Collapsed, the search would filter a list the user can no longer
          read, so it is dropped rather than squeezed (as in Minimal). */}
      {!collapsed && renderSearch()}

      <Scrollbar sx={{ pb: 1 }}>
        {renderNotices()}

        {!loadError && rows.length > 0 && (
          <Box component="ul" sx={{ m: 0, p: 0, listStyle: 'none' }}>
            {rows.map((conversation) => (
              <ChatNavItem
                key={conversation.id}
                conversation={conversation}
                active={conversation.id === activeId}
                collapse={collapsed}
                onSelect={() => onSelect(conversation.id)}
                onDelete={() => onDelete(conversation.id)}
              />
            ))}
          </Box>
        )}
      </Scrollbar>
    </Box>
  );
}
