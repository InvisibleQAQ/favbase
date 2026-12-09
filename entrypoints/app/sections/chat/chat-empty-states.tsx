import { Link as RouterLink } from 'react-router-dom';

import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import ButtonBase from '@mui/material/ButtonBase';
import Typography from '@mui/material/Typography';

import type { LocaleKeys } from '@/lib/i18n';
import { useTranslation } from '@/lib/i18n/use-translation';
import { EmptyContent } from '../../components/empty-content';
import { Iconify, type IconifyName } from '../../components/iconify';
import { hoverLiftSx, hoverLiftTransition } from '../../utils/hover-lift';
import { settingsPath } from '../settings/settings-nav';

/** Starter questions; each sends as-is and lets the agent pick its tools. */
const SUGGESTIONS: ReadonlyArray<{ key: LocaleKeys; icon: IconifyName }> = [
  { key: 'chat.suggestionSearch', icon: 'eva:search-fill' },
  { key: 'chat.suggestionTags', icon: 'solar:tag-bold-duotone' },
  { key: 'chat.suggestionTopics', icon: 'solar:layers-bold-duotone' },
];

function greetingKey(hour: number): LocaleKeys {
  if (hour >= 5 && hour < 12) return 'chat.greetingMorning';
  if (hour >= 12 && hour < 18) return 'chat.greetingAfternoon';
  return 'chat.greetingEvening';
}

/**
 * A conversation with no messages yet: Minimal's "Good morning! / Write
 * something awesome…" empty state (time-of-day greeting over the hint), plus
 * starter questions that send on click. The illustration stays the Favbase
 * mark: Minimal's chat artwork is a licensed asset and is not shipped here.
 */
export function ChatEmptyState({ onSuggestion }: { onSuggestion: (text: string) => void }) {
  const { t } = useTranslation();

  return (
    <Box
      data-slot="chat-empty"
      sx={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        flex: '1 1 auto',
        gap: 3,
        py: 3,
      }}
    >
      <EmptyContent
        imgUrl="/icon/128.png"
        title={t(greetingKey(new Date().getHours()))}
        description={t('chat.emptyHint')}
        sx={{ flexGrow: 0, height: 'auto', p: 0 }}
        slotProps={{
          img: { sx: { width: 64, height: 64 } },
          title: { variant: 'h6' },
        }}
      />

      <Box
        component="ul"
        aria-label={t('chat.suggestionsLabel')}
        sx={{
          m: 0,
          p: 0,
          width: 1,
          maxWidth: 560,
          listStyle: 'none',
          display: 'grid',
          gap: 1,
        }}
      >
        {SUGGESTIONS.map(({ key, icon }) => {
          const text = t(key);
          return (
            <Box component="li" key={key} sx={{ minWidth: 0 }}>
              <ButtonBase
                type="button"
                onClick={() => onSuggestion(text)}
                sx={(theme) => ({
                  width: 1,
                  gap: 1.5,
                  px: 2,
                  py: 1.5,
                  borderRadius: 1,
                  justifyContent: 'flex-start',
                  textAlign: 'left',
                  typography: 'body2',
                  color: theme.vars.palette.text.primary,
                  border: `1px solid ${theme.vars.palette.divider}`,
                  transition: hoverLiftTransition(theme, ['background-color']),
                  ...hoverLiftSx(theme, {
                    distance: 2,
                    hover: { bgcolor: theme.vars.palette.action.hover },
                  }),
                  '&.Mui-focusVisible': {
                    outline: `2px solid ${theme.vars.palette.primary.main}`,
                    outlineOffset: 1,
                  },
                })}
              >
                <Iconify
                  icon={icon}
                  width={20}
                  sx={(theme) => ({ flexShrink: 0, color: theme.vars.palette.text.secondary })}
                />
                {text}
              </ButtonBase>
            </Box>
          );
        })}
      </Box>
    </Box>
  );
}

/**
 * No chat model configured: the card body becomes a centered call to action
 * that lands on the LLM leaf of Settings, instead of a bare info alert.
 */
export function ChatNotConfigured() {
  const { t } = useTranslation();

  return (
    <EmptyContent
      imgUrl="/icon/128.png"
      title={t('chat.llmNotConfiguredTitle')}
      description={t('chat.llmNotConfigured')}
      slotProps={{ img: { sx: { width: 64, height: 64 } }, title: { variant: 'h6' } }}
      action={
        <Button
          component={RouterLink}
          to={settingsPath('ai/llm')}
          variant="contained"
          color="primary"
          startIcon={<Iconify icon="solar:settings-bold-duotone" />}
          sx={{ mt: 3 }}
        >
          {t('chat.openAiSettings')}
        </Button>
      }
    />
  );
}
