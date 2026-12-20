/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, Lock, RefreshCw, Sparkles } from 'lucide-react';
import type {
  AdaptiveRuleOosValidation,
  AiUsageSnapshot,
  AppView,
  AuditedTradeRecord,
  AuditRuleProposal,
  BacktestMode,
  BacktestSessionFilter,
  Candle,
  CapitalRiskConfig,
  CapitalRiskSummary,
  CapitalRiskUnit,
  ChartOverlays,
  DerivAccountMode,
  DerivAccountProfile,
  DerivConnectionState,
  DerivRiskGuardConfig,
  DerivSymbol,
  EntryConfirmationRecord,
  IctFilterFlags,
  KairosAlertLogEntry,
  MarketFeedResult,
  OrderBookGrouping,
  OrderBookMarket,
  OrderBookSnapshot,
  OrderFlowAuditRecord,
  OrderFlowSignalSummary,
  OrderFlowSoftFilterConfig,
  PngAlertPolicy,
  QuantAuditAiSynthesis,
  ServerStatus,
  Timeframe,
  WatcherAiFallback,
  WatcherAiReview,
  WatcherRadarEntry,
  WatcherStatusSnapshot,
} from './types/market';
import {
  fetchAiUsage,
  fetchBtcOrderBook,
  fetchCapitalRiskSummary,
  fetchMarketData,
  fetchMtfData,
  fetchOrderFlowAuditLog,
  fetchServerStatus,
  fetchWatcherTelemetry,
  getBrowserDerivTradingSnapshot,
  hasBrowserDerivToken,
  postWatcherTelemetry,
  requestAuditAiSynthesis,
  requestOrderFlowSummary,
  requestWatcherAiReview,
  saveOrderFlowSoftFilterConfig,
  sendDiscordWebhook,
  subscribeBrowserDerivAccounts,
  subscribeBrowserDerivState,
  subscribeBrowserDerivTrading,
  syncRadarContextToServer,
  updateAndTestDerivCredentials,
} from './lib/marketApi';
import { DERIV_WS_PUBLIC_URL, type DerivTradingSnapshot } from './lib/derivWsClient';
import {
  formatDerivMoney,
  getActiveAccountId,
  loadDerivAccountProfile,
  loadDerivRiskConfig,
  saveDerivAccountProfile,
  saveDerivRiskConfig,
} from './lib/derivTrading';
import {
  fetchAuthStatus,
  logoutSession,
  onServicePaused,
  onUnauthorized,
} from './lib/auth';
import { computeDxyMacroFilter, runSmcAnalysis } from './lib/smc';
import {
  computeMtfVerdict,
  computeQuantitativeOverlay,
  evaluateZonesConfirmation,
} from './lib/indicators';
import { computeKairosLevels, runKairosAnalysis } from './lib/kairos';
import { computeIctContext } from './lib/ictContext';
import { buildOrderFlowSignalSummary } from './lib/orderFlowEngine';
import {
  DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG,
  sanitizeOrderFlowSoftFilterConfig,
} from './lib/orderFlowSoftFilter';
import {
  evaluateEntryConfirmations,
  mergeConfirmationHistory,
} from './lib/entryConfirmations';
import {
  computeCapitalRiskSummary,
  DEFAULT_CAPITAL_RISK_CONFIG,
  sanitizeCapitalRiskConfig,
} from './lib/capitalRiskEngine';
import {
  formatKairosDiscordAlert,
  isBtcWatcherPair,
  isValidWatcherConfirmation,
  isWatcherFeedFresh,
  markKairosAlertSent,
  shouldEmitKairosAlert,
  type AlertDedupState,
} from './lib/kairosAlerts';
import {
  DEFAULT_ICT_FILTERS,
  evaluateAdaptiveRuleOnBacktestOos,
  evaluateAdaptiveRuleOnLedgerOos,
  runKairosBacktest,
  type ActiveAdaptiveBacktestRule,
} from './lib/backtest';
import {
  mapConfirmationsToAuditedTrades,
  mergeAuditedLedgers,
  parseImportedTradesPayload,
  runQuantAudit,
} from './lib/quantAuditEngine';
import { formatRemaining, getActiveUtcSession } from './lib/sessions';
import {
  buildCapitalRiskDiscordEmbed,
  buildDiscordSummary,
  buildMeridianSignalEmbed,
  buildWatcherAiPayload,
  formatPrice,
} from './lib/discordFormatter';
import { renderChartSnapshotPng, type ChartSnapshotResult } from './lib/chartSnapshot';
import { BtcChart } from './components/BtcChart';
import { DxyChart } from './components/DxyChart';
import { SessionBar } from './components/SessionBar';
import {
  MtfSniperPanel,
  type MtfReportSendRequest,
  type MtfReportSendResult,
} from './components/MtfSniperPanel';
import { OrderBookPanel } from './components/OrderBookPanel';
import { BotRadarPanel } from './components/BotRadarPanel';
import type { MtfChartCardHandle } from './components/MtfChartCard';
import { BacktestPanel } from './components/BacktestPanel';
import { QuantAuditPanel } from './components/QuantAuditPanel';
import { AiDiscordPanel } from './components/AiDiscordPanel';
import { ApiConfigPanel } from './components/ApiConfigPanel';
import { QuickTradePanel } from './components/QuickTradePanel';
import { LogConsolePanel } from './components/LogConsolePanel';
import { PythonExportPanel } from './components/PythonExportPanel';
import { AccessGate } from './components/AccessGate';
import { subscribeRuntimeLogs } from './lib/runtimeLogBus';

const TIMEFRAMES: Timeframe[] = ['5m', '15m', '1h', '4h', '1d'];
const NAV_ITEMS: Array<{ id: AppView; label: string }> = [
  { id: 'radar', label: 'Radar Bot' },
  { id: 'auditoria', label: 'Auditoría' },
  { id: 'terminal', label: 'Terminal' },
  { id: 'mtf', label: 'M5 / M1' },
  { id: 'orderbook', label: 'Libro BTC' },
  { id: 'backtest', label: 'Backtest' },
  { id: 'ai', label: 'Analista IA' },
  { id: 'apis', label: 'APIs' },
  { id: 'console', label: 'Consola' },
  { id: 'export', label: 'Exportar' },
];

const EMPTY_CANDLES: Candle[] = [];

export default function App() {
  const [view, setView] = useState<AppView>('radar');
  const [consoleErrorCount, setConsoleErrorCount] = useState(0);
  const [timeframe, setTimeframe] = useState<Timeframe>('15m');
  const [btcFeed, setBtcFeed] = useState<MarketFeedResult | null>(null);
  const [dxyFeed, setDxyFeed] = useState<MarketFeedResult | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    return subscribeRuntimeLogs((snapshot) => {
      const errs = snapshot.reduce((acc, entry) => acc + (entry.level === 'error' ? 1 : 0), 0);
      setConsoleErrorCount(errs);
    });
  }, []);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [authSetupNeeded, setAuthSetupNeeded] = useState(false);
  const [authSource, setAuthSource] = useState<'env' | 'runtime' | 'none'>('none');
  const [servicePaused, setServicePaused] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [serverStatus, setServerStatus] = useState<ServerStatus>({
    geminiConfigured: false,
    discordEnvConfigured: false,
  });

  const [overlays, setOverlays] = useState<ChartOverlays>({
    eqhl: true,
    fvg: true,
    ob: true,
    structure: true,
    kairos: true,
  });

  // Backtest Kairos configuration
  const [backtestMode, setBacktestMode] = useState<BacktestMode>('CANDLE_CLOSE');
  const [backtestDataset, setBacktestDataset] = useState<'terminal' | 'deriv_exec' | 'deriv_m5'>('deriv_exec');
  const [rr, setRr] = useState(5);
  const [entryMode, setEntryMode] = useState<'midpoint' | 'edge'>('midpoint');
  const [trendOnly, setTrendOnly] = useState(false);
  const [sessionFilter, setSessionFilter] = useState<BacktestSessionFilter>('all');
  const [blockOnMayorInducement, setBlockOnMayorInducement] = useState(true);
  const [requirePullbackTiming, setRequirePullbackTiming] = useState(false);
  const [requireVolOrRsi, setRequireVolOrRsi] = useState(false);
  const [ictFilters, setIctFilters] = useState<IctFilterFlags>(DEFAULT_ICT_FILTERS);
  const [activeAdaptiveRule, setActiveAdaptiveRule] = useState<ActiveAdaptiveBacktestRule | null>(null);

  // Live UTC session clock
  const [session, setSession] = useState(() => getActiveUtcSession());

  // AI in-memory state (secrets live strictly on the server)
  const [aiReport, setAiReport] = useState('');
  const [aiModel, setAiModel] = useState('gemini-helium');
  const [aiGeneratedAt, setAiGeneratedAt] = useState<string | null>(null);
  const [aiMode, setAiMode] = useState<'standard' | 'mtf'>('mtf');
  const [quickCopied, setQuickCopied] = useState(false);

  // M5 (respaldo) / M1-M3 (Deriv motor principal) Sniper state
  const [mtfSymbol, setMtfSymbol] = useState<DerivSymbol>('cryBTCUSD');
  const [execInterval, setExecInterval] = useState<'1m' | '3m'>('1m');
  const [m5Feed, setM5Feed] = useState<MarketFeedResult | null>(null);
  const [execFeed, setExecFeed] = useState<MarketFeedResult | null>(null);
  const [mtfLoading, setMtfLoading] = useState(false);

  // Automatic closed-candle Discord alerts (paused by default; in-memory dedup)
  const [autoAlertsEnabled, setAutoAlertsEnabled] = useState(false);
  const [attachChartPng, setAttachChartPng] = useState(true);
  const [pngPolicy, setPngPolicy] = useState<PngAlertPolicy>('ready_caution');
  const [watcherAiFallback, setWatcherAiFallback] = useState<WatcherAiFallback>('send_technical');
  const [lastWatcherAiReview, setLastWatcherAiReview] = useState<WatcherAiReview | null>(null);
  const [watcherStatus, setWatcherStatus] = useState<WatcherStatusSnapshot>({
    state: 'idle',
    message: 'Vigía automático en pausa (solo BTC).',
    updatedAtUtc: null,
  });
  const [alertLog, setAlertLog] = useState<KairosAlertLogEntry[]>([]);
  const [radarHistory, setRadarHistory] = useState<WatcherRadarEntry[]>([]);
  const [sendingTestAlert, setSendingTestAlert] = useState(false);
  const [testAlertFeedback, setTestAlertFeedback] = useState<{ type: 'ok' | 'error'; text: string } | null>(null);
  const dedupRef = useRef<AlertDedupState>({ lastSentByKey: {} });
  const m5ChartRef = useRef<MtfChartCardHandle | null>(null);
  const execChartRef = useRef<MtfChartCardHandle | null>(null);
  const lastSimBlockKeyRef = useRef<string>('');
  const lastRadarKeyRef = useRef<string>('');
  const lastMovementBookKeyRef = useRef<string>('');
  const watcherInFlightRef = useRef<boolean>(false);
  const browserDerivWasConnectedRef = useRef<boolean>(false);
  const browserDropFallbackTriggeredRef = useRef<boolean>(false);

  // BTC Order Book state (Futures USDⓈ-M default, real data only — no simulated fallback)
  const [orderBookMarket, setOrderBookMarket] = useState<OrderBookMarket>('futures');
  const [orderBookGroup, setOrderBookGroup] = useState<OrderBookGrouping>(50);
  const [orderBookPollMs, setOrderBookPollMs] = useState<number>(3000);
  const [orderBookIncludeInAi, setOrderBookIncludeInAi] = useState<boolean>(true);
  const [orderBookSnapshot, setOrderBookSnapshot] = useState<OrderBookSnapshot | null>(null);
  const [orderBookError, setOrderBookError] = useState<string | null>(null);
  const [orderBookLoading, setOrderBookLoading] = useState<boolean>(false);
  const orderBookAbortRef = useRef<AbortController | null>(null);

  // Radar Bot institutional order flow & on-demand AI/Discord state
  const [serverOrderFlowSummary, setServerOrderFlowSummary] = useState<OrderFlowSignalSummary | null>(null);
  const [radarAiLoading, setRadarAiLoading] = useState<boolean>(false);
  const [radarDiscordSending, setRadarDiscordSending] = useState<boolean>(false);
  const [radarAiFeedback, setRadarAiFeedback] = useState<{ type: 'ok' | 'error'; text: string } | null>(null);
  const [softFilterConfig, setSoftFilterConfig] = useState<OrderFlowSoftFilterConfig>(() => {
    if (typeof window === 'undefined') return DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG;
    try {
      const saved = window.localStorage.getItem('meridian_orderflow_soft_config_v1');
      if (saved) {
        return sanitizeOrderFlowSoftFilterConfig(JSON.parse(saved) as Partial<OrderFlowSoftFilterConfig>);
      }
    } catch {
      // Ignore malformed stored config
    }
    return DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG;
  });
  const [orderFlowAuditHistory, setOrderFlowAuditHistory] = useState<OrderFlowAuditRecord[]>([]);
  const [orderFlowAuditLoading, setOrderFlowAuditLoading] = useState(false);

  // Master AI switch (ON/OFF without losing fallback/book settings), AI quota & Deriv/Binance resilience
  const [aiMasterEnabled, setAiMasterEnabled] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    try {
      const saved = window.localStorage.getItem('meridian_ai_master_enabled_v1');
      if (saved === 'false') return false;
    } catch {
      // Ignore storage errors
    }
    return true;
  });
  const [preferBinanceBackup, setPreferBinanceBackup] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    try {
      const saved = window.localStorage.getItem('meridian_prefer_binance_backup_v1');
      if (saved === 'true') return true;
    } catch {
      // Ignore storage errors
    }
    return false;
  });
  const [aiUsage, setAiUsage] = useState<AiUsageSnapshot | null>(null);
  const [derivConnection, setDerivConnection] = useState<DerivConnectionState | null>(null);
  const [derivAccountProfile, setDerivAccountProfile] = useState<DerivAccountProfile>(() =>
    loadDerivAccountProfile(),
  );
  const [derivRiskConfig, setDerivRiskConfig] = useState<DerivRiskGuardConfig>(() =>
    loadDerivRiskConfig(),
  );
  const [derivTrading, setDerivTrading] = useState<DerivTradingSnapshot>(() =>
    getBrowserDerivTradingSnapshot(),
  );
  const [capitalRiskExporting, setCapitalRiskExporting] = useState<boolean>(false);
  const [capitalRiskExportFeedback, setCapitalRiskExportFeedback] = useState<{
    type: 'ok' | 'error';
    text: string;
  } | null>(null);

  const handleChangeDerivAccountProfile = useCallback((next: DerivAccountProfile) => {
    const saved = saveDerivAccountProfile(next);
    setDerivAccountProfile(saved);
  }, []);

  const handleChangeDerivRiskConfig = useCallback((next: DerivRiskGuardConfig) => {
    const saved = saveDerivRiskConfig(next);
    setDerivRiskConfig(saved);
  }, []);

  const handleToggleAiMaster = useCallback((enabled: boolean) => {
    setAiMasterEnabled(enabled);
    try {
      window.localStorage.setItem('meridian_ai_master_enabled_v1', String(enabled));
    } catch {
      // Ignore storage errors
    }
  }, []);

  const loadOrderBook = useCallback(
    async (
      market: OrderBookMarket = orderBookMarket,
      group: OrderBookGrouping = orderBookGroup,
      cacheMs: number = orderBookPollMs > 0 ? orderBookPollMs : 3000,
      triggerSource: 'manual' | 'movement' = 'manual',
      triggerReason?: string,
    ): Promise<OrderBookSnapshot | null> => {
      orderBookAbortRef.current?.abort();
      const controller = new AbortController();
      orderBookAbortRef.current = controller;
      setOrderBookLoading(true);
      try {
        const snap = await fetchBtcOrderBook({
          market,
          group,
          cacheMs,
          triggerSource,
          triggerReason,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return null;
        setOrderBookSnapshot(snap);
        setOrderBookError(null);
        return snap;
      } catch (err) {
        if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          return null;
        }
        setOrderBookError(
          err instanceof Error ? err.message : 'No se pudo obtener el libro BTC.',
        );
        return null;
      } finally {
        if (orderBookAbortRef.current === controller) {
          orderBookAbortRef.current = null;
          setOrderBookLoading(false);
        }
      }
    },
    [orderBookMarket, orderBookGroup, orderBookPollMs],
  );

  const refreshAuthStatus = useCallback(async () => {
    setAuthLoading(true);
    setAuthError(null);
    try {
      const status = await fetchAuthStatus();
      setAuthSetupNeeded(status.setupNeeded);
      setAuthSource(status.source);
      setServicePaused(status.paused);
      setAuthenticated(status.authenticated);
    } catch (err) {
      setAuthError(
        err instanceof Error ? err.message : 'No se pudo verificar el estado de acceso.',
      );
    } finally {
      setAuthLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshAuthStatus();
    const unsubUnauth = onUnauthorized(() => {
      setAuthenticated(false);
      setAutoAlertsEnabled(false);
    });
    const unsubPaused = onServicePaused(() => {
      setServicePaused(true);
      setAutoAlertsEnabled(false);
    });
    return () => {
      unsubUnauth();
      unsubPaused();
    };
  }, [refreshAuthStatus]);

  const handleLockApp = useCallback(async () => {
    setAutoAlertsEnabled(false);
    await logoutSession();
    setAuthenticated(false);
    await refreshAuthStatus();
  }, [refreshAuthStatus]);

  // Hydrate recent watcher radar telemetry from server memory once unlocked
  useEffect(() => {
    if (!authenticated || servicePaused) return;
    void fetchWatcherTelemetry().then((data) => {
      if (data.history.length > 0) {
        setRadarHistory(data.history);
      }
    });
  }, [authenticated, servicePaused]);

  // Poll Order Book continuously ONLY while viewing "Libro BTC" AND not paused.
  // When paused (pollMs <= 0), cancel any in-flight request and perform zero polling.
  useEffect(() => {
    if (!authenticated || servicePaused || view !== 'orderbook' || orderBookPollMs <= 0) {
      if (orderBookAbortRef.current) {
        orderBookAbortRef.current.abort();
        orderBookAbortRef.current = null;
        setOrderBookLoading(false);
      }
      return;
    }

    void loadOrderBook(orderBookMarket, orderBookGroup, orderBookPollMs, 'manual');

    const id = window.setInterval(() => {
      void loadOrderBook(orderBookMarket, orderBookGroup, orderBookPollMs, 'manual');
    }, orderBookPollMs);
    return () => {
      window.clearInterval(id);
      if (orderBookAbortRef.current) {
        orderBookAbortRef.current.abort();
        orderBookAbortRef.current = null;
        setOrderBookLoading(false);
      }
    };
  }, [authenticated, servicePaused, view, orderBookMarket, orderBookGroup, orderBookPollMs, loadOrderBook]);

  const loadData = useCallback(async (tf: Timeframe) => {
    setLoading(true);
    setLoadError(null);
    try {
      const result = await fetchMarketData(tf, 220);
      setBtcFeed(result.btc);
      setDxyFeed(result.dxy);
    } catch (err) {
      setLoadError(
        err instanceof Error ? err.message : 'Error inesperado al actualizar datos de mercado.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  const loadMtf = useCallback(
    async (
      symbol: DerivSymbol,
      execTf: '1m' | '3m',
      preferBackupOverride?: boolean,
    ) => {
      const useBackup =
        typeof preferBackupOverride === 'boolean' ? preferBackupOverride : preferBinanceBackup;
      setMtfLoading(true);
      try {
        const res = await fetchMtfData(symbol, execTf, 260, useBackup);
        setM5Feed(res.m5);
        setExecFeed(res.exec);
        const nowUtc = new Date().toISOString();
        if (res.derivErrorDetail) {
          const fallbackActive = Boolean(res.usingBinanceBackup);
          setDerivConnection((prev) => ({
            status: fallbackActive ? 'degraded' : 'error',
            endpoint: prev?.endpoint ?? DERIV_WS_PUBLIC_URL,
            appId: prev?.appId,
            authMode: prev?.authMode ?? 'public',
            reconnectAttempts: prev?.reconnectAttempts ?? 0,
            reconnecting: prev?.reconnecting ?? false,
            tokenConfigured: hasBrowserDerivToken(),
            tokenSource: hasBrowserDerivToken() ? 'runtime' : 'none',
            usingBinanceBackup: fallbackActive,
            lastError: res.derivErrorDetail,
            detail: fallbackActive
              ? `${res.derivErrorDetail} · Respaldo Binance activo para ${symbol}.`
              : res.derivErrorDetail!,
            lastCheckedAtUtc: nowUtc,
            lastErrorAtUtc: nowUtc,
          }));
        } else if (res.exec.source === 'deriv') {
          setDerivConnection((prev) => ({
            status: 'ok',
            endpoint: prev?.endpoint ?? DERIV_WS_PUBLIC_URL,
            appId: prev?.appId,
            authMode: prev?.authMode ?? 'public',
            reconnectAttempts: 0,
            reconnecting: false,
            tokenConfigured: hasBrowserDerivToken(),
            tokenSource: hasBrowserDerivToken() ? 'runtime' : 'none',
            usingBinanceBackup: false,
            lastError: null,
            detail: `Feed Deriv directo desde navegador (${symbol} ${execTf.toUpperCase()}) activo en vivo.`,
            lastCheckedAtUtc: nowUtc,
            lastErrorAtUtc: prev?.lastErrorAtUtc ?? null,
          }));
        } else if (res.usingBinanceBackup) {
          setDerivConnection((prev) => ({
            status: 'degraded',
            endpoint: prev?.endpoint ?? DERIV_WS_PUBLIC_URL,
            appId: prev?.appId,
            authMode: prev?.authMode ?? 'public',
            reconnectAttempts: prev?.reconnectAttempts ?? 0,
            reconnecting: prev?.reconnecting ?? false,
            tokenConfigured: hasBrowserDerivToken(),
            tokenSource: hasBrowserDerivToken() ? 'runtime' : 'none',
            usingBinanceBackup: true,
            lastError: prev?.lastError ?? null,
            detail: `Respaldo Binance activo como fuente principal para ${symbol} ${execTf.toUpperCase()}.`,
            lastCheckedAtUtc: nowUtc,
            lastErrorAtUtc: prev?.lastErrorAtUtc ?? null,
          }));
        }
      } finally {
        setMtfLoading(false);
      }
    },
    [preferBinanceBackup],
  );

  const handleTogglePreferBinanceBackup = useCallback(
    (enabled: boolean) => {
      setPreferBinanceBackup(enabled);
      try {
        window.localStorage.setItem('meridian_prefer_binance_backup_v1', String(enabled));
      } catch {
        // Ignore storage errors
      }
      if (authenticated && !servicePaused) {
        void loadMtf(mtfSymbol, execInterval, enabled);
      }
    },
    [authenticated, servicePaused, loadMtf, mtfSymbol, execInterval],
  );

  const handleUpdateDerivCredentials = useCallback(
    async (creds: {
      apiToken?: string;
      accountId?: string;
      accountMode?: DerivAccountMode;
      patAppId?: string;
      authMode?: 'public' | 'pat_otp';
      clearToken?: boolean;
    }): Promise<{ ok: boolean; status: string; detail: string }> => {
      try {
        const nextMode = creds.accountMode ?? derivAccountProfile.accountMode;
        const res = await updateAndTestDerivCredentials({
          token: creds.apiToken,
          accountId: creds.accountId,
          accountMode: nextMode,
          patAppId: creds.patAppId,
          authMode: creds.authMode,
          clearRuntimeToken: creds.clearToken,
          symbol: mtfSymbol,
          interval: execInterval,
        });
        const latestStored = loadDerivAccountProfile();
        setDerivAccountProfile((prev) => ({
          ...latestStored,
          appId: creds.patAppId !== undefined ? (creds.patAppId || latestStored.appId) : (latestStored.appId || prev.appId),
          apiToken: creds.clearToken
            ? ''
            : creds.apiToken !== undefined
              ? creds.apiToken
              : latestStored.apiToken || prev.apiToken,
        }));
        setDerivConnection(res.derivConnection);
        setServerStatus((prev) => ({
          ...prev,
          derivEndpoint: res.derivConnection.endpoint,
          derivTokenConfigured: res.derivConnection.tokenConfigured,
          derivConnection: res.derivConnection,
        }));
        if (res.ok) {
          browserDropFallbackTriggeredRef.current = false;
          void loadMtf(mtfSymbol, execInterval, false);
        } else if (mtfSymbol === 'cryBTCUSD' || mtfSymbol === 'cryETHUSD') {
          void loadMtf(mtfSymbol, execInterval, true);
        }
        return {
          ok: res.ok,
          status: res.derivConnection.status,
          detail: res.derivConnection.detail,
        };
      } catch (err) {
        const detail =
          err instanceof Error ? err.message : 'No se pudieron aplicar las credenciales Deriv.';
        const errNow = new Date().toISOString();
        const supportsBinance = mtfSymbol === 'cryBTCUSD' || mtfSymbol === 'cryETHUSD';
        setDerivConnection((prev) => ({
          status: 'error',
          endpoint: prev?.endpoint ?? DERIV_WS_PUBLIC_URL,
          appId: creds.patAppId ?? prev?.appId,
          authMode: creds.authMode ?? prev?.authMode ?? 'public',
          accountMode: creds.accountMode ?? prev?.accountMode ?? derivAccountProfile.accountMode,
          activeAccountId: creds.accountId ?? prev?.activeAccountId ?? null,
          balance: prev?.balance ?? null,
          currency: prev?.currency ?? 'USD',
          loginid: prev?.loginid ?? null,
          reconnectAttempts: prev?.reconnectAttempts ?? 0,
          reconnecting: prev?.reconnecting ?? false,
          tokenConfigured: hasBrowserDerivToken(),
          tokenSource: hasBrowserDerivToken() ? 'runtime' : 'none',
          usingBinanceBackup: supportsBinance || (prev?.usingBinanceBackup ?? false),
          lastError: detail,
          detail,
          lastCheckedAtUtc: errNow,
          lastErrorAtUtc: errNow,
        }));
        return { ok: false, status: 'error', detail };
      }
    },
    [mtfSymbol, execInterval, loadMtf, derivAccountProfile.accountMode],
  );

  // Subscribe to live Deriv trading updates (balance, loginid, open positions)
  useEffect(() => {
    return subscribeBrowserDerivTrading((snapshot) => {
      setDerivTrading(snapshot);
      if (snapshot.balance !== null || snapshot.loginid) {
        setDerivConnection((prev) =>
          prev
            ? {
                ...prev,
                accountMode: snapshot.accountMode,
                activeAccountId: snapshot.activeAccountId,
                balance: snapshot.balance,
                currency: snapshot.currency,
                loginid: snapshot.loginid,
              }
            : prev,
        );
      }
    });
  }, []);

  // Keep Deriv account profile synced when accounts are auto-discovered via api.derivws.com
  useEffect(() => {
    return subscribeBrowserDerivAccounts(() => {
      setDerivAccountProfile(loadDerivAccountProfile());
    });
  }, []);

  // Sync browser-direct Deriv WebSocket state & auto-activate Binance backup on drop/failure
  useEffect(() => {
    const supportsBinance = mtfSymbol === 'cryBTCUSD' || mtfSymbol === 'cryETHUSD';
    return subscribeBrowserDerivState((wsState) => {
      const hasToken = hasBrowserDerivToken();
      if (wsState.connected) {
        const recoveredFromDrop = browserDropFallbackTriggeredRef.current;
        browserDerivWasConnectedRef.current = true;
        browserDropFallbackTriggeredRef.current = false;
        setDerivConnection((prev) => ({
          status: 'ok',
          endpoint: wsState.endpoint,
          appId: wsState.appId,
          authMode: wsState.authMode,
          reconnectAttempts: 0,
          reconnecting: false,
          tokenConfigured: hasToken,
          tokenSource: hasToken ? 'runtime' : 'none',
          usingBinanceBackup: preferBinanceBackup && supportsBinance,
          lastError: wsState.lastError,
          detail: wsState.lastError
            ? wsState.lastError
            : prev?.detail && prev.status === 'ok'
              ? prev.detail
              : `Deriv WS conectado desde navegador (${wsState.endpoint}).`,
          lastCheckedAtUtc: wsState.lastConnectedAtUtc ?? new Date().toISOString(),
          lastErrorAtUtc: wsState.lastErrorAtUtc,
        }));
        if (recoveredFromDrop && authenticated && !servicePaused && !preferBinanceBackup) {
          void loadMtf(mtfSymbol, execInterval, false);
        }
        return;
      }

      const disconnectedOrFailed =
        browserDerivWasConnectedRef.current || wsState.reconnecting || Boolean(wsState.lastError);
      if (!disconnectedOrFailed) {
        return;
      }
      browserDerivWasConnectedRef.current = false;

      setDerivConnection({
        status: supportsBinance && !wsState.lastError ? 'degraded' : 'error',
        endpoint: wsState.endpoint,
        appId: wsState.appId,
        authMode: wsState.authMode,
        reconnectAttempts: wsState.reconnectAttempts,
        reconnecting: wsState.reconnecting,
        tokenConfigured: hasToken,
        tokenSource: hasToken ? 'runtime' : 'none',
        usingBinanceBackup: supportsBinance,
        lastError: wsState.lastError,
        detail: supportsBinance
          ? `${wsState.lastError || 'Deriv WS desconectado en navegador'} · Respaldo Binance activado para ${mtfSymbol}.`
          : wsState.lastError || `Reconectando Deriv WS (${wsState.endpoint})…`,
        lastCheckedAtUtc: new Date().toISOString(),
        lastErrorAtUtc: wsState.lastErrorAtUtc ?? new Date().toISOString(),
      });

      if (
        supportsBinance &&
        authenticated &&
        !servicePaused &&
        !preferBinanceBackup &&
        !browserDropFallbackTriggeredRef.current
      ) {
        browserDropFallbackTriggeredRef.current = true;
        void loadMtf(mtfSymbol, execInterval, true);
      }
    });
  }, [authenticated, servicePaused, mtfSymbol, execInterval, preferBinanceBackup, loadMtf]);

  useEffect(() => {
    if (!authenticated || servicePaused) return;
    void loadData(timeframe);
  }, [authenticated, servicePaused, timeframe, loadData]);

  useEffect(() => {
    if (!authenticated || servicePaused) return;
    void loadMtf(mtfSymbol, execInterval);
  }, [authenticated, servicePaused, mtfSymbol, execInterval, loadMtf]);

  // Poll Deriv/fallback feeds every 60s when auto-alerts are enabled
  useEffect(() => {
    if (!authenticated || servicePaused || !autoAlertsEnabled) return;
    const intervalId = window.setInterval(() => {
      void loadMtf(mtfSymbol, execInterval);
    }, 60_000);
    return () => window.clearInterval(intervalId);
  }, [authenticated, servicePaused, autoAlertsEnabled, mtfSymbol, execInterval, loadMtf]);

  useEffect(() => {
    if (!authenticated || servicePaused) return;
    void fetchServerStatus().then((st) => {
      setServerStatus(st);
      if (st.aiUsage) setAiUsage(st.aiUsage);
      if (st.derivConnection) {
        setDerivConnection((prev) => prev ?? st.derivConnection ?? null);
      }
      if (st.servicePaused) setServicePaused(true);
    });
    void fetchAiUsage().then((usage) => {
      if (usage) setAiUsage(usage);
    });
  }, [authenticated, servicePaused]);

  useEffect(() => {
    const id = window.setInterval(() => {
      setSession(getActiveUtcSession());
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  const btcCandles = btcFeed?.candles ?? EMPTY_CANDLES;
  const dxyCandles = dxyFeed?.candles ?? EMPTY_CANDLES;

  const smc = useMemo(() => runSmcAnalysis(btcCandles), [btcCandles]);
  const terminalKairosLevels = useMemo(
    () => computeKairosLevels(btcCandles, smc),
    [btcCandles, smc],
  );
  const dxyFilter = useMemo(
    () => computeDxyMacroFilter(btcCandles, dxyCandles),
    [btcCandles, dxyCandles],
  );

  // M5 (backup) / M1-M3 (execution) SMC + Volume + RSI + Kairos engines
  const m5Candles = m5Feed?.candles ?? EMPTY_CANDLES;
  const execCandles = execFeed?.candles ?? EMPTY_CANDLES;
  const m5Smc = useMemo(() => runSmcAnalysis(m5Candles), [m5Candles]);
  const execSmc = useMemo(() => runSmcAnalysis(execCandles), [execCandles]);
  const m5Quant = useMemo(() => computeQuantitativeOverlay(m5Candles, m5Smc), [m5Candles, m5Smc]);
  const execQuant = useMemo(() => computeQuantitativeOverlay(execCandles, execSmc), [execCandles, execSmc]);
  const execIctContext = useMemo(
    () =>
      computeIctContext(
        execCandles.length > 25 ? execCandles.slice(0, -1) : execCandles,
        execSmc.fvgs,
      ),
    [execCandles, execSmc.fvgs],
  );

  const activeBtData =
    backtestDataset === 'deriv_exec' && execCandles.length >= 30
      ? {
          candles: execCandles,
          smc: execSmc,
          quant: execQuant,
          label: `${mtfSymbol} · ${execInterval.toUpperCase()}`,
          sourceName:
            execFeed?.source === 'deriv'
              ? 'Deriv en vivo'
              : execFeed?.source === 'binance'
                ? 'Binance respaldo'
                : 'Simulado',
          isSimulated: execFeed?.source === 'simulated',
        }
      : backtestDataset === 'deriv_m5' && m5Candles.length >= 30
        ? {
            candles: m5Candles,
            smc: m5Smc,
            quant: m5Quant,
            label: `${mtfSymbol} · M5`,
            sourceName:
              m5Feed?.source === 'deriv'
                ? 'Deriv en vivo'
                : m5Feed?.source === 'binance'
                  ? 'Binance respaldo'
                  : 'Simulado',
            isSimulated: m5Feed?.source === 'simulated',
          }
        : {
            candles: btcCandles,
            smc,
            quant: computeQuantitativeOverlay(btcCandles, smc),
            label: `BTCUSDT · ${timeframe}`,
            sourceName: btcFeed?.source === 'binance' ? 'Binance en vivo' : 'Simulado',
            isSimulated: btcFeed?.source === 'simulated',
          };

  const mtfZones = useMemo(
    () => [
      ...evaluateZonesConfirmation('M5', m5Candles, m5Smc, m5Quant),
      ...evaluateZonesConfirmation(execInterval === '3m' ? 'M3' : 'M1', execCandles, execSmc, execQuant),
    ],
    [m5Candles, m5Smc, m5Quant, execInterval, execCandles, execSmc, execQuant],
  );
  const mtfVerdict = useMemo(
    () => computeMtfVerdict(m5Smc, execSmc, execQuant, mtfZones),
    [m5Smc, execSmc, execQuant, mtfZones],
  );
  const sessionKey = `${session.id}|${session.isKillzone}`;
  const kairos = useMemo(
    () =>
      runKairosAnalysis({
        mapCandles: m5Candles,
        execCandles,
        mapSmc: m5Smc,
        execSmc,
        execQuant,
        session,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [m5Candles, execCandles, m5Smc, execSmc, execQuant, sessionKey],
  );

  const backtestPair = backtestDataset === 'terminal' ? 'BTCUSDT' : mtfSymbol;
  const backtestTfLabel =
    backtestDataset === 'deriv_exec'
      ? `Deriv ${execInterval.toUpperCase()} (respaldo M5)`
      : backtestDataset === 'deriv_m5'
        ? 'Respaldo M5'
        : `Terminal ${timeframe}`;

  const backtest = useMemo(
    () =>
      runKairosBacktest(
        activeBtData.candles,
        activeBtData.smc.fvgs,
        activeBtData.smc.structure,
        activeBtData.smc.atr,
        {
          mode: backtestMode,
          rr,
          entryMode,
          trendOnly,
          sessionFilter,
          blockOnMayorInducement,
          requirePullbackTiming,
          requireVolOrRsi,
          ictFilters,
          adaptiveRule: activeAdaptiveRule,
          softFilterConfig,
          pair: backtestPair,
          timeframeLabel: backtestTfLabel,
        },
        activeBtData.quant,
        {
          pair: backtestPair,
          timeframeLabel: backtestTfLabel,
          feedSource: activeBtData.sourceName,
          isSimulated: activeBtData.isSimulated,
          kairos: backtestDataset === 'terminal' ? undefined : kairos,
          quant: activeBtData.quant,
        },
      ),
    [
      activeBtData.candles,
      activeBtData.smc.fvgs,
      activeBtData.smc.structure,
      activeBtData.smc.atr,
      activeBtData.quant,
      activeBtData.sourceName,
      activeBtData.isSimulated,
      backtestDataset,
      backtestPair,
      backtestTfLabel,
      kairos,
      backtestMode,
      rr,
      entryMode,
      trendOnly,
      sessionFilter,
      blockOnMayorInducement,
      requirePullbackTiming,
      requireVolOrRsi,
      ictFilters,
      activeAdaptiveRule,
      softFilterConfig,
    ],
  );

  const mtfM5SourceLabel =
    m5Feed?.source === 'deriv'
      ? 'Deriv en vivo'
      : m5Feed?.source === 'binance'
        ? 'Binance respaldo'
        : 'SIMULADO';
  const mtfExecSourceLabel =
    execFeed?.source === 'deriv'
      ? 'Deriv en vivo'
      : execFeed?.source === 'binance'
        ? 'Binance respaldo'
        : 'SIMULADO';
  const isMtfSimulated =
    !execFeed || !m5Feed || execFeed.source === 'simulated' || m5Feed.source === 'simulated';

  const activeOrderBookForRadar =
    orderBookSnapshot?.market === orderBookMarket ? orderBookSnapshot : null;

  const handleChangeSoftFilterConfig = useCallback((next: OrderFlowSoftFilterConfig) => {
    const clean = sanitizeOrderFlowSoftFilterConfig(next);
    setSoftFilterConfig(clean);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem('meridian_orderflow_soft_config_v1', JSON.stringify(clean));
      } catch {
        // Ignore storage quota issues
      }
    }
    void saveOrderFlowSoftFilterConfig(clean);
  }, []);

  const refreshOrderFlowAudit = useCallback(async () => {
    if (!authenticated || servicePaused) return;
    setOrderFlowAuditLoading(true);
    try {
      const data = await fetchOrderFlowAuditLog();
      if (data.history.length > 0) {
        setOrderFlowAuditHistory(data.history);
      }
    } finally {
      setOrderFlowAuditLoading(false);
    }
  }, [authenticated, servicePaused]);

  const localOrderFlowSummary = useMemo(() => {
    if (execCandles.length < 10) return null;
    const feedMode = isMtfSimulated
      ? ('SIMULATED' as const)
      : activeOrderBookForRadar?.feedMode ??
        (activeOrderBookForRadar
          ? activeOrderBookForRadar.market === 'futures'
            ? ('FUTURES_LIVE' as const)
            : ('SPOT_ONLY' as const)
          : ('OFFLINE' as const));
    return buildOrderFlowSignalSummary({
      symbol: mtfSymbol,
      execTf: execInterval,
      execCandles,
      m5Candles: m5Candles.length >= 10 ? m5Candles : undefined,
      execSmc,
      m5Smc: m5Candles.length >= 10 ? m5Smc : undefined,
      execVolume: execQuant.volumeSeries,
      ictContext: execIctContext,
      kairos,
      bids: activeOrderBookForRadar?.bids,
      asks: activeOrderBookForRadar?.asks,
      obiOverride: activeOrderBookForRadar?.obi ?? null,
      feedMode,
      isSimulated: isMtfSimulated,
      softFilterConfig,
    });
  }, [
    mtfSymbol,
    execInterval,
    execCandles,
    m5Candles,
    execSmc,
    m5Smc,
    execQuant.volumeSeries,
    execIctContext,
    kairos,
    activeOrderBookForRadar,
    isMtfSimulated,
    softFilterConfig,
  ]);

  // Sync deterministic order flow summary with backend motor when Radar Bot is active
  const orderFlowSyncKey = `${mtfSymbol}|${execInterval}|${kairos.lastClosedCandleTime ?? 0}|${isMtfSimulated ? 'sim' : 'live'}|${orderBookMarket}|${activeOrderBookForRadar?.fetchedAt ?? ''}|${JSON.stringify(softFilterConfig)}`;
  useEffect(() => {
    if (!authenticated || servicePaused || view !== 'radar' || execCandles.length < 10) return;
    let cancelled = false;
    void requestOrderFlowSummary({
      symbol: mtfSymbol,
      execTf: execInterval,
      execCandles,
      m5Candles,
      kairos: {
        scenario: kairos.scenario,
        asiaPattern: kairos.asiaPattern,
        inducements: kairos.inducements,
        dominantInducementTier: kairos.dominantInducementTier,
        htfBlocked: kairos.htfBlocked,
        pullbackTimingOk: kairos.pullbackTimingOk,
        trigger: kairos.trigger,
        levels: kairos.levels,
      },
      market: orderBookMarket,
      isSimulated: isMtfSimulated,
      depth: 30,
      softFilterConfig,
    }).then((res) => {
      if (!cancelled && res) {
        setServerOrderFlowSummary(res);
        void refreshOrderFlowAudit();
      }
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authenticated, servicePaused, view, orderFlowSyncKey]);

  const orderFlowSummary = serverOrderFlowSummary && serverOrderFlowSummary.symbol === mtfSymbol && serverOrderFlowSummary.execTf === execInterval
    ? serverOrderFlowSummary
    : localOrderFlowSummary;

  const combinedOrderFlowAudit = useMemo(() => {
    const localAudit = orderFlowSummary?.softFilter?.audit;
    if (!localAudit) return orderFlowAuditHistory;
    const filtered = orderFlowAuditHistory.filter((a) => a.signal_id !== localAudit.signal_id);
    return [localAudit, ...filtered].slice(0, 40);
  }, [orderFlowAuditHistory, orderFlowSummary]);

  const [confirmationHistory, setConfirmationHistory] = useState<EntryConfirmationRecord[]>([]);
  const [sendingConfirmationId, setSendingConfirmationId] = useState<string | null>(null);
  const [confirmationFeedback, setConfirmationFeedback] = useState<{ type: 'ok' | 'error'; text: string } | null>(null);

  const entryConfirmations = useMemo(() => {
    if (execCandles.length < 15) {
      return { latestSignal: null, activeZones: [] as EntryConfirmationRecord[], history: [] as EntryConfirmationRecord[] };
    }
    const feedMode = isMtfSimulated
      ? 'SIMULATED'
      : orderFlowSummary?.feedMode ?? 'OFFLINE';
    return evaluateEntryConfirmations({
      symbol: mtfSymbol,
      tf: execInterval,
      execCandles,
      m5Candles: m5Candles.length >= 10 ? m5Candles : undefined,
      execSmc,
      m5Smc,
      ictContext: execIctContext,
      kairos,
      orderFlowSummary,
      lastAiReview: lastWatcherAiReview,
      feedMode,
      isSimulated: isMtfSimulated,
      softFilterConfig,
      bids: activeOrderBookForRadar?.bids,
      asks: activeOrderBookForRadar?.asks,
    });
  }, [
    execCandles,
    m5Candles,
    execSmc,
    m5Smc,
    execIctContext,
    kairos,
    orderFlowSummary,
    lastWatcherAiReview,
    isMtfSimulated,
    mtfSymbol,
    execInterval,
    softFilterConfig,
    activeOrderBookForRadar,
  ]);

  useEffect(() => {
    if (entryConfirmations.history.length === 0) return;
    setConfirmationHistory((prev) =>
      mergeConfirmationHistory(prev, entryConfirmations.history, 60),
    );
  }, [entryConfirmations.history]);

  // Quantitative Auditor & Adaptive Filter persistent append-only ledger (never deletes wins/losses)
  const [auditLedger, setAuditLedger] = useState<AuditedTradeRecord[]>(() => {
    if (typeof window === 'undefined') return [];
    try {
      const saved = window.localStorage.getItem('meridian_quant_audit_ledger_v1');
      if (saved) {
        const parsed = JSON.parse(saved) as unknown;
        if (Array.isArray(parsed)) return parsed as AuditedTradeRecord[];
      }
    } catch {
      // Ignore malformed storage
    }
    return [];
  });
  const [auditTimeframeFilter, setAuditTimeframeFilter] = useState<'all' | '1m' | '3m' | '5m'>('all');
  const [auditOutcomeFilter, setAuditOutcomeFilter] = useState<'all' | 'loss' | 'win'>('all');
  const [oosValidationsByRuleId, setOosValidationsByRuleId] = useState<
    Record<string, AdaptiveRuleOosValidation>
  >({});
  const [auditAiSynthesis, setAuditAiSynthesis] = useState<QuantAuditAiSynthesis | null>(null);
  const [auditAiLoading, setAuditAiLoading] = useState(false);
  const [auditAiError, setAuditAiError] = useState<string | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        'meridian_quant_audit_ledger_v1',
        JSON.stringify(auditLedger.slice(0, 1500)),
      );
    } catch {
      // Ignore storage quota errors
    }
  }, [auditLedger]);

  const candlesByTfForAudit = useMemo(
    () => ({
      [execInterval]: execCandles,
      '5m': m5Candles,
      [timeframe]: btcCandles,
    }),
    [execInterval, execCandles, m5Candles, timeframe, btcCandles],
  );

  const handleSyncAuditFromRadar = useCallback(() => {
    const mapped = mapConfirmationsToAuditedTrades(confirmationHistory, candlesByTfForAudit);
    if (mapped.length === 0) return 0;
    setAuditLedger((prev) => mergeAuditedLedgers(prev, mapped));
    return mapped.length;
  }, [confirmationHistory, candlesByTfForAudit]);

  const handleImportAuditTrades = useCallback(
    (rawText: string) => {
      const parsed = parseImportedTradesPayload(rawText, candlesByTfForAudit);
      if (parsed.records.length > 0) {
        setAuditLedger((prev) => mergeAuditedLedgers(prev, parsed.records));
      }
      return {
        importedCount: parsed.records.length,
        errors: parsed.errors,
        formatDetected: parsed.formatDetected,
      };
    },
    [candlesByTfForAudit],
  );

  const quantAuditReport = useMemo(
    () =>
      runQuantAudit(auditLedger, {
        timeframeFilter: auditTimeframeFilter,
        outcomeFilter: auditOutcomeFilter,
        oosValidationsByRuleId,
        scopeLabel: `${mtfSymbol} / Deriv M1, M3 y M5`,
      }),
    [auditLedger, auditTimeframeFilter, auditOutcomeFilter, oosValidationsByRuleId, mtfSymbol],
  );

  const handleValidateRuleBacktestOos = useCallback(
    (proposal: AuditRuleProposal, appliedMode: 'BLOCK' | 'INVERT_DIRECTION') => {
      const validation = evaluateAdaptiveRuleOnBacktestOos({
        candles: activeBtData.candles,
        fvgs: activeBtData.smc.fvgs,
        structure: activeBtData.smc.structure,
        atr: activeBtData.smc.atr,
        options: {
          mode: backtestMode,
          rr,
          entryMode,
          trendOnly,
          sessionFilter,
          blockOnMayorInducement,
          requirePullbackTiming,
          requireVolOrRsi,
          ictFilters,
        },
        proposal,
        appliedMode,
        datasetLabel: activeBtData.label,
        timeframe: backtestTfLabel,
        quant: activeBtData.quant,
      });
      setOosValidationsByRuleId((prev) => ({ ...prev, [proposal.id]: validation }));
    },
    [
      activeBtData,
      backtestMode,
      rr,
      entryMode,
      trendOnly,
      sessionFilter,
      blockOnMayorInducement,
      requirePullbackTiming,
      requireVolOrRsi,
      ictFilters,
      backtestTfLabel,
    ],
  );

  const handleValidateRuleLedgerOos = useCallback(
    (proposal: AuditRuleProposal, appliedMode: 'BLOCK' | 'INVERT_DIRECTION') => {
      const validation = evaluateAdaptiveRuleOnLedgerOos(auditLedger, proposal, appliedMode);
      setOosValidationsByRuleId((prev) => ({ ...prev, [proposal.id]: validation }));
    },
    [auditLedger],
  );

  const handleApplyRuleInBacktest = useCallback(
    (proposal: AuditRuleProposal, appliedMode: 'BLOCK' | 'INVERT_DIRECTION') => {
      handleValidateRuleBacktestOos(proposal, appliedMode);
      setActiveAdaptiveRule({ rule: proposal.rule, appliedMode });
      setView('backtest');
    },
    [handleValidateRuleBacktestOos],
  );

  const handleRequestAuditAiSynthesis = useCallback(async () => {
    if (!aiMasterEnabled) return;
    setAuditAiLoading(true);
    setAuditAiError(null);
    try {
      const compactSummary = {
        scopeLabel: quantAuditReport.scopeLabel,
        totalRecordsInLedger: quantAuditReport.totalRecordsInLedger,
        auditedClosedCount: quantAuditReport.auditedClosedCount,
        winsCount: quantAuditReport.winsCount,
        lossesSlCount: quantAuditReport.lossesSlCount,
        overallWinRatePct: quantAuditReport.overallWinRatePct,
        overallProfitFactor: quantAuditReport.overallProfitFactor,
        overallNetR: quantAuditReport.overallNetR,
        patterns: quantAuditReport.patterns.slice(0, 5),
        contextComparisons: quantAuditReport.contextComparisons.slice(0, 14),
        proposals: quantAuditReport.proposals.slice(0, 4),
      };
      const synthesis = await requestAuditAiSynthesis(compactSummary);
      setAuditAiSynthesis(synthesis);
      void fetchAiUsage().then((usage) => {
        if (usage) setAiUsage(usage);
      });
    } catch (err) {
      setAuditAiError(
        err instanceof Error ? err.message : 'No se pudo generar la síntesis IA de auditoría.',
      );
    } finally {
      setAuditAiLoading(false);
    }
  }, [aiMasterEnabled, quantAuditReport]);

  const [capitalRiskConfig, setCapitalRiskConfig] = useState<CapitalRiskConfig>(() => {
    if (typeof window === 'undefined') return { ...DEFAULT_CAPITAL_RISK_CONFIG };
    try {
      const saved = window.localStorage.getItem('meridian_capital_risk_config_v1');
      if (saved) {
        return sanitizeCapitalRiskConfig(JSON.parse(saved) as Partial<CapitalRiskConfig>);
      }
    } catch {
      // Ignore malformed storage
    }
    return { ...DEFAULT_CAPITAL_RISK_CONFIG };
  });

  const handleChangeCapitalRiskConfig = useCallback((next: CapitalRiskConfig) => {
    const clean = sanitizeCapitalRiskConfig(next);
    setCapitalRiskConfig(clean);
    try {
      window.localStorage.setItem('meridian_capital_risk_config_v1', JSON.stringify(clean));
    } catch {
      // Ignore storage quota errors
    }
  }, []);

  const currentExecPrice = useMemo(() => {
    if (execCandles.length === 0) return null;
    const last = execCandles[execCandles.length - 1];
    return Number.isFinite(last.close) && last.close > 0 ? last.close : null;
  }, [execCandles]);

  const effectiveRiskTrades = useMemo(
    () =>
      confirmationHistory.length > 0
        ? confirmationHistory
        : entryConfirmations.latestSignal
          ? [entryConfirmations.latestSignal]
          : [],
    [confirmationHistory, entryConfirmations.latestSignal],
  );

  const localCapitalRiskSummary = useMemo(
    () =>
      computeCapitalRiskSummary({
        trades: effectiveRiskTrades,
        currentPrice: currentExecPrice,
        config: capitalRiskConfig,
      }),
    [effectiveRiskTrades, currentExecPrice, capitalRiskConfig],
  );

  const [serverCapitalRiskSummary, setServerCapitalRiskSummary] =
    useState<CapitalRiskSummary | null>(null);

  useEffect(() => {
    if (!authenticated || servicePaused) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void fetchCapitalRiskSummary({
        trades: effectiveRiskTrades,
        currentPrice: currentExecPrice,
        config: capitalRiskConfig,
      }).then((summary) => {
        if (!cancelled && summary) {
          setServerCapitalRiskSummary(summary);
        }
      });
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    authenticated,
    servicePaused,
    effectiveRiskTrades,
    currentExecPrice,
    capitalRiskConfig,
  ]);

  const capitalRiskSummary = serverCapitalRiskSummary ?? localCapitalRiskSummary;

  // Keep server-side compact radar context hydrated for Discord slash commands (/radar, /ultima-entrada, /consultar)
  useEffect(() => {
    if (!authenticated || servicePaused) return;
    if (!orderFlowSummary && !entryConfirmations.latestSignal) return;
    const stripSnapshot = (r: EntryConfirmationRecord | null): EntryConfirmationRecord | null => {
      if (!r) return null;
      const { preTradeSnapshot: _omit, ...rest } = r;
      void _omit;
      return rest;
    };
    const timer = setTimeout(() => {
      void syncRadarContextToServer({
        orderFlowSummary,
        latestConfirmation: stripSnapshot(entryConfirmations.latestSignal),
        activeZones: entryConfirmations.activeZones
          .map((z) => stripSnapshot(z))
          .filter((z): z is EntryConfirmationRecord => z !== null),
        recentConfirmations: confirmationHistory
          .slice(0, 60)
          .map((z) => stripSnapshot(z))
          .filter((z): z is EntryConfirmationRecord => z !== null),
        lastClosedPrice: currentExecPrice,
        isBacktest: view === 'backtest',
      });
    }, 600);
    return () => clearTimeout(timer);
  }, [
    authenticated,
    servicePaused,
    orderFlowSummary,
    entryConfirmations.latestSignal,
    entryConfirmations.activeZones,
    confirmationHistory,
    currentExecPrice,
    view,
  ]);

  const handleSendConfirmationEmbed = useCallback(
    async (signal: EntryConfirmationRecord) => {
      setSendingConfirmationId(signal.id);
      setConfirmationFeedback(null);
      try {
        const embed = buildMeridianSignalEmbed(signal, {
          isBacktest: view === 'backtest',
        });
        await sendDiscordWebhook({
          title: embed.title,
          summary: embed.description,
          color: embed.color,
          fields: embed.fields,
          footerText: embed.footerText,
          auto: false,
          isSimulated: signal.isSimulated || isMtfSimulated,
          isBacktest: view === 'backtest',
          sourceLabel: mtfExecSourceLabel,
        });
        setConfirmationFeedback({
          type: 'ok',
          text: `Embed [${signal.side} · ${signal.state}] enviado manualmente a Discord${signal.isSimulated || isMtfSimulated ? ' (etiquetado SIMULATED)' : ''}.`,
        });
      } catch (err) {
        setConfirmationFeedback({
          type: 'error',
          text: err instanceof Error ? err.message : 'No se pudo enviar el embed a Discord.',
        });
      } finally {
        setSendingConfirmationId(null);
      }
    },
    [isMtfSimulated, mtfExecSourceLabel, view],
  );

  const handleRadarRequestAiSummary = useCallback(async () => {
    if (!aiMasterEnabled) {
      setRadarAiFeedback({
        type: 'error',
        text: 'El switch maestro de IA está en OFF (modo Solo técnica). Activá «Con IA» para generar un resumen con Gemini.',
      });
      return;
    }
    const compact = orderFlowSummary ?? localOrderFlowSummary;
    if (!compact) {
      setRadarAiFeedback({ type: 'error', text: 'Esperá a que carguen las velas para generar el resumen.' });
      return;
    }
    setRadarAiLoading(true);
    setRadarAiFeedback(null);
    try {
      const review = await requestWatcherAiReview(
        { orderFlowSummary: compact },
        {
          pair: compact.symbol,
          execTf: execInterval,
          direction: kairos.trigger.direction,
          closedCandleTime: kairos.lastClosedCandleTime ?? Math.floor(Date.now() / 1000),
        },
      );
      setLastWatcherAiReview(review);
      if (review.aiUsage) setAiUsage(review.aiUsage);
      setRadarAiFeedback({
        type: 'ok',
        text: `Resumen ${review.verdict} generado${review.cached ? ' (caché por hash)' : review.failoverUsed ? ' (cloud failover)' : review.fallback ? ' (Solo técnica — sin IA)' : ' por Gemini'}.`,
      });
    } catch (err) {
      setRadarAiFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'No se pudo generar el resumen ejecutivo IA.',
      });
    } finally {
      setRadarAiLoading(false);
    }
  }, [aiMasterEnabled, orderFlowSummary, localOrderFlowSummary, execInterval, kairos.trigger.direction, kairos.lastClosedCandleTime]);

  const handleExportCapitalRiskDiscord = useCallback(
    async (unit: CapitalRiskUnit) => {
      setCapitalRiskExporting(true);
      setCapitalRiskExportFeedback(null);
      try {
        const watcherLabel = !isBtcWatcherPair(mtfSymbol)
          ? 'No-BTC ignorado'
          : !autoAlertsEnabled
            ? 'En pausa'
            : watcherStatus.state === 'sent'
              ? 'Alerta enviada'
              : watcherStatus.state === 'analyzing'
                ? 'Analizando IA'
                : watcherStatus.state === 'discarded'
                  ? 'Descartada / Observar'
                  : watcherStatus.state === 'blocked'
                    ? 'Bloqueada'
                    : watcherStatus.state === 'error'
                      ? 'Error controlado'
                      : 'Activo';
        const embed = buildCapitalRiskDiscordEmbed({
          summary: capitalRiskSummary,
          symbol: mtfSymbol,
          execInterval,
          isSimulated: isMtfSimulated,
          watcherLabel,
          unit,
        });
        await sendDiscordWebhook({
          title: embed.title,
          summary: embed.description,
          color: embed.color,
          fields: embed.fields,
          footerText: embed.footerText,
          auto: false,
          isSimulated: isMtfSimulated,
          sourceLabel: mtfExecSourceLabel,
        });
        setCapitalRiskExportFeedback({
          type: 'ok',
          text: `Resumen de Capitalización & Riesgo (${unit}) enviado a Discord vía webhook.`,
        });
      } catch (err) {
        setCapitalRiskExportFeedback({
          type: 'error',
          text:
            err instanceof Error
              ? err.message
              : 'No se pudo exportar el resumen de Capitalización & Riesgo a Discord.',
        });
      } finally {
        setCapitalRiskExporting(false);
      }
    },
    [
      capitalRiskSummary,
      mtfSymbol,
      execInterval,
      isMtfSimulated,
      autoAlertsEnabled,
      watcherStatus.state,
      mtfExecSourceLabel,
    ],
  );

  const handleRadarSendSummaryDiscord = useCallback(async () => {
    if (isMtfSimulated) {
      setRadarAiFeedback({ type: 'error', text: 'Envío bloqueado: el feed está en modo simulado.' });
      return;
    }
    const compact = orderFlowSummary ?? localOrderFlowSummary;
    if (!compact) return;
    setRadarDiscordSending(true);
    setRadarAiFeedback(null);
    try {
      const lines = [
        `**Sesgo HTF/LTF:** ${compact.htfBias.toUpperCase()} / ${compact.ltfBias.toUpperCase()}`,
        `**Fase AMD:** ${compact.amdPhase} (Ind: ${compact.inducement})`,
        `**CVD:** ${compact.cvd.divergence !== 'none' ? compact.cvd.divergence : compact.cvd.trend} — ${compact.cvd.absorptionHint}`,
        `**OBI:** ${compact.obi ? `${compact.obi.value > 0 ? '+' : ''}${compact.obi.value.toFixed(3)} (${compact.obi.pressure})` : 'N/D'} · **Feed:** ${compact.feedMode}`,
        `**Confianza:** ${compact.confidence.score}% (${compact.confidence.label})`,
      ];
      if (lastWatcherAiReview) {
        lines.push('', `**Dictamen IA (${lastWatcherAiReview.verdict}):** ${lastWatcherAiReview.summaryText || lastWatcherAiReview.reason}`);
      }
      await sendDiscordWebhook({
        title: `Radar Bot · ${compact.symbol} (${compact.execTf.toUpperCase()})`,
        summary: lines.join('\n'),
        color: compact.confidence.label === 'alta' ? 0x10b981 : compact.confidence.label === 'media' ? 0xf59e0b : 0x3b82f6,
        auto: false,
        isSimulated: false,
        sourceLabel: mtfExecSourceLabel,
      });
      setRadarAiFeedback({ type: 'ok', text: 'Resumen ejecutivo enviado manualmente a Discord.' });
    } catch (err) {
      setRadarAiFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'No se pudo enviar el resumen a Discord.',
      });
    } finally {
      setRadarDiscordSending(false);
    }
  }, [isMtfSimulated, orderFlowSummary, localOrderFlowSummary, lastWatcherAiReview, mtfExecSourceLabel]);

  const captureActiveChartPng = useCallback((): ChartSnapshotResult => {
    if (isMtfSimulated) {
      return { png: null };
    }
    try {
      const fallbackNotes: string[] = [];
      if (execChartRef.current) {
        const res = execChartRef.current.capturePng();
        if (res.png) return res;
        if (res.error) fallbackNotes.push(`Canvas ${execInterval.toUpperCase()}: ${res.error}`);
      }
      if (m5ChartRef.current) {
        const res = m5ChartRef.current.capturePng();
        if (res.png) {
          return {
            ...res,
            warnings: [...fallbackNotes, ...(res.warnings ?? [])].length
              ? [...fallbackNotes, ...(res.warnings ?? [])]
              : undefined,
          };
        }
        if (res.error) fallbackNotes.push(`Canvas M5: ${res.error}`);
      }
      const useExec = execCandles.length >= 5;
      const targetCandles = useExec ? execCandles : m5Candles;
      const targetSmc = useExec ? execSmc : m5Smc;
      const targetQuant = useExec ? execQuant : m5Quant;
      const targetTf = useExec ? execInterval.toUpperCase() : 'M5';
      const targetSource = useExec ? mtfExecSourceLabel : mtfM5SourceLabel;
      const offscreen = renderChartSnapshotPng({
        title: `${mtfSymbol} · ${targetTf} (respaldo M5) — [${kairos.alertState}]`,
        subtitle: `${targetSource} · Sesión ${session.shortName} · RSI ${targetQuant.currentRsi.toFixed(1)} · RVOL ${targetQuant.currentRvol.toFixed(2)}x · Gatillo: ${kairos.trigger.confirmed ? kairos.trigger.kind : 'Ninguno'}`,
        candles: targetCandles,
        smc: targetSmc,
        quant: targetQuant,
        kairosLevels: kairos.levels,
      });
      const mergedWarnings = [...fallbackNotes, ...(offscreen.warnings ?? [])];
      return {
        ...offscreen,
        warnings: mergedWarnings.length > 0 ? mergedWarnings : undefined,
      };
    } catch (err) {
      return {
        png: null,
        error: err instanceof Error ? err.message : 'Fallo al generar captura PNG.',
      };
    }
  }, [
    isMtfSimulated,
    execCandles,
    m5Candles,
    execSmc,
    m5Smc,
    execQuant,
    m5Quant,
    execInterval,
    mtfSymbol,
    mtfExecSourceLabel,
    mtfM5SourceLabel,
    kairos.alertState,
    kairos.trigger.confirmed,
    kairos.trigger.kind,
    kairos.levels,
    session.shortName,
  ]);

  const captureActiveChartPngRef = useRef(captureActiveChartPng);
  useEffect(() => {
    captureActiveChartPngRef.current = captureActiveChartPng;
  }, [captureActiveChartPng]);

  const updateWatcherStatus = useCallback(
    (state: WatcherStatusSnapshot['state'], message: string, updatedAtUtc: string) => {
      setWatcherStatus((prev) =>
        prev.state === state && prev.message === message
          ? prev
          : { state, message, updatedAtUtc },
      );
    },
    [],
  );

  // Automatic Discord dispatcher strictly on closed candles with cooldown + anti-dup + live-feed guard
  const pushLog = useCallback((entry: KairosAlertLogEntry) => {
    setAlertLog((prev) => [entry, ...prev].slice(0, 20));
  }, []);

  const recordRadarEntry = useCallback(
    (entry: WatcherRadarEntry, force = false) => {
      const dedupKey = `${entry.pair}|${entry.execTf}|${entry.closedCandleTimeUtc ?? 'none'}|${entry.outcome}|${entry.reason}`;
      if (!force && lastRadarKeyRef.current === dedupKey) return;
      lastRadarKeyRef.current = dedupKey;
      setRadarHistory((prev) => [entry, ...prev].slice(0, 25));
      void postWatcherTelemetry(entry);
    },
    [],
  );

  useEffect(() => {
    const stamp = new Date().toLocaleTimeString('es-ES', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      timeZone: 'UTC',
    });

    const lastClosedPrice =
      execCandles.length >= 2
        ? execCandles[execCandles.length - 2].close
        : execCandles.length === 1
          ? execCandles[0].close
          : null;
    const closedCandleTimeUtc = kairos.lastClosedCandleTime
      ? new Date(kairos.lastClosedCandleTime * 1000).toISOString()
      : null;
    const radarFilters = {
      session: `${session.shortName}${session.isKillzone ? ' (KZ)' : ''}`,
      sessionOk: session.isKillzone,
      htfBlocked: kairos.htfBlocked,
      htfReason: kairos.htfBlockReason,
      inducement: kairos.dominantInducementTier,
      triggerKind: kairos.trigger.kind,
      triggerDirection: kairos.trigger.direction,
      triggerConfirmed: kairos.trigger.confirmed,
    };

    const makeRadar = (
      outcome: WatcherRadarEntry['outcome'],
      reason: string,
      opts?: {
        aiVerdict?: WatcherRadarEntry['aiVerdict'];
        aiSummaryShort?: string | null;
        orderBookTriggered?: boolean;
        orderBookStatus?: WatcherRadarEntry['orderBookStatus'];
      },
    ): WatcherRadarEntry => ({
      id: `${Date.now()}-${outcome}`,
      timestampUtc: stamp,
      pair: mtfSymbol,
      execTf: execInterval,
      dataOrigin: isMtfSimulated ? 'simulado' : 'real',
      sourceLabel: mtfExecSourceLabel,
      closedCandleTimeUtc,
      closedPrice: lastClosedPrice,
      alertState: kairos.alertState,
      filters: radarFilters,
      outcome,
      reason,
      aiVerdict: opts?.aiVerdict ?? null,
      aiSummaryShort: opts?.aiSummaryShort ?? null,
      orderBookTriggered: Boolean(opts?.orderBookTriggered),
      orderBookStatus: opts?.orderBookStatus ?? 'omitido',
    });

    if (!autoAlertsEnabled) {
      updateWatcherStatus(
        'idle',
        'Vigía automático en pausa (operativa exclusiva en BTC).',
        stamp,
      );
      if (execCandles.length >= 25 && kairos.lastClosedCandleTime) {
        recordRadarEntry(
          makeRadar('espera', 'Vigía automático en pausa (sin envíos activos).'),
        );
      }
      return;
    }

    if (execCandles.length < 25 || !kairos.lastClosedCandleTime) {
      return;
    }

    // 1. BTC-only scope guard
    if (!isBtcWatcherPair(mtfSymbol)) {
      const reason = `Vigía automático limitado solo a BTC por ahora (${mtfSymbol} ignorado).`;
      updateWatcherStatus('blocked', reason, stamp);
      recordRadarEntry(makeRadar('bloqueada', reason));
      const blockKey = `nonbtc|${mtfSymbol}|${execInterval}|${kairos.lastClosedCandleTime}`;
      if (lastSimBlockKeyRef.current !== blockKey) {
        lastSimBlockKeyRef.current = blockKey;
        pushLog({
          id: `${Date.now()}-nonbtc`,
          timestampUtc: stamp,
          state: kairos.alertState,
          pair: mtfSymbol,
          execTf: execInterval,
          poiKey: `${mtfSymbol}|${execInterval}|nonbtc`,
          status: 'suprimida',
          detail: reason,
          imageAttached: false,
        });
      }
      return;
    }

    // 2. Live non-simulated + freshness guard
    if (isMtfSimulated) {
      const reason = 'Auto-envío bloqueado: el feed activo está en modo datos simulados.';
      updateWatcherStatus('blocked', reason, stamp);
      recordRadarEntry(makeRadar('bloqueada', reason));
      const blockKey = `sim|${mtfSymbol}|${execInterval}|${kairos.lastClosedCandleTime}`;
      if (lastSimBlockKeyRef.current !== blockKey) {
        lastSimBlockKeyRef.current = blockKey;
        pushLog({
          id: `${Date.now()}-sim`,
          timestampUtc: stamp,
          state: kairos.alertState,
          pair: mtfSymbol,
          execTf: execInterval,
          poiKey: `${mtfSymbol}|${execInterval}|sim`,
          status: 'suprimida',
          detail: reason,
          imageAttached: false,
        });
      }
      return;
    }

    const freshness = isWatcherFeedFresh(
      execFeed?.fetchedAt,
      kairos.lastClosedCandleTime,
      execInterval,
    );
    if (!freshness.ok) {
      const reason = `Auto-envío bloqueado: ${freshness.reason}`;
      updateWatcherStatus('blocked', reason, stamp);
      recordRadarEntry(makeRadar('bloqueada', reason));
      const blockKey = `stale|${mtfSymbol}|${execInterval}|${kairos.lastClosedCandleTime}`;
      if (lastSimBlockKeyRef.current !== blockKey) {
        lastSimBlockKeyRef.current = blockKey;
        pushLog({
          id: `${Date.now()}-stale`,
          timestampUtc: stamp,
          state: kairos.alertState,
          pair: mtfSymbol,
          execTf: execInterval,
          poiKey: `${mtfSymbol}|${execInterval}|stale`,
          status: 'suprimida',
          detail: reason,
          imageAttached: false,
        });
      }
      return;
    }

    // On-demand Order Book movement event detector (READY/CAUTION, active sweep/break near zone, or trigger transition)
    const activeSweep = kairos.inducements.find((i) => i.active);
    const hasTriggerTransition = kairos.trigger.kind !== 'Ninguno';
    const isCandidateMovement =
      kairos.alertState === 'READY' ||
      kairos.alertState === 'CAUTION' ||
      Boolean(activeSweep) ||
      hasTriggerTransition;
    const movementReason =
      kairos.alertState === 'READY'
        ? `Señal READY · ${kairos.trigger.kind}`
        : kairos.alertState === 'CAUTION'
          ? `Señal CAUTION · ${kairos.scenario}`
          : activeSweep
            ? `Sweep ${activeSweep.tier}: ${activeSweep.label}`
            : `Transición de gatillo: ${kairos.trigger.kind}`;

    // 3. Valid closed-candle confirmation guard (READY, no HTF block, valid trigger)
    const confirmation = isValidWatcherConfirmation(kairos);
    if (!confirmation.ok) {
      // If a non-READY movement candidate happened (CAUTION / active sweep / trigger transition),
      // trigger one cached on-demand Order Book read for microstructure context without sending Discord.
      const moveKey = `${mtfSymbol}|${execInterval}|${kairos.lastClosedCandleTime}|${movementReason}`;
      if (
        isCandidateMovement &&
        orderBookIncludeInAi &&
        lastMovementBookKeyRef.current !== moveKey
      ) {
        lastMovementBookKeyRef.current = moveKey;
        void loadOrderBook(orderBookMarket, orderBookGroup, 4000, 'movement', movementReason).then(
          (snap) => {
            recordRadarEntry(
              makeRadar(
                'espera',
                `Movimiento detectado (${movementReason}) — ${confirmation.reason}`,
                {
                  orderBookTriggered: true,
                  orderBookStatus: snap ? 'ok' : 'error',
                },
              ),
              true,
            );
          },
        );
      } else {
        updateWatcherStatus(
          'idle',
          `Vigía activo en ${mtfSymbol} · Esperando confirmación (${confirmation.reason})`,
          stamp,
        );
        recordRadarEntry(makeRadar('espera', confirmation.reason));
      }
      return;
    }

    const baseFormatted = formatKairosDiscordAlert({
      pair: mtfSymbol,
      execInterval,
      session,
      kairos,
      execQuant,
      sourceLabel: mtfExecSourceLabel,
    });

    const decision = shouldEmitKairosAlert(
      dedupRef.current,
      baseFormatted.poiKey,
      kairos.alertState,
      kairos.lastClosedCandleTime,
    );
    if (!decision.emit || watcherInFlightRef.current) {
      recordRadarEntry(makeRadar('espera', decision.reason));
      return;
    }

    markKairosAlertSent(
      dedupRef.current,
      baseFormatted.poiKey,
      kairos.alertState,
      kairos.lastClosedCandleTime,
      kairos.trigger.poiId,
    );
    watcherInFlightRef.current = true;

    updateWatcherStatus(
      'analyzing',
      `Confirmación ${kairos.trigger.kind} (${kairos.trigger.direction}) · Evaluando libro BTC e IA…`,
      stamp,
    );

    const dispatchToDiscord = async (
      aiReviewSnippet:
        | { verdict: 'Confirmar' | 'Observar' | 'Descartar'; summaryText: string }
        | { noAiNotice: string },
      aiVerdictLabel: 'Confirmar' | 'Observar' | 'Descartar' | 'Sin resumen IA',
      logDetailPrefix: string,
    ) => {
      const formattedWithAi = formatKairosDiscordAlert({
        pair: mtfSymbol,
        execInterval,
        session,
        kairos,
        execQuant,
        sourceLabel: mtfExecSourceLabel,
        aiReview: aiReviewSnippet,
      });

      let chartPng: string | undefined;
      let captureWarning: string | undefined;
      const shouldAttachForState =
        attachChartPng &&
        (pngPolicy === 'all' || kairos.alertState === 'READY' || kairos.alertState === 'CAUTION');
      if (shouldAttachForState) {
        const snap = captureActiveChartPngRef.current();
        if (snap.png) {
          chartPng = snap.png;
        } else if (snap.error) {
          captureWarning = snap.error;
        }
      }

      const res = await sendDiscordWebhook({
        title: formattedWithAi.title,
        summary: formattedWithAi.text,
        color: formattedWithAi.color,
        fields: formattedWithAi.fields,
        chartPng,
        auto: true,
        isSimulated: false,
        sourceLabel: mtfExecSourceLabel,
      });

      const extra = captureWarning
        ? ` (sin PNG: ${captureWarning})`
        : res.attachmentError
          ? ` (sin PNG: ${res.attachmentError})`
          : '';
      setWatcherStatus({
        state: 'sent',
        message: `Enviada a Discord (${aiVerdictLabel})${res.imageAttached ? ' + PNG' : ' (solo texto/embed)'}.`,
        updatedAtUtc: stamp,
      });
      pushLog({
        id: `${Date.now()}-ok`,
        timestampUtc: stamp,
        state: kairos.alertState,
        pair: mtfSymbol,
        execTf: execInterval,
        poiKey: formattedWithAi.poiKey,
        status: 'enviada',
        detail: `${logDetailPrefix}${extra}`,
        imageAttached: res.imageAttached,
        aiVerdict: aiVerdictLabel,
      });
    };

    void (async () => {
      // On-demand Order Book read (short 4s cache TTL) ONLY for this confirmed movement event.
      // Never blocks AI review or Discord dispatch if it fails or times out.
      let orderBookForAi: OrderBookSnapshot['summary'] | null = null;
      let orderBookStatus: WatcherRadarEntry['orderBookStatus'] = 'omitido';
      const orderBookTriggered = orderBookIncludeInAi;
      if (orderBookIncludeInAi) {
        const obSnap = await loadOrderBook(
          orderBookMarket,
          orderBookGroup,
          4000,
          'movement',
          movementReason,
        );
        if (obSnap) {
          orderBookForAi = obSnap.summary;
          orderBookStatus = 'ok';
        } else {
          orderBookStatus = 'error';
        }
      }

      if (!aiMasterEnabled) {
        try {
          const detail = 'Solo técnica (Switch maestro IA en OFF)';
          await dispatchToDiscord(
            { noAiNotice: 'Solo técnica (Switch maestro IA en OFF — configuración preservada).' },
            'Sin resumen IA',
            detail,
          );
          recordRadarEntry(
            makeRadar('sin_resumen_ia', detail, {
              aiVerdict: 'Sin resumen IA',
              aiSummaryShort: null,
              orderBookTriggered,
              orderBookStatus,
            }),
            true,
          );
        } catch (sendErr) {
          const sendMsg =
            sendErr instanceof Error ? sendErr.message : 'Error al enviar alerta técnica.';
          setWatcherStatus({ state: 'error', message: sendMsg, updatedAtUtc: stamp });
          recordRadarEntry(
            makeRadar('error', sendMsg, {
              aiVerdict: 'Sin resumen IA',
              orderBookTriggered,
              orderBookStatus,
            }),
            true,
          );
        } finally {
          watcherInFlightRef.current = false;
        }
        return;
      }

      const aiPayload = buildWatcherAiPayload({
        pair: mtfSymbol,
        execInterval,
        sourceLabel: mtfExecSourceLabel,
        session,
        kairos,
        execQuant,
        m5Bias: m5Smc.bias,
        ictContext: execIctContext,
        lastPrice: lastClosedPrice ?? 0,
        orderBook: orderBookForAi,
      });

      try {
        const review = await requestWatcherAiReview(
          aiPayload,
          {
            pair: mtfSymbol,
            execTf: execInterval,
            direction: kairos.trigger.direction,
            closedCandleTime: kairos.lastClosedCandleTime!,
          },
          9500,
        );
        setLastWatcherAiReview(review);
        if (review.aiUsage) setAiUsage(review.aiUsage);

        // Non-blocking fallback: if Gemini failed/timed out and returned fallback=true,
        // never suppress the alert as "Observar" when Solo técnica is active.
        if (review.fallback && review.verdict !== 'Descartar') {
          if (watcherAiFallback === 'send_technical') {
            const detail = `Solo técnica (${review.aiError ? review.aiError.slice(0, 90) : 'timeout / sin IA'})`;
            await dispatchToDiscord(
              { noAiNotice: 'Solo técnica (análisis IA omitido por timeout o indisponibilidad).' },
              'Sin resumen IA',
              detail,
            );
            recordRadarEntry(
              makeRadar('sin_resumen_ia', detail, {
                aiVerdict: 'Sin resumen IA',
                aiSummaryShort: review.summaryText || null,
                orderBookTriggered,
                orderBookStatus,
              }),
              true,
            );
            return;
          }
          const reason = `Fallback IA sin confirmación (${review.reason || 'sin detalle.'})`;
          setWatcherStatus({ state: 'discarded', message: reason, updatedAtUtc: stamp });
          recordRadarEntry(
            makeRadar('observar_ia', reason, {
              aiVerdict: 'Observar',
              aiSummaryShort: review.summaryText || review.reason,
              orderBookTriggered,
              orderBookStatus,
            }),
            true,
          );
          return;
        }

        if (review.verdict === 'Descartar') {
          const reason = `Descartada por IA: ${review.reason || 'sin detalle.'}`;
          setWatcherStatus({ state: 'discarded', message: reason, updatedAtUtc: stamp });
          recordRadarEntry(
            makeRadar('descartada_ia', reason, {
              aiVerdict: 'Descartar',
              aiSummaryShort: review.summaryText || review.reason,
              orderBookTriggered,
              orderBookStatus,
            }),
            true,
          );
          pushLog({
            id: `${Date.now()}-disc`,
            timestampUtc: stamp,
            state: kairos.alertState,
            pair: mtfSymbol,
            execTf: execInterval,
            poiKey: baseFormatted.poiKey,
            status: 'suprimida',
            detail: reason,
            imageAttached: false,
            aiVerdict: 'Descartar',
          });
          return;
        }

        if (review.verdict === 'Observar') {
          const reason = `Dictamen IA Observar: ${review.reason || 'esperando confirmación extra.'}`;
          setWatcherStatus({ state: 'discarded', message: reason, updatedAtUtc: stamp });
          recordRadarEntry(
            makeRadar('observar_ia', reason, {
              aiVerdict: 'Observar',
              aiSummaryShort: review.summaryText || review.reason,
              orderBookTriggered,
              orderBookStatus,
            }),
            true,
          );
          pushLog({
            id: `${Date.now()}-obs`,
            timestampUtc: stamp,
            state: kairos.alertState,
            pair: mtfSymbol,
            execTf: execInterval,
            poiKey: baseFormatted.poiKey,
            status: 'suprimida',
            detail: reason,
            imageAttached: false,
            aiVerdict: 'Observar',
          });
          return;
        }

        await dispatchToDiscord(
          { verdict: review.verdict, summaryText: review.summaryText },
          'Confirmar',
          `IA Confirmar: ${review.reason || decision.reason}`,
        );
        recordRadarEntry(
          makeRadar('enviada', `IA Confirmar: ${review.reason || decision.reason}`, {
            aiVerdict: 'Confirmar',
            aiSummaryShort: review.summaryText || review.reason,
            orderBookTriggered,
            orderBookStatus,
          }),
          true,
        );
      } catch (aiErr) {
        const errMsg =
          aiErr instanceof Error ? aiErr.message : 'No se pudo completar el análisis IA.';
        if (watcherAiFallback === 'send_technical') {
          try {
            const detail = `Fallback técnico (falló IA: ${errMsg.slice(0, 100)})`;
            await dispatchToDiscord(
              { noAiNotice: 'Sin resumen IA (análisis automático no disponible).' },
              'Sin resumen IA',
              detail,
            );
            recordRadarEntry(
              makeRadar('sin_resumen_ia', detail, {
                aiVerdict: 'Sin resumen IA',
                aiSummaryShort: null,
                orderBookTriggered,
                orderBookStatus,
              }),
              true,
            );
          } catch (sendErr) {
            const sendMsg =
              sendErr instanceof Error ? sendErr.message : 'Error al enviar alerta técnica.';
            setWatcherStatus({ state: 'error', message: sendMsg, updatedAtUtc: stamp });
            recordRadarEntry(
              makeRadar('error', sendMsg, {
                aiVerdict: 'Sin resumen IA',
                orderBookTriggered,
                orderBookStatus,
              }),
              true,
            );
            pushLog({
              id: `${Date.now()}-err`,
              timestampUtc: stamp,
              state: kairos.alertState,
              pair: mtfSymbol,
              execTf: execInterval,
              poiKey: baseFormatted.poiKey,
              status: 'error',
              detail: sendMsg,
              imageAttached: false,
              aiVerdict: 'Sin resumen IA',
            });
          }
        } else {
          const detail = `Envío bloqueado (falló IA): ${errMsg}`;
          setWatcherStatus({
            state: 'error',
            message: detail,
            updatedAtUtc: stamp,
          });
          recordRadarEntry(
            makeRadar('error', detail, {
              orderBookTriggered,
              orderBookStatus,
            }),
            true,
          );
          pushLog({
            id: `${Date.now()}-aierr`,
            timestampUtc: stamp,
            state: kairos.alertState,
            pair: mtfSymbol,
            execTf: execInterval,
            poiKey: baseFormatted.poiKey,
            status: 'error',
            detail,
            imageAttached: false,
          });
        }
      } finally {
        watcherInFlightRef.current = false;
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    autoAlertsEnabled,
    aiMasterEnabled,
    watcherAiFallback,
    orderBookIncludeInAi,
    orderBookMarket,
    orderBookGroup,
    isMtfSimulated,
    execFeed?.fetchedAt,
    attachChartPng,
    pngPolicy,
    kairos.lastClosedCandleTime,
    kairos.alertState,
    kairos.htfBlocked,
    kairos.dominantInducementTier,
    kairos.trigger.confirmed,
    kairos.trigger.kind,
    kairos.trigger.direction,
    kairos.trigger.poiId,
    execCandles.length,
    mtfSymbol,
    execInterval,
    mtfExecSourceLabel,
    sessionKey,
    updateWatcherStatus,
    recordRadarEntry,
    loadOrderBook,
    pushLog,
  ]);

  const handleSendTestAlert = useCallback(async () => {
    setSendingTestAlert(true);
    setTestAlertFeedback(null);
    const formatted = formatKairosDiscordAlert({
      pair: mtfSymbol,
      execInterval,
      session,
      kairos,
      execQuant,
      sourceLabel: mtfExecSourceLabel,
      isTest: true,
    });
    const stamp = new Date().toLocaleTimeString('es-ES', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      timeZone: 'UTC',
    });

    let chartPng: string | undefined;
    let captureWarning: string | undefined;
    if (attachChartPng && !isMtfSimulated) {
      const snap = captureActiveChartPng();
      if (snap.png) {
        chartPng = snap.png;
      } else if (snap.error) {
        captureWarning = snap.error;
      }
    }

    try {
      const res = await sendDiscordWebhook({
        title: formatted.title,
        summary: formatted.text,
        color: formatted.color,
        fields: formatted.fields,
        chartPng,
        auto: false,
        isSimulated: isMtfSimulated,
        sourceLabel: mtfExecSourceLabel,
      });
      const notes: string[] = [];
      if (res.imageAttached) notes.push('con captura PNG adjunta');
      if (isMtfSimulated) notes.push('feed simulado (auto-alertas deshabilitadas)');
      else if (captureWarning) notes.push(`sin PNG (${captureWarning})`);
      else if (res.attachmentError) notes.push(`sin PNG (${res.attachmentError})`);

      const detail = `Prueba Kairos enviada${notes.length ? ` — ${notes.join(' · ')}` : ''}.`;
      setTestAlertFeedback({ type: 'ok', text: detail });
      pushLog({
        id: `${Date.now()}-test`,
        timestampUtc: stamp,
        state: kairos.alertState,
        pair: mtfSymbol,
        execTf: execInterval,
        poiKey: formatted.poiKey,
        status: 'prueba',
        detail,
        imageAttached: res.imageAttached,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'No se pudo enviar la prueba a Discord.';
      setTestAlertFeedback({ type: 'error', text: msg });
      pushLog({
        id: `${Date.now()}-test-err`,
        timestampUtc: stamp,
        state: kairos.alertState,
        pair: mtfSymbol,
        execTf: execInterval,
        poiKey: formatted.poiKey,
        status: 'error',
        detail: msg,
        imageAttached: false,
      });
    } finally {
      setSendingTestAlert(false);
    }
  }, [
    mtfSymbol,
    execInterval,
    mtfExecSourceLabel,
    isMtfSimulated,
    attachChartPng,
    captureActiveChartPng,
    session,
    kairos,
    execQuant,
    pushLog,
  ]);

  const handleSendMtfReport = useCallback(
    async (payload: MtfReportSendRequest): Promise<MtfReportSendResult> => {
      const stamp = new Date().toLocaleTimeString('es-ES', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        timeZone: 'UTC',
      });

      let chartPng: string | undefined;
      let snapshotBytes: number | undefined;
      let snapshotOrigin: 'canvas' | 'offscreen' | undefined;
      let snapshotWarnings: string[] | undefined;
      let snapshotError: string | undefined;

      if (attachChartPng && !isMtfSimulated) {
        const snap = captureActiveChartPng();
        if (snap.png) {
          chartPng = snap.png;
          snapshotBytes = snap.bytes;
          snapshotOrigin = snap.origin;
          snapshotWarnings = snap.warnings;
        } else {
          snapshotError = snap.error || 'No se pudo generar la captura PNG.';
        }
      }

      try {
        const res = await sendDiscordWebhook({
          title: payload.title,
          summary: payload.summary,
          report: payload.report,
          color: payload.color,
          fields: payload.fields,
          chartPng,
          auto: false,
          isSimulated: isMtfSimulated,
          sourceLabel: mtfExecSourceLabel,
        });

        const modeLabel = payload.mode === 'full' ? 'Reporte interno M5/M1' : 'Alerta compacta Kairos';
        const imgNote = res.imageAttached
          ? 'con PNG adjunto'
          : snapshotError
            ? `sin PNG (${snapshotError})`
            : res.attachmentError
              ? `sin PNG (${res.attachmentError})`
              : 'solo texto';

        pushLog({
          id: `${Date.now()}-mtf-manual`,
          timestampUtc: stamp,
          state: kairos.alertState,
          pair: mtfSymbol,
          execTf: execInterval,
          poiKey: payload.poiKey,
          status: 'enviada',
          detail: `${modeLabel} enviado — ${imgNote}.`,
          imageAttached: res.imageAttached,
        });

        return {
          ok: true,
          imageAttached: res.imageAttached,
          snapshotBytes,
          snapshotOrigin,
          snapshotWarnings,
          snapshotError,
          attachmentError: res.attachmentError,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'No se pudo enviar el reporte a Discord.';
        pushLog({
          id: `${Date.now()}-mtf-manual-err`,
          timestampUtc: stamp,
          state: kairos.alertState,
          pair: mtfSymbol,
          execTf: execInterval,
          poiKey: payload.poiKey,
          status: 'error',
          detail: msg,
          imageAttached: false,
        });
        return {
          ok: false,
          imageAttached: false,
          snapshotBytes,
          snapshotOrigin,
          snapshotWarnings,
          snapshotError,
          error: msg,
        };
      }
    },
    [
      attachChartPng,
      isMtfSimulated,
      captureActiveChartPng,
      mtfExecSourceLabel,
      kairos.alertState,
      mtfSymbol,
      execInterval,
      pushLog,
    ],
  );

  const lastPrice = btcCandles[btcCandles.length - 1]?.close ?? 0;
  const prevRefPrice =
    btcCandles.length > 20 ? btcCandles[btcCandles.length - 21].close : btcCandles[0]?.open ?? 0;
  const priceChangePct =
    prevRefPrice > 0 ? ((lastPrice - prevRefPrice) / prevRefPrice) * 100 : 0;

  const btcSourceLabel =
    btcFeed?.source === 'binance'
      ? 'Binance en vivo'
      : 'Datos simulados (fallback)';
  const dxySourceLabel =
    dxyFeed?.source === 'yahoo'
      ? 'Yahoo Finance en vivo'
      : 'Serie simulada correlacionada';

  const hasFallbackNotice =
    btcFeed?.source === 'simulated' || dxyFeed?.source === 'simulated';

  const handleToggleOverlay = (key: keyof ChartOverlays) => {
    setOverlays((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleQuickCopyDiscord = async () => {
    const text =
      aiMode === 'mtf'
        ? formatKairosDiscordAlert({
            pair: mtfSymbol,
            execInterval,
            session,
            kairos,
            execQuant,
            sourceLabel: mtfExecSourceLabel,
          }).text
        : buildDiscordSummary({
            timeframe,
            btcPrice: lastPrice,
            session,
            smc,
            dxyFilter,
            backtest,
            aiReport: aiReport || undefined,
            sourceLabel: btcSourceLabel,
          }).text;
    try {
      await navigator.clipboard.writeText(text);
      setQuickCopied(true);
      setTimeout(() => setQuickCopied(false), 1800);
    } catch {
      setView('ai');
    }
  };

  const activeLiquidity = smc.liquidity.slice(0, 4);
  const activeFvgs = smc.fvgs.filter((f) => f.mitigation !== 'mitigated').slice(-4).reverse();
  const activeObs = smc.orderBlocks.filter((o) => !o.mitigated).slice(-3).reverse();

  const biasTextClass =
    smc.bias === 'alcista'
      ? 'text-emerald-400'
      : smc.bias === 'bajista'
        ? 'text-rose-400'
        : 'text-amber-400';

  const dxyAlignClass =
    dxyFilter.alignment === 'confluencia_alcista' || dxyFilter.alignment === 'divergencia_alcista'
      ? 'text-emerald-400'
      : dxyFilter.alignment === 'confluencia_bajista' || dxyFilter.alignment === 'divergencia_bajista'
        ? 'text-rose-400'
        : 'text-slate-300';

  if (!authenticated || servicePaused) {
    return (
      <AccessGate
        loading={authLoading}
        setupNeeded={authSetupNeeded}
        paused={servicePaused}
        source={authSource}
        error={authError}
        onAuthenticated={(source, paused) => {
          setAuthSource(source);
          setAuthSetupNeeded(false);
          setServicePaused(paused);
          setAuthenticated(true);
          setAuthError(null);
        }}
        onRetryStatus={() => void refreshAuthStatus()}
        onSwitchToSetup={() => setAuthSetupNeeded(true)}
      />
    );
  }

  return (
    <div className="min-h-screen flex flex-col bg-[#07080D] text-[#E5E9F0]">
      {/* Strict 3-zone Top Bar */}
      <header className="sticky top-0 z-30 border-b border-slate-800/80 bg-[#07080D]/95 backdrop-blur-md">
        <div className="max-w-[1440px] mx-auto px-4 md:px-6 h-14 flex items-center justify-between gap-6">
          <button
            type="button"
            onClick={() => setView('radar')}
            className="font-[var(--font-display)] text-lg font-bold tracking-tight text-slate-100 whitespace-nowrap shrink-0 cursor-pointer flex items-center gap-1.5"
          >
            <span>Meridian</span>
            <span className="text-[#00F5D4] drop-shadow-[0_0_8px_rgba(0,245,212,0.45)]">SMC</span>
          </button>

          <nav className="hidden sm:flex items-center gap-4 lg:gap-6" aria-label="Navegación principal">
            {NAV_ITEMS.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setView(item.id)}
                className={`inline-flex items-center gap-1.5 text-sm font-medium whitespace-nowrap shrink-0 py-1 border-b-2 transition-colors cursor-pointer ${
                  view === item.id
                    ? 'border-[#00F5D4] text-[#00F5D4]'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <span>{item.label}</span>
                {item.id === 'console' && consoleErrorCount > 0 && (
                  <span className="inline-flex items-center justify-center rounded-full bg-[#FF2E88] px-1.5 text-[10px] font-mono font-bold text-white leading-4 shadow-[0_0_10px_rgba(255,46,136,0.45)]">
                    {consoleErrorCount > 99 ? '99+' : consoleErrorCount}
                  </span>
                )}
              </button>
            ))}
          </nav>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setView('apis')}
              title={`Cuenta Deriv ${derivAccountProfile.accountMode.toUpperCase()} (${getActiveAccountId(derivAccountProfile) || 'sin Account ID'}) — clic para gestionar`}
              className={`inline-flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs font-mono font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                derivAccountProfile.accountMode === 'real'
                  ? 'border-[#FF2E88]/70 bg-[#FF2E88]/20 text-[#FF9BC4] hover:bg-[#FF2E88]/30 shadow-[0_0_14px_rgba(255,46,136,0.18)]'
                  : 'border-[#00F5D4]/65 bg-[#00F5D4]/15 text-[#00F5D4] hover:bg-[#00F5D4]/25 shadow-[0_0_14px_rgba(0,245,212,0.15)]'
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  derivAccountProfile.accountMode === 'real'
                    ? 'bg-[#FF2E88] animate-pulse'
                    : 'bg-[#00F5D4]'
                }`}
              />
              <span>{derivAccountProfile.accountMode === 'real' ? 'REAL' : 'DEMO'}</span>
              <span className="font-semibold text-slate-100 tabular-nums border-l border-white/20 pl-2">
                {derivTrading.balance !== null
                  ? formatDerivMoney(derivTrading.balance, derivTrading.currency || 'USD')
                  : 'Sin saldo'}
              </span>
            </button>
            <button
              type="button"
              onClick={() => {
                void loadData(timeframe);
                void loadMtf(mtfSymbol, execInterval);
              }}
              disabled={loading || mtfLoading}
              className="btn-neon-primary inline-flex items-center gap-2 px-3.5 py-2 text-xs font-bold rounded-lg disabled:opacity-65 transition-all whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading || mtfLoading ? 'animate-spin' : ''}`} />
              <span className="hidden md:inline">Actualizar</span>
            </button>
            {authSource !== 'none' && (
              <button
                type="button"
                onClick={() => void handleLockApp()}
                title="Bloquear sesión personal"
                aria-label="Bloquear sesión personal"
                className="inline-flex items-center justify-center p-2 rounded-lg border border-slate-800 bg-[#0E1118] hover:bg-slate-800 text-slate-300 hover:text-slate-100 transition-colors cursor-pointer"
              >
                <Lock className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Mobile navigation row */}
        <nav
          className="sm:hidden flex items-center gap-1 px-4 pb-2 overflow-x-auto"
          aria-label="Navegación móvil"
        >
          {NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setView(item.id)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                view === item.id
                  ? 'bg-[#00F5D4]/15 border border-[#00F5D4]/50 text-[#00F5D4]'
                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
              }`}
            >
              <span>{item.label}</span>
              {item.id === 'console' && consoleErrorCount > 0 && (
                <span className="inline-flex items-center justify-center rounded-full bg-[#FF2E88] px-1.5 text-[10px] font-mono font-bold text-white leading-4">
                  {consoleErrorCount > 99 ? '99+' : consoleErrorCount}
                </span>
              )}
            </button>
          ))}
        </nav>
      </header>

      <main className="flex-1 w-full max-w-[1440px] mx-auto px-4 md:px-6 py-5 space-y-5">
        {loadError && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-200 flex items-center justify-between gap-4">
            <span>{loadError}</span>
            <button
              type="button"
              onClick={() => void loadData(timeframe)}
              className="underline hover:text-white whitespace-nowrap cursor-pointer"
            >
              Reintentar
            </button>
          </div>
        )}

        {hasFallbackNotice && !loading && view !== 'mtf' && view !== 'export' && view !== 'radar' && (
          <div className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200 flex flex-wrap items-center justify-between gap-2">
            <span>
              {[btcFeed?.notice, dxyFeed?.notice].filter(Boolean).join(' ')}
            </span>
            <button
              type="button"
              onClick={() => void loadData(timeframe)}
              className="font-medium underline hover:text-white whitespace-nowrap cursor-pointer"
            >
              Reintentar conexión en vivo
            </button>
          </div>
        )}

        {view === 'terminal' && (
          <>
            <QuickTradePanel
              symbol={mtfSymbol}
              accountProfile={derivAccountProfile}
              connected={derivConnection?.status === 'ok' || derivTrading.authorized}
              authorized={derivTrading.authorized}
              balance={derivTrading.balance}
              currency={derivTrading.currency}
              loginid={derivTrading.loginid}
              openPositions={derivTrading.openPositions}
              riskConfig={derivRiskConfig}
              onChangeRiskConfig={handleChangeDerivRiskConfig}
              onGoToApis={() => setView('apis')}
              capitalRiskConfig={capitalRiskConfig}
              latestSignal={entryConfirmations.latestSignal}
              aiUsage={aiUsage}
              aiMasterEnabled={aiMasterEnabled}
              onAiUsageUpdate={setAiUsage}
            />
            {/* Workspace Toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex flex-wrap items-center gap-3">
                <div
                  className="flex items-center gap-1 p-1 rounded-lg bg-[#151924] border border-slate-800/90"
                  role="group"
                  aria-label="Temporalidad"
                >
                  {TIMEFRAMES.map((tf) => (
                    <button
                      key={tf}
                      type="button"
                      onClick={() => setTimeframe(tf)}
                      className={`px-3 py-1 text-xs font-mono rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        timeframe === tf
                          ? 'bg-[#00F5D4] text-[#05070B] font-bold shadow-[0_0_12px_rgba(0,245,212,0.35)]'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {tf}
                    </button>
                  ))}
                </div>

                <div
                  className="flex flex-wrap items-center gap-1.5"
                  role="group"
                  aria-label="Capas SMC"
                >
                  {(
                    [
                      ['eqhl', 'EQH / EQL'],
                      ['fvg', 'FVG'],
                      ['ob', 'OB'],
                      ['structure', 'BOS / CHoCH'],
                      ['kairos', 'Kairos (AH/DO)'],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => handleToggleOverlay(key)}
                      className={`px-2.5 py-1.5 text-xs rounded-md border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        overlays[key]
                          ? 'border-slate-600 bg-slate-800/90 text-slate-100'
                          : 'border-slate-800/80 bg-transparent text-slate-500 hover:text-slate-300'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center gap-2 text-xs text-slate-400 font-mono tabular-nums whitespace-nowrap">
                <span>{session.utcTimeString}</span>
                {btcFeed?.fetchedAt && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-sans text-slate-500">
                      Actualizado{' '}
                      {new Date(btcFeed.fetchedAt).toLocaleTimeString('es-ES', {
                        hour: '2-digit',
                        minute: '2-digit',
                        timeZone: 'UTC',
                      })}{' '}
                      UTC
                    </span>
                  </>
                )}
              </div>
            </div>

            {/* 4-column Institutional KPI Strip */}
            <section
              aria-label="Métricas principales"
              className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 rounded-xl border border-slate-800/80 bg-[#0E1118] divide-y sm:divide-y-0 sm:divide-x divide-slate-800/70"
            >
              <div className="p-4">
                <p className="text-xs text-slate-400">BTCUSDT · Precio actual</p>
                <div className="mt-1 flex items-baseline gap-2.5 tabular-nums">
                  <span className="font-mono text-2xl font-semibold text-slate-100">
                    {lastPrice > 0 ? `$${formatPrice(lastPrice)}` : '—'}
                  </span>
                  <span
                    className={`font-mono text-xs font-medium ${
                      priceChangePct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                    }`}
                  >
                    {priceChangePct >= 0 ? '+' : ''}
                    {priceChangePct.toFixed(2)}%
                  </span>
                </div>
                <p className="mt-1 text-[11px] text-slate-500 font-mono tabular-nums">
                  ATR(14): ${formatPrice(smc.atr)} · {btcCandles.length} velas
                </p>
              </div>

              <div className="p-4">
                <p className="text-xs text-slate-400">Sesión UTC</p>
                <div className="mt-1 flex items-baseline justify-between gap-2">
                  <span className="font-[var(--font-display)] text-lg font-semibold text-slate-100 truncate">
                    {session.shortName}
                  </span>
                  <span className="font-mono text-xs tabular-nums text-slate-400 whitespace-nowrap">
                    -{formatRemaining(session.minutesRemaining)}
                  </span>
                </div>
                <p
                  className={`mt-1 text-[11px] font-medium ${
                    session.isKillzone ? 'text-amber-400' : 'text-slate-500'
                  }`}
                >
                  {session.isKillzone ? session.killzoneLabel : session.windowUtc}
                </p>
              </div>

              <div className="p-4">
                <p className="text-xs text-slate-400">Estructura SMC</p>
                <div className="mt-1 flex items-baseline gap-2.5">
                  <span className={`font-[var(--font-display)] text-lg font-semibold capitalize ${biasTextClass}`}>
                    {smc.bias}
                  </span>
                  {smc.lastStructure && (
                    <span className="font-mono text-xs text-slate-400 tabular-nums">
                      {smc.lastStructure.kind} {smc.lastStructure.direction === 'bullish' ? '↑' : '↓'}
                    </span>
                  )}
                </div>
                <p className="mt-1 text-[11px] text-slate-500 font-mono tabular-nums">
                  {activeLiquidity.length} liquidez · {activeFvgs.length} FVG activos
                </p>
              </div>

              <div className="p-4">
                <p className="text-xs text-slate-400">Filtro macro DXY</p>
                <div className="mt-1 flex items-baseline gap-2.5 tabular-nums">
                  <span className="font-mono text-lg font-semibold text-slate-100">
                    {dxyFilter.dxyPrice > 0 ? dxyFilter.dxyPrice.toFixed(3) : '—'}
                  </span>
                  <span className="font-mono text-xs text-slate-400">
                    r = {dxyFilter.correlation > 0 ? '+' : ''}
                    {dxyFilter.correlation.toFixed(2)}
                  </span>
                </div>
                <p className={`mt-1 text-[11px] font-medium ${dxyAlignClass}`}>
                  {dxyFilter.label}
                </p>
              </div>
            </section>

            {/* Primary Chart + Side Panel */}
            <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
              <div className="xl:col-span-8 space-y-5">
                {loading && btcCandles.length === 0 ? (
                  <div className="h-[460px] rounded-xl border border-slate-800/80 bg-[#0E1118] animate-pulse" />
                ) : (
                  <BtcChart
                    candles={btcCandles}
                    smc={smc}
                    overlays={overlays}
                    kairosLevels={terminalKairosLevels}
                    timeframe={timeframe}
                    sourceLabel={btcSourceLabel}
                    isSimulated={btcFeed?.source === 'simulated'}
                  />
                )}

                {loading && dxyCandles.length === 0 ? (
                  <div className="h-[260px] rounded-xl border border-slate-800/80 bg-[#0E1118] animate-pulse" />
                ) : (
                  <DxyChart
                    candles={dxyCandles}
                    dxyFilter={dxyFilter}
                    timeframe={timeframe}
                    sourceLabel={dxySourceLabel}
                    isSimulated={dxyFeed?.source === 'simulated'}
                  />
                )}
              </div>

              {/* Unified Institutional Side Panel */}
              <aside className="xl:col-span-4 rounded-xl border border-slate-800/80 bg-[#0E1118] divide-y divide-slate-800/70">
                {/* Session timeline */}
                <div className="p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
                      Reloj de sesiones UTC
                    </h3>
                    <span className="text-[11px] text-slate-400">
                      {session.isKillzone ? 'Killzone activa' : 'Fuera de KZ'}
                    </span>
                  </div>
                  <SessionBar session={session} />
                  <p className="text-xs text-slate-400 leading-relaxed">
                    {session.description}
                  </p>
                </div>

                {/* Liquidity EQH / EQL */}
                <div className="p-4 space-y-2.5">
                  <h3 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
                    Liquidez clave (EQH / EQL)
                  </h3>
                  {activeLiquidity.length === 0 ? (
                    <p className="text-xs text-slate-500">
                      Sin pools de liquidez iguales detectados en este rango.
                    </p>
                  ) : (
                    <div className="divide-y divide-slate-800/50">
                      {activeLiquidity.map((lvl) => (
                        <div
                          key={lvl.id}
                          className="flex items-center justify-between py-1.5 text-xs tabular-nums"
                        >
                          <div className="flex items-center gap-2">
                            <span className="font-mono font-semibold text-amber-400">
                              {lvl.type}
                            </span>
                            <span className="text-slate-500">
                              {lvl.touches} toques
                            </span>
                          </div>
                          <div className="flex items-center gap-2.5">
                            <span className="text-[11px] text-slate-500">
                              {lvl.swept ? 'Barrida' : 'Vigente'}
                            </span>
                            <span className="font-mono text-slate-200">
                              ${formatPrice(lvl.price)}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Active FVGs */}
                <div className="p-4 space-y-2.5">
                  <h3 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
                    Fair Value Gaps activos
                  </h3>
                  {activeFvgs.length === 0 ? (
                    <p className="text-xs text-slate-500">
                      Todos los FVG recientes han sido mitigados.
                    </p>
                  ) : (
                    <div className="divide-y divide-slate-800/50">
                      {activeFvgs.map((fvg) => (
                        <div
                          key={fvg.id}
                          className="flex items-center justify-between py-1.5 text-xs tabular-nums"
                        >
                          <div>
                            <span
                              className={`font-medium ${
                                fvg.direction === 'bullish'
                                  ? 'text-emerald-400'
                                  : 'text-rose-400'
                              }`}
                            >
                              {fvg.direction === 'bullish' ? 'FVG Alcista' : 'FVG Bajista'}
                            </span>
                            <span className="text-slate-500 ml-2 font-mono text-[11px]">
                              {fvg.sizePct.toFixed(2)}%
                            </span>
                          </div>
                          <div className="text-right font-mono text-slate-300">
                            ${formatPrice(fvg.bottom)} – ${formatPrice(fvg.top)}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Active Order Blocks */}
                <div className="p-4 space-y-2.5">
                  <h3 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
                    Order Blocks vigentes
                  </h3>
                  {activeObs.length === 0 ? (
                    <p className="text-xs text-slate-500">
                      Sin Order Blocks sin mitigar cerca del precio.
                    </p>
                  ) : (
                    <div className="divide-y divide-slate-800/50">
                      {activeObs.map((ob) => (
                        <div
                          key={ob.id}
                          className="flex items-center justify-between py-1.5 text-xs tabular-nums"
                        >
                          <span
                            className={`font-medium ${
                              ob.direction === 'bullish' ? 'text-blue-400' : 'text-rose-400'
                            }`}
                          >
                            {ob.direction === 'bullish' ? 'OB Demanda' : 'OB Oferta'}
                          </span>
                          <span className="font-mono text-slate-300">
                            ${formatPrice(ob.bottom)} – ${formatPrice(ob.top)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Compact Backtest Summary */}
                <div className="p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
                      Backtest {backtestMode === 'CANDLE_CLOSE' ? 'Cierre Vela' : backtestMode === 'ZONE_CLOSE' ? 'Cierre Zona' : backtestMode === 'TRANSITION' ? 'Transición' : 'FVG'} (1:{backtest.rr})
                    </h3>
                    <button
                      type="button"
                      onClick={() => setView('backtest')}
                      className="text-xs text-blue-400 hover:text-blue-300 cursor-pointer"
                    >
                      Ver detalle
                    </button>
                  </div>

                  <div className="grid grid-cols-4 gap-2 text-center font-mono tabular-nums">
                    <div>
                      <p className="text-[10px] font-sans text-slate-500">Wins</p>
                      <p className="text-sm font-semibold text-emerald-400">{backtest.wins}</p>
                    </div>
                    <div>
                      <p className="text-[10px] font-sans text-slate-500">Losses</p>
                      <p className="text-sm font-semibold text-rose-400">{backtest.losses}</p>
                    </div>
                    <div>
                      <p className="text-[10px] font-sans text-slate-500">Open</p>
                      <p className="text-sm font-semibold text-amber-400">{backtest.open}</p>
                    </div>
                    <div>
                      <p className="text-[10px] font-sans text-slate-500">WR %</p>
                      <p className="text-sm font-semibold text-slate-100">
                        {backtest.winRate.toFixed(0)}%
                      </p>
                    </div>
                  </div>
                </div>

                {/* Quick Actions */}
                <div className="p-4 flex flex-col gap-2.5">
                  <button
                    type="button"
                    onClick={() => setView('ai')}
                    className="w-full inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-medium rounded-lg btn-neon-primary transition-colors cursor-pointer"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    Abrir analista IA SMC/ICT
                  </button>
                  <button
                    type="button"
                    onClick={handleQuickCopyDiscord}
                    className="w-full inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-medium rounded-lg border border-slate-700 bg-[#151924] hover:bg-slate-800 text-slate-200 transition-colors cursor-pointer"
                  >
                    {quickCopied ? (
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    {quickCopied ? 'Informe copiado' : 'Copiar informe Discord'}
                  </button>
                </div>
              </aside>
            </div>
          </>
        )}

        {view === 'mtf' && (
          <MtfSniperPanel
            symbol={mtfSymbol}
            execInterval={execInterval}
            onChangeSymbol={setMtfSymbol}
            onChangeExecInterval={setExecInterval}
            m5Feed={m5Feed}
            execFeed={execFeed}
            m5Smc={m5Smc}
            execSmc={execSmc}
            m5Quant={m5Quant}
            execQuant={execQuant}
            zones={mtfZones}
            verdict={mtfVerdict}
            kairos={kairos}
            ictContext={execIctContext}
            session={session}
            serverStatus={serverStatus}
            loading={mtfLoading}
            isSimulated={isMtfSimulated}
            m5ChartRef={m5ChartRef}
            execChartRef={execChartRef}
            autoAlertsEnabled={autoAlertsEnabled}
            onToggleAutoAlerts={setAutoAlertsEnabled}
            attachChartPng={attachChartPng}
            onToggleAttachChartPng={setAttachChartPng}
            alertLog={alertLog}
            sendingTestAlert={sendingTestAlert}
            testAlertFeedback={testAlertFeedback}
            onSendTestAlert={() => void handleSendTestAlert()}
            onSendMtfReport={handleSendMtfReport}
            onCaptureSnapshot={captureActiveChartPng}
            onRefresh={() => void loadMtf(mtfSymbol, execInterval)}
            onAnalyzeWithAi={() => {
              setAiMode('mtf');
              setView('ai');
            }}
          />
        )}

        {view === 'orderbook' && (
          <OrderBookPanel
            market={orderBookMarket}
            onChangeMarket={setOrderBookMarket}
            group={orderBookGroup}
            onChangeGroup={setOrderBookGroup}
            pollMs={orderBookPollMs}
            onChangePollMs={setOrderBookPollMs}
            includeInAi={orderBookIncludeInAi}
            onToggleIncludeInAi={setOrderBookIncludeInAi}
            snapshot={orderBookSnapshot?.market === orderBookMarket ? orderBookSnapshot : null}
            error={orderBookError}
            loading={orderBookLoading}
            onRefresh={() => void loadOrderBook(orderBookMarket, orderBookGroup, 2000)}
          />
        )}

        {view === 'radar' && (
          <>
          <QuickTradePanel
            symbol={mtfSymbol}
            accountProfile={derivAccountProfile}
            connected={derivConnection?.status === 'ok' || derivTrading.authorized}
            authorized={derivTrading.authorized}
            balance={derivTrading.balance}
            currency={derivTrading.currency}
            loginid={derivTrading.loginid}
            openPositions={derivTrading.openPositions}
            riskConfig={derivRiskConfig}
            onChangeRiskConfig={handleChangeDerivRiskConfig}
            onGoToApis={() => setView('apis')}
            capitalRiskConfig={capitalRiskConfig}
            latestSignal={entryConfirmations.latestSignal}
          />
          <BotRadarPanel
            symbol={mtfSymbol}
            execInterval={execInterval}
            isBtcPair={isBtcWatcherPair(mtfSymbol)}
            isSimulated={isMtfSimulated}
            sourceLabel={mtfExecSourceLabel}
            fetchedAt={execFeed?.fetchedAt}
            autoAlertsEnabled={autoAlertsEnabled}
            onToggleAutoAlerts={setAutoAlertsEnabled}
            watcherStatus={watcherStatus}
            watcherAiFallback={watcherAiFallback}
            onChangeWatcherAiFallback={setWatcherAiFallback}
            lastWatcherAiReview={lastWatcherAiReview}
            session={session}
            kairos={kairos}
            execQuant={execQuant}
            lastClosedPrice={
              execCandles.length >= 2
                ? execCandles[execCandles.length - 2].close
                : execCandles.length === 1
                  ? execCandles[0].close
                  : null
            }
            radarLatest={radarHistory[0] ?? null}
            radarHistory={radarHistory}
            alertLog={alertLog}
            orderBookMarket={orderBookMarket}
            orderBookIncludeInAi={orderBookIncludeInAi}
            onToggleOrderBookIncludeInAi={setOrderBookIncludeInAi}
            orderBookSnapshot={orderBookSnapshot?.market === orderBookMarket ? orderBookSnapshot : null}
            orderBookError={orderBookError}
            orderBookLoading={orderBookLoading}
            onCheckOrderBook={() =>
              void loadOrderBook(
                orderBookMarket,
                orderBookGroup,
                2000,
                'manual',
                'Consulta manual desde Radar Bot',
              )
            }
            onRefreshFeed={() => void loadMtf(mtfSymbol, execInterval)}
            feedLoading={mtfLoading}
            onSendTestAlert={() => void handleSendTestAlert()}
            sendingTestAlert={sendingTestAlert}
            testAlertFeedback={testAlertFeedback}
            onOpenOrderBookTab={() => setView('orderbook')}
            orderFlowSummary={orderFlowSummary}
            orderFlowServerSynced={Boolean(
              serverOrderFlowSummary &&
                serverOrderFlowSummary.symbol === mtfSymbol &&
                serverOrderFlowSummary.execTf === execInterval,
            )}
            onRequestAiSummary={() => void handleRadarRequestAiSummary()}
            aiSummaryLoading={radarAiLoading}
            onSendSummaryToDiscord={() => void handleRadarSendSummaryDiscord()}
            sendingSummaryDiscord={radarDiscordSending}
            aiSummaryFeedback={radarAiFeedback}
            latestConfirmation={entryConfirmations.latestSignal}
            confirmationHistory={confirmationHistory}
            fallbackCandles={execCandles}
            onSendConfirmationEmbed={(sig) => void handleSendConfirmationEmbed(sig)}
            sendingConfirmationId={sendingConfirmationId}
            confirmationFeedback={confirmationFeedback}
            capitalRiskSummary={capitalRiskSummary}
            capitalRiskConfig={capitalRiskConfig}
            onChangeCapitalRiskConfig={handleChangeCapitalRiskConfig}
            capitalRiskServerSynced={Boolean(serverCapitalRiskSummary)}
            onExportCapitalRiskDiscord={(unit) => void handleExportCapitalRiskDiscord(unit)}
            capitalRiskExporting={capitalRiskExporting}
            capitalRiskExportFeedback={capitalRiskExportFeedback}
            aiMasterEnabled={aiMasterEnabled}
            onToggleAiMaster={handleToggleAiMaster}
            aiUsage={aiUsage}
            serverStatus={serverStatus}
            derivConnection={derivConnection}
            preferBinanceBackup={preferBinanceBackup}
            onTogglePreferBinanceBackup={handleTogglePreferBinanceBackup}
            onUpdateDerivCredentials={handleUpdateDerivCredentials}
            softFilterConfig={softFilterConfig}
            onChangeSoftFilterConfig={handleChangeSoftFilterConfig}
            orderFlowAuditHistory={combinedOrderFlowAudit}
            onRefreshOrderFlowAudit={() => void refreshOrderFlowAudit()}
            orderFlowAuditLoading={orderFlowAuditLoading}
          />
          </>
        )}

        {view === 'auditoria' && (
          <QuantAuditPanel
            ledger={auditLedger}
            report={quantAuditReport}
            timeframeFilter={auditTimeframeFilter}
            outcomeFilter={auditOutcomeFilter}
            onChangeTimeframeFilter={setAuditTimeframeFilter}
            onChangeOutcomeFilter={setAuditOutcomeFilter}
            radarConfirmationsCount={confirmationHistory.length}
            radarConfirmations={confirmationHistory}
            onSyncFromRadar={handleSyncAuditFromRadar}
            onImportRawTrades={handleImportAuditTrades}
            onValidateRuleBacktestOos={handleValidateRuleBacktestOos}
            onValidateRuleLedgerOos={handleValidateRuleLedgerOos}
            onApplyRuleInBacktest={handleApplyRuleInBacktest}
            activeBacktestDatasetLabel={activeBtData.label}
            aiMasterEnabled={aiMasterEnabled}
            aiSynthesis={auditAiSynthesis}
            aiLoading={auditAiLoading}
            aiError={auditAiError}
            onRequestAiSynthesis={() => void handleRequestAuditAiSynthesis()}
          />
        )}

        {view === 'backtest' && (
          <BacktestPanel
            datasetLabel={activeBtData.label}
            datasetSource={backtestDataset}
            onChangeDataset={setBacktestDataset}
            sourceName={activeBtData.sourceName}
            isSimulated={activeBtData.isSimulated}
            backtest={backtest}
            mode={backtestMode}
            rr={rr}
            entryMode={entryMode}
            trendOnly={trendOnly}
            sessionFilter={sessionFilter}
            blockOnMayorInducement={blockOnMayorInducement}
            requirePullbackTiming={requirePullbackTiming}
            requireVolOrRsi={requireVolOrRsi}
            ictFilters={ictFilters}
            onChangeMode={setBacktestMode}
            onChangeRr={setRr}
            onChangeEntryMode={setEntryMode}
            onChangeTrendOnly={setTrendOnly}
            onChangeSessionFilter={setSessionFilter}
            onChangeBlockMayor={setBlockOnMayorInducement}
            onChangeRequireTiming={setRequirePullbackTiming}
            onChangeRequireVolRsi={setRequireVolOrRsi}
            onChangeIctFilters={setIctFilters}
            geminiConfigured={serverStatus.geminiConfigured}
            activeAdaptiveRule={activeAdaptiveRule}
            onChangeAdaptiveMode={(mode) =>
              setActiveAdaptiveRule((prev) => (prev ? { ...prev, appliedMode: mode } : prev))
            }
            onClearAdaptiveRule={() => setActiveAdaptiveRule(null)}
            onApplyPreset={(preset) => {
              setBacktestMode(preset.mode);
              setRr(preset.rr);
              setEntryMode(preset.entryMode);
              setTrendOnly(preset.trendOnly);
              setSessionFilter(preset.sessionFilter);
              setBlockOnMayorInducement(preset.blockOnMayorInducement);
              setRequirePullbackTiming(preset.requirePullbackTiming);
              setRequireVolOrRsi(preset.requireVolOrRsi);
              if (preset.ictFilters) {
                setIctFilters(preset.ictFilters);
              }
            }}
          />
        )}

        {view === 'ai' && (
          <AiDiscordPanel
            timeframe={timeframe}
            btcCandles={btcCandles}
            btcSource={btcSourceLabel}
            dxySource={dxySourceLabel}
            session={session}
            smc={smc}
            dxyFilter={dxyFilter}
            backtest={backtest}
            serverStatus={serverStatus}
            aiReport={aiReport}
            aiModel={aiModel}
            aiGeneratedAt={aiGeneratedAt}
            aiMode={aiMode}
            onAiModeChange={setAiMode}
            mtf={{
              symbol: mtfSymbol,
              execInterval,
              m5Source: mtfM5SourceLabel,
              m1Source: mtfExecSourceLabel,
              isSimulated: isMtfSimulated,
              m5Candles,
              m1Candles: execCandles,
              m5Smc,
              m1Smc: execSmc,
              m5Quant,
              m1Quant: execQuant,
              zones: mtfZones,
              verdict: mtfVerdict,
              kairos,
              ictContext: execIctContext,
            }}
            onAiReportUpdate={(report, model, generatedAt) => {
              setAiReport(report);
              setAiModel(model);
              setAiGeneratedAt(generatedAt);
            }}
            autoAlertsEnabled={autoAlertsEnabled}
            onToggleAutoAlerts={setAutoAlertsEnabled}
            attachChartPng={attachChartPng}
            onToggleAttachChartPng={setAttachChartPng}
            onCaptureChartPng={captureActiveChartPng}
            onSendTestAlert={() => void handleSendTestAlert()}
            sendingTestAlert={sendingTestAlert}
            testAlertFeedback={testAlertFeedback}
            isBtcPair={isBtcWatcherPair(mtfSymbol)}
            watcherAiFallback={watcherAiFallback}
            onChangeWatcherAiFallback={setWatcherAiFallback}
            lastWatcherAiReview={lastWatcherAiReview}
            watcherStatus={watcherStatus}
            watcherLog={alertLog.slice(0, 6)}
            radarLatest={radarHistory[0] ?? null}
            radarHistory={radarHistory}
            latestConfirmation={entryConfirmations.latestSignal}
            onSendConfirmationEmbed={(sig) => void handleSendConfirmationEmbed(sig)}
            sendingConfirmationId={sendingConfirmationId}
            confirmationFeedback={confirmationFeedback}
          />
        )}

        {view === 'apis' && (
          <ApiConfigPanel
            serverStatus={serverStatus}
            symbol={mtfSymbol}
            execInterval={execInterval}
            isMtfSimulated={isMtfSimulated}
            btcSourceLabel={btcSourceLabel}
            dxySourceLabel={dxySourceLabel}
            autoAlertsEnabled={autoAlertsEnabled}
            onToggleAutoAlerts={setAutoAlertsEnabled}
            attachChartPng={attachChartPng}
            onToggleAttachChartPng={setAttachChartPng}
            pngPolicy={pngPolicy}
            onChangePngPolicy={setPngPolicy}
            sendingTestAlert={sendingTestAlert}
            testAlertFeedback={testAlertFeedback}
            onSendTestAlert={() => void handleSendTestAlert()}
            onApplyAndRefreshDeriv={() => void loadMtf(mtfSymbol, execInterval)}
            derivConnection={derivConnection}
            derivAccountProfile={derivAccountProfile}
            onChangeDerivAccountProfile={handleChangeDerivAccountProfile}
            preferBinanceBackup={preferBinanceBackup}
            onTogglePreferBinanceBackup={handleTogglePreferBinanceBackup}
            onUpdateDerivCredentials={handleUpdateDerivCredentials}
            aiMasterEnabled={aiMasterEnabled}
            onToggleAiMaster={handleToggleAiMaster}
            aiUsage={aiUsage}
          />
        )}

        {view === 'console' && <LogConsolePanel />}

        {view === 'export' && <PythonExportPanel />}
      </main>

      <footer className="border-t border-slate-800/70 py-4 px-4 md:px-6 mt-auto">
        <div className="max-w-[1440px] mx-auto flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
          <span>Meridian SMC · Análisis técnico institucional informativo, no asesoría financiera.</span>
          <span>BTCUSDT · DX-Y.NYB · UTC</span>
        </div>
      </footer>
    </div>
  );
}
