import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart2,
  Bell,
  BookOpen,
  Cpu,
  Pause,
  Play,
  Power,
  RefreshCw,
  Send,
  Sparkles,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type {
  AiUsageSnapshot,
  Candle,
  CapitalRiskConfig,
  CapitalRiskSummary,
  CapitalRiskUnit,
  DerivConnectionState,
  DerivSymbol,
  EntryConfirmationRecord,
  EntryConfirmationState,
  KairosAlertLogEntry,
  KairosAnalysis,
  OrderBookMarket,
  OrderBookSnapshot,
  OrderFlowAuditRecord,
  OrderFlowSignalSummary,
  OrderFlowSoftFilterConfig,
  QuantitativeOverlay,
  ServerStatus,
  SessionInfo,
  WatcherAiFallback,
  WatcherAiReview,
  WatcherRadarEntry,
  WatcherStatusSnapshot,
} from '../types/market';
import { isWatcherFeedFresh } from '../lib/kairosAlerts';
import { formatPrice } from '../lib/discordFormatter';
import {
  DERIV_PAT_APP_ID,
  DERIV_WS_PUBLIC_URL,
  isValidDerivAppId,
  normalizeDerivBearerToken,
  type DerivAuthMode,
} from '../lib/derivWsClient';
import {
  getBrowserDerivAuthConfig,
  hasBrowserDerivToken,
  subscribeBrowserDerivAccounts,
} from '../lib/marketApi';
import {
  getActiveAccountId,
  loadDerivAccountProfile,
} from '../lib/derivTrading';
import { DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG } from '../lib/orderFlowSoftFilter';
import { CapitalRiskPanel, type CapitalRiskQuickFilter } from './CapitalRiskPanel';
import { EntryTradeChartModal } from './EntryTradeChartModal';
import { OrderFlowSoftFilterCard } from './OrderFlowSoftFilterCard';

interface BotRadarPanelProps {
  symbol: DerivSymbol;
  execInterval: '1m' | '3m';
  isBtcPair: boolean;
  isSimulated: boolean;
  sourceLabel: string;
  fetchedAt?: string;
  autoAlertsEnabled: boolean;
  onToggleAutoAlerts: (enabled: boolean) => void;
  watcherStatus: WatcherStatusSnapshot;
  watcherAiFallback: WatcherAiFallback;
  onChangeWatcherAiFallback: (value: WatcherAiFallback) => void;
  lastWatcherAiReview: WatcherAiReview | null;
  session: SessionInfo;
  kairos: KairosAnalysis;
  execQuant: QuantitativeOverlay;
  lastClosedPrice: number | null;
  radarLatest: WatcherRadarEntry | null;
  radarHistory: WatcherRadarEntry[];
  alertLog: KairosAlertLogEntry[];
  orderBookMarket: OrderBookMarket;
  orderBookIncludeInAi: boolean;
  onToggleOrderBookIncludeInAi: (enabled: boolean) => void;
  orderBookSnapshot: OrderBookSnapshot | null;
  orderBookError: string | null;
  orderBookLoading: boolean;
  onCheckOrderBook: () => void;
  onRefreshFeed: () => void;
  feedLoading: boolean;
  onSendTestAlert: () => void;
  sendingTestAlert: boolean;
  testAlertFeedback: { type: 'ok' | 'error'; text: string } | null;
  onOpenOrderBookTab: () => void;
  orderFlowSummary: OrderFlowSignalSummary | null;
  orderFlowServerSynced?: boolean;
  onRequestAiSummary: () => void;
  aiSummaryLoading: boolean;
  onSendSummaryToDiscord: () => void;
  sendingSummaryDiscord: boolean;
  aiSummaryFeedback: { type: 'ok' | 'error'; text: string } | null;
  latestConfirmation: EntryConfirmationRecord | null;
  confirmationHistory: EntryConfirmationRecord[];
  fallbackCandles?: Candle[];
  onSendConfirmationEmbed: (signal: EntryConfirmationRecord) => void;
  sendingConfirmationId: string | null;
  confirmationFeedback: { type: 'ok' | 'error'; text: string } | null;
  capitalRiskSummary: CapitalRiskSummary;
  capitalRiskConfig: CapitalRiskConfig;
  onChangeCapitalRiskConfig: (next: CapitalRiskConfig) => void;
  capitalRiskServerSynced?: boolean;
  onExportCapitalRiskDiscord: (unit: CapitalRiskUnit) => void;
  capitalRiskExporting?: boolean;
  capitalRiskExportFeedback?: { type: 'ok' | 'error'; text: string } | null;
  aiMasterEnabled: boolean;
  onToggleAiMaster: (enabled: boolean) => void;
  aiUsage: AiUsageSnapshot | null;
  serverStatus: ServerStatus;
  derivConnection: DerivConnectionState | null;
  preferBinanceBackup: boolean;
  onTogglePreferBinanceBackup: (enabled: boolean) => void;
  onUpdateDerivCredentials: (creds: {
    apiToken?: string;
    accountId?: string;
    patAppId?: string;
    authMode?: DerivAuthMode;
    clearToken?: boolean;
  }) => Promise<{ ok: boolean; status: string; detail: string }>;
  softFilterConfig?: OrderFlowSoftFilterConfig;
  onChangeSoftFilterConfig?: (next: OrderFlowSoftFilterConfig) => void;
  orderFlowAuditHistory?: OrderFlowAuditRecord[];
  onRefreshOrderFlowAudit?: () => void;
  orderFlowAuditLoading?: boolean;
}

type RadarViewTab = 'flow' | 'alerts';
type LogFilterMode = 'discards' | 'all';
type ConfirmationFilterMode = 'ALL' | 'SL_CLOSED' | EntryConfirmationState;

const CONFIRMATION_STATE_META: Record<
  EntryConfirmationState,
  { label: string; badgeClass: string }
> = {
  CONFIRMADA: {
    label: 'Confirmada',
    badgeClass: 'border-emerald-500/50 bg-emerald-500/20 text-emerald-200',
  },
  CANDIDATA_A_VERIFICAR: {
    label: 'Candidata',
    badgeClass: 'border-amber-500/45 bg-amber-500/15 text-amber-200',
  },
  RETEST_ZONA: {
    label: 'Retest zona',
    badgeClass: 'border-amber-500/45 bg-amber-500/15 text-amber-200',
  },
  EJECUTADA: {
    label: 'Ejecutada',
    badgeClass: 'border-blue-500/50 bg-blue-500/20 text-blue-200',
  },
  INVALIDADA: {
    label: 'Invalidada',
    badgeClass: 'border-slate-600/60 bg-slate-800/80 text-slate-300',
  },
};

function fmtPx(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return value.toLocaleString('en-US', {
    minimumFractionDigits: value >= 100 ? 2 : 4,
    maximumFractionDigits: value >= 100 ? 2 : 4,
  });
}

const OUTCOME_LABELS: Record<WatcherRadarEntry['outcome'], string> = {
  enviada: 'Enviada',
  descartada_ia: 'Descartada IA',
  observar_ia: 'Observar IA',
  bloqueada: 'Bloqueada',
  espera: 'En espera',
  error: 'Error',
  sin_resumen_ia: 'Sin resumen IA',
};

const OUTCOME_TEXT_CLASSES: Record<WatcherRadarEntry['outcome'], string> = {
  enviada: 'text-emerald-400',
  sin_resumen_ia: 'text-amber-300',
  descartada_ia: 'text-amber-400',
  observar_ia: 'text-amber-400',
  bloqueada: 'text-rose-400',
  error: 'text-rose-400',
  espera: 'text-slate-400',
};

const WATCHER_STATE_META: Record<
  WatcherStatusSnapshot['state'],
  { label: string; className: string }
> = {
  idle: { label: 'En espera / Pausa', className: 'text-slate-300' },
  analyzing: { label: 'Analizando IA', className: 'text-blue-400' },
  sent: { label: 'Alerta enviada', className: 'text-emerald-400' },
  discarded: { label: 'Descartada / Observar', className: 'text-amber-400' },
  blocked: { label: 'Bloqueada', className: 'text-rose-400' },
  error: { label: 'Error controlado', className: 'text-rose-400' },
};

function formatUtcTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  return `${new Date(ms).toISOString().slice(11, 19)} UTC`;
}

function formatUtcDateShort(iso: string | null | undefined): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toISOString().slice(0, 10);
}

function formatExactUtcWithAge(iso: string | null | undefined): {
  exact: string;
  age: string;
} {
  if (!iso) return { exact: '—', age: '' };
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return { exact: '—', age: '' };
  const d = new Date(ms);
  const exact = `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 19)} UTC`;
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  let age = 'ahora';
  if (diffSec < 60) age = `hace ${diffSec} s`;
  else if (diffSec < 3600) age = `hace ${Math.floor(diffSec / 60)} min`;
  else if (diffSec < 86_400) age = `hace ${Math.floor(diffSec / 3600)} h`;
  else age = `hace ${Math.floor(diffSec / 86_400)} d`;
  return { exact, age };
}

function isTechnicalOnlyAiStatus(status: string | null | undefined): boolean {
  if (!status) return true;
  const s = status.toLowerCase();
  return (
    s.includes('sin opini') ||
    s.includes('fallback') ||
    s.includes('sin cuota') ||
    s.includes('solo técnica') ||
    s.includes('ia off')
  );
}

export function BotRadarPanel({
  symbol,
  execInterval,
  isBtcPair,
  isSimulated,
  sourceLabel,
  fetchedAt,
  autoAlertsEnabled,
  onToggleAutoAlerts,
  watcherStatus,
  watcherAiFallback,
  onChangeWatcherAiFallback,
  lastWatcherAiReview,
  session,
  kairos,
  execQuant,
  lastClosedPrice,
  radarLatest,
  radarHistory,
  alertLog,
  orderBookMarket,
  orderBookIncludeInAi,
  onToggleOrderBookIncludeInAi,
  orderBookSnapshot,
  orderBookError,
  orderBookLoading,
  onCheckOrderBook,
  onRefreshFeed,
  feedLoading,
  onSendTestAlert,
  sendingTestAlert,
  testAlertFeedback,
  onOpenOrderBookTab,
  orderFlowSummary,
  orderFlowServerSynced = false,
  onRequestAiSummary,
  aiSummaryLoading,
  onSendSummaryToDiscord,
  sendingSummaryDiscord,
  aiSummaryFeedback,
  latestConfirmation,
  confirmationHistory,
  fallbackCandles = [],
  onSendConfirmationEmbed,
  sendingConfirmationId,
  confirmationFeedback,
  capitalRiskSummary,
  capitalRiskConfig,
  onChangeCapitalRiskConfig,
  capitalRiskServerSynced = false,
  onExportCapitalRiskDiscord,
  capitalRiskExporting = false,
  capitalRiskExportFeedback = null,
  aiMasterEnabled,
  onToggleAiMaster,
  aiUsage,
  serverStatus,
  derivConnection,
  preferBinanceBackup,
  onTogglePreferBinanceBackup,
  onUpdateDerivCredentials,
  softFilterConfig = DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG,
  onChangeSoftFilterConfig,
  orderFlowAuditHistory = [],
  onRefreshOrderFlowAudit,
  orderFlowAuditLoading = false,
}: BotRadarPanelProps) {
  const [radarTab, setRadarTab] = useState<RadarViewTab>('flow');
  const [logFilter, setLogFilter] = useState<LogFilterMode>('discards');
  const [confirmFilter, setConfirmFilter] = useState<ConfirmationFilterMode>('ALL');
  const [selectedDateFilter, setSelectedDateFilter] = useState<string | null>(null);
  const [selectedTrade, setSelectedTrade] = useState<EntryConfirmationRecord | null>(null);
  const [derivEditorOpen, setDerivEditorOpen] = useState(false);
  const [derivAuthMode, setDerivAuthMode] = useState<DerivAuthMode>(
    () => getBrowserDerivAuthConfig().mode,
  );
  const [derivAppIdInput, setDerivAppIdInput] = useState(
    () => loadDerivAccountProfile().appId || getBrowserDerivAuthConfig().patAppId || DERIV_PAT_APP_ID,
  );
  const [derivAccountIdInput, setDerivAccountIdInput] = useState(() => {
    const profile = loadDerivAccountProfile();
    return getActiveAccountId(profile) || getBrowserDerivAuthConfig().accountId || '';
  });
  const [derivTokenInput, setDerivTokenInput] = useState(
    () => loadDerivAccountProfile().apiToken || '',
  );
  const [derivSaving, setDerivSaving] = useState(false);
  const [derivSaveFeedback, setDerivSaveFeedback] = useState<{
    type: 'ok' | 'error';
    text: string;
  } | null>(null);

  useEffect(() => {
    return subscribeBrowserDerivAccounts(() => {
      const profile = loadDerivAccountProfile();
      setDerivAppIdInput(profile.appId || DERIV_PAT_APP_ID);
      setDerivAccountIdInput(getActiveAccountId(profile));
      setDerivTokenInput(profile.apiToken || '');
      if (profile.apiToken.trim()) {
        setDerivAuthMode('pat_otp');
      }
    });
  }, []);

  const cleanDerivAppId = derivAppIdInput.trim() || DERIV_PAT_APP_ID;
  const derivAppIdValid = isValidDerivAppId(cleanDerivAppId);

  const handleApplyDerivCreds = async (clearToken = false) => {
    if (!derivAppIdValid) {
      setDerivSaveFeedback({
        type: 'error',
        text: `App ID de Deriv inválido ("${cleanDerivAppId}"). Usa caracteres alfanuméricos (ej. ${DERIV_PAT_APP_ID}).`,
      });
      return;
    }
    setDerivSaving(true);
    setDerivSaveFeedback(null);
    try {
      const storedToken = normalizeDerivBearerToken(loadDerivAccountProfile().apiToken);
      const typedToken = normalizeDerivBearerToken(derivTokenInput);
      const effectiveToken = clearToken ? '' : typedToken || storedToken;
      const effectiveMode: DerivAuthMode =
        !clearToken && effectiveToken && derivAuthMode === 'pat_otp'
          ? 'pat_otp'
          : !clearToken && effectiveToken && hasBrowserDerivToken()
            ? 'pat_otp'
            : 'public';
      if (clearToken) {
        setDerivAuthMode('public');
        setDerivTokenInput('');
      }
      const res = await onUpdateDerivCredentials({
        authMode: effectiveMode,
        accountId: derivAccountIdInput.trim(),
        patAppId: cleanDerivAppId,
        apiToken: effectiveToken,
        clearToken,
      });
      const updated = loadDerivAccountProfile();
      setDerivAccountIdInput(getActiveAccountId(updated));
      setDerivAppIdInput(updated.appId || cleanDerivAppId);
      setDerivTokenInput(updated.apiToken || '');
      setDerivSaveFeedback({
        type: res.ok ? 'ok' : 'error',
        text: res.detail,
      });
    } finally {
      setDerivSaving(false);
    }
  };

  const allConfirmations = useMemo(
    () =>
      confirmationHistory.length > 0
        ? confirmationHistory
        : latestConfirmation
          ? [latestConfirmation]
          : [],
    [confirmationHistory, latestConfirmation],
  );

  const handleSelectDateFilter = (dateUtc: string | null) => {
    setSelectedDateFilter(dateUtc);
    if (dateUtc) {
      setRadarTab('alerts');
      setConfirmFilter('ALL');
    }
  };

  const confirmCounts = useMemo(() => {
    let confirmed = 0;
    let executed = 0;
    let watch = 0;
    let slClosed = 0;
    for (const item of allConfirmations) {
      if (item.closedReason === 'SL') slClosed += 1;
      if (item.state === 'CONFIRMADA') confirmed += 1;
      else if (item.state === 'EJECUTADA') executed += 1;
      else if (item.state === 'CANDIDATA_A_VERIFICAR' || item.state === 'RETEST_ZONA') watch += 1;
    }
    return { confirmed, executed, watch, slClosed, total: allConfirmations.length };
  }, [allConfirmations]);

  const slClosedTrades = useMemo(
    () => allConfirmations.filter((item) => item.closedReason === 'SL'),
    [allConfirmations],
  );

  const filteredConfirmations = useMemo(() => {
    const byDate = selectedDateFilter
      ? allConfirmations.filter((item) => {
          const createdDate = item.timestampUtc.slice(0, 10);
          const exitDate =
            typeof item.exitTime === 'number' && Number.isFinite(item.exitTime) && item.exitTime > 0
              ? new Date(item.exitTime * 1000).toISOString().slice(0, 10)
              : '';
          return createdDate === selectedDateFilter || exitDate === selectedDateFilter;
        })
      : allConfirmations;

    if (confirmFilter === 'ALL') return byDate.slice(0, 35);
    if (confirmFilter === 'SL_CLOSED') {
      return byDate.filter((item) => item.closedReason === 'SL').slice(0, 35);
    }
    return byDate.filter((item) => item.state === confirmFilter).slice(0, 35);
  }, [allConfirmations, confirmFilter, selectedDateFilter]);

  const closedCandleIso = kairos.lastClosedCandleTime
    ? new Date(kairos.lastClosedCandleTime * 1000).toISOString()
    : radarLatest?.closedCandleTimeUtc ?? null;

  const freshness = isWatcherFeedFresh(fetchedAt, kairos.lastClosedCandleTime, execInterval);
  const stateMeta = !isBtcPair
    ? { label: 'No-BTC ignorado', className: 'text-amber-400' }
    : autoAlertsEnabled
      ? WATCHER_STATE_META[watcherStatus.state]
      : { label: 'En pausa', className: 'text-slate-400' };

  const lastDiscordEntry = alertLog.find((entry) => entry.status === 'enviada' || entry.status === 'prueba' || entry.status === 'error') ?? null;

  const effectiveBookStatus: 'ok' | 'degraded' | 'error' | 'omitido' = orderBookError
    ? 'error'
    : orderBookSnapshot
      ? orderBookSnapshot.status === 'degraded'
        ? 'degraded'
        : 'ok'
      : radarLatest?.orderBookStatus ?? 'omitido';

  const effectiveBookLabel =
    effectiveBookStatus === 'ok'
      ? 'OK en vivo'
      : effectiveBookStatus === 'degraded'
        ? 'Degradado (caché)'
        : effectiveBookStatus === 'error'
          ? 'Error / Sin conexión'
          : 'En espera bajo demanda';

  const effectiveBookClass =
    effectiveBookStatus === 'ok'
      ? 'text-emerald-400'
      : effectiveBookStatus === 'degraded'
        ? 'text-amber-400'
        : effectiveBookStatus === 'error'
          ? 'text-rose-400'
          : 'text-slate-400';

  // Combine short discard records from radarHistory and alertLog cleanly
  const filteredLog = useMemo(() => {
    const isDiscardOutcome = (o: WatcherRadarEntry['outcome']) =>
      o === 'descartada_ia' || o === 'observar_ia' || o === 'bloqueada' || o === 'error';

    const list =
      logFilter === 'discards'
        ? radarHistory.filter((item) => isDiscardOutcome(item.outcome))
        : radarHistory;

    return list.slice(0, 12);
  }, [radarHistory, logFilter]);

  const discardCount = useMemo(
    () =>
      radarHistory.filter(
        (item) =>
          item.outcome === 'descartada_ia' ||
          item.outcome === 'observar_ia' ||
          item.outcome === 'bloqueada' ||
          item.outcome === 'error',
      ).length,
    [radarHistory],
  );

  const filterRows: Array<{
    label: string;
    value: string;
    tone: 'ok' | 'warn' | 'block' | 'neutral';
    detail?: string;
  }> = [
    {
      label: 'Par permitido (solo BTC)',
      value: isBtcPair ? `${symbol} · Habilitado` : `${symbol} · Ignorado`,
      tone: isBtcPair ? 'ok' : 'block',
    },
    {
      label: 'Sesión UTC y Killzone',
      value: session.isKillzone ? `${session.shortName} · Killzone activa` : `${session.shortName} · Fuera de KZ`,
      tone: session.isKillzone ? 'ok' : 'neutral',
      detail: session.windowUtc,
    },
    {
      label: 'Bloqueo HTF',
      value: kairos.htfBlocked ? 'Sí (bloqueado)' : 'No (despejado)',
      tone: kairos.htfBlocked ? 'block' : 'ok',
      detail: kairos.htfBlockReason ?? undefined,
    },
    {
      label: 'Inducement dominante',
      value: kairos.dominantInducementTier,
      tone:
        kairos.dominantInducementTier === 'Mayor'
          ? 'warn'
          : kairos.dominantInducementTier === 'Ninguno'
            ? 'neutral'
            : 'ok',
    },
    {
      label: 'Timing de pullback',
      value: kairos.pullbackTimingOk ? 'OK' : 'Pendiente',
      tone: kairos.pullbackTimingOk ? 'ok' : 'warn',
      detail: kairos.pullbackTimingNote,
    },
    {
      label: 'Gatillo al cierre',
      value: kairos.trigger.confirmed
        ? `${kairos.trigger.kind} (${kairos.trigger.direction === 'long' ? 'Long' : 'Short'})`
        : `${kairos.trigger.kind} · Sin confirmar`,
      tone: kairos.trigger.confirmed ? 'ok' : 'neutral',
    },
    {
      label: 'Semáforo Kairos',
      value: `${kairos.alertState} · RSI ${execQuant.currentRsi.toFixed(1)} · RVOL ${execQuant.currentRvol.toFixed(2)}x`,
      tone:
        kairos.alertState === 'READY'
          ? 'ok'
          : kairos.alertState === 'BLOCKED'
            ? 'block'
            : kairos.alertState === 'CAUTION'
              ? 'warn'
              : 'neutral',
    },
    {
      label: 'Escenario activo',
      value: kairos.scenario,
      tone: kairos.scenario.includes('Whipsaw') ? 'warn' : 'neutral',
    },
  ];

  const toneClass = (tone: 'ok' | 'warn' | 'block' | 'neutral') =>
    tone === 'ok'
      ? 'text-emerald-400'
      : tone === 'warn'
        ? 'text-amber-400'
        : tone === 'block'
          ? 'text-rose-400'
          : 'text-slate-300';

  return (
    <div className="space-y-5">
      {/* Workspace Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-[var(--font-display)] text-xl font-semibold tracking-tight text-slate-100">
            Radar Bot
          </h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Seguimiento del vigía automático BTC · {symbol} {execInterval.toUpperCase()} con respaldo M5 · Evaluación estricta en velas cerradas
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onToggleAutoAlerts(!autoAlertsEnabled)}
            className={`inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              autoAlertsEnabled
                ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/20'
                : 'border-slate-700 bg-[#151924] text-slate-200 hover:bg-slate-800'
            }`}
          >
            {autoAlertsEnabled ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            {autoAlertsEnabled ? 'Pausar vigía' : 'Activar vigía'}
          </button>

          <button
            type="button"
            onClick={onCheckOrderBook}
            disabled={orderBookLoading}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-700 bg-[#151924] hover:bg-slate-800 disabled:opacity-60 text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <BookOpen className={`w-3.5 h-3.5 ${orderBookLoading ? 'animate-pulse' : ''}`} />
            {orderBookLoading ? 'Consultando…' : 'Consultar libro'}
          </button>

          <button
            type="button"
            onClick={onRefreshFeed}
            disabled={feedLoading}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium rounded-lg btn-neon-primary disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${feedLoading ? 'animate-spin' : ''}`} />
            Refrescar feed
          </button>
        </div>
      </div>

      {/* Simulated origin warning banner */}
      {isSimulated && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200 flex flex-wrap items-center justify-between gap-2">
          <span>
            Origen de datos en modo simulado ({sourceLabel}). Los envíos automáticos a Discord permanecen bloqueados hasta recuperar feed en vivo.
          </span>
          <button
            type="button"
            onClick={onRefreshFeed}
            className="underline hover:text-white whitespace-nowrap cursor-pointer"
          >
            Reintentar en vivo
          </button>
        </div>
      )}

      {/* 4-column Institutional KPI Strip */}
      <section
        aria-label="Resumen del vigía automático"
        className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 rounded-xl border neon-cyan bg-[#0E1118] divide-y sm:divide-y-0 sm:divide-x divide-slate-800/70"
      >
        <div className="p-4 space-y-1">
          <p className="text-xs text-slate-400">Estado del vigía</p>
          <p className={`font-[var(--font-display)] text-lg font-semibold ${stateMeta.className}`}>
            {stateMeta.label}
          </p>
          <p className="text-[11px] text-slate-400 leading-snug line-clamp-2">
            {watcherStatus.message}
            {watcherStatus.updatedAtUtc ? ` · ${watcherStatus.updatedAtUtc} UTC` : ''}
          </p>
        </div>

        <div className="p-4 space-y-1">
          <p className="text-xs text-slate-400">Origen de datos</p>
          <p
            className={`font-[var(--font-display)] text-lg font-semibold ${
              isSimulated ? 'text-amber-400' : 'text-emerald-400'
            }`}
          >
            {isSimulated ? 'Simulado' : 'Real en vivo'}
          </p>
          <p className="text-[11px] text-slate-400 font-mono tabular-nums">
            {sourceLabel} · {symbol} · {execInterval.toUpperCase()}
          </p>
        </div>

        <div className="p-4 space-y-1">
          <p className="text-xs text-slate-400">Última vela cerrada</p>
          <p className="font-mono text-lg font-semibold text-slate-100 tabular-nums">
            {lastClosedPrice !== null && lastClosedPrice > 0 ? `$${formatPrice(lastClosedPrice)}` : '—'}
          </p>
          <p className="text-[11px] font-mono tabular-nums text-slate-400">
            <span>{formatUtcTime(closedCandleIso)}</span>
            {closedCandleIso && (
              <>
                <span aria-hidden="true"> · </span>
                <span className={freshness.ok ? 'text-emerald-400 font-sans' : 'text-amber-400 font-sans'}>
                  {freshness.ok ? 'Fresca' : 'Desactualizada'}
                </span>
              </>
            )}
          </p>
        </div>

        <div className="p-4 space-y-1">
          <p className="text-xs text-slate-400">Libro BTC bajo demanda</p>
          <p className={`font-[var(--font-display)] text-lg font-semibold ${effectiveBookClass}`}>
            {effectiveBookLabel}
          </p>
          <p className="text-[11px] text-slate-400 font-mono tabular-nums">
            {orderBookMarket === 'futures' ? 'Futuros USDⓈ-M' : 'Spot'}
            <span aria-hidden="true"> · </span>
            {orderBookIncludeInAi ? 'Activo para IA' : 'Desactivado'}
            {orderBookSnapshot ? ` · ${orderBookSnapshot.triggerSource}` : ''}
          </p>
        </div>
      </section>

      {/* Prop/Contest Style Capitalization & Risk Module */}
      <CapitalRiskPanel
        summary={capitalRiskSummary}
        config={capitalRiskConfig}
        onChangeConfig={onChangeCapitalRiskConfig}
        selectedDateFilter={selectedDateFilter}
        onSelectDateFilter={handleSelectDateFilter}
        serverSynced={capitalRiskServerSynced}
        symbol={symbol}
        execInterval={execInterval}
        isSimulated={isSimulated}
        watcherLabel={stateMeta.label}
        onExportDiscord={onExportCapitalRiskDiscord}
        exportingDiscord={capitalRiskExporting}
        exportFeedback={capitalRiskExportFeedback}
        onSelectQuickFilter={(mode: CapitalRiskQuickFilter) => {
          setRadarTab('alerts');
          setConfirmFilter(mode);
        }}
      />

      {/* Radar M1 Two-Tab Split Switcher */}
      <div
        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800/80 bg-[#0E1118] p-2"
        role="tablist"
        aria-label="Secciones del Radar M1"
      >
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            role="tab"
            aria-selected={radarTab === 'flow'}
            onClick={() => setRadarTab('flow')}
            className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
              radarTab === 'flow'
                ? 'bg-[#00F5D4] text-[#05070B] font-bold shadow-[0_0_12px_rgba(0,245,212,0.3)]'
                : 'text-slate-300 hover:bg-slate-800/70'
            }`}
          >
            <Activity className="w-3.5 h-3.5" />
            Flujo operativo {execInterval.toUpperCase()}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={radarTab === 'alerts'}
            onClick={() => setRadarTab('alerts')}
            className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
              radarTab === 'alerts'
                ? 'bg-[#00F5D4] text-[#05070B] font-bold shadow-[0_0_12px_rgba(0,245,212,0.3)]'
                : 'text-slate-300 hover:bg-slate-800/70'
            }`}
          >
            <Bell className="w-3.5 h-3.5" />
            Alertas y confirmaciones
            <span className="ml-0.5 rounded bg-black/25 px-1.5 py-0.5 font-mono text-[10px] tabular-nums">
              {confirmCounts.total}
            </span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 px-1.5 text-[11px] font-medium">
          <button
            type="button"
            onClick={() => {
              setRadarTab('alerts');
              setConfirmFilter('CONFIRMADA');
            }}
            className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-emerald-200 hover:bg-emerald-500/25 cursor-pointer"
          >
            <span>Confirmadas</span>
            <span className="font-mono font-semibold tabular-nums">{confirmCounts.confirmed}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setRadarTab('alerts');
              setConfirmFilter('EJECUTADA');
            }}
            className="inline-flex items-center gap-1.5 rounded-md border border-blue-500/40 bg-blue-500/15 px-2.5 py-1 text-blue-200 hover:bg-blue-500/25 cursor-pointer"
          >
            <span>Ejecutadas</span>
            <span className="font-mono font-semibold tabular-nums">{confirmCounts.executed}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setRadarTab('alerts');
              setConfirmFilter('SL_CLOSED');
            }}
            className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 cursor-pointer ${
              confirmCounts.slClosed > 0
                ? 'border-rose-500/50 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25'
                : 'border-slate-700 bg-slate-900/70 text-slate-400 hover:text-slate-200'
            }`}
          >
            <span>Cerradas en SL</span>
            <span className="font-mono font-semibold tabular-nums">{confirmCounts.slClosed}</span>
          </button>
        </div>
      </div>

      {/* TAB 1: Flujo operativo M1 */}
      {radarTab === 'flow' && orderFlowSummary && (
        <section
          aria-label="Huella institucional en vivo"
          className="rounded-xl border neon-cyan bg-[#0E1118] p-4 space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-800/70">
            <div className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
                  Huella institucional · Flujo en vivo
                </h2>
                <span
                  className={`text-[10px] font-mono px-2 py-0.5 rounded border ${
                    orderFlowSummary.feedMode === 'FUTURES_LIVE'
                      ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                      : orderFlowSummary.feedMode === 'SPOT_ONLY'
                        ? 'border-cyan-500/40 bg-cyan-500/12 text-cyan-200'
                        : orderFlowSummary.feedMode === 'SIMULATED'
                          ? 'border-amber-500/45 bg-amber-500/15 text-amber-200'
                          : 'border-slate-700 bg-slate-900 text-slate-400'
                  }`}
                >
                  {orderFlowSummary.feedMode}
                </span>
                {orderFlowServerSynced && (
                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border border-blue-500/35 bg-blue-500/10 text-blue-300">
                    Motor backend
                  </span>
                )}
              </div>
              <p className="text-[11px] text-slate-400">
                Resumen compacto determinista (SMC + ICT + CVD + OBI) listo para Gemini sin enviar velas crudas.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={onRequestAiSummary}
                disabled={aiSummaryLoading}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg btn-neon-primary disabled:opacity-60 transition-colors whitespace-nowrap cursor-pointer"
              >
                <Sparkles className={`w-3.5 h-3.5 ${aiSummaryLoading ? 'animate-pulse' : ''}`} />
                {aiSummaryLoading ? 'Generando resumen…' : 'Resumen ejecutivo IA'}
              </button>
              <button
                type="button"
                onClick={onSendSummaryToDiscord}
                disabled={sendingSummaryDiscord || isSimulated}
                title={
                  isSimulated
                    ? 'Bloqueado en modo simulado para evitar spam.'
                    : 'Enviar resumen actual y dictamen IA a Discord'
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-700 bg-[#151924] hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed text-slate-200 transition-colors whitespace-nowrap cursor-pointer"
              >
                <Send className="w-3.5 h-3.5" />
                {sendingSummaryDiscord ? 'Enviando…' : 'Enviar a Discord'}
              </button>
            </div>
          </div>

          {aiSummaryFeedback && (
            <div
              className={`rounded-lg border px-3 py-2 text-xs ${
                aiSummaryFeedback.type === 'ok'
                  ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
                  : 'border-rose-500/35 bg-rose-500/10 text-rose-200'
              }`}
            >
              {aiSummaryFeedback.text}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-3">
            {/* Bias HTF/LTF */}
            <div className="rounded-lg border border-slate-800/70 bg-[#07080D] p-3 space-y-1">
              <p className="text-[11px] text-slate-500">Sesgo HTF / LTF</p>
              <div className="flex items-center gap-2 text-xs font-mono font-semibold uppercase">
                <span
                  className={
                    orderFlowSummary.htfBias === 'alcista'
                      ? 'text-emerald-400'
                      : orderFlowSummary.htfBias === 'bajista'
                        ? 'text-rose-400'
                        : 'text-slate-300'
                  }
                >
                  M5: {orderFlowSummary.htfBias}
                </span>
                <span className="text-slate-600">/</span>
                <span
                  className={
                    orderFlowSummary.ltfBias === 'alcista'
                      ? 'text-emerald-400'
                      : orderFlowSummary.ltfBias === 'bajista'
                        ? 'text-rose-400'
                        : 'text-slate-300'
                  }
                >
                  {orderFlowSummary.execTf.toUpperCase()}: {orderFlowSummary.ltfBias}
                </span>
              </div>
              <p className="text-[10px] text-slate-500">
                P/D: {orderFlowSummary.pdZone} ({orderFlowSummary.pdPct}%)
                {orderFlowSummary.cisd ? ` · CISD ${orderFlowSummary.cisd === 'bullish' ? '↑' : '↓'}` : ''}
              </p>
            </div>

            {/* AMD Phase / Inducement */}
            <div className="rounded-lg border border-slate-800/70 bg-[#07080D] p-3 space-y-1">
              <p className="text-[11px] text-slate-500">Fase AMD / Inducción</p>
              <p className="text-xs font-medium text-slate-100 leading-snug">
                {orderFlowSummary.amdPhase}
              </p>
              <p className="text-[10px] text-slate-400 truncate" title={orderFlowSummary.inducement}>
                Ind: {orderFlowSummary.inducement}
              </p>
            </div>

            {/* Visual OBI Gauge */}
            <div className="rounded-lg border border-slate-800/70 bg-[#07080D] p-3 space-y-1.5">
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-500">Medidor OBI</span>
                <span className="font-mono text-[10px] text-slate-400">
                  {orderFlowSummary.obi ? `top ${orderFlowSummary.obi.depthUsed}` : 'sin libro'}
                </span>
              </div>
              <div className="relative h-2.5 rounded-full bg-slate-800 overflow-hidden">
                <div className="absolute inset-y-0 left-1/2 w-px bg-slate-500/80 z-10" />
                {orderFlowSummary.obi && orderFlowSummary.obi.value >= 0 && (
                  <div
                    className="absolute inset-y-0 left-1/2 bg-emerald-500 transition-all"
                    style={{ width: `${Math.min(50, Math.abs(orderFlowSummary.obi.value) * 50)}%` }}
                  />
                )}
                {orderFlowSummary.obi && orderFlowSummary.obi.value < 0 && (
                  <div
                    className="absolute inset-y-0 right-1/2 bg-rose-500 transition-all"
                    style={{ width: `${Math.min(50, Math.abs(orderFlowSummary.obi.value) * 50)}%` }}
                  />
                )}
              </div>
              <p className="text-[10px] font-mono text-slate-300 flex items-center justify-between">
                <span>
                  {orderFlowSummary.obi
                    ? `${orderFlowSummary.obi.value > 0 ? '+' : ''}${orderFlowSummary.obi.value.toFixed(2)} (${orderFlowSummary.obi.pct > 0 ? '+' : ''}${orderFlowSummary.obi.pct}%)`
                    : 'Pulsá «Consultar libro»'}
                </span>
                {orderFlowSummary.obi && (
                  <span
                    className={
                      orderFlowSummary.obi.pressure === 'compra'
                        ? 'text-emerald-400'
                        : orderFlowSummary.obi.pressure === 'venta'
                          ? 'text-rose-400'
                          : 'text-slate-400'
                    }
                  >
                    {orderFlowSummary.obi.pressure}
                  </span>
                )}
              </p>
            </div>

            {/* CVD Divergence Badge */}
            <div className="rounded-lg border border-slate-800/70 bg-[#07080D] p-3 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[11px] text-slate-500">Divergencia CVD</p>
                <span
                  className={`text-[10px] font-mono px-1.5 py-0.5 rounded border whitespace-nowrap ${
                    orderFlowSummary.cvd.divergence === 'bullish_absorption'
                      ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-300'
                      : orderFlowSummary.cvd.divergence === 'bearish_absorption'
                        ? 'border-rose-500/45 bg-rose-500/15 text-rose-300'
                        : 'border-slate-700 bg-slate-900 text-slate-400'
                  }`}
                >
                  {orderFlowSummary.cvd.divergence === 'bullish_absorption'
                    ? 'Absorción Alcista'
                    : orderFlowSummary.cvd.divergence === 'bearish_absorption'
                      ? 'Absorción Bajista'
                      : `CVD ${orderFlowSummary.cvd.trend}`}
                </span>
              </div>
              <p className="text-[10px] text-slate-400 leading-snug line-clamp-2">
                {orderFlowSummary.cvd.absorptionHint}
              </p>
            </div>

            {/* Confidence Score */}
            <div className="rounded-lg border border-slate-800/70 bg-[#07080D] p-3 space-y-1.5">
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-500">Confianza señal</span>
                <span
                  className={`font-mono font-semibold uppercase ${
                    orderFlowSummary.confidence.label === 'alta'
                      ? 'text-emerald-400'
                      : orderFlowSummary.confidence.label === 'media'
                        ? 'text-amber-400'
                        : 'text-rose-400'
                  }`}
                >
                  {orderFlowSummary.confidence.score}% · {orderFlowSummary.confidence.label}
                </span>
              </div>
              <div className="h-2 rounded-full bg-slate-800 overflow-hidden">
                <div
                  className={`h-full transition-all ${
                    orderFlowSummary.confidence.label === 'alta'
                      ? 'bg-emerald-500'
                      : orderFlowSummary.confidence.label === 'media'
                        ? 'bg-amber-500'
                        : 'bg-rose-500'
                  }`}
                  style={{ width: `${orderFlowSummary.confidence.score}%` }}
                />
              </div>
              <p className="text-[10px] text-slate-500 truncate" title={orderFlowSummary.confidence.reasons.join(' · ')}>
                {orderFlowSummary.confidence.reasons.join(' · ') || 'Base determinista'}
              </p>
            </div>
          </div>
        </section>
      )}

      {/* TAB 1 Soft Filter: 4 Pilares + Volume Profile + Config + Auditoría */}
      {radarTab === 'flow' && (
        <OrderFlowSoftFilterCard
          evaluation={orderFlowSummary?.softFilter}
          config={softFilterConfig}
          onChangeConfig={onChangeSoftFilterConfig ?? (() => {})}
          auditHistory={orderFlowAuditHistory}
          onRefreshAudit={onRefreshOrderFlowAudit}
          auditLoading={orderFlowAuditLoading}
        />
      )}

      {/* TAB 1 Sub-grid: Control de IA / Failover / Consumo & Feeds (Deriv / Binance) */}
      {radarTab === 'flow' && (
        <section className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-stretch">
          {/* AI Control, Failover & Quota Bar */}
          <div className="xl:col-span-6 rounded-xl border border-slate-800/80 bg-[#0E1118] p-4 flex flex-col justify-between gap-3">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="font-[var(--font-display)] text-sm font-semibold text-slate-100 flex items-center gap-1.5">
                  <Cpu className="w-4 h-4 text-cyan-400" />
                  Control de IA, Failover y Consumo
                </h3>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Switch maestro sin perder tus ajustes ni detener el flujo técnico {execInterval.toUpperCase()}.
                </p>
              </div>

              <button
                type="button"
                role="switch"
                aria-checked={aiMasterEnabled}
                onClick={() => onToggleAiMaster(!aiMasterEnabled)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                  aiMasterEnabled
                    ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
                    : 'border-amber-500/55 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25'
                }`}
              >
                <Power className="w-3.5 h-3.5" />
                {aiMasterEnabled ? 'Con IA: ON' : 'Solo técnica (IA OFF)'}
              </button>
            </div>

            {/* Provider & Cloud Secondary Failover badges */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
              <div className="rounded-lg border border-slate-800/80 bg-[#07080D] px-3 py-2 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-slate-400">Proveedor principal</span>
                  <span
                    className={`font-mono text-[10px] px-1.5 py-0.5 rounded border ${
                      serverStatus.geminiConfigured
                        ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                        : 'border-amber-500/40 bg-amber-500/10 text-amber-300'
                    }`}
                  >
                    {serverStatus.geminiConfigured ? 'Listo' : 'Sin clave'}
                  </span>
                </div>
                <p className="font-mono text-[11px] text-slate-200 truncate">
                  {aiUsage?.primaryProvider ?? 'gemini-helium'}
                </p>
              </div>

              <div className="rounded-lg border border-slate-800/80 bg-[#07080D] px-3 py-2 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-slate-400">Cloud secundario (Failover)</span>
                  <span
                    className={`font-mono text-[10px] px-1.5 py-0.5 rounded border ${
                      aiUsage?.secondaryConfigured
                        ? 'border-cyan-500/40 bg-cyan-500/10 text-cyan-200'
                        : 'border-slate-700 bg-slate-900 text-slate-400'
                    }`}
                  >
                    {aiUsage?.secondaryConfigured ? 'Auto-failover' : 'Lite / Inactivo'}
                  </span>
                </div>
                <p className="font-mono text-[11px] text-slate-200 truncate">
                  {aiUsage?.secondaryProvider ?? 'gemini-3.5-flash-lite / cloud'}
                </p>
              </div>
            </div>

            {/* Live AI Quota & Usage Bar */}
            <div className="rounded-lg border border-slate-800/80 bg-[#07080D] p-3 space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <span className="text-slate-300 font-medium">
                  Consumo IA hoy (UTC):{' '}
                  <span className="font-mono text-slate-100 tabular-nums">
                    {aiUsage ? `${aiUsage.requestsToday} / ${aiUsage.requestsLimitDaily}` : '0 / —'}
                  </span>
                </span>
                <span
                  className={`font-mono font-semibold tabular-nums ${
                    !aiMasterEnabled
                      ? 'text-amber-300'
                      : aiUsage?.quotaState === 'exhausted'
                        ? 'text-rose-400'
                        : aiUsage?.quotaState === 'low'
                          ? 'text-amber-300'
                          : 'text-emerald-300'
                  }`}
                >
                  {!aiMasterEnabled
                    ? 'Ahorro activo (IA OFF)'
                    : aiUsage
                      ? `${aiUsage.remainingPct.toFixed(0)}% cuota libre (${Math.max(0, aiUsage.requestsLimitDaily - aiUsage.requestsToday)} rest.)`
                      : 'Cuota disponible'}
                </span>
              </div>

              <div className="h-2 w-full rounded-full bg-[#151924] overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    !aiMasterEnabled
                      ? 'bg-amber-400'
                      : aiUsage?.quotaState === 'exhausted'
                        ? 'bg-rose-500'
                        : aiUsage?.quotaState === 'low'
                          ? 'bg-amber-400'
                          : 'bg-emerald-500'
                  }`}
                  style={{
                    width: `${Math.min(
                      100,
                      Math.max(3, aiUsage ? 100 - aiUsage.remainingPct : 3),
                    )}%`,
                  }}
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-slate-400 tabular-nums">
                <span>
                  Caché ahorrada: {aiUsage?.cacheHitsToday ?? 0} · Secundario: {aiUsage?.secondaryRequestsToday ?? 0}
                </span>
                <span>
                  Activo:{' '}
                  {!aiMasterEnabled
                    ? 'Solo técnica'
                    : aiUsage?.activeProvider === 'cloud-secondary'
                      ? 'Cloud Secundario'
                      : aiUsage?.activeProvider === 'technical-only'
                        ? 'Fallback técnico'
                        : 'Gemini Primario'}
                </span>
              </div>
              {aiUsage?.lastFailoverReason && (
                <p className="text-[10px] text-amber-300 leading-snug">
                  Último failover: {aiUsage.lastFailoverReason}
                </p>
              )}
            </div>
          </div>

          {/* Feeds & Connections (Deriv isolated WS + Binance reliable backup) */}
          <div className="xl:col-span-6 rounded-xl border border-slate-800/80 bg-[#0E1118] p-4 flex flex-col justify-between gap-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h3 className="font-[var(--font-display)] text-sm font-semibold text-slate-100 flex items-center gap-1.5">
                  {derivConnection?.status === 'error' ? (
                    <WifiOff className="w-4 h-4 text-amber-400" />
                  ) : (
                    <Wifi className="w-4 h-4 text-emerald-400" />
                  )}
                  Feeds y Conexiones (Deriv / Binance)
                </h3>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Cualquier error del WebSocket de Deriv queda aislado y M1 continúa con caché o Binance.
                </p>
              </div>

              <button
                type="button"
                onClick={() => setDerivEditorOpen((prev) => !prev)}
                className="rounded-lg border border-slate-700 bg-[#151924] px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-800 cursor-pointer"
              >
                {derivEditorOpen ? 'Ocultar Deriv' : 'Editar / Reintentar Deriv'}
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
              <div className="rounded-lg border border-slate-800/80 bg-[#07080D] p-3 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-slate-400 break-all">
                    Deriv WS ({derivConnection?.endpoint || serverStatus.derivEndpoint || DERIV_WS_PUBLIC_URL})
                  </span>
                  <span
                    className={`font-mono text-[10px] px-1.5 py-0.5 rounded border ${
                      derivConnection?.status === 'ok'
                        ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                        : derivConnection?.status === 'error'
                          ? 'border-rose-500/45 bg-rose-500/15 text-rose-200'
                          : 'border-amber-500/40 bg-amber-500/10 text-amber-300'
                    }`}
                  >
                    {derivConnection?.reconnecting
                      ? `Reconectando #${derivConnection.reconnectAttempts ?? 1}`
                      : derivConnection?.status === 'ok'
                        ? 'OK en vivo'
                        : derivConnection?.status === 'error'
                          ? 'Error aislado'
                          : 'Degradado / Stand-by'}
                  </span>
                </div>
                <p className="text-[11px] text-slate-300 leading-snug break-words">
                  {derivConnection?.detail ||
                    (isSimulated
                      ? 'Sin conexión Deriv directa; degradación segura activa.'
                      : `Fuente activa ${execInterval.toUpperCase()}: ${sourceLabel}.`)}
                </p>
                {derivConnection?.lastError && (
                  <p className="text-[11px] font-mono text-rose-300 leading-snug break-words">
                    Error WS: {derivConnection.lastError}
                  </p>
                )}
              </div>

              <div className="rounded-lg border border-slate-800/80 bg-[#07080D] p-3 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-slate-400">Respaldo Binance (Spot)</span>
                  <span className="font-mono text-[10px] px-1.5 py-0.5 rounded border border-emerald-500/35 bg-emerald-500/10 text-emerald-300">
                    Disponible
                  </span>
                </div>
                <label className="flex items-center justify-between gap-2 text-[11px] text-slate-200 cursor-pointer">
                  <span>Priorizar Binance en BTC/ETH</span>
                  <input
                    type="checkbox"
                    checked={preferBinanceBackup}
                    onChange={(e) => onTogglePreferBinanceBackup(e.target.checked)}
                    className="accent-[#00F5D4] w-4 h-4 cursor-pointer"
                  />
                </label>
                <p className="text-[10px] text-slate-500">
                  Mantiene M1/M5 con volumen real si Deriv falla.
                </p>
              </div>
            </div>

            {derivEditorOpen && (
              <div className="rounded-lg border border-slate-700/80 bg-[#07080D] p-3 space-y-2.5 text-xs">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setDerivAuthMode('public')}
                    className={`rounded-md border px-2.5 py-1.5 text-left text-[11px] font-medium cursor-pointer ${
                      derivAuthMode === 'public'
                        ? 'border-blue-500 bg-blue-500/15 text-blue-200'
                        : 'border-slate-700 bg-[#0E1118] text-slate-400'
                    }`}
                  >
                    Público directo (sin token)
                  </button>
                  <button
                    type="button"
                    onClick={() => setDerivAuthMode('pat_otp')}
                    className={`rounded-md border px-2.5 py-1.5 text-left text-[11px] font-medium cursor-pointer ${
                      derivAuthMode === 'pat_otp'
                        ? 'border-blue-500 bg-blue-500/15 text-blue-200'
                        : 'border-slate-700 bg-[#0E1118] text-slate-400'
                    }`}
                  >
                    OTP con Token (Deriv-App-ID)
                  </button>
                </div>

                <label className="block space-y-1">
                  <span className="block text-[10px] text-slate-400">
                    App ID (alfanumérico o numérico, ej. {DERIV_PAT_APP_ID})
                  </span>
                  <input
                    type="text"
                    value={derivAppIdInput}
                    onChange={(e) => setDerivAppIdInput(e.target.value)}
                    placeholder={DERIV_PAT_APP_ID}
                    className={`w-full rounded-md border bg-[#0E1118] px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:outline-none ${
                      derivAppIdValid
                        ? 'border-slate-700 focus:border-blue-500'
                        : 'border-rose-500/70 focus:border-rose-400'
                    }`}
                  />
                </label>

                {derivAuthMode === 'pat_otp' && (
                  <label className="block space-y-1">
                    <span className="block text-[10px] text-slate-400">
                      Account ID (opcional: vacío = auto-detectar DOT/ROT o CR/VRTC)
                    </span>
                    <input
                      type="text"
                      value={derivAccountIdInput}
                      onChange={(e) => setDerivAccountIdInput(e.target.value)}
                      placeholder="Ej. DOT90004580, CR123456 o VRTC123456"
                      className="w-full rounded-md border border-slate-700 bg-[#0E1118] px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:outline-none focus:border-blue-500"
                    />
                  </label>
                )}

                <label className="block space-y-1">
                  <span className="block text-[10px] text-slate-400">
                    API Token (PAT) — nunca se envía por WebSocket · flujo OTP en 2 pasos
                  </span>
                  <input
                    type="password"
                    value={derivTokenInput}
                    onChange={(e) => setDerivTokenInput(e.target.value)}
                    placeholder={
                      derivConnection?.tokenConfigured
                        ? '•••••••• (guardado en navegador)'
                        : 'Vacío para feed público directo'
                    }
                    className="w-full rounded-md border border-slate-700 bg-[#0E1118] px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:outline-none focus:border-blue-500"
                  />
                </label>

                {derivSaveFeedback && (
                  <p
                    className={`text-[11px] break-words ${
                      derivSaveFeedback.type === 'ok' ? 'text-emerald-300' : 'text-rose-300'
                    }`}
                  >
                    {derivSaveFeedback.text}
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={derivSaving}
                    onClick={() => void handleApplyDerivCreds(false)}
                    className="btn-neon-primary rounded-md disabled:opacity-60 px-3 py-1.5 text-[11px] font-bold cursor-pointer"
                  >
                    {derivSaving ? 'Probando WS…' : 'Aplicar y reintentar Deriv'}
                  </button>
                  <button
                    type="button"
                    disabled={derivSaving}
                    onClick={() => void handleApplyDerivCreds(true)}
                    className="rounded-md border border-slate-700 bg-[#151924] hover:bg-slate-800 px-2.5 py-1.5 text-[11px] text-slate-300 cursor-pointer"
                  >
                    Limpiar token (público)
                  </button>
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* TAB 2: Alertas y confirmaciones */}
      {radarTab === 'alerts' && (
      <>
      {/* Deterministic Entry Confirmations & Retest Zones (never blocked by Gemini) */}
      <section className="rounded-xl border neon-emerald bg-[#0E1118] p-4 space-y-3.5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
              Confirmaciones de entrada e historial
            </h2>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Motor determinista SMC/ICT + flujo: visible siempre aunque Gemini no opine o esté sin cuota.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono">
            <span className="rounded-md border border-emerald-500/35 bg-emerald-500/10 px-2 py-1 text-emerald-300">
              Radar en vivo: ACTIVO
            </span>
            <span
              className={`rounded-md border px-2 py-1 ${
                isSimulated
                  ? 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                  : autoAlertsEnabled && isBtcPair
                    ? 'border-blue-500/40 bg-blue-500/15 text-blue-300'
                    : 'border-slate-700 bg-slate-900 text-slate-400'
              }`}
            >
              Auto-envío Discord:{' '}
              {isSimulated
                ? 'BLOQUEADO (SIMULATED)'
                : !isBtcPair
                  ? 'BLOQUEADO (NO-BTC)'
                  : autoAlertsEnabled
                    ? 'HABILITADO'
                    : 'EN PAUSA'}
            </span>
          </div>
        </div>

        {latestConfirmation ? (
          <div className="rounded-lg border border-slate-800 bg-[#07080D] p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`rounded border px-2 py-0.5 text-[10px] font-mono font-semibold ${
                    latestConfirmation.side === 'LONG'
                      ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                      : 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                  }`}
                >
                  {latestConfirmation.side}
                </span>
                <span
                  className={`rounded border px-2.5 py-0.5 text-[11px] font-semibold ${
                    CONFIRMATION_STATE_META[latestConfirmation.state].badgeClass
                  }`}
                >
                  {latestConfirmation.closedReason === 'SL'
                    ? 'Cerrada en SL'
                    : CONFIRMATION_STATE_META[latestConfirmation.state].label}
                </span>
                <span className="text-xs font-mono font-semibold text-slate-100">
                  {latestConfirmation.symbol} · {latestConfirmation.tf.toUpperCase()}
                </span>
                {(() => {
                  const ts = formatExactUtcWithAge(latestConfirmation.timestampUtc);
                  return (
                    <span className="text-[11px] font-mono text-cyan-200/90 tabular-nums">
                      {ts.exact}
                      {ts.age ? ` (${ts.age})` : ''}
                    </span>
                  );
                })()}
                {(isTechnicalOnlyAiStatus(latestConfirmation.aiStatus) || !aiMasterEnabled) && (
                  <span className="rounded border border-amber-500/50 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-300">
                    Solo técnica (sin IA)
                  </span>
                )}
              </div>

              <button
                type="button"
                onClick={() => onSendConfirmationEmbed(latestConfirmation)}
                disabled={sendingConfirmationId !== null}
                className="inline-flex items-center gap-1.5 rounded-lg border border-blue-500/40 bg-blue-500/15 px-3 py-1.5 text-[11px] font-medium text-blue-200 hover:bg-blue-500/25 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Send className="w-3.5 h-3.5" />
                {sendingConfirmationId === latestConfirmation.id
                  ? 'Enviando…'
                  : 'Enviar embed a Discord'}
              </button>
            </div>

            <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-2.5 text-xs">
              <div className="rounded-md border border-slate-800/80 bg-[#0E1118] p-2">
                <span className="block text-[10px] text-slate-500">Entrada / Rango</span>
                <span className="font-mono font-semibold text-slate-100 tabular-nums">
                  {latestConfirmation.entryPrice !== null
                    ? `$${fmtPx(latestConfirmation.entryPrice)}`
                    : `${fmtPx(latestConfirmation.zoneLow)}–${fmtPx(latestConfirmation.zoneHigh)}`}
                </span>
              </div>
              <div className="rounded-md border border-slate-800/80 bg-[#0E1118] p-2 col-span-2 md:col-span-2 xl:col-span-2">
                <span className="block text-[10px] text-slate-500">Zona de retesteo</span>
                <span className="font-mono text-[11px] text-amber-200">
                  {latestConfirmation.retestZone}
                </span>
                <span className="block text-[10px] text-slate-400 mt-0.5 leading-snug">
                  {latestConfirmation.retestCondition}
                </span>
              </div>
              <div className="rounded-md border border-slate-800/80 bg-[#0E1118] p-2">
                <span className="block text-[10px] text-slate-500">Invalidación (SL)</span>
                <span className="font-mono font-semibold text-rose-300 tabular-nums">
                  ${fmtPx(latestConfirmation.invalidationPrice)}
                </span>
              </div>
              <div className="rounded-md border border-slate-800/80 bg-[#0E1118] p-2">
                <span className="block text-[10px] text-slate-500">Objetivos (TP)</span>
                <span className="font-mono text-[11px] text-emerald-300 tabular-nums">
                  TP1 ${fmtPx(latestConfirmation.tp1)}
                </span>
                <span className="block font-mono text-[10px] text-emerald-400/80 tabular-nums">
                  TP2 ${fmtPx(latestConfirmation.tp2)}
                </span>
              </div>
              <div className="rounded-md border border-slate-800/80 bg-[#0E1118] p-2">
                <span className="block text-[10px] text-slate-500">CVD / OBI · IA</span>
                <span className="font-mono text-[11px] text-slate-200 tabular-nums">
                  {latestConfirmation.cvdDelta > 0 ? '+' : ''}
                  {latestConfirmation.cvdDelta.toFixed(1)} ·{' '}
                  {latestConfirmation.obi !== null ? latestConfirmation.obi.toFixed(2) : 'N/D'}
                </span>
                <span
                  className={`block text-[10px] truncate ${
                    isTechnicalOnlyAiStatus(latestConfirmation.aiStatus) || !aiMasterEnabled
                      ? 'text-amber-300 font-medium'
                      : 'text-slate-400'
                  }`}
                >
                  {!aiMasterEnabled ? 'IA OFF — Solo técnica' : latestConfirmation.aiStatus} · {latestConfirmation.feedMode}
                </span>
                {latestConfirmation.softFilter && (
                  <span className="block text-[10px] font-mono text-cyan-300/90 tabular-nums">
                    OF {latestConfirmation.softFilter.orderflow_score}/100 · {latestConfirmation.softFilter.decision.toUpperCase()}
                    {latestConfirmation.softFilter.fallback_used ? ' (FB)' : ''}
                  </span>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
              <span>
                <strong className="text-slate-300 font-medium">Lectura técnica:</strong>{' '}
                {latestConfirmation.reason}
              </span>
              <span className="font-mono text-[10px] text-slate-500">
                HTF {latestConfirmation.htfBias.toUpperCase()} / LTF{' '}
                {latestConfirmation.ltfBias.toUpperCase()} · {latestConfirmation.smcPhase}
              </span>
            </div>
          </div>
        ) : (
          <div className="rounded-lg border border-slate-800 bg-[#07080D] p-3.5 text-xs text-slate-400">
            Esperando suficientes velas cerradas y estructura SMC para listar confirmaciones y zonas de retesteo.
          </div>
        )}

        {confirmationFeedback && (
          <div
            className={`rounded-lg border px-3 py-2 text-xs ${
              confirmationFeedback.type === 'ok'
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
            }`}
          >
            {confirmationFeedback.text}
          </div>
        )}

        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-300">
              <span>
                Historial de entradas ({filteredConfirmations.length}) ·{' '}
                <span className="text-slate-500">Hacé clic en una fila para abrir el gráfico interactivo</span>
              </span>
              {selectedDateFilter && (
                <button
                  type="button"
                  onClick={() => setSelectedDateFilter(null)}
                  className="inline-flex items-center gap-1 rounded border border-cyan-500/45 bg-cyan-500/15 px-2 py-0.5 text-[11px] font-mono text-cyan-200 hover:bg-cyan-500/25 cursor-pointer"
                >
                  Filtro día: {selectedDateFilter} · Limpiar
                </button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: 'ALL', label: `Todas (${confirmCounts.total})` },
                  { id: 'CONFIRMADA', label: `Confirmadas (${confirmCounts.confirmed})` },
                  { id: 'EJECUTADA', label: `Ejecutadas (${confirmCounts.executed})` },
                  { id: 'RETEST_ZONA', label: 'Retest zona' },
                  { id: 'CANDIDATA_A_VERIFICAR', label: 'Candidatas' },
                  { id: 'INVALIDADA', label: 'Invalidadas' },
                  { id: 'SL_CLOSED', label: `Cerradas en SL (${confirmCounts.slClosed})` },
                ] as Array<{ id: ConfirmationFilterMode; label: string }>
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setConfirmFilter(tab.id)}
                  className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                    confirmFilter === tab.id
                      ? tab.id === 'SL_CLOSED'
                        ? 'border-rose-500/60 bg-rose-500/20 text-rose-100'
                        : tab.id === 'CONFIRMADA'
                          ? 'border-emerald-500/60 bg-emerald-500/20 text-emerald-100'
                          : tab.id === 'EJECUTADA'
                            ? 'border-blue-500/60 bg-blue-500/20 text-blue-100'
                            : 'border-blue-500/50 bg-blue-500/20 text-blue-100'
                      : 'border-slate-800 bg-[#07080D] text-slate-300 hover:text-white'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          <div className="max-h-[300px] overflow-y-auto overflow-x-auto rounded-lg border border-slate-800/80 bg-[#07080D]">
            <table className="w-full text-left text-[11px]">
              <thead className="sticky top-0 bg-[#151924] text-[10px] uppercase tracking-wider text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2 px-2.5">Hora UTC</th>
                  <th className="py-2 px-2.5">Estado / Lado</th>
                  <th className="py-2 px-2.5">Entrada / Retesteo</th>
                  <th className="py-2 px-2.5">SL</th>
                  <th className="py-2 px-2.5">TP1 / TP2</th>
                  <th className="py-2 px-2.5">HTF/LTF</th>
                  <th className="py-2 px-2.5">CVD / OBI</th>
                  <th className="py-2 px-2.5">IA</th>
                  <th className="py-2 px-2.5 text-right">Acciones</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {filteredConfirmations.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="py-5 text-center text-slate-500">
                      {confirmFilter === 'SL_CLOSED'
                        ? 'No hay operaciones cerradas en Stop Loss en esta sesión.'
                        : 'Sin confirmaciones para el filtro seleccionado.'}
                    </td>
                  </tr>
                ) : (
                  filteredConfirmations.map((item) => {
                    const isSl = item.closedReason === 'SL';
                    const isTp = item.closedReason === 'TP1' || item.closedReason === 'TP2';
                    const ts = formatExactUtcWithAge(item.timestampUtc);
                    const techOnly = isTechnicalOnlyAiStatus(item.aiStatus);
                    return (
                      <tr
                        key={item.id}
                        onClick={() => setSelectedTrade(item)}
                        className={`transition-colors cursor-pointer ${
                          isSl ? 'bg-rose-500/5 hover:bg-rose-500/12' : 'hover:bg-slate-800/50'
                        }`}
                      >
                        <td className="py-2 px-2.5 font-mono text-slate-300 whitespace-nowrap">
                          <div>{ts.exact}</div>
                          {ts.age && (
                            <div className="text-[10px] text-slate-500">{ts.age}</div>
                          )}
                        </td>
                        <td className="py-2 px-2.5 whitespace-nowrap">
                          <span
                            className={`font-mono font-semibold ${
                              item.side === 'LONG' ? 'text-emerald-400' : 'text-rose-400'
                            }`}
                          >
                            {item.side}
                          </span>{' '}
                          <span
                            className={`inline-block rounded border px-2 py-0.5 text-[10px] font-semibold ${
                              isSl
                                ? 'border-rose-500/55 bg-rose-500/20 text-rose-200'
                                : isTp
                                  ? 'border-emerald-500/50 bg-emerald-500/20 text-emerald-200'
                                  : CONFIRMATION_STATE_META[item.state].badgeClass
                            }`}
                          >
                            {isSl
                              ? 'Cerrada en SL'
                              : isTp
                                ? `Ejecutada (${item.closedReason})`
                                : CONFIRMATION_STATE_META[item.state].label}
                          </span>
                        </td>
                        <td className="py-2 px-2.5 font-mono text-slate-200 whitespace-nowrap">
                          <div>
                            {item.entryPrice !== null
                              ? `$${fmtPx(item.entryPrice)}`
                              : `${fmtPx(item.zoneLow)}–${fmtPx(item.zoneHigh)}`}
                          </div>
                          <div className="text-[10px] text-amber-300/80">{item.retestZone}</div>
                        </td>
                        <td className="py-2 px-2.5 font-mono text-rose-300 whitespace-nowrap">
                          ${fmtPx(item.invalidationPrice)}
                        </td>
                        <td className="py-2 px-2.5 font-mono text-emerald-300 whitespace-nowrap">
                          ${fmtPx(item.tp1)} / ${fmtPx(item.tp2)}
                        </td>
                        <td className="py-2 px-2.5 font-mono text-slate-300 whitespace-nowrap">
                          {item.htfBias.slice(0, 3).toUpperCase()}/{item.ltfBias.slice(0, 3).toUpperCase()}
                        </td>
                        <td className="py-2 px-2.5 font-mono text-slate-300 whitespace-nowrap">
                          {item.cvdDelta > 0 ? '+' : ''}
                          {item.cvdDelta.toFixed(1)} / {item.obi !== null ? item.obi.toFixed(2) : 'N/D'}
                        </td>
                        <td className="py-2 px-2.5 whitespace-nowrap">
                          {techOnly ? (
                            <span className="inline-block rounded border border-amber-500/45 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                              Solo técnica
                            </span>
                          ) : (
                            <span className="text-emerald-300">{item.aiStatus}</span>
                          )}
                        </td>
                        <td className="py-2 px-2.5 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedTrade(item);
                              }}
                              className="inline-flex items-center gap-1 rounded border border-slate-700 bg-[#151924] px-2 py-1 text-[10px] font-medium text-slate-200 hover:border-blue-500/60 hover:text-blue-200 cursor-pointer"
                              title="Ver gráfico interactivo y snapshot previo"
                            >
                              <BarChart2 className="w-3 h-3" />
                              Gráfico
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onSendConfirmationEmbed(item);
                              }}
                              disabled={sendingConfirmationId !== null}
                              className="rounded border border-slate-700 bg-[#151924] px-2 py-1 text-[10px] font-medium text-slate-200 hover:border-blue-500/50 hover:text-blue-200 disabled:opacity-50 cursor-pointer"
                            >
                              {sendingConfirmationId === item.id ? '…' : 'Discord'}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Dedicated Stop Loss Post-Mortem Review Section */}
      <section className="rounded-xl border neon-rose bg-[#0E1118] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
            <div>
              <h2 className="font-[var(--font-display)] text-sm font-semibold text-rose-100">
                Revisión de operaciones cerradas en Stop Loss ({slClosedTrades.length})
              </h2>
              <p className="text-[11px] text-slate-400">
                Conserva el snapshot previo (estructura, liquidez y FVG vigentes) para diagnosticar qué falló.
              </p>
            </div>
          </div>
        </div>

        {slClosedTrades.length === 0 ? (
          <div className="rounded-lg border border-slate-800 bg-[#07080D] p-3.5 text-xs text-slate-400">
            No se registraron cierres en Stop Loss en esta sesión. Cuando una señal toque su nivel de invalidación, aparecerá aquí con su snapshot previo.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {slClosedTrades.slice(0, 6).map((item) => {
              const snap = item.preTradeSnapshot;
              return (
                <div
                  key={`sl-${item.id}`}
                  className="rounded-lg border border-rose-500/30 bg-[#07080D] p-3 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="rounded border border-rose-500/50 bg-rose-500/20 px-2 py-0.5 text-[10px] font-mono font-semibold text-rose-200">
                        SL · {item.side}
                      </span>
                      <span className="text-xs font-mono text-slate-100">
                        {item.symbol} {item.tf.toUpperCase()}
                      </span>
                      <span className="text-[10px] font-mono text-slate-400">
                        {(() => {
                          const ts = formatExactUtcWithAge(
                            item.exitTime ? new Date(item.exitTime * 1000).toISOString() : item.timestampUtc,
                          );
                          return `${ts.exact}${ts.age ? ` (${ts.age})` : ''}`;
                        })()}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setSelectedTrade(item)}
                      className="inline-flex items-center gap-1 rounded border border-rose-500/45 bg-rose-500/15 px-2.5 py-1 text-[11px] font-medium text-rose-100 hover:bg-rose-500/25 cursor-pointer"
                    >
                      <BarChart2 className="w-3.5 h-3.5" />
                      Revisar gráfico
                    </button>
                  </div>

                  <p className="text-xs text-rose-100/90 leading-snug">
                    {item.failureDiagnosis || 'Invalidación alcanzada tras entrada.'}
                  </p>

                  <div className="flex flex-wrap items-center gap-3 text-[10px] font-mono text-slate-400">
                    <span>Entrada: ${fmtPx(item.entryPrice ?? (item.zoneLow + item.zoneHigh) / 2)}</span>
                    <span className="text-rose-300">SL: ${fmtPx(item.exitPrice ?? item.invalidationPrice)}</span>
                    {snap && (
                      <>
                        <span>
                          Est: {snap.lastStructure ? `${snap.lastStructure.kind} ${snap.lastStructure.direction}` : '—'}
                        </span>
                        <span>Liquidez: {snap.liquidityPools.length}</span>
                        <span>FVG vig.: {snap.activeFvgs.length}</span>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
      </>
      )}

      {/* Main detail grid split cleanly across the two Radar tabs */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
        {/* Filters evaluated on closed candle (Flujo operativo M1) */}
        <section className={radarTab === 'flow' ? 'xl:col-span-7 rounded-xl border border-slate-800/80 bg-[#0E1118] divide-y divide-slate-800/70' : 'hidden'}>
          <div className="p-4 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
                Filtros de la última evaluación
              </h2>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Reglas aplicadas antes de escalar la vela cerrada a Gemini y Discord.
              </p>
            </div>
            <span className="text-[11px] font-mono text-slate-400 tabular-nums">
              {formatUtcDateShort(closedCandleIso)} {formatUtcTime(closedCandleIso)}
            </span>
          </div>

          <div className="divide-y divide-slate-800/50">
            {filterRows.map((row) => (
              <div key={row.label} className="px-4 py-2.5 flex items-start justify-between gap-4 text-xs">
                <div className="min-w-0">
                  <p className="text-slate-400">{row.label}</p>
                  {row.detail && (
                    <p className="text-[11px] text-slate-500 mt-0.5 leading-snug">{row.detail}</p>
                  )}
                </div>
                <span className={`font-medium font-mono tabular-nums text-right whitespace-nowrap shrink-0 ${toneClass(row.tone)}`}>
                  {row.value}
                </span>
              </div>
            ))}
          </div>

          <div className="p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-slate-400">Política si falla análisis IA</span>
              <div
                className="flex items-center gap-1 p-1 rounded-lg bg-[#151924] border border-slate-800/80"
                role="radiogroup"
                aria-label="Fallback si falla análisis IA"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={watcherAiFallback === 'block'}
                  onClick={() => onChangeWatcherAiFallback('block')}
                  className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    watcherAiFallback === 'block'
                      ? 'bg-[#00F5D4] text-[#05070B] font-bold'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Bloquear envío
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={watcherAiFallback === 'send_technical'}
                  onClick={() => onChangeWatcherAiFallback('send_technical')}
                  className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    watcherAiFallback === 'send_technical'
                      ? 'bg-amber-500/20 text-amber-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Solo técnica
                </button>
              </div>
            </div>
            <label className="flex items-center justify-between gap-3 text-xs text-slate-400 cursor-pointer">
              <span>Adjuntar resumen del libro BTC en eventos de movimiento</span>
              <input
                type="checkbox"
                checked={orderBookIncludeInAi}
                onChange={(e) => onToggleOrderBookIncludeInAi(e.target.checked)}
                className="accent-[#00F5D4] w-4 h-4 cursor-pointer"
              />
            </label>
          </div>
        </section>

        {/* Latest AI/Discord Verdict (Alerts tab) & On-Demand Order Book Detail (Flow tab) */}
        <section className={radarTab === 'flow' ? 'xl:col-span-5 space-y-5' : 'xl:col-span-12 space-y-5'}>
          {/* Last AI & Discord Verdict */}
          <div className={radarTab === 'alerts' ? 'rounded-xl border neon-violet bg-[#0E1118] divide-y divide-slate-800/70' : 'hidden'}>
            <div className="p-4 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
                  Último dictamen IA y Discord
                </h2>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Resumen ejecutivo devuelto por Gemini y último envío registrado.
                </p>
              </div>
              <button
                type="button"
                onClick={onSendTestAlert}
                disabled={sendingTestAlert}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-slate-700 bg-[#151924] hover:bg-slate-800 disabled:opacity-60 text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Send className="w-3.5 h-3.5" />
                {sendingTestAlert ? 'Enviando…' : 'Probar Discord'}
              </button>
            </div>

            {testAlertFeedback && (
              <div
                className={`px-4 py-2.5 text-xs ${
                  testAlertFeedback.type === 'ok'
                    ? 'text-emerald-300 bg-emerald-500/10'
                    : 'text-rose-300 bg-rose-500/10'
                }`}
              >
                {testAlertFeedback.text}
              </div>
            )}

            <div className="p-4 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="text-slate-400">Dictamen IA</span>
                {!aiMasterEnabled ? (
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded border border-amber-500/50 bg-amber-500/15 text-amber-300">
                    Solo técnica (IA OFF)
                  </span>
                ) : lastWatcherAiReview ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {lastWatcherAiReview.cached && (
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border border-cyan-500/40 bg-cyan-500/12 text-cyan-200">
                        caché hash
                      </span>
                    )}
                    {lastWatcherAiReview.failoverUsed && (
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border border-cyan-500/40 bg-cyan-500/12 text-cyan-200">
                        cloud failover
                      </span>
                    )}
                    {lastWatcherAiReview.fallback && (
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border border-amber-500/50 bg-amber-500/15 text-amber-300">
                        Solo técnica (sin IA)
                      </span>
                    )}
                    <span
                      className={`font-semibold ${
                        lastWatcherAiReview.verdict === 'Confirmar'
                          ? 'text-emerald-400'
                          : lastWatcherAiReview.verdict === 'Descartar'
                            ? 'text-rose-400'
                            : 'text-amber-400'
                      }`}
                    >
                      {lastWatcherAiReview.verdict}
                    </span>
                  </div>
                ) : (
                  <span className="text-slate-500">Sin dictamen reciente</span>
                )}
              </div>

              {lastWatcherAiReview ? (
                <>
                  <p className="text-xs text-slate-200 whitespace-pre-line leading-relaxed">
                    {lastWatcherAiReview.summaryText || lastWatcherAiReview.reason}
                  </p>
                  <p className="text-[11px] font-mono text-slate-500 tabular-nums">
                    {lastWatcherAiReview.pair} · {lastWatcherAiReview.execTf.toUpperCase()} · {lastWatcherAiReview.direction} · {lastWatcherAiReview.model} · {formatUtcTime(lastWatcherAiReview.generatedAt)}
                  </p>
                </>
              ) : (
                <p className="text-xs text-slate-500 leading-relaxed">
                  El vigía consulta a Gemini únicamente cuando cierra una vela BTC en estado READY con gatillo válido y sin bloqueo HTF.
                </p>
              )}
            </div>

            <div className="p-4 space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="text-slate-400">Último envío Discord</span>
                {lastDiscordEntry ? (
                  <span
                    className={`font-medium capitalize ${
                      lastDiscordEntry.status === 'error'
                        ? 'text-rose-400'
                        : 'text-emerald-400'
                    }`}
                  >
                    {lastDiscordEntry.status}
                  </span>
                ) : (
                  <span className="text-slate-500">Sin envíos en esta sesión</span>
                )}
              </div>
              {lastDiscordEntry ? (
                <>
                  <p className="text-xs text-slate-300 leading-snug">{lastDiscordEntry.detail}</p>
                  <p className="text-[11px] font-mono text-slate-500 tabular-nums">
                    {lastDiscordEntry.timestampUtc} UTC · {lastDiscordEntry.pair} · {lastDiscordEntry.execTf.toUpperCase()} · {lastDiscordEntry.imageAttached ? 'PNG adjunto' : 'Solo texto/embed'}
                  </p>
                </>
              ) : (
                <p className="text-xs text-slate-500">
                  Usá «Probar Discord» para verificar el webhook sin activar el envío automático.
                </p>
              )}
            </div>
          </div>

          {/* On-demand Order Book Compact Reading */}
          <div className={radarTab === 'flow' ? 'rounded-xl border border-slate-800/80 bg-[#0E1118] divide-y divide-slate-800/70' : 'hidden'}>
            <div className="p-4 flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
                Lectura del libro bajo demanda
              </h2>
              <button
                type="button"
                onClick={onOpenOrderBookTab}
                className="text-xs text-blue-400 hover:text-blue-300 whitespace-nowrap cursor-pointer"
              >
                Abrir Libro BTC
              </button>
            </div>

            {orderBookError ? (
              <div className="p-4 text-xs text-rose-300 leading-relaxed">
                {orderBookError}
                <span className="block text-[11px] text-slate-500 mt-1">
                  El vigía continúa operando sin bloquear la evaluación de IA ni el servidor.
                </span>
              </div>
            ) : orderBookSnapshot ? (
              <div className="p-4 space-y-3">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 font-mono tabular-nums text-xs">
                  <div>
                    <p className="font-sans text-[11px] text-slate-500">Mid BTC</p>
                    <p className="text-slate-100 font-semibold mt-0.5">
                      ${formatPrice(orderBookSnapshot.midPrice)}
                    </p>
                  </div>
                  <div>
                    <p className="font-sans text-[11px] text-slate-500">Spread</p>
                    <p className="text-slate-200 mt-0.5">
                      {orderBookSnapshot.spreadBps.toFixed(2)} bps
                    </p>
                  </div>
                  <div>
                    <p className="font-sans text-[11px] text-slate-500">Imbalance ±0.5%</p>
                    <p
                      className={`mt-0.5 font-semibold ${
                        orderBookSnapshot.summary.imbalance05Pct >= 0
                          ? 'text-emerald-400'
                          : 'text-rose-400'
                      }`}
                    >
                      {orderBookSnapshot.summary.imbalance05Pct > 0 ? '+' : ''}
                      {orderBookSnapshot.summary.imbalance05Pct.toFixed(1)}%
                    </p>
                  </div>
                  <div>
                    <p className="font-sans text-[11px] text-slate-500">Delta 1m compra</p>
                    <p className="text-slate-200 mt-0.5">
                      {orderBookSnapshot.summary.delta1mBuyPct !== null
                        ? `${orderBookSnapshot.summary.delta1mBuyPct.toFixed(1)}%`
                        : '—'}
                    </p>
                  </div>
                </div>
                <p className="text-[11px] text-slate-500 font-mono tabular-nums">
                  {orderBookSnapshot.marketLabel}
                  <span aria-hidden="true"> · </span>
                  Origen: {orderBookSnapshot.triggerSource}
                  {orderBookSnapshot.triggerReason ? ` (${orderBookSnapshot.triggerReason})` : ''}
                  <span aria-hidden="true"> · </span>
                  {formatUtcTime(orderBookSnapshot.fetchedAt)}
                </p>
              </div>
            ) : (
              <div className="p-4 text-xs text-slate-500 leading-relaxed">
                Todavía no se disparó una lectura del libro en esta sesión. Se consulta únicamente bajo demanda en eventos de movimiento o al presionar «Consultar libro».
              </div>
            )}
          </div>
        </section>
      </div>

      {/* Short Discard & Event Log (Alerts tab) */}
      <section className={radarTab === 'alerts' ? 'rounded-xl border border-slate-800/80 bg-[#0E1118] overflow-hidden' : 'hidden'}>
        <div className="p-4 flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/70">
          <div>
            <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
              Log corto de descartes
            </h2>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Registro auditable en memoria del servidor (máximo 25 eventos recientes, sin ticks crudos ni secretos).
            </p>
          </div>

          <div
            className="flex items-center gap-1 p-1 rounded-lg bg-[#151924] border border-slate-800/80"
            role="tablist"
            aria-label="Filtrar log del radar"
          >
            <button
              type="button"
              role="tab"
              aria-selected={logFilter === 'discards'}
              onClick={() => setLogFilter('discards')}
              className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                logFilter === 'discards'
                  ? 'bg-[#00F5D4] text-[#05070B] font-bold'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Descartes ({discardCount})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={logFilter === 'all'}
              onClick={() => setLogFilter('all')}
              className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                logFilter === 'all'
                  ? 'bg-[#00F5D4] text-[#05070B] font-bold'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Todos ({radarHistory.length})
            </button>
          </div>
        </div>

        {filteredLog.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-500">
            {logFilter === 'discards'
              ? 'No hay descartes, bloqueos ni errores registrados todavía en esta sesión.'
              : 'Todavía no se registraron evaluaciones del vigía.'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-800/70 text-[11px] font-medium text-slate-400">
                  <th className="py-2.5 px-4 whitespace-nowrap">Hora UTC</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Vela cerrada</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Origen</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Resultado</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Libro</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">IA</th>
                  <th className="py-2.5 px-4 min-w-[240px]">Motivo</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/50">
                {filteredLog.map((item) => (
                  <tr key={item.id} className="hover:bg-slate-800/25 transition-colors">
                    <td className="py-2.5 px-4 font-mono tabular-nums text-slate-300 whitespace-nowrap">
                      {item.timestampUtc || '—'}
                    </td>
                    <td className="py-2.5 px-3 font-mono tabular-nums text-slate-400 whitespace-nowrap">
                      {formatUtcTime(item.closedCandleTimeUtc)}
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      <span
                        className={
                          item.dataOrigin === 'real' ? 'text-emerald-400' : 'text-amber-400'
                        }
                      >
                        {item.dataOrigin === 'real' ? 'Real' : 'Simulado'}
                      </span>
                    </td>
                    <td className={`py-2.5 px-3 font-medium whitespace-nowrap ${OUTCOME_TEXT_CLASSES[item.outcome]}`}>
                      {OUTCOME_LABELS[item.outcome]}
                    </td>
                    <td className="py-2.5 px-3 font-mono whitespace-nowrap">
                      <span
                        className={
                          item.orderBookStatus === 'ok'
                            ? 'text-emerald-400'
                            : item.orderBookStatus === 'error'
                              ? 'text-rose-400'
                              : 'text-slate-500'
                        }
                      >
                        {item.orderBookStatus === 'ok'
                          ? 'OK'
                          : item.orderBookStatus === 'error'
                            ? 'Error'
                            : 'Omitido'}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      {item.outcome === 'sin_resumen_ia' || item.aiVerdict === 'Sin resumen IA' ? (
                        <span className="inline-block rounded border border-amber-500/45 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                          Solo técnica (sin IA)
                        </span>
                      ) : (
                        <span className="text-slate-300">{item.aiVerdict ?? '—'}</span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-slate-300 leading-snug">
                      {item.reason || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {selectedTrade && (
        <EntryTradeChartModal
          trade={selectedTrade}
          fallbackCandles={fallbackCandles}
          onClose={() => setSelectedTrade(null)}
          onSendEmbed={onSendConfirmationEmbed}
          sending={sendingConfirmationId === selectedTrade.id}
        />
      )}
    </div>
  );
}
