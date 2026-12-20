import type {
  AiUsageSnapshot,
  Candle,
  CapitalRiskConfig,
  CapitalRiskSummary,
  ConnectionCheckResult,
  DerivAccountMode,
  DerivConnectionState,
  DerivDiscoveredAccount,
  DerivSymbol,
  DiscordCommandsStatus,
  DiscordConsultExchange,
  EntryConfirmationRecord,
  KairosAnalysis,
  MarketFeedResult,
  OrderBookGrouping,
  OrderBookMarket,
  OrderBookSnapshot,
  OrderBookTriggerSource,
  OrderFlowAuditRecord,
  OrderFlowEvaluationContext,
  OrderFlowFootprintBar,
  OrderFlowGammaContext,
  OrderFlowSignalSummary,
  OrderFlowSoftFilterConfig,
  OrderFlowSoftFilterEvaluation,
  OrderFlowTapeTrade,
  OrderFlowVwapContext,
  QuantAuditAiSynthesis,
  ServerStatus,
  Timeframe,
  WatcherAiReview,
  WatcherRadarEntry,
  WatcherTelemetrySnapshot,
} from '../types/market';
import { authFetch } from './auth';
import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_RECONNECT_DELAY_MS,
  DERIV_PAT_APP_ID,
  DERIV_WS_PUBLIC_URL,
  DerivWsClient,
  buildDerivPublicWsUrl,
  fetchDerivOptionsAccounts,
  isValidDerivAppId,
  normalizeDerivBearerToken,
  selectAccountForMode,
  type DerivAuthMode,
  type DerivAuthRuntimeConfig,
  type DerivTradingSnapshot,
  type DerivWsClientStatus,
} from './derivWsClient.ts';
import {
  getActiveAccountId,
  loadDerivAccountProfile,
  saveDerivAccountProfile,
} from './derivTrading.ts';
import { generateSimulatedPair } from './simulatedData';
import { emitRuntimeLog } from './runtimeLogBus.ts';

export interface DualMarketResponse {
  btc: MarketFeedResult;
  dxy: MarketFeedResult;
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs = 6000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  const routePath = url.split('?')[0] || url;
  const shouldLog = !routePath.startsWith('/api/logs');
  try {
    const res = await authFetch(url, { signal: controller.signal });
    const durationMs = Date.now() - startedAt;
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let msg = text;
      try {
        const parsed = JSON.parse(text) as { error?: string };
        if (parsed && typeof parsed.error === 'string' && parsed.error.trim()) {
          msg = parsed.error.trim();
        }
      } catch {
        // leave plain text or HTTP fallback
      }
      if (shouldLog) {
        emitRuntimeLog({
          source: 'http',
          level: res.status >= 500 || res.status === 401 || res.status === 403 ? 'error' : 'warn',
          message: msg || `Error HTTP ${res.status}`,
          statusCode: res.status,
          durationMs,
          route: `GET ${routePath}`,
        });
      }
      throw new Error(msg || `HTTP ${res.status}`);
    }
    if (shouldLog) {
      emitRuntimeLog({
        source: 'http',
        level: 'info',
        message: `GET ${routePath}`,
        statusCode: res.status,
        durationMs,
        route: `GET ${routePath}`,
      });
    }
    return (await res.json()) as T;
  } catch (err) {
    if (shouldLog && !(err instanceof Error && /HTTP \d+/.test(err.message))) {
      emitRuntimeLog({
        source: 'http',
        level: 'error',
        message: `Fallo HTTP en GET ${routePath}`,
        detail: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - startedAt,
        route: `GET ${routePath}`,
      });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchMarketData(interval: Timeframe, limit = 220): Promise<DualMarketResponse> {
  const fallback = generateSimulatedPair(interval, limit);

  const [btcResult, dxyResult] = await Promise.allSettled([
    fetchJsonWithTimeout<MarketFeedResult>(
      `/api/market/btc?symbol=BTCUSDT&interval=${encodeURIComponent(interval)}&limit=${limit}`,
      9000,
    ),
    fetchJsonWithTimeout<MarketFeedResult>(
      `/api/market/dxy?interval=${encodeURIComponent(interval)}&limit=${limit}`,
      9000,
    ),
  ]);

  let btc: MarketFeedResult;
  if (
    btcResult.status === 'fulfilled' &&
    Array.isArray(btcResult.value.candles) &&
    btcResult.value.candles.length >= 20
  ) {
    btc = btcResult.value;
  } else {
    btc = {
      symbol: 'BTCUSDT',
      interval,
      source: 'simulated',
      candles: fallback.btc,
      fetchedAt: new Date().toISOString(),
      notice: 'Servidor/Binance no disponible — mostrando velas simuladas realistas.',
    };
  }

  let dxy: MarketFeedResult;
  if (
    dxyResult.status === 'fulfilled' &&
    Array.isArray(dxyResult.value.candles) &&
    dxyResult.value.candles.length >= 10
  ) {
    dxy = dxyResult.value;
  } else {
    // Scale simulated DXY to match live or fallback BTC timestamps for correlation display
    const btcBase = btc.candles;
    const simDxy = fallback.dxy.slice(-btcBase.length).map((c, idx) => ({
      ...c,
      time: btcBase[idx]?.time ?? c.time,
    }));
    dxy = {
      symbol: 'DX-Y.NYB',
      interval,
      source: 'simulated',
      candles: simDxy,
      fetchedAt: new Date().toISOString(),
      notice: 'Feed DXY no disponible — usando serie DX-Y.NYB simulada correlacionada.',
    };
  }

  return { btc, dxy };
}

export async function fetchServerStatus(): Promise<ServerStatus> {
  try {
    return await fetchJsonWithTimeout<ServerStatus>('/api/status', 4000);
  } catch {
    return { geminiConfigured: false, discordEnvConfigured: false };
  }
}

export interface MtfMarketResponse {
  symbol: DerivSymbol;
  execInterval: '1m' | '3m';
  m5: MarketFeedResult;
  exec: MarketFeedResult;
  derivErrorDetail?: string | null;
  usingBinanceBackup?: boolean;
}

const DEFAULT_BASE_PRICES: Record<DerivSymbol, number> = {
  cryBTCUSD: 94200,
  cryETHUSD: 3350,
  R_100: 2150,
  R_75: 184500,
  R_50: 412.5,
  '1HZ100V': 1420,
};

const BROWSER_DERIV_FRESH_MS = 10_000;
const browserDerivCandleCache = new Map<
  string,
  { feed: MarketFeedResult; fetchedAtMs: number }
>();
const browserDerivStateListeners = new Set<(state: DerivWsClientStatus) => void>();
const browserDerivTradingListeners = new Set<(snapshot: DerivTradingSnapshot) => void>();

const browserDerivAccountListeners = new Set<
  (accounts: DerivDiscoveredAccount[], selected: DerivDiscoveredAccount | null) => void
>();

function persistDiscoveredAccounts(
  accounts: DerivDiscoveredAccount[],
  accountMode: DerivAccountMode,
  selected: DerivDiscoveredAccount | null,
): void {
  const existing = loadDerivAccountProfile();
  const demoBest = selectAccountForMode(accounts, 'demo', existing.demoAccountId);
  const realBest = selectAccountForMode(accounts, 'real', existing.realAccountId);
  const nextDemo = demoBest?.accountId || existing.demoAccountId;
  const nextReal = realBest?.accountId || existing.realAccountId;
  const nextProfile = saveDerivAccountProfile({
    ...existing,
    demoAccountId: nextDemo,
    realAccountId: nextReal,
    discoveredAccounts: accounts,
  });
  const resolvedActive =
    selected?.accountId || (accountMode === 'real' ? nextProfile.realAccountId : nextProfile.demoAccountId);
  if (resolvedActive) {
    browserDerivAuthConfig = {
      ...browserDerivAuthConfig,
      accountMode,
      accountId: resolvedActive,
      mode: browserDerivAuthConfig.token ? 'pat_otp' : browserDerivAuthConfig.mode,
    };
  }
  for (const listener of browserDerivAccountListeners) {
    listener(accounts, selected);
  }
}

export function subscribeBrowserDerivAccounts(
  listener: (accounts: DerivDiscoveredAccount[], selected: DerivDiscoveredAccount | null) => void,
): () => void {
  browserDerivAccountListeners.add(listener);
  return () => {
    browserDerivAccountListeners.delete(listener);
  };
}

function profileToAuthConfig(): DerivAuthRuntimeConfig {
  const profile = loadDerivAccountProfile();
  const activeAccountId = getActiveAccountId(profile);
  const cleanToken = normalizeDerivBearerToken(profile.apiToken);
  const hasToken = Boolean(cleanToken);
  return {
    mode: hasToken ? 'pat_otp' : 'public',
    accountMode: profile.accountMode,
    token: hasToken ? cleanToken : undefined,
    accountId: activeAccountId || undefined,
    patAppId: profile.appId || DERIV_PAT_APP_ID,
  };
}

let browserDerivAuthConfig: DerivAuthRuntimeConfig = profileToAuthConfig();
let browserDerivWsClient: DerivWsClient | null = null;

function createEmptyDerivWsState(): DerivWsClientStatus {
  const appId = browserDerivAuthConfig.patAppId?.trim() || DERIV_PAT_APP_ID;
  return {
    authMode: browserDerivAuthConfig.mode,
    accountMode: browserDerivAuthConfig.accountMode ?? 'demo',
    activeAccountId: browserDerivAuthConfig.accountId ?? null,
    appId,
    endpoint: isValidDerivAppId(appId) ? buildDerivPublicWsUrl(appId) : DERIV_WS_PUBLIC_URL,
    connected: false,
    connecting: false,
    reconnecting: false,
    authorized: false,
    balance: null,
    currency: 'USD',
    loginid: null,
    reconnectAttempts: 0,
    lastConnectedAtUtc: null,
    lastErrorAtUtc: null,
    lastError: null,
  };
}

function createEmptyDerivTradingSnapshot(): DerivTradingSnapshot {
  return {
    accountMode: browserDerivAuthConfig.accountMode ?? 'demo',
    activeAccountId: browserDerivAuthConfig.accountId ?? null,
    authorized: false,
    balance: null,
    currency: 'USD',
    loginid: null,
    openPositions: [],
    updatedAtUtc: null,
  };
}

export function getBrowserDerivWsClient(): DerivWsClient | null {
  if (typeof WebSocket === 'undefined') {
    return null;
  }
  if (!browserDerivWsClient) {
    browserDerivWsClient = new DerivWsClient({
      url: DERIV_WS_PUBLIC_URL,
      getAuthConfig: () => browserDerivAuthConfig,
      autoReconnect: true,
      heartbeatIntervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
      reconnectDelayMs: DEFAULT_RECONNECT_DELAY_MS,
      requestTimeoutMs: 6_000,
      onStateChange: (state) => {
        if (!state.connected) {
          browserDerivCandleCache.clear();
        }
        for (const listener of browserDerivStateListeners) {
          listener(state);
        }
      },
      onTradingUpdate: (snapshot) => {
        for (const listener of browserDerivTradingListeners) {
          listener(snapshot);
        }
      },
      onAccountsDiscovered: (accounts, selected) => {
        persistDiscoveredAccounts(
          accounts,
          browserDerivAuthConfig.accountMode ?? 'demo',
          selected,
        );
      },
    });
  }
  return browserDerivWsClient;
}

export function getBrowserDerivState(): DerivWsClientStatus {
  return browserDerivWsClient?.getState() ?? createEmptyDerivWsState();
}

export function getBrowserDerivTradingSnapshot(): DerivTradingSnapshot {
  return browserDerivWsClient?.getTradingSnapshot() ?? createEmptyDerivTradingSnapshot();
}

export function subscribeBrowserDerivState(
  listener: (state: DerivWsClientStatus) => void,
): () => void {
  browserDerivStateListeners.add(listener);
  listener(getBrowserDerivState());
  return () => {
    browserDerivStateListeners.delete(listener);
  };
}

export function subscribeBrowserDerivTrading(
  listener: (snapshot: DerivTradingSnapshot) => void,
): () => void {
  browserDerivTradingListeners.add(listener);
  listener(getBrowserDerivTradingSnapshot());
  return () => {
    browserDerivTradingListeners.delete(listener);
  };
}

export function getBrowserDerivAuthConfig(): DerivAuthRuntimeConfig {
  return { ...browserDerivAuthConfig };
}

export function hasBrowserDerivToken(): boolean {
  return Boolean(browserDerivAuthConfig.token && browserDerivAuthConfig.token.trim().length > 0);
}

export function setBrowserDerivToken(token?: string | null): void {
  const clean = normalizeDerivBearerToken(token);
  const profile = loadDerivAccountProfile();
  saveDerivAccountProfile({ ...profile, apiToken: clean });
  browserDerivAuthConfig = {
    ...browserDerivAuthConfig,
    token: clean || undefined,
    mode: clean && browserDerivAuthConfig.accountId ? 'pat_otp' : 'public',
  };
}

export function setBrowserDerivAuthConfig(next: Partial<DerivAuthRuntimeConfig>): void {
  const cleanToken =
    next.token === undefined
      ? browserDerivAuthConfig.token
      : normalizeDerivBearerToken(next.token) || undefined;
  const cleanAccountId =
    next.accountId === undefined
      ? browserDerivAuthConfig.accountId
      : next.accountId.replace(/[\r\n]+/g, '').trim()
        ? next.accountId.replace(/[\r\n]+/g, '').trim().slice(0, 64)
        : undefined;
  const cleanPatAppId =
    next.patAppId === undefined
      ? browserDerivAuthConfig.patAppId || DERIV_PAT_APP_ID
      : next.patAppId.replace(/[\r\n]+/g, '').trim() || DERIV_PAT_APP_ID;
  const accountMode = next.accountMode ?? browserDerivAuthConfig.accountMode ?? 'demo';
  const resolvedMode: DerivAuthMode = cleanToken ? 'pat_otp' : 'public';
  browserDerivAuthConfig = {
    mode: resolvedMode,
    accountMode,
    token: cleanToken,
    accountId: cleanAccountId,
    patAppId: cleanPatAppId,
  };
}

export async function discoverDerivAccounts(params: {
  token: string;
  patAppId?: string;
  accountMode: DerivAccountMode;
  preferredAccountId?: string;
}): Promise<{
  accounts: DerivDiscoveredAccount[];
  selected: DerivDiscoveredAccount | null;
}> {
  const cleanToken = normalizeDerivBearerToken(params.token);
  const cleanAppId = params.patAppId?.replace(/[\r\n]+/g, '').trim() || DERIV_PAT_APP_ID;
  const accounts = await fetchDerivOptionsAccounts({
    token: cleanToken,
    patAppId: cleanAppId,
  });
  const selected = selectAccountForMode(
    accounts,
    params.accountMode,
    params.preferredAccountId,
  );
  const existing = loadDerivAccountProfile();
  const demoBest = selectAccountForMode(accounts, 'demo', existing.demoAccountId);
  const realBest = selectAccountForMode(accounts, 'real', existing.realAccountId);
  saveDerivAccountProfile({
    ...existing,
    accountMode: params.accountMode,
    appId: cleanAppId,
    apiToken: cleanToken,
    demoAccountId: demoBest?.accountId || existing.demoAccountId,
    realAccountId: realBest?.accountId || existing.realAccountId,
    discoveredAccounts: accounts,
  });
  if (selected) {
    setBrowserDerivAuthConfig({
      mode: 'pat_otp',
      accountMode: params.accountMode,
      token: cleanToken,
      accountId: selected.accountId,
      patAppId: cleanAppId,
    });
  }
  for (const listener of browserDerivAccountListeners) {
    listener(accounts, selected);
  }
  return { accounts, selected };
}

async function fetchBinanceBackupFeed(
  binanceSym: 'BTCUSDT' | 'ETHUSDT',
  interval: '1m' | '3m' | '5m',
  limit: number,
): Promise<MarketFeedResult | null> {
  try {
    const backup = await fetchJsonWithTimeout<MarketFeedResult>(
      `/api/market/btc?symbol=${binanceSym}&interval=${interval}&limit=${limit}`,
      8000,
    );
    if (Array.isArray(backup.candles) && backup.candles.length >= 20) {
      return backup;
    }
  } catch {
    // Fall through to direct browser Binance Vision public endpoint
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(
        `https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(binanceSym)}&interval=${encodeURIComponent(interval)}&limit=${limit}`,
        { signal: controller.signal },
      );
      if (!res.ok) return null;
      const rows = (await res.json().catch(() => null)) as unknown;
      if (!Array.isArray(rows) || rows.length < 20) return null;
      const candles: Candle[] = [];
      for (const row of rows) {
        if (!Array.isArray(row) || row.length < 6) continue;
        const time = Math.floor(Number(row[0]) / 1000);
        const open = Number(row[1]);
        const high = Number(row[2]);
        const low = Number(row[3]);
        const close = Number(row[4]);
        const volume = Number(row[5]);
        if (
          Number.isFinite(time) &&
          Number.isFinite(open) &&
          Number.isFinite(high) &&
          Number.isFinite(low) &&
          Number.isFinite(close) &&
          Number.isFinite(volume)
        ) {
          candles.push({ time, open, high, low, close, volume });
        }
      }
      if (candles.length < 20) return null;
      candles.sort((a, b) => a.time - b.time);
      return {
        symbol: binanceSym,
        interval,
        source: 'binance',
        volumeIsProxy: false,
        candles,
        fetchedAt: new Date().toISOString(),
      };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

export async function fetchSingleDerivOrFallback(
  symbol: DerivSymbol,
  interval: '1m' | '3m' | '5m',
  limit: number,
  preferBinanceBackup = false,
  derivClientOverride?: Pick<DerivWsClient, 'fetchCandles'> | null,
): Promise<{ feed: MarketFeedResult; derivError: string | null; usedBinanceBackup: boolean }> {
  let derivError: string | null = null;
  const supportsBinance = symbol === 'cryBTCUSD' || symbol === 'cryETHUSD';
  const granularity: 60 | 180 | 300 =
    interval === '5m' ? 300 : interval === '3m' ? 180 : 60;
  const cacheKey = `${symbol}|${interval}|${limit}`;

  if (!preferBinanceBackup || !supportsBinance) {
    const client = derivClientOverride !== undefined ? derivClientOverride : getBrowserDerivWsClient();
    const cached = derivClientOverride === undefined ? browserDerivCandleCache.get(cacheKey) : undefined;
    const nowMs = Date.now();
    const wsState = derivClientOverride === undefined ? getBrowserDerivState() : null;
    const socketHealthy = derivClientOverride !== undefined || !wsState?.reconnecting;

    if (cached && socketHealthy && nowMs - cached.fetchedAtMs < BROWSER_DERIV_FRESH_MS) {
      return {
        feed: cached.feed,
        derivError: null,
        usedBinanceBackup: false,
      };
    }

    if (!client) {
      derivError = `WebSocket del navegador no disponible para ${DERIV_WS_PUBLIC_URL}.`;
    } else {
      try {
        const result = await client.fetchCandles(symbol, granularity, limit);
        if (Array.isArray(result.candles) && result.candles.length >= 20) {
          const wsStateAfter = derivClientOverride === undefined ? getBrowserDerivState() : null;
          const usedEndpoint = wsStateAfter?.endpoint || DERIV_WS_PUBLIC_URL;
          const feed: MarketFeedResult = {
            symbol,
            interval,
            source: 'deriv',
            volumeIsProxy: true,
            candles: result.candles,
            fetchedAt: new Date().toISOString(),
            notice: `Deriv WS directo desde navegador (${usedEndpoint}${result.authorized ? ', OTP autorizado' : ', conexión pública'}).`,
          };
          if (derivClientOverride === undefined) {
            browserDerivCandleCache.set(cacheKey, { feed, fetchedAtMs: Date.now() });
          }
          return { feed, derivError: null, usedBinanceBackup: false };
        }
        derivError = 'Deriv WS devolvió menos de 20 velas válidas.';
      } catch (err) {
        browserDerivCandleCache.delete(cacheKey);
        derivError = err instanceof Error ? err.message : 'Deriv WebSocket desde el navegador no respondió.';
      }
    }
  }

  if (supportsBinance) {
    const binanceSym = symbol === 'cryBTCUSD' ? 'BTCUSDT' : 'ETHUSDT';
    const backup = await fetchBinanceBackupFeed(binanceSym, interval, limit);
    if (backup) {
      if (!preferBinanceBackup) {
        emitRuntimeLog({
          source: 'system',
          level: 'warn',
          message: `Respaldo Binance activado para ${symbol} (${interval})`,
          detail: derivError ?? `Deriv WS no respondió; usando ${binanceSym}`,
        });
      }
      return {
        feed: {
          ...backup,
          volumeIsProxy: false,
          notice: preferBinanceBackup
            ? `Respaldo Binance activo (${binanceSym} como fuente principal para ${symbol}).`
            : `Deriv WS en navegador falló o se desconectó — respaldo Binance (${binanceSym}) activado automáticamente como fuente principal para ${symbol}.`,
        },
        derivError,
        usedBinanceBackup: true,
      };
    }
  }

  const basePrice = DEFAULT_BASE_PRICES[symbol] ?? 1000;
  const sim = generateSimulatedPair(interval, limit, basePrice);
  return {
    feed: {
      symbol,
      interval,
      source: 'simulated',
      volumeIsProxy: true,
      candles: sim.btc,
      fetchedAt: new Date().toISOString(),
      notice: `Feed ${symbol} (${interval.toUpperCase()}) no disponible — usando serie simulada realista.`,
    },
    derivError,
    usedBinanceBackup: false,
  };
}

export async function fetchMtfData(
  symbol: DerivSymbol = 'cryBTCUSD',
  execInterval: '1m' | '3m' = '1m',
  limit = 260,
  preferBinanceBackup = false,
): Promise<MtfMarketResponse> {
  const [m5Res, execRes] = await Promise.all([
    fetchSingleDerivOrFallback(symbol, '5m', limit, preferBinanceBackup),
    fetchSingleDerivOrFallback(symbol, execInterval, limit, preferBinanceBackup),
  ]);
  return {
    symbol,
    execInterval,
    m5: m5Res.feed,
    exec: execRes.feed,
    derivErrorDetail: execRes.derivError ?? m5Res.derivError,
    usingBinanceBackup: execRes.usedBinanceBackup || m5Res.usedBinanceBackup,
  };
}

export async function testBrowserDerivConnection(params: {
  symbol?: DerivSymbol;
  interval?: '1m' | '3m' | '5m';
}): Promise<{
  check: ConnectionCheckResult;
  derivConnection: DerivConnectionState;
}> {
  const symbol = params.symbol ?? 'cryBTCUSD';
  const interval = params.interval ?? '1m';
  const granularity: 60 | 180 | 300 =
    interval === '5m' ? 300 : interval === '3m' ? 180 : 60;
  const started = Date.now();
  const checkedAt = new Date().toISOString();
  const client = getBrowserDerivWsClient();
  const supportsBinance = symbol === 'cryBTCUSD' || symbol === 'cryETHUSD';

  if (!client) {
    const detail = `WebSocket no disponible en este entorno (${DERIV_WS_PUBLIC_URL}).`;
    return {
      check: {
        service: 'deriv',
        status: 'error',
        latencyMs: Date.now() - started,
        detail,
        checkedAt,
      },
      derivConnection: {
        status: 'error',
        endpoint: DERIV_WS_PUBLIC_URL,
        appId: browserDerivAuthConfig.patAppId ?? DERIV_PAT_APP_ID,
        authMode: browserDerivAuthConfig.mode,
        accountMode: browserDerivAuthConfig.accountMode ?? 'demo',
        activeAccountId: browserDerivAuthConfig.accountId ?? null,
        balance: null,
        currency: 'USD',
        loginid: null,
        reconnectAttempts: 0,
        reconnecting: false,
        tokenConfigured: hasBrowserDerivToken(),
        tokenSource: hasBrowserDerivToken() ? 'runtime' : 'none',
        usingBinanceBackup: supportsBinance,
        lastError: detail,
        detail,
        lastCheckedAtUtc: checkedAt,
        lastErrorAtUtc: checkedAt,
      },
    };
  }

  try {
    await client.resetAndReconnect();
    const wsStateAfterConnect = client.getState();
    let balanceInfo: { balance: number; currency: string; loginid: string | null } | null = null;
    if (wsStateAfterConnect.authorized) {
      try {
        balanceInfo = await client.fetchBalance();
      } catch {
        // Keep connection ok if balance stream responds slightly later
      }
      void client.fetchPortfolio().catch(() => {
        // Non-blocking portfolio refresh
      });
    }
    const res = await client.fetchCandles(symbol, granularity, 10).catch(() => null);
    const last = res?.candles?.[res.candles.length - 1];
    const wsState = client.getState();
    const acctLabel = (wsState.accountMode ?? 'demo').toUpperCase();
    const modeLabel =
      wsState.authMode === 'pat_otp'
        ? `${acctLabel} OTP (${wsState.loginid || wsState.activeAccountId || wsState.appId})`
        : `Público sin token (App-ID ${wsState.appId})`;
    const balanceNote =
      balanceInfo !== null
        ? ` · Balance: $${balanceInfo.balance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${balanceInfo.currency}`
        : '';
    const candleNote = res ? ` · ${res.candles.length} velas ${interval.toUpperCase()} de ${symbol}` : '';
    const detail = `Conectado desde el navegador (${modeLabel})${balanceNote}${candleNote}.`;
    return {
      check: {
        service: 'deriv',
        status: 'ok',
        latencyMs: Date.now() - started,
        price: last?.close,
        detail,
        checkedAt,
      },
      derivConnection: {
        status: 'ok',
        endpoint: wsState.endpoint,
        appId: wsState.appId,
        authMode: wsState.authMode,
        accountMode: wsState.accountMode,
        activeAccountId: wsState.activeAccountId,
        balance: wsState.balance,
        currency: wsState.currency,
        loginid: wsState.loginid,
        reconnectAttempts: wsState.reconnectAttempts,
        reconnecting: wsState.reconnecting,
        tokenConfigured: hasBrowserDerivToken(),
        tokenSource: hasBrowserDerivToken() ? 'runtime' : 'none',
        usingBinanceBackup: false,
        lastError: null,
        detail,
        lastCheckedAtUtc: checkedAt,
        lastErrorAtUtc: wsState.lastErrorAtUtc,
      },
    };
  } catch (err) {
    const rawDetail = err instanceof Error ? err.message : 'Fallo de conexión Deriv WebSocket desde navegador.';
    const wsState = client.getState();
    const exactError = wsState.lastError || rawDetail;
    const detail = supportsBinance
      ? `${exactError} · Respaldo Binance activado automáticamente para ${symbol}.`
      : exactError;
    return {
      check: {
        service: 'deriv',
        status: 'error',
        latencyMs: Date.now() - started,
        detail,
        checkedAt,
      },
      derivConnection: {
        status: 'error',
        endpoint: wsState.endpoint,
        appId: wsState.appId,
        authMode: wsState.authMode,
        accountMode: wsState.accountMode,
        activeAccountId: wsState.activeAccountId,
        balance: wsState.balance,
        currency: wsState.currency,
        loginid: wsState.loginid,
        reconnectAttempts: wsState.reconnectAttempts,
        reconnecting: wsState.reconnecting,
        tokenConfigured: hasBrowserDerivToken(),
        tokenSource: hasBrowserDerivToken() ? 'runtime' : 'none',
        usingBinanceBackup: supportsBinance,
        lastError: exactError,
        detail,
        lastCheckedAtUtc: checkedAt,
        lastErrorAtUtc: checkedAt,
      },
    };
  }
}

export async function requestAiAnalysis(
  context: Record<string, unknown>,
  note?: string,
  mode: 'standard' | 'mtf' = 'standard',
): Promise<{
  report: string;
  model: string;
  generatedAt: string;
  degraded?: boolean;
  fallback?: boolean;
  cached?: boolean;
  aiError?: string;
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 78000);
  try {
    const res = await authFetch('/api/analysis', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ context, note, mode }),
      signal: controller.signal,
    });

    const data = (await res.json().catch(() => ({}))) as {
      report?: string;
      model?: string;
      generatedAt?: string;
      degraded?: boolean;
      fallback?: boolean;
      cached?: boolean;
      aiError?: string;
      error?: string;
    };

    if (!res.ok || !data.report) {
      throw new Error(data.error || `Error del servidor (HTTP ${res.status})`);
    }

    return {
      report: data.report,
      model: data.model || 'gemini-helium',
      generatedAt: data.generatedAt || new Date().toISOString(),
      degraded: Boolean(data.degraded),
      fallback: Boolean(data.fallback),
      cached: Boolean(data.cached),
      aiError: typeof data.aiError === 'string' ? data.aiError : undefined,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Tiempo de espera agotado al consultar Gemini. Reintentá en unos segundos.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function requestWatcherAiReview(
  payload: Record<string, unknown>,
  meta: {
    pair: string;
    execTf: '1m' | '3m';
    direction: 'long' | 'short' | 'none';
    closedCandleTime: number;
  },
  timeoutMs = 42000,
): Promise<WatcherAiReview> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const compactBody = (() => {
    try {
      const raw = JSON.stringify({ payload });
      if (raw.length <= 3500) return raw;
      const trimmed: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(payload)) {
        if (k === 'candles' || k === 'rawCandles' || k === 'execCandles' || k === 'm5Candles') continue;
        trimmed[k] = typeof v === 'string' ? v.slice(0, 240) : v;
      }
      return JSON.stringify({ payload: trimmed });
    } catch {
      return JSON.stringify({ payload: { par: meta.pair, temporalidad: meta.execTf } });
    }
  })();
  try {
    const res = await authFetch('/api/watcher/ai', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: compactBody,
      signal: controller.signal,
    });

    const data = (await res.json().catch(() => ({}))) as {
      verdict?: 'Confirmar' | 'Observar' | 'Descartar';
      summaryLines?: string[];
      summaryText?: string;
      reason?: string;
      model?: string;
      generatedAt?: string;
      degraded?: boolean;
      fallback?: boolean;
      cached?: boolean;
      aiError?: string;
      providerUsed?: 'gemini-primary' | 'cloud-secondary' | 'technical-only';
      failoverUsed?: boolean;
      aiUsage?: AiUsageSnapshot;
      error?: string;
    };

    if (!res.ok || !data.verdict) {
      throw new Error(data.error || `Error del analizador IA del vigía (HTTP ${res.status})`);
    }

    const lines = Array.isArray(data.summaryLines)
      ? data.summaryLines.filter((l) => typeof l === 'string' && l.trim()).slice(0, 5)
      : [];
    const summaryText =
      typeof data.summaryText === 'string' && data.summaryText.trim()
        ? data.summaryText.trim()
        : lines.join('\n');

    return {
      verdict: data.verdict,
      summaryLines: lines,
      summaryText,
      reason: typeof data.reason === 'string' ? data.reason : '',
      model: data.model || 'gemini-helium',
      generatedAt: data.generatedAt || new Date().toISOString(),
      pair: meta.pair,
      execTf: meta.execTf,
      direction: meta.direction,
      closedCandleTime: meta.closedCandleTime,
      degraded: Boolean(data.degraded),
      fallback: Boolean(data.fallback),
      cached: Boolean(data.cached),
      aiError: typeof data.aiError === 'string' ? data.aiError : undefined,
      providerUsed: data.providerUsed,
      failoverUsed: Boolean(data.failoverUsed),
      aiUsage: data.aiUsage,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Tiempo de espera agotado en el analizador IA del vigía.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function sendDiscordWebhook(payload: {
  title: string;
  report?: string;
  summary?: string;
  color?: number;
  fields?: Array<{ name: string; value: string; inline?: boolean }>;
  chartPng?: string;
  auto?: boolean;
  isSimulated?: boolean;
  isBacktest?: boolean;
  sourceLabel?: string;
  footerText?: string;
}): Promise<{ ok: boolean; sentAt: string; imageAttached: boolean; attachmentError?: string }> {
  const res = await authFetch('/api/discord', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    sentAt?: string;
    imageAttached?: boolean;
    attachmentError?: string;
    error?: string;
  };

  if (!res.ok || !data.ok) {
    throw new Error(data.error || `No se pudo enviar a Discord (HTTP ${res.status})`);
  }

  return {
    ok: true,
    sentAt: data.sentAt || new Date().toISOString(),
    imageAttached: Boolean(data.imageAttached),
    attachmentError: data.attachmentError,
  };
}

export async function testApiConnection(payload: {
  service: 'deriv' | 'market_backup' | 'ai';
  symbol?: DerivSymbol;
  interval?: '1m' | '3m' | '5m';
}): Promise<ConnectionCheckResult> {
  const res = await authFetch('/api/connections/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = (await res.json().catch(() => null)) as
    | (ConnectionCheckResult & { error?: string })
    | null;
  if (!data || !data.status) {
    return {
      service: payload.service,
      status: 'error',
      detail: data?.error || `Respuesta inválida del servidor (HTTP ${res.status}).`,
      checkedAt: new Date().toISOString(),
    };
  }
  return data;
}

export async function fetchBtcOrderBook(params: {
  market: OrderBookMarket;
  group: OrderBookGrouping;
  cacheMs: number;
  triggerSource?: OrderBookTriggerSource;
  triggerReason?: string;
  signal?: AbortSignal;
}): Promise<OrderBookSnapshot> {
  const qs = new URLSearchParams({
    market: params.market,
    group: String(params.group),
    cacheMs: String(params.cacheMs),
    source: params.triggerSource ?? 'manual',
  });
  if (params.triggerReason?.trim()) {
    qs.set('reason', params.triggerReason.trim().slice(0, 120));
  }
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (params.signal) {
    if (params.signal.aborted) controller.abort();
    else params.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const res = await authFetch(`/api/orderbook/btc?${qs.toString()}`, {
      signal: controller.signal,
    });
    const data = (await res.json().catch(() => null)) as
      | (OrderBookSnapshot & { error?: string })
      | { error?: string }
      | null;
    if (!res.ok || !data || !('bids' in data)) {
      const msg =
        data && 'error' in data && typeof data.error === 'string'
          ? data.error
          : `Libro BTC sin conexión (HTTP ${res.status}).`;
      throw new Error(msg);
    }
    return data;
  } finally {
    clearTimeout(timer);
    if (params.signal) {
      params.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

export async function requestOrderFlowSummary(params: {
  symbol: string;
  execTf: '1m' | '3m' | '5m' | '15m' | '1h' | '4h' | '1d';
  execCandles: Candle[];
  m5Candles?: Candle[];
  kairos?: Pick<
    KairosAnalysis,
    'scenario' | 'asiaPattern' | 'inducements' | 'dominantInducementTier' | 'htfBlocked' | 'pullbackTimingOk' | 'trigger' | 'levels'
  > | null;
  market: OrderBookMarket;
  isSimulated: boolean;
  depth?: number;
  softFilterConfig?: Partial<OrderFlowSoftFilterConfig> | null;
  footprintBars?: OrderFlowFootprintBar[];
  tapeTrades?: OrderFlowTapeTrade[];
  vwapContext?: OrderFlowVwapContext | null;
  gammaContext?: OrderFlowGammaContext | null;
}): Promise<OrderFlowSignalSummary | null> {
  try {
    const res = await authFetch('/api/orderflow/summary', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: params.symbol,
        execTf: params.execTf,
        execCandles: params.execCandles.slice(-220),
        m5Candles: params.m5Candles?.slice(-220),
        kairos: params.kairos ?? null,
        market: params.market,
        isSimulated: params.isSimulated,
        depth: params.depth ?? 30,
        softFilterConfig: params.softFilterConfig ?? undefined,
        footprintBars: params.footprintBars,
        tapeTrades: params.tapeTrades,
        vwapContext: params.vwapContext ?? undefined,
        gammaContext: params.gammaContext ?? undefined,
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as { summary?: OrderFlowSignalSummary } | null;
    return data?.summary ?? null;
  } catch {
    return null;
  }
}

export async function saveOrderFlowSoftFilterConfig(
  config: OrderFlowSoftFilterConfig,
): Promise<OrderFlowSoftFilterConfig | null> {
  try {
    const res = await authFetch('/api/orderflow/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config }),
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as { config?: OrderFlowSoftFilterConfig } | null;
    return data?.config ?? null;
  } catch {
    return null;
  }
}

export async function evaluateOrderFlowScenario(params: {
  context: OrderFlowEvaluationContext;
  config?: Partial<OrderFlowSoftFilterConfig> | null;
}): Promise<{ evaluation: OrderFlowSoftFilterEvaluation; warnings: string[] } | null> {
  try {
    const res = await authFetch('/api/orderflow/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        context: params.context,
        config: params.config ?? undefined,
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as {
      evaluation?: OrderFlowSoftFilterEvaluation;
      warnings?: string[];
    } | null;
    if (!data?.evaluation) return null;
    return {
      evaluation: data.evaluation,
      warnings: Array.isArray(data.warnings) ? data.warnings : [],
    };
  } catch {
    return null;
  }
}

export async function fetchOrderFlowAuditLog(): Promise<{
  latest: OrderFlowAuditRecord | null;
  history: OrderFlowAuditRecord[];
  total: number;
  fallbackCount: number;
  skipCount: number;
}> {
  try {
    const res = await authFetch('/api/orderflow/audit');
    if (!res.ok) {
      return { latest: null, history: [], total: 0, fallbackCount: 0, skipCount: 0 };
    }
    const data = (await res.json().catch(() => null)) as {
      latest?: OrderFlowAuditRecord | null;
      history?: OrderFlowAuditRecord[];
      total?: number;
      fallbackCount?: number;
      skipCount?: number;
    } | null;
    return {
      latest: data?.latest ?? null,
      history: Array.isArray(data?.history) ? data.history : [],
      total: data?.total ?? 0,
      fallbackCount: data?.fallbackCount ?? 0,
      skipCount: data?.skipCount ?? 0,
    };
  } catch {
    return { latest: null, history: [], total: 0, fallbackCount: 0, skipCount: 0 };
  }
}

export async function postWatcherTelemetry(entry: WatcherRadarEntry): Promise<void> {
  try {
    await authFetch('/api/watcher/telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entry }),
    });
  } catch {
    // Non-blocking telemetry: never interfere with watcher alerts
  }
}

export async function fetchWatcherTelemetry(): Promise<WatcherTelemetrySnapshot> {
  try {
    const res = await authFetch('/api/watcher/telemetry');
    if (!res.ok) return { latest: null, history: [] };
    const data = (await res.json()) as Partial<WatcherTelemetrySnapshot>;
    return {
      latest: data.latest ?? null,
      history: Array.isArray(data.history) ? data.history : [],
    };
  } catch {
    return { latest: null, history: [] };
  }
}

export async function fetchDiscordCommandsStatus(): Promise<DiscordCommandsStatus | null> {
  try {
    const res = await authFetch('/api/discord/commands-status');
    if (!res.ok) return null;
    return (await res.json()) as DiscordCommandsStatus;
  } catch {
    return null;
  }
}

export async function requestDiscordConsult(
  question: string,
  context?: Record<string, unknown>,
): Promise<{ exchange: DiscordConsultExchange; contextSummary: Record<string, unknown> }> {
  const res = await authFetch('/api/discord/consultar', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question, ...(context ? { context } : {}) }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    exchange?: DiscordConsultExchange;
    contextSummary?: Record<string, unknown>;
    error?: string;
  };
  if (!res.ok || !data.exchange) {
    throw new Error(data.error || `No se pudo ejecutar /consultar (HTTP ${res.status})`);
  }
  return {
    exchange: data.exchange,
    contextSummary: data.contextSummary ?? {},
  };
}

export async function syncRadarContextToServer(payload: {
  orderFlowSummary: OrderFlowSignalSummary | null;
  latestConfirmation: EntryConfirmationRecord | null;
  activeZones: EntryConfirmationRecord[];
  recentConfirmations: EntryConfirmationRecord[];
  lastClosedPrice?: number | null;
  isBacktest?: boolean;
}): Promise<void> {
  try {
    await authFetch('/api/discord/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    // Non-blocking sync for Discord slash commands
  }
}

export async function fetchCapitalRiskSummary(params: {
  trades: EntryConfirmationRecord[];
  currentPrice: number | null;
  config: CapitalRiskConfig;
}): Promise<CapitalRiskSummary | null> {
  try {
    const cleanTrades = params.trades.slice(0, 80).map((t) => {
      const { preTradeSnapshot: _omit, ...rest } = t;
      void _omit;
      return rest;
    });
    const res = await authFetch('/api/radar/capital-risk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        trades: cleanTrades,
        currentPrice: params.currentPrice,
        config: params.config,
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as { summary?: CapitalRiskSummary } | null;
    return data?.summary ?? null;
  } catch {
    return null;
  }
}

export async function fetchAiUsage(): Promise<AiUsageSnapshot | null> {
  try {
    const res = await authFetch('/api/ai/usage');
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as { usage?: AiUsageSnapshot } | null;
    return data?.usage ?? null;
  } catch {
    return null;
  }
}

export async function setServerAiProviderMode(
  mode: 'auto' | 'gemini_only' | 'cloud_first',
): Promise<AiUsageSnapshot | null> {
  try {
    const res = await authFetch('/api/ai/provider-mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as { usage?: AiUsageSnapshot } | null;
    return data?.usage ?? null;
  } catch {
    return null;
  }
}

export async function updateAndTestDerivCredentials(params: {
  token?: string;
  accountId?: string;
  accountMode?: 'demo' | 'real';
  patAppId?: string;
  authMode?: DerivAuthMode;
  clearRuntimeToken?: boolean;
  resetToEnv?: boolean;
  symbol: DerivSymbol;
  interval: '1m' | '3m';
}): Promise<{ ok: boolean; derivConnection: DerivConnectionState }> {
  const existingProfile = loadDerivAccountProfile();
  const nextAccountMode = params.accountMode ?? existingProfile.accountMode;
  if (params.clearRuntimeToken || params.resetToEnv) {
    saveDerivAccountProfile({
      ...existingProfile,
      accountMode: nextAccountMode,
      appId: params.patAppId ?? existingProfile.appId,
      apiToken: '',
    });
    setBrowserDerivAuthConfig({
      mode: 'public',
      accountMode: nextAccountMode,
      token: '',
      accountId: params.clearRuntimeToken ? '' : params.accountId,
      patAppId: params.patAppId,
    });
  } else {
    const cleanToken =
      params.token !== undefined
        ? normalizeDerivBearerToken(params.token)
        : normalizeDerivBearerToken(existingProfile.apiToken);
    const cleanAppId = (params.patAppId ?? existingProfile.appId).replace(/[\r\n]+/g, '').trim();
    let resolvedAccountId =
      params.accountId !== undefined
        ? params.accountId.replace(/[\r\n]+/g, '').trim()
        : nextAccountMode === 'real'
          ? existingProfile.realAccountId.replace(/[\r\n]+/g, '').trim()
          : existingProfile.demoAccountId.replace(/[\r\n]+/g, '').trim();

    saveDerivAccountProfile({
      ...existingProfile,
      accountMode: nextAccountMode,
      demoAccountId:
        nextAccountMode === 'demo' && params.accountId !== undefined
          ? params.accountId.trim()
          : existingProfile.demoAccountId,
      realAccountId:
        nextAccountMode === 'real' && params.accountId !== undefined
          ? params.accountId.trim()
          : existingProfile.realAccountId,
      appId: cleanAppId,
      apiToken: cleanToken,
    });

    // Auto-discover options account IDs (DOT/ROT or legacy CR/VRTC) when token is present and accountId is empty
    if (cleanToken && !resolvedAccountId) {
      const discovered = await discoverDerivAccounts({
        token: cleanToken,
        patAppId: cleanAppId,
        accountMode: nextAccountMode,
      });
      if (!discovered.selected) {
        const listText =
          discovered.accounts.length > 0
            ? discovered.accounts
                .map((a) => `${a.accountId} (${a.accountType.toUpperCase()})`)
                .join(', ')
            : 'ninguna cuenta Options devuelta';
        throw new Error(
          `No se encontró cuenta ${nextAccountMode.toUpperCase()} para este token en api.derivws.com. Detectadas: ${listText}.`,
        );
      }
      resolvedAccountId = discovered.selected.accountId;
    }

    setBrowserDerivAuthConfig({
      mode: cleanToken ? 'pat_otp' : 'public',
      accountMode: nextAccountMode,
      token: cleanToken,
      accountId: resolvedAccountId,
      patAppId: cleanAppId,
    });
  }
  const tested = await testBrowserDerivConnection({
    symbol: params.symbol,
    interval: params.interval,
  });
  return {
    ok: tested.check.status === 'ok',
    derivConnection: tested.derivConnection,
  };
}

export async function requestAuditAiSynthesis(
  summary: Record<string, unknown>,
): Promise<QuantAuditAiSynthesis> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const res = await authFetch('/api/audit/ai', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ summary }),
      signal: controller.signal,
    });
    const data = (await res.json().catch(() => ({}))) as Partial<QuantAuditAiSynthesis> & { error?: string };
    if (!res.ok || !data.executiveSummary) {
      throw new Error(data.error || `No se pudo generar la síntesis IA (HTTP ${res.status})`);
    }
    return {
      executiveSummary: data.executiveSummary,
      contextInsights: Array.isArray(data.contextInsights) ? data.contextInsights : [],
      overfittingCaution: data.overfittingCaution ?? '',
      promotionVerdict: data.promotionVerdict ?? '',
      model: data.model ?? 'gemini-helium',
      providerUsed: data.providerUsed,
      failoverUsed: Boolean(data.failoverUsed),
      fallback: Boolean(data.fallback),
      cached: Boolean(data.cached),
      aiError: data.aiError,
      generatedAt: data.generatedAt ?? new Date().toISOString(),
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Tiempo de espera agotado al consultar la síntesis IA de auditoría.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}


