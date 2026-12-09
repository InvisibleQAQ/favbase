import { isCollectionPlatform } from '@/lib/collections/platforms';
import type { LocaleKeys } from '@/lib/i18n';
import { collectionPlatformById } from '../../collection-platform-registry';
import type { IconifyName } from '../../components/iconify';
import type { ChatSource } from './use-chat-agent';

/**
 * The platform glyph and translated name of a retrieved source, shared by the
 * reference list and the inline citation tooltip. An id outside the registry
 * (a platform since removed) keeps its raw id and gets no glyph.
 */
export function sourcePlatform(
  source: ChatSource,
  t: (key: LocaleKeys) => string,
): { icon: IconifyName | null; label: string } {
  const meta = isCollectionPlatform(source.platform)
    ? collectionPlatformById.get(source.platform)
    : undefined;
  return meta ? { icon: meta.icon, label: t(meta.title) } : { icon: null, label: source.platform };
}
