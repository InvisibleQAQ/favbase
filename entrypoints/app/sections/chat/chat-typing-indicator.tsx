import Box from '@mui/material/Box';
import { keyframes } from '@mui/material/styles';

import { useTranslation } from '@/lib/i18n/use-translation';

const bounce = keyframes`
  0%, 60%, 100% { transform: translateY(0); opacity: 0.4; }
  30% { transform: translateY(-4px); opacity: 1; }
`;

/**
 * Three bouncing dots while the assistant has produced no text and no tool is
 * running. Plain CSS keyframes: app.html may not import `motion`
 * (`tests/ui-vendor-boundaries.test.ts`). Reduced motion keeps the dots and
 * drops the bounce. The dots are decorative; the accessible name says what
 * they mean.
 */
export function ChatTypingIndicator() {
  const { t } = useTranslation();

  return (
    <Box
      role="img"
      aria-label={t('chat.thinking')}
      data-slot="typing-indicator"
      sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, height: 22 }}
    >
      {[0, 1, 2].map((index) => (
        <Box
          key={index}
          component="span"
          sx={(theme) => ({
            width: 6,
            height: 6,
            borderRadius: '50%',
            bgcolor: theme.vars.palette.text.secondary,
            animation: `${bounce} 1.2s ease-in-out ${index * 0.15}s infinite`,
            '@media (prefers-reduced-motion: reduce)': { animation: 'none', opacity: 0.6 },
          })}
        />
      ))}
    </Box>
  );
}
