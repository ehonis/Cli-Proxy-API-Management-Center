/**
 * 额度查询页：提供商 tabs + 统一卡网格。
 *
 * 保留的行为契约（重设计不改）：
 * - 现有提供商保持点击加载；Devin 首次可见时主动查询一次，不轮询；
 * - cacheGeneration 会话隔离 + request-id 去重（见 useQuotaBatchLoader）；
 * - 文件列表变化后按 provider 剪枝额度缓存（已删文件不残留）；
 * - useHeaderRefresh 单槽位：本页唯一注册者，全局刷新 = 重取文件列表。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { authFilesApi } from '@/services/api';
import { Button } from '@/components/ui/Button';
import { CardLayoutSwitch } from '@/components/ui/CardLayoutSwitch';
import { EmptyState } from '@/components/ui/EmptyState';
import { IconSearch, IconX } from '@/components/ui/icons';
import { Select } from '@/components/ui/Select';
import { Skeleton } from '@/components/ui/Skeleton';
import { StackedColumns } from '@/components/ui/StackedColumns';
import { readCardLayout, writeCardLayout, type CardLayout } from '@/components/ui/cardLayout';
import { useHeaderRefresh } from '@/hooks/useHeaderRefresh';
import { useNow } from '@/hooks/useNow';
import { useRevealGroup } from '@/hooks/motion';
import { useAuthStore, useConfigStore, useQuotaStore, useThemeStore } from '@/stores';
import type { AuthFileItem, ResolvedTheme } from '@/types';
import { getQuotaCacheKey } from '@/utils/quota/identity';
import { ProviderTabs } from '@/features/authFiles/components/ProviderTabs';
import { getTypeLabel } from '@/features/authFiles/constants';
import { QuotaHeader } from './components/QuotaHeader';
import { QuotaCard } from './components/QuotaCard';
import {
  CARD_ENTRANCE_BUDGET_MS,
  QUOTA_CARD_LAYOUT_KEY,
  QUOTA_COMPACT_COLUMNS,
  QUOTA_PAGE_SIZE,
  QUOTA_STACKED_COLUMNS,
  QUOTA_SORT_MODES,
  QUOTA_TAB_ORDER,
  type QuotaSortMode,
  type QuotaTabId,
} from './constants';
import {
  buildTabCounts,
  canRefreshQuotaAfterList,
  classifyQuotaFiles,
  filterEntriesByTab,
  filterEntriesBySearch,
  paginate,
  sortQuotaEntries,
  type QuotaFileEntry,
} from './logic';
import { nextRecoveryMs } from './resetSchedule';
import { QUOTA_ADAPTERS, getQuotaSetter, type QuotaCardState } from './providers';
import {
  codexCreditOverageKey,
  countCodexCreditOverageKeys,
} from './providers/codex/creditOverage';
import type { QuotaProviderType } from './providers/types';
import { useDevinQuotaAutoLoad } from './providers/devin/useDevinQuotaAutoLoad';
import { useQuotaActions } from './hooks/useQuotaActions';
import { useQuotaBatchLoader } from './hooks/useQuotaBatchLoader';
import { readQuotaUiState, writeQuotaUiState, type QuotaViewMode } from './uiState';
import { QuotaLedger } from './ledger/QuotaLedger';
import { QuotaPoolPanel, type PoolCardData } from './pool/QuotaPoolPanel';
import {
  FUTURE_FACTOR,
  quietHoursOf,
  readOffDays,
  readQuietHours,
  writeOffDays,
  writeQuietHours,
  type PoolSettings,
} from './pool/poolSettings';
import { DAY_MS, poolViewRange, type PoolModel, type RoutingStrategy } from './pool/poolModel';
import { buildLinkedPoolModels, fiveHourWindowsLeft } from './pool/poolLinked';
import { mergePoolModels } from './pool/poolMerge';
import {
  readAutoRefresh,
  writeAutoRefresh,
  autoRefreshMs,
  type AutoRefreshInterval,
  oldestReading,
} from './hooks/autoRefresh';
import { useQuotaAutoRefresh } from './hooks/useQuotaAutoRefresh';
import {
  isPoolProvider,
  POOL_PROVIDERS,
  poolInputsFor,
  samplesByAuthIndex,
} from './pool/poolInputs';
import { useQuotaFetchTimes, useQuotaHistory } from './pool/usePoolData';
import styles from './QuotaPage.module.scss';

/** Tabs always shown even when empty; the rest appear only once they have credentials. */
const CORE_TAB_IDS = new Set<string>(['claude', 'antigravity', 'codex', 'xai', 'kimi']);
const SKELETON_CARD_COUNT = 6;

/**
 * Credentials the background poll keeps fresh. Devin is left out on purpose:
 * it is queried once per visit, never polled, and its row shows its own age.
 */
const isPolled = (entry: QuotaFileEntry) => !entry.file.disabled && entry.type !== 'devin';

export function QuotaPage() {
  const { t } = useTranslation();
  const connectionStatus = useAuthStore((state) => state.connectionStatus);
  const resolvedTheme: ResolvedTheme = useThemeStore((state) => state.resolvedTheme);

  const [files, setFiles] = useState<AuthFileItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<QuotaTabId>(() => readQuotaUiState()?.tab ?? 'all');
  const [sortMode, setSortMode] = useState<QuotaSortMode>(
    () => readQuotaUiState()?.sortMode ?? 'default'
  );
  const [viewMode, setViewMode] = useState<QuotaViewMode>(
    () => readQuotaUiState()?.viewMode ?? 'ledger'
  );
  const [showEmails, setShowEmails] = useState<boolean>(
    () => readQuotaUiState()?.showEmails ?? false
  );
  const [poolSettings, setPoolSettings] = useState<PoolSettings>(() => {
    const saved = readQuotaUiState()?.pool;
    return {
      // Always open on Remaining, like a fresh look at the pool.
      mode: 'remaining',
      window: saved?.window ?? 'weekly',
      burnWindow: saved?.burnWindow ?? 3,
      future: saved?.future ?? 'same',
      quiet: readQuietHours(),
      offDays: readOffDays(),
      showAccounts: saved?.showAccounts ?? false,
      providers: saved?.providers ?? 'separate',
      offset: 0,
    };
  });
  const [collapsed, setCollapsed] = useState<Set<string>>(
    () => new Set(readQuotaUiState()?.collapsed ?? [])
  );
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [layout, setLayout] = useState<CardLayout>(() => readCardLayout(QUOTA_CARD_LAYOUT_KEY));
  // Compact cards the user opened to full size; not persisted.
  const [expandedCards, setExpandedCards] = useState<ReadonlySet<string>>(() => new Set());
  const searchInputRef = useRef<HTMLInputElement>(null);
  // 页头 + tabs 的入场级联（标题 → meta → 动作 → tabs，级差 70ms）
  const revealRef = useRevealGroup<HTMLDivElement>();

  const disableControls = connectionStatus !== 'connected';

  /* ---------- 文件列表 ---------- */

  const sessionGeneration = useQuotaStore((state) => state.cacheGeneration);
  const [filesGeneration, setFilesGeneration] = useState<number | null>(null);
  const listRequestRef = useRef(0);
  const loadFiles = useCallback(async () => {
    const requestId = ++listRequestRef.current;
    if (connectionStatus !== 'connected') {
      setFiles([]);
      setFilesGeneration(null);
      setLoading(false);
      return;
    }
    const isCurrent = () =>
      requestId === listRequestRef.current &&
      sessionGeneration === useQuotaStore.getState().cacheGeneration;
    setLoading(true);
    setError('');
    try {
      const data = await authFilesApi.list();
      if (!isCurrent()) return;
      setFiles(data?.files || []);
      setFilesGeneration(sessionGeneration);
    } catch (err: unknown) {
      if (!isCurrent()) return;
      const message = err instanceof Error ? err.message : t('notification.refresh_failed');
      setError(message);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [connectionStatus, sessionGeneration, t]);

  useHeaderRefresh(loadFiles);

  useEffect(() => {
    void loadFiles();
    return () => {
      listRequestRef.current += 1;
    };
  }, [loadFiles]);

  /* ---------- 额度缓存 ----------
   * 排在归类/排序之前：「最快恢复优先」要读它算排序键。 */

  const antigravityQuota = useQuotaStore((state) => state.antigravityQuota);
  const claudeQuota = useQuotaStore((state) => state.claudeQuota);
  const codexQuota = useQuotaStore((state) => state.codexQuota);
  const devinQuota = useQuotaStore((state) => state.devinQuota);
  const kimiQuota = useQuotaStore((state) => state.kimiQuota);
  const copilotQuota = useQuotaStore((state) => state.copilotQuota);
  const metaQuota = useQuotaStore((state) => state.metaQuota);
  const pluginQuota = useQuotaStore((state) => state.pluginQuota);
  const xaiQuota = useQuotaStore((state) => state.xaiQuota);

  const quotaByType = useMemo<Record<QuotaProviderType, Record<string, QuotaCardState>>>(
    () =>
      ({
        antigravity: antigravityQuota,
        claude: claudeQuota,
        codex: codexQuota,
        devin: devinQuota,
        kimi: kimiQuota,
        copilot: copilotQuota,
        meta: metaQuota,
        plugin: pluginQuota,
        xai: xaiQuota,
      }) as unknown as Record<QuotaProviderType, Record<string, QuotaCardState>>,
    [
      antigravityQuota,
      claudeQuota,
      codexQuota,
      devinQuota,
      kimiQuota,
      copilotQuota,
      metaQuota,
      pluginQuota,
      xaiQuota,
    ]
  );

  const getQuota = useCallback(
    (entry: QuotaFileEntry): QuotaCardState | undefined =>
      quotaByType[entry.type][getQuotaCacheKey(entry.file)],
    [quotaByType]
  );

  /* ---------- 归类 / 过滤 / 排序 / 分页 ---------- */

  // 只在「最快恢复优先」下订阅分钟时钟。默认序下不门控的话，pageItems 每分钟
  // 换一次身份，会反复空转下面那个「刷新本页额度」的 loading 下降沿 effect。
  const tick = useNow(sortMode !== 'default');
  const sortNow = sortMode === 'default' ? 0 : tick;

  const entries = useMemo(() => classifyQuotaFiles(files), [files]);
  const tabCounts = useMemo(() => buildTabCounts(entries), [entries]);
  const tabIds = useMemo(
    () => [
      'all',
      ...QUOTA_TAB_ORDER.filter(
        (type) => CORE_TAB_IDS.has(type) || (tabCounts[type] ?? 0) > 0 || type === tab
      ),
    ],
    [tab, tabCounts]
  );

  // Account-level settings span every page and tab, so count over all entries.
  const codexCreditOverageCounts = useMemo(
    () =>
      countCodexCreditOverageKeys(
        entries.filter((entry) => entry.type === 'codex').map((entry) => entry.file)
      ),
    [entries]
  );
  const filteredEntries = useMemo(
    () => filterEntriesBySearch(filterEntriesByTab(entries, tab), search),
    [entries, tab, search]
  );
  const handleSearchChange = useCallback((value: string) => {
    setSearch(value);
    setPage(1);
  }, []);

  const resolveNextRecovery = useCallback(
    (entry: QuotaFileEntry) => nextRecoveryMs(entry.type, getQuota(entry), sortNow),
    [getQuota, sortNow]
  );
  // 排序在分页之前：否则「最快恢复」只在当前页内成立。
  const sortedEntries = useMemo(
    () => sortQuotaEntries(filteredEntries, sortMode, resolveNextRecovery),
    [filteredEntries, sortMode, resolveNextRecovery]
  );

  const { pageItems, currentPage, totalPages } = useMemo(
    () => paginate(sortedEntries, page, QUOTA_PAGE_SIZE),
    [sortedEntries, page]
  );

  const handleTabChange = useCallback((next: string) => {
    setTab(next as QuotaTabId);
    setPage(1);
    writeQuotaUiState({ tab: next as QuotaTabId });
  }, []);

  const handleSortModeChange = useCallback((next: string) => {
    setSortMode(next as QuotaSortMode);
    setPage(1);
    writeQuotaUiState({ sortMode: next as QuotaSortMode });
  }, []);

  const handleViewModeChange = useCallback((next: string) => {
    const mode = next === 'cards' ? 'cards' : 'ledger';
    setViewMode(mode);
    writeQuotaUiState({ viewMode: mode });
  }, []);

  const handleToggleEmails = useCallback(() => {
    setShowEmails((prev) => {
      writeQuotaUiState({ showEmails: !prev });
      return !prev;
    });
  }, []);

  const viewOptions = useMemo(
    () => [
      { value: 'ledger', label: t('quota_management.view_ledger') },
      { value: 'cards', label: t('quota_management.view_cards') },
    ],
    [t]
  );

  const handleLayoutChange = useCallback((next: CardLayout) => {
    setLayout(next);
    writeCardLayout(QUOTA_CARD_LAYOUT_KEY, next);
  }, []);

  const toggleExpandedCard = useCallback((key: string) => {
    setExpandedCards((previous) => {
      const next = new Set(previous);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);

  const sortOptions = useMemo(
    () =>
      QUOTA_SORT_MODES.map((mode) => ({ value: mode, label: t(`quota_management.sort_${mode}`) })),
    [t]
  );

  const { loadedCount, attentionCount } = useMemo(() => {
    let loaded = 0;
    let attention = 0;
    entries.forEach((entry) => {
      const status = quotaByType[entry.type][getQuotaCacheKey(entry.file)]?.status;
      if (status === 'success') loaded += 1;
      else if (status === 'error') attention += 1;
    });
    return { loadedCount: loaded, attentionCount: attention };
  }, [entries, quotaByType]);

  // 剪枝：文件列表落定后，各 provider 缓存只保留仍存在的凭证
  useEffect(() => {
    if (loading || error || filesGeneration !== sessionGeneration) return;
    const survivorsByType = new Map<QuotaProviderType, Set<string>>(
      QUOTA_TAB_ORDER.map((type) => [type, new Set<string>()])
    );
    entries.forEach((entry) => survivorsByType.get(entry.type)?.add(getQuotaCacheKey(entry.file)));

    QUOTA_TAB_ORDER.forEach((type) => {
      const survivors = survivorsByType.get(type) ?? new Set<string>();
      const setQuota = getQuotaSetter(QUOTA_ADAPTERS[type]);
      setQuota((prev) => {
        const staleKeys = Object.keys(prev).filter((name) => !survivors.has(name));
        if (staleKeys.length === 0) return prev;
        const next = { ...prev };
        staleKeys.forEach((name) => delete next[name]);
        return next;
      });
    });
  }, [entries, error, filesGeneration, loading, sessionGeneration]);

  /* ---------- 加载与操作 ---------- */

  const { batchLoading, loadQuota } = useQuotaBatchLoader();
  const { resettingQuotaName, refreshQuota, resetQuota } = useQuotaActions(disableControls);

  const pendingRefreshRef = useRef<number | null>(null);
  const prevLoadingRef = useRef(loading);

  // 刷新本页额度：先重取文件列表，待其落定（loading 下降沿）再批量拉当前页额度
  const handleRefreshPage = useCallback(() => {
    if (disableControls) return;
    pendingRefreshRef.current = sessionGeneration;
    void loadFiles();
  }, [disableControls, loadFiles, sessionGeneration]);

  useEffect(() => {
    const wasLoading = prevLoadingRef.current;
    prevLoadingRef.current = loading;

    const requestedSession = pendingRefreshRef.current;
    if (requestedSession === null) return;
    if (requestedSession !== sessionGeneration) {
      pendingRefreshRef.current = null;
      return;
    }
    if (loading || !wasLoading) return;

    pendingRefreshRef.current = null;
    if (
      canRefreshQuotaAfterList(
        requestedSession,
        sessionGeneration,
        filesGeneration,
        Boolean(error),
        disableControls
      )
    ) {
      void loadQuota(viewMode === 'ledger' ? entries : pageItems);
    }
  }, [
    disableControls,
    entries,
    error,
    filesGeneration,
    loading,
    loadQuota,
    pageItems,
    sessionGeneration,
    viewMode,
  ]);

  // Load once per session, the first time the file list settles, then only on
  // explicit refresh. The ledger is a live overview, so it loads every
  // credential; the cards view still loads the pooled providers (Claude, Codex)
  // so the pool chart and its plan sizes never wait on a manual refresh.
  const autoLoadedRef = useRef<string | null>(null);
  useEffect(() => {
    if (disableControls || loading || error || filesGeneration !== sessionGeneration) return;
    const scope = `${sessionGeneration}:${viewMode === 'ledger' ? 'all' : 'pool'}`;
    if (autoLoadedRef.current === scope) return;
    const unloaded = entries.filter(
      (entry) =>
        !getQuota(entry) &&
        !entry.file.disabled &&
        (viewMode === 'ledger' || isPoolProvider(entry.type))
    );
    autoLoadedRef.current = scope;
    if (unloaded.length > 0) void loadQuota(unloaded);
  }, [
    disableControls,
    entries,
    error,
    filesGeneration,
    getQuota,
    loadQuota,
    loading,
    sessionGeneration,
    viewMode,
  ]);

  useDevinQuotaAutoLoad(
    pageItems,
    disableControls ||
      loading ||
      batchLoading ||
      Boolean(error) ||
      filesGeneration !== sessionGeneration,
    loadQuota
  );

  const canUseActions = !disableControls && !loading && filesGeneration === sessionGeneration;

  /* ---------- 额度池（recorded history + projection） ---------- */

  const now = useNow();
  const history = useQuotaHistory(!disableControls);
  const reloadHistory = history.reload;
  const historyReloadTimer = useRef<number | null>(null);
  // Active samples are POSTed as fetches land; once a batch's POSTs settle,
  // coalesce the reloads into one.
  const scheduleHistoryReload = useCallback(() => {
    if (historyReloadTimer.current !== null) window.clearTimeout(historyReloadTimer.current);
    historyReloadTimer.current = window.setTimeout(() => {
      historyReloadTimer.current = null;
      void reloadHistory();
    }, 400);
  }, [reloadHistory]);
  useEffect(
    () => () => {
      if (historyReloadTimer.current !== null) window.clearTimeout(historyReloadTimer.current);
    },
    []
  );
  const fetchedAt = useQuotaFetchTimes(
    entries,
    getQuota,
    history.status === 'ready',
    scheduleHistoryReload
  );
  const fetchedAtFor = useCallback(
    (entry: QuotaFileEntry) => fetchedAt[getQuotaCacheKey(entry.file)] ?? null,
    [fetchedAt]
  );

  /* ---------- background refresh ---------- */

  const [autoRefresh, setAutoRefresh] = useState<AutoRefreshInterval>(readAutoRefresh);
  const handleAutoRefreshChange = useCallback((next: AutoRefreshInterval) => {
    setAutoRefresh(next);
    writeAutoRefresh(next);
  }, []);
  // Everything already on screen, plus the pooled providers the chart needs.
  const pollTargets = useMemo(
    () =>
      entries.filter((entry) => {
        if (!isPolled(entry)) return false;
        return getQuota(entry) !== undefined || isPoolProvider(entry.type);
      }),
    [entries, getQuota]
  );
  // The oldest reading among the poll targets is the poll's clock, so a failed
  // poll never makes stale numbers look fresh.
  const oldestFetchedAt = useMemo(
    () =>
      oldestReading(
        pollTargets.map((entry) => getQuotaCacheKey(entry.file)),
        fetchedAt
      ),
    [fetchedAt, pollTargets]
  );
  const hasFailedTarget = useMemo(
    () => pollTargets.some((entry) => getQuota(entry)?.status === 'error'),
    [getQuota, pollTargets]
  );
  const runAutoRefresh = useCallback(
    () =>
      loadQuota(
        pollTargets.filter((entry) => getQuota(entry)?.status !== 'loading'),
        { silent: true }
      ),
    [getQuota, loadQuota, pollTargets]
  );
  useQuotaAutoRefresh({
    enabled: canUseActions && !error,
    intervalMs: autoRefreshMs(autoRefresh),
    oldestFetchedAt,
    hasFailedTarget,
    run: runAutoRefresh,
  });

  const configuredStrategy = useConfigStore((state) => state.config?.routingStrategy);
  const fetchConfig = useConfigStore((state) => state.fetchConfig);
  useEffect(() => {
    if (!disableControls) void fetchConfig().catch(() => {});
  }, [disableControls, fetchConfig]);
  const strategy: RoutingStrategy =
    configuredStrategy === 'fill-first'
      ? 'fill-first'
      : configuredStrategy === 'round-robin' || configuredStrategy === 'weighted-round-robin'
        ? 'round-robin'
        : 'soonest-reset';

  const historyByAuth = useMemo(() => samplesByAuthIndex(history.samples), [history.samples]);
  const range = useMemo(
    () => poolViewRange(now, poolSettings.offset, poolSettings.window),
    [now, poolSettings.offset, poolSettings.window]
  );
  // One joint weekly + 5-hour simulation per provider feeds every view, so a
  // run-dry weekly limit shows up in the 5-hour chart and the other way round.
  const linkedPools = useMemo(
    () =>
      POOL_PROVIDERS.filter((type) => tab === 'all' || tab === type).map((type) => {
        const inputs = (limit: 'weekly' | 'five-hour') =>
          poolInputsFor(type, entries, getQuota, historyByAuth, fetchedAtFor, showEmails, limit);
        return {
          type,
          linked: buildLinkedPoolModels(inputs('weekly'), inputs('five-hour'), {
            now,
            burnWindowHours: poolSettings.burnWindow,
            futureFactor: FUTURE_FACTOR[poolSettings.future],
            quietHours: quietHoursOf(poolSettings.quiet),
            offDays: poolSettings.offDays,
            // Paging forward must not starve the burn rate of recorded history.
            recordedFromMs: Math.min(range.startMs, now),
            projectToMs: Math.min(range.endMs, now + 21 * DAY_MS),
            strategy,
          }),
        };
      }),
    [
      entries,
      fetchedAtFor,
      getQuota,
      historyByAuth,
      now,
      poolSettings.burnWindow,
      poolSettings.future,
      poolSettings.quiet,
      poolSettings.offDays,
      range,
      showEmails,
      strategy,
      tab,
    ]
  );
  const providerCards = useMemo<PoolCardData[]>(
    () =>
      linkedPools
        .map(({ type, linked }) => ({
          type,
          model:
            poolSettings.window === 'weekly'
              ? linked.weekly
              : poolSettings.window === 'five-hour'
                ? linked.fiveHour
                : linked.combined,
          weekly: linked.weekly,
          windowsLeft: fiveHourWindowsLeft(linked),
          ratios: [{ type, ratio: linked.ratio }],
        }))
        .filter((card) => card.model.accountCount > 0),
    [linkedPools, poolSettings.window]
  );
  const poolCards = useMemo<PoolCardData[]>(() => {
    if (poolSettings.providers !== 'combined' || providerCards.length < 2) return providerCards;
    const parts = (pick: (card: PoolCardData) => PoolModel) =>
      providerCards.map((card) => ({
        key: card.type,
        label: getTypeLabel(t, card.type),
        model: pick(card),
      }));
    const windows = providerCards.map((card) => card.windowsLeft);
    return [
      {
        type: 'all',
        model: mergePoolModels(
          parts((card) => card.model),
          now
        ),
        weekly: mergePoolModels(
          parts((card) => card.weekly),
          now
        ),
        windowsLeft: windows.every((w) => w === null)
          ? null
          : windows.reduce<number>((sum, w) => sum + (w ?? 0), 0),
        ratios: providerCards.flatMap((card) => card.ratios),
      },
    ];
  }, [now, poolSettings.providers, providerCards, t]);
  // The ledger groups by provider, so it always reads the per-provider pools.
  const pools = useMemo(
    () =>
      Object.fromEntries(providerCards.map((card) => [card.type, card.model])) as Partial<
        Record<QuotaProviderType, PoolModel>
      >,
    [providerCards]
  );

  // The header's age covers only what is on screen and kept fresh: the polled
  // rows in view, plus the pooled providers while their chart is showing.
  const shownUpdatedAt = useMemo(() => {
    const rows = viewMode === 'ledger' ? filteredEntries : pageItems;
    const charted =
      poolCards.length > 0
        ? entries.filter((e) => isPoolProvider(e.type) && (tab === 'all' || tab === e.type))
        : [];
    const keys = [...rows, ...charted]
      .filter(isPolled)
      .map((entry) => getQuotaCacheKey(entry.file));
    return oldestReading(keys, fetchedAt);
  }, [entries, fetchedAt, filteredEntries, pageItems, poolCards.length, tab, viewMode]);

  const handlePoolSettingsChange = useCallback(
    (patch: Partial<PoolSettings> | ((prev: PoolSettings) => Partial<PoolSettings>)) => {
      setPoolSettings((prev) => {
        const next = { ...prev, ...(typeof patch === 'function' ? patch(prev) : patch) };
        if (next.quiet !== prev.quiet) writeQuietHours(next.quiet);
        if (next.offDays !== prev.offDays) writeOffDays(next.offDays);
        writeQuotaUiState({
          pool: {
            window: next.window,
            burnWindow: next.burnWindow,
            future: next.future,
            showAccounts: next.showAccounts,
            providers: next.providers,
          },
        });
        return next;
      });
    },
    []
  );

  const handleToggleCollapsed = useCallback((type: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(type)) next.delete(type);
      else next.add(type);
      writeQuotaUiState({ collapsed: [...next] });
      return next;
    });
  }, []);

  /* ---------- 首屏卡片一次性级联入场 ----------
   * 首批数据渲染后立即翻转 cardsAnimated；已挂载的卡片在挂载时捕获过自己的
   * 延迟（QuotaCard 内 useState 初始化），后续切 tab/翻页/刷新新挂载的卡片
   * 拿到 null —— 不重播。 */

  const [cardsAnimated, setCardsAnimated] = useState(false);
  const enableCardEntrance = !cardsAnimated && !loading && pageItems.length > 0;
  useEffect(() => {
    if (enableCardEntrance) {
      setCardsAnimated(true);
    }
  }, [enableCardEntrance]);
  const cardEntranceDelay = (index: number): number | null => {
    if (!enableCardEntrance) return null;
    if (pageItems.length <= 1) return 0;
    return Math.round((index / (pageItems.length - 1)) * CARD_ENTRANCE_BUDGET_MS);
  };

  /* ---------- 渲染 ---------- */

  const cardKey = (entry: QuotaFileEntry) => `${entry.type}:${getQuotaCacheKey(entry.file)}`;
  const renderCard = (entry: QuotaFileEntry, index: number) => {
    const key = cardKey(entry);
    return (
      <QuotaCard
        key={key}
        entry={entry}
        quota={getQuota(entry)}
        resolvedTheme={resolvedTheme}
        canRefresh={canUseActions && !entry.file.disabled}
        resetting={resettingQuotaName === getQuotaCacheKey(entry.file)}
        entranceDelayMs={cardEntranceDelay(index)}
        creditOverageSharedCount={
          entry.type === 'codex'
            ? codexCreditOverageCounts.get(codexCreditOverageKey(entry.file) ?? '')
            : undefined
        }
        glance={layout === 'compact' ? !expandedCards.has(key) : undefined}
        onToggleGlance={() => toggleExpandedCard(key)}
        onRefresh={() => void refreshQuota(entry.file, QUOTA_ADAPTERS[entry.type])}
        onReset={() => resetQuota(entry.file, QUOTA_ADAPTERS[entry.type])}
      />
    );
  };

  const isEmpty = !loading && filteredEntries.length === 0;

  return (
    <div className={styles.page} ref={revealRef}>
      <QuotaHeader
        totalCount={entries.length}
        loadedCount={loadedCount}
        attentionCount={attentionCount}
        refreshing={loading || batchLoading}
        disableControls={disableControls}
        onRefreshPage={handleRefreshPage}
        showEmails={showEmails}
        onToggleEmails={handleToggleEmails}
        updatedAt={shownUpdatedAt}
        now={now}
        autoRefresh={autoRefresh}
        onAutoRefreshChange={handleAutoRefreshChange}
      />

      <section className={styles.workbench}>
        <div className={styles.tabsRow} data-reveal>
          <ProviderTabs
            types={tabIds}
            counts={tabCounts}
            active={tab}
            resolvedTheme={resolvedTheme}
            onChange={handleTabChange}
            variant="pill"
          />
        </div>

        {/* Keep the last chart on screen while Refresh all reloads the list. */}
        {(poolCards.length > 0 || !loading) && (
          <QuotaPoolPanel
            settings={poolSettings}
            onSettingsChange={handlePoolSettingsChange}
            cards={poolCards}
            range={range}
            now={now}
            resolvedTheme={resolvedTheme}
            historyLoading={history.status === 'loading'}
            providerCount={providerCards.length}
          />
        )}

        <div className={styles.toolbar}>
          <div className={styles.search}>
            <IconSearch size={16} className={styles.searchIcon} aria-hidden="true" />
            <input
              ref={searchInputRef}
              className={styles.searchInput}
              type="search"
              value={search}
              onChange={(event) => handleSearchChange(event.target.value)}
              placeholder={t('quota_management.search_placeholder')}
              aria-label={t('quota_management.search_label')}
            />
            {search && (
              <button
                type="button"
                className={styles.clearSearch}
                aria-label={t('quota_management.search_clear')}
                title={t('quota_management.search_clear')}
                onClick={() => {
                  handleSearchChange('');
                  searchInputRef.current?.focus();
                }}
              >
                <IconX size={14} aria-hidden="true" />
              </button>
            )}
          </div>
          <div className={styles.viewSelect}>
            <Select
              value={viewMode}
              options={viewOptions}
              onChange={handleViewModeChange}
              ariaLabel={t('quota_management.view_label')}
              size="sm"
            />
          </div>
          <div className={styles.viewControls}>
            <div className={styles.sort}>
              <Select
                value={sortMode}
                options={sortOptions}
                onChange={handleSortModeChange}
                ariaLabel={t('quota_management.sort_label')}
                size="sm"
              />
            </div>
            {viewMode === 'cards' && (
              <CardLayoutSwitch value={layout} onChange={handleLayoutChange} />
            )}
          </div>
        </div>

        {error && (
          <div className={styles.errorBanner} role="alert">
            {error}
          </div>
        )}

        {loading ? (
          <div className={styles.grid} aria-hidden="true">
            {Array.from({ length: SKELETON_CARD_COUNT }, (_, index) => (
              <Skeleton key={index} height={168} rounded={14} />
            ))}
          </div>
        ) : isEmpty ? (
          <EmptyState
            title={
              search.trim()
                ? t('quota_management.search_empty_title')
                : tab === 'all'
                  ? t('quota_management.empty_title')
                  : t(`${QUOTA_ADAPTERS[tab].i18nPrefix}.empty_title`)
            }
            description={
              search.trim()
                ? t('quota_management.search_empty_desc')
                : tab === 'all'
                  ? t('quota_management.empty_desc')
                  : t(`${QUOTA_ADAPTERS[tab].i18nPrefix}.empty_desc`)
            }
            action={
              search.trim() ? (
                <Button variant="secondary" size="sm" onClick={() => handleSearchChange('')}>
                  {t('quota_management.search_clear')}
                </Button>
              ) : tab === 'all' ? undefined : (
                <Button variant="secondary" size="sm" onClick={() => handleTabChange('all')}>
                  {t('auth_files.filter_all')}
                </Button>
              )
            }
          />
        ) : viewMode === 'ledger' ? (
          <QuotaLedger
            entries={sortedEntries}
            providerOrder={QUOTA_TAB_ORDER}
            quotaFor={getQuota}
            resolvedTheme={resolvedTheme}
            showEmails={showEmails}
            canRefresh={canUseActions}
            onRefresh={(entry) => void refreshQuota(entry.file, QUOTA_ADAPTERS[entry.type])}
            onReset={(entry) => resetQuota(entry.file, QUOTA_ADAPTERS[entry.type])}
            resettingKey={resettingQuotaName}
            pools={pools}
            fetchedAt={fetchedAt}
            now={now}
            collapsed={collapsed}
            onToggleCollapsed={handleToggleCollapsed}
          />
        ) : (
          // One container for every layout, so switching layouts never remounts the cards.
          <StackedColumns
            stacked={layout !== 'even'}
            className={layout === 'even' ? styles.grid : undefined}
            {...(layout === 'compact' ? QUOTA_COMPACT_COLUMNS : QUOTA_STACKED_COLUMNS)}
            items={pageItems.map((entry, index) => ({
              key: cardKey(entry),
              node: renderCard(entry, index),
              settled: getQuota(entry)?.status !== 'loading',
            }))}
          />
        )}

        {viewMode === 'cards' && !loading && filteredEntries.length > QUOTA_PAGE_SIZE && (
          <div className={styles.pagination}>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setPage(Math.max(1, currentPage - 1))}
              disabled={currentPage <= 1}
            >
              {t('auth_files.pagination_prev')}
            </Button>
            <div className={styles.pageInfo}>
              {t('auth_files.pagination_info', {
                current: currentPage,
                total: totalPages,
                count: filteredEntries.length,
              })}
            </div>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setPage(Math.min(totalPages, currentPage + 1))}
              disabled={currentPage >= totalPages}
            >
              {t('auth_files.pagination_next')}
            </Button>
          </div>
        )}
      </section>
    </div>
  );
}
