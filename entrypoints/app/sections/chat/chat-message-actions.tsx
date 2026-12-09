import { useEffect, useRef, useState } from 'react';

import Box from '@mui/material/Box';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';

import { useTranslation } from '@/lib/i18n/use-translation';
import { Iconify } from '../../components/iconify';

/** Hook the message item uses to reveal this row on hover / focus. */
export const MESSAGE_ACTIONS_SLOT = 'message-actions';

const COPIED_MS = 2000;

/**
 * Actions under a finished assistant answer. Minimal floats its reply / react /
 * delete row absolutely under the bubble; ours stays in flow because the
 * source cards sit right there, and it carries only what the runtime backs:
 * copying the answer's markdown. Success shows as the button's own check
 * mark for two seconds; a failed clipboard write leaves it unchanged.
 */
export function ChatMessageActions({ content }: { content: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(content);
    } catch {
      return;
    }
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), COPIED_MS);
  };

  const label = copied ? t('chat.copied') : t('chat.copyAnswer');

  return (
    <Box data-slot={MESSAGE_ACTIONS_SLOT} sx={{ display: 'flex', mt: 0.5, ml: -0.75 }}>
      <Tooltip title={label}>
        <IconButton size="small" aria-label={label} onClick={() => void handleCopy()}>
          <Iconify icon={copied ? 'eva:checkmark-fill' : 'lucide:copy'} width={16} />
        </IconButton>
      </Tooltip>
    </Box>
  );
}
