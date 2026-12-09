/**
 * Paper-style citations: the one grammar shared by the chat system prompt (which
 * teaches the model to write markers) and the chat UI (which turns them into
 * numbered superscripts plus a reference list).
 *
 * The model cites by `item_id`, the id `searchKnowledgeBase` already returns,
 * so the shared Knowledge Tool output (also printed verbatim by the published
 * CLI) stays untouched. Numbers are assigned here, by order of first citation,
 * never by the model: a model-chosen number would drift from the list.
 *
 * Pure and dependency-free on purpose: `prompts.ts` interpolates the marker and
 * the app imports the resolver.
 */

/** How the system prompt spells a marker, e.g. `[cite:<item_id>]`. */
export function citationMarker(itemId: string): string {
  return `[cite:${itemId}]`;
}

/** A marker plus the spaces before it: superscripts hug the preceding word, and
 *  a dropped marker leaves no gap behind. */
const MARKER_RE = /[ \t\u3000]*\[cite:([^\]\n]+)\]/g;
/** A marker still being streamed at the end of the draft. */
const OPEN_MARKER_RE = /\[cite:[^\]\n]*$/;
/** Fenced blocks (closed or still streaming) and inline code spans. */
const CODE_RE = /(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g;
/** Below this, a truncated id is too likely to be ambiguous to trust. */
const MIN_PREFIX = 8;

export interface CitableSource {
  itemId: string;
}

export interface ResolvedCitations<S extends CitableSource> {
  /** Content with every marker replaced by `render(n)` or removed. */
  text: string;
  /** Cited sources, index 0 is citation [1]. */
  cited: S[];
}

/**
 * Replace citation markers in `content` with `render(n, source)`, numbering
 * sources by first citation. Markers inside code are left alone. A marker that
 * resolves to no source — an unknown id, or a mangled one whose prefix matches
 * zero or several sources — is dropped: a citation must never point nowhere.
 */
export function resolveCitations<S extends CitableSource>(
  content: string,
  sources: readonly S[],
  render: (n: number, source: S) => string,
): ResolvedCitations<S> {
  const cited: S[] = [];
  const numbers = new Map<string, number>();

  const lookup = (raw: string): S | undefined => {
    const id = raw.trim().toLowerCase();
    if (!id) return undefined;
    const exact = sources.find((source) => source.itemId.toLowerCase() === id);
    if (exact) return exact;
    if (id.length < MIN_PREFIX) return undefined;
    const matches = sources.filter((source) => source.itemId.toLowerCase().startsWith(id));
    return matches.length === 1 ? matches[0] : undefined;
  };

  const replaceMarkers = (prose: string) =>
    prose.replace(MARKER_RE, (_marker, ids: string) =>
      ids
        .split(/[\s,，、;；]+/)
        .map((id) => {
          const source = lookup(id);
          if (!source) return '';
          let n = numbers.get(source.itemId);
          if (n === undefined) {
            cited.push(source);
            n = cited.length;
            numbers.set(source.itemId, n);
          }
          return render(n, source);
        })
        .join(''),
    );

  const trimmed = content.replace(OPEN_MARKER_RE, '');
  const text = trimmed
    .split(CODE_RE)
    .map((segment, index) => (index % 2 === 1 ? segment : replaceMarkers(segment)))
    .join('');

  return { text, cited };
}
