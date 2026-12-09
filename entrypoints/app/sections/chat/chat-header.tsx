import type { RefObject } from 'react';

import Avatar from '@mui/material/Avatar';
import Box from '@mui/material/Box';
import IconButton from '@mui/material/IconButton';
import ListItemText from '@mui/material/ListItemText';
import Tooltip from '@mui/material/Tooltip';

import { useTranslation } from '@/lib/i18n/use-translation';
import { Iconify } from '../../components/iconify';

interface ChatHeaderProps {
  /** Active conversation title, already resolved; `null` before one exists. */
  conversationTitle: string | null;
  /** Configured chat model id; `null` hides the second line. */
  modelName: string | null;
  historyTriggerRef: RefObject<HTMLButtonElement | null>;
  onOpenHistory: () => void;
}

/**
 * Minimal's `ChatHeaderDetails`, in Favbase terms: the assistant's avatar,
 * the open conversation's title, and the model answering it where Minimal
 * shows the contact's presence. Below `lg` the rail is gone, so this line is
 * the only place that answers "which conversation am I in", and it owns the
 * trigger that opens the history Drawer.
 *
 * The page h1 is not here: it sits above the card, as in Minimal. Minimal's
 * call / video / details buttons and its action menu have no counterpart —
 * the runtime has no rename, and delete already sits on every row
 * (docs/25 Step 9 erratum E-2).
 */
export function ChatHeader({
  conversationTitle,
  modelName,
  historyTriggerRef,
  onOpenHistory,
}: ChatHeaderProps) {
  const { t } = useTranslation();

  return (
    <>
      <Box sx={{ minWidth: 0, flexGrow: 1, display: 'flex', alignItems: 'center', gap: 2 }}>
        <Avatar
          aria-hidden
          src="/icon/128.png"
          alt=""
          sx={(theme) => ({ flexShrink: 0, bgcolor: theme.vars.palette.background.neutral })}
        />

        <ListItemText
          primary={conversationTitle ?? t('chat.newConversation')}
          secondary={modelName}
          sx={{ minWidth: 0, my: 0 }}
          slotProps={{
            primary: { noWrap: true, sx: { typography: 'subtitle2' } },
            secondary: { noWrap: true },
          }}
        />
      </Box>

      <Tooltip title={t('chat.openHistory')}>
        <IconButton
          ref={historyTriggerRef}
          aria-label={t('chat.openHistory')}
          onClick={onOpenHistory}
          sx={{ flexShrink: 0, display: { xs: 'inline-flex', lg: 'none' } }}
        >
          <Iconify icon="solar:chat-round-dots-bold" width={22} />
        </IconButton>
      </Tooltip>
    </>
  );
}
