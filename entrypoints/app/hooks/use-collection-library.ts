import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { initDbProxy } from '@/lib/database';
import { getPlatformLastSyncedAt } from '@/lib/database/collection-queries';
import type { CollectionPlatform, CooperativeCheckpoint } from '@/lib/collections';

import { errorCauseMessage } from '../utils/error-cause-message';
import { startJob, useJob, type BackgroundJob } from './background-jobs-store';
import { classifyCollectionSyncError, type CollectionSyncError } from './collection-sync-error';

const DEFAULT_PAGE_SIZE = 24;
/** Search-input debounce for every app.html collection page (the five
 *  `useCollectionLibrary` platforms, bilibili's view, the aggregate page). */
export const SEARCH_DEBOUNCE_MS = 300;

/** One page of rows from the platform's PGlite query function. */
export interface CollectionPage<TItem> {
  rows: TItem[];
  total: number;
}

/** Normalized params the generic hook passes to `queryFn`. */
export interface CollectionQueryParams {
  /** Single-dimension facet filter (language / author handle / collection id). */
  filter: string | null;
  /** Debounced, trimmed search text — '' means no search. */
  search: string;
  page: number;
  pageSize: number;
}

/**
 * Platform injection points. Every function MUST be referentially stable
 * (module-level constant or useCallback) — they sit in effect dependency
 * arrays, so an unstable reference re-runs queries every render.
 */
export interface UseCollectionLibraryConfig<TItem, TFacet, TProgress> {
  /** Paged query against local PGlite (no remote reads). */
  queryFn: (params: CollectionQueryParams) => Promise<CollectionPage<TItem>>;
  /** Facet counts for the chips row (unfiltered). */
  facetsFn: () => Promise<TFacet[]>;
  /**
   * The Collection Platform whose "last synced" the page shows: the hook reads
   * its Platform Sync Record's `last_success_at` (`getPlatformLastSyncedAt`).
   * Not the job namespace — that is `jobPlatform` below.
   */
  platform: CollectionPlatform;
  /** One-shot remote sync. Auth resolution stays inside the platform closure. */
  syncFn: (
    onProgress: (progress: TProgress) => void,
    control: CooperativeCheckpoint,
  ) => Promise<void>;
  /**
   * Background-job namespace — pass `jobPlatformForCollection(platform)`
   * (docs/32 Step 5); also the console.error prefix.
   */
  jobPlatform: string;
  pageSize?: number;
  /**
   * Controlled facet filter. Leave `undefined` for the default uncontrolled
   * filter (`setFilter` owns it). Pass a value (`null` = no filter) when the
   * filter's source of truth lives outside the hook (e.g. a route param): the
   * hook reads it, resets to page 1 whenever it changes, and `setFilter`
   * becomes a no-op — one source of truth, never two.
   */
  controlledFilter?: string | null;
}

export interface UseCollectionLibraryReturn<TItem, TFacet, TProgress> {
  // Paged query results
  items: TItem[];
  total: number;
  totalPages: number;
  loading: boolean;
  queryError: string | null;
  retryQuery: () => void;

  // Filters
  filter: string | null;
  setFilter: (filter: string | null) => void;
  searchInput: string;
  setSearchInput: (value: string) => void;
  page: number;
  goToPage: (page: number) => void;

  // Library meta (unfiltered)
  facets: TFacet[];
  libraryCount: number;
  lastSyncedAt: Date | null;
  metaLoading: boolean;

  // One-shot sync. WHEN to trigger (button / mount / daily coordinator) is the
  // adapter's policy; the store dedupes concurrent triggers per jobPlatform.
  syncing: boolean;
  syncProgress: TProgress | null;
  /** Classified by base class (`classifyCollectionSyncError`) — no per-platform classifier. */
  syncError: CollectionSyncError | null;
  syncJob: BackgroundJob<TProgress> | null;
  sync: () => Promise<void>;

  // Post-sync background jobs (embed / tag) registered under the same jobPlatform —
  // exposed for progress captions only. Platform-neutral (no branch): the
  // running-state feeds the global "don't close" reminder automatically, and
  // completion is NOT wired into refreshMeta/queryVersion (embed adds no rows;
  // tag refresh flows via the `item-tagged` domain event).
  embedJob: BackgroundJob | null;
  tagJob: BackgroundJob | null;
}

/**
 * Platform-neutral state machine for "single list + facet chips + one-shot
 * sync" collection pages (github / x / zhihu / youtube / bookmarks). Owns:
 * search debounce, paged query with cancellation, library meta refresh, and
 * sync orchestration. Platform hooks only inject stable functions and layer
 * their own trigger policy / platform-only state on top; views consume these
 * generic fields directly.
 */
export function useCollectionLibrary<TItem, TFacet, TProgress>(
  config: UseCollectionLibraryConfig<TItem, TFacet, TProgress>,
): UseCollectionLibraryReturn<TItem, TFacet, TProgress> {
  const { queryFn, facetsFn, platform, syncFn, jobPlatform, controlledFilter } = config;
  const pageSize = config.pageSize ?? DEFAULT_PAGE_SIZE;

  // Filters
  const [filterState, setFilterState] = useState<string | null>(null);
  const isControlled = controlledFilter !== undefined;
  const filter = isControlled ? controlledFilter : filterState;
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [queryVersion, setQueryVersion] = useState(0);

  // A controlled filter change resets the page DURING render (React's
  // "adjust state from a prop" pattern, not an effect) so the query effect
  // never fires once with the new filter and a stale page.
  const [prevControlledFilter, setPrevControlledFilter] = useState(controlledFilter);
  if (controlledFilter !== prevControlledFilter) {
    setPrevControlledFilter(controlledFilter);
    setPage(1);
  }

  // Paged query results
  const [items, setItems] = useState<TItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [queryError, setQueryError] = useState<string | null>(null);

  // Library meta
  const [facets, setFacets] = useState<TFacet[]>([]);
  const [libraryCount, setLibraryCount] = useState(0);
  const [lastSyncedAt, setLastSyncedAt] = useState<Date | null>(null);
  const [metaLoading, setMetaLoading] = useState(true);

  // Sync state lives in the module-level backgroundJobs singleton (keyed by
  // jobPlatform) so it survives app.html route switches and dedupes across mounts;
  // this hook only derives its view fields from that job.
  const syncJob = useJob<TProgress>(jobPlatform, 'sync');
  const syncing = syncJob?.running ?? false;
  const syncProgress = (syncJob?.progress ?? null) as TProgress | null;
  const syncError = useMemo<CollectionSyncError | null>(
    () => (syncJob?.error != null ? classifyCollectionSyncError(syncJob.error) : null),
    [syncJob?.error],
  );

  // Post-sync embed / tag jobs live under the same jobPlatform namespace
  // ({jobPlatform}:embed / {jobPlatform}:tag). Exposed for progress captions; their
  // completion is intentionally NOT wired into meta/query refresh.
  const embedJob = useJob(jobPlatform, 'embed');
  const tagJob = useJob(jobPlatform, 'tag');

  // Staleness guard for user-triggered async (sync) — no context id drifts on
  // these pages (single global source per platform), only unmount to protect
  // against.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Debounce search input; reset to page 1 only on an actual value change.
  const searchRef = useRef('');
  useEffect(() => {
    const id = setTimeout(() => {
      const next = searchInput.trim();
      if (next === searchRef.current) return;
      searchRef.current = next;
      setSearch(next);
      setPage(1);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [searchInput]);

  const setFilter = useCallback(
    (next: string | null) => {
      if (isControlled) return;
      setFilterState(next);
      setPage(1);
    },
    [isControlled],
  );

  const goToPage = useCallback((p: number) => setPage(p), []);
  const retryQuery = useCallback(() => setQueryVersion((v) => v + 1), []);

  // Paged query — refetch on filter/page change and after sync (queryVersion).
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setQueryError(null);

    (async () => {
      try {
        await initDbProxy();
        const result = await queryFn({ filter, search, page, pageSize });
        if (cancelled) return;
        setItems(result.rows);
        setTotal(result.total);
      } catch (err) {
        console.error(`[${jobPlatform}] query failed:`, err);
        if (cancelled) return;
        setQueryError(errorCauseMessage(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [filter, search, page, queryVersion, queryFn, pageSize]);

  // Library meta: facet counts + last sync time + unfiltered total.
  const refreshMeta = useCallback(async () => {
    const db = await initDbProxy();
    const [facetRows, syncedAt, countResult] = await Promise.all([
      facetsFn(),
      getPlatformLastSyncedAt(platform, db),
      // Unfiltered total = library size (facet counts may exclude rows with a
      // null facet, so they cannot be summed as a substitute).
      queryFn({ filter: null, search: '', page: 1, pageSize: 1 }),
    ]);
    if (!mountedRef.current) return;
    setFacets(facetRows);
    setLastSyncedAt(syncedAt);
    setLibraryCount(countResult.total);
  }, [facetsFn, platform, queryFn]);

  useEffect(() => {
    (async () => {
      try {
        await refreshMeta();
      } catch (err) {
        console.error(`[${jobPlatform}] meta load failed:`, err);
      } finally {
        if (mountedRef.current) setMetaLoading(false);
      }
    })();
  }, [refreshMeta, jobPlatform]);

  // Refresh derived view data (meta + current page) when a sync this mount did
  // NOT observe end completes — i.e. it finished while we were on another route.
  // A fresh mount adopts the current generation without refetching, since its
  // initial meta/query effects already load the latest committed rows.
  const lastSyncGenRef = useRef<number | null>(null);
  useEffect(() => {
    const gen = syncJob?.generation ?? 0;
    if (lastSyncGenRef.current === null) {
      lastSyncGenRef.current = gen;
      return;
    }
    if (gen > lastSyncGenRef.current) {
      lastSyncGenRef.current = gen;
      refreshMeta().catch((err) => console.error(`[${jobPlatform}] meta refresh failed:`, err));
      setQueryVersion((v) => v + 1);
    }
  }, [syncJob?.generation, refreshMeta, jobPlatform]);

  // One-shot sync. Dedupe + progress + error all live in the singleton, so a
  // remount re-joins an in-flight run instead of starting a duplicate; auth
  // resolution stays inside the platform's syncFn closure.
  const sync = useCallback(async () => {
    startJob(jobPlatform, 'sync', async (setProgress, control) => {
      await initDbProxy();
      await syncFn((progress) => setProgress(progress), control);
    });
  }, [jobPlatform, syncFn]);

  return {
    items,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
    loading,
    queryError,
    retryQuery,
    filter,
    setFilter,
    searchInput,
    setSearchInput,
    page,
    goToPage,
    facets,
    libraryCount,
    lastSyncedAt,
    metaLoading,
    syncing,
    syncProgress,
    syncError,
    syncJob,
    sync,
    embedJob,
    tagJob,
  };
}
