import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Filter,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  XCircle,
} from 'lucide-react';
import type {
  DerivSymbol,
  IctContextSnapshot,
  KairosAlertLogEntry,
  KairosAnalysis,
  MarketFeedResult,
  MtfVerdict,
  QuantitativeOverlay,
  ServerStatus,
  SessionInfo,
  SmcAnalysis,
  ZoneConfirmation,
} from '../types/market';
import { buildLocalMtfReport, formatPrice } from '../lib/discordFormatter';
import { formatKairosDiscordAlert } from '../lib/kairosAlerts';
import type { ChartSnapshotResult } from '../lib/chartSnapshot';
import { MtfChartCard, type MtfChartCardHandle } from './MtfChartCard';

export const DERIV_SYMBOLS: Array<{ id: DerivSymbol; label: string; group: string }> = [
  { id: 'cryBTCUSD', label: 'BTC / USD', group: 'Cripto' },
  { id: 'cryETHUSD', label: 'ETH / USD', group: 'Cripto' },
  { id: 'R_100', label: 'Volatility 100', group: 'Sintético' },
  { id: 'R_75', label: 'Volatility 75', group: 'Sintético' },
  { id: '1HZ100V', label: 'Vol 100 (1s)', group: 'Sintético' },
];

export interface MtfReportSendResult {
  ok: boolean;
  imageAttached: boolean;
  snapshotBytes?: number;
  snapshotOrigin?: 'canvas' | 'offscreen';
  snapshotWarnings?: string[];
  snapshotError?: string;
  attachmentError?: string;
  error?: string;
}

export interface MtfReportSendRequest {
  mode: 'compact' | 'full';
  title: string;
  summary: string;
  report?: string;
  color: number;
  fields: Array<{ name: string; value: string; inline?: boolean }>;
  poiKey: string;
}

interface MtfSniperPanelProps {
  symbol: DerivSymbol;
  execInterval: '1m' | '3m';
  onChangeSymbol: (symbol: DerivSymbol) => void;
  onChangeExecInterval: (tf: '1m' | '3m') => void;
  m5Feed: MarketFeedResult | null;
  execFeed: MarketFeedResult | null;
  m5Smc: SmcAnalysis;
  execSmc: SmcAnalysis;
  m5Quant: QuantitativeOverlay;
  execQuant: QuantitativeOverlay;
  zones: ZoneConfirmation[];
  verdict: MtfVerdict;
  kairos: KairosAnalysis;
  ictContext: IctContextSnapshot;
  session: SessionInfo;
  serverStatus: ServerStatus;
  loading: boolean;
  isSimulated: boolean;
  m5ChartRef: RefObject<MtfChartCardHandle | null>;
  execChartRef: RefObject<MtfChartCardHandle | null>;
  autoAlertsEnabled: boolean;
  onToggleAutoAlerts: (enabled: boolean) => void;
  attachChartPng: boolean;
  onToggleAttachChartPng: (enabled: boolean) => void;
  alertLog: KairosAlertLogEntry[];
  sendingTestAlert: boolean;
  testAlertFeedback: { type: 'ok' | 'error'; text: string } | null;
  onSendTestAlert: () => void;
  onSendMtfReport: (payload: MtfReportSendRequest) => Promise<MtfReportSendResult>;
  onCaptureSnapshot: () => ChartSnapshotResult;
  onRefresh: () => void;
  onAnalyzeWithAi: () => void;
}

type ZoneFilterMode = 'all' | 'M5' | 'EXEC' | 'Confirmada' | 'En observación' | 'Filtrada';

interface LiveStepEvent {
  id: string;
  timeUtc: string;
  stage: 'datos' | 'zonas' | 'confluencias' | 'snapshot' | 'webhook';
  level: 'ok' | 'warn' | 'error' | 'info';
  text: string;
}

interface EvaluatedZone {
  zone: ZoneConfirmation;
  effectiveVerdict: ZoneConfirmation['verdict'];
  checks: Array<{ id: string; label: string; pass: boolean; detail: string }>;
  failedReasons: string[];
}

function sourceDisplay(feed: MarketFeedResult | null): { label: string; isFallback: boolean } {
  if (!feed) return { label: 'Cargando…', isFallback: false };
  if (feed.source === 'deriv') return { label: 'Deriv en vivo', isFallback: false };
  if (feed.source === 'binance') return { label: 'Binance respaldo', isFallback: true };
  return { label: 'Simulado', isFallback: true };
}

function fmtLevel(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  return v >= 100 ? formatPrice(v, 2) : formatPrice(v, 3);
}

function nowUtcShort(): string {
  return new Date().toLocaleTimeString('es-ES', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZone: 'UTC',
  });
}

export function MtfSniperPanel({
  symbol,
  execInterval,
  onChangeSymbol,
  onChangeExecInterval,
  m5Feed,
  execFeed,
  m5Smc,
  execSmc,
  m5Quant,
  execQuant,
  zones,
  verdict,
  kairos,
  ictContext,
  session,
  serverStatus,
  loading,
  isSimulated,
  m5ChartRef,
  execChartRef,
  autoAlertsEnabled,
  onToggleAutoAlerts,
  attachChartPng,
  onToggleAttachChartPng,
  alertLog,
  sendingTestAlert,
  testAlertFeedback,
  onSendTestAlert,
  onSendMtfReport,
  onCaptureSnapshot,
  onRefresh,
  onAnalyzeWithAi,
}: MtfSniperPanelProps) {
  const m5Src = sourceDisplay(m5Feed);
  const execSrc = sourceDisplay(execFeed);
  const notice = execFeed?.notice || m5Feed?.notice;
  const execLabel = execInterval.toUpperCase();

  // Interactive preview, validation filters, live rules & stepper state
  const [previewMode, setPreviewMode] = useState<'full' | 'compact'>('full');
  const [copiedPreview, setCopiedPreview] = useState(false);
  const [sendingReport, setSendingReport] = useState(false);
  const [reportFeedback, setReportFeedback] = useState<{ type: 'ok' | 'error'; text: string } | null>(null);
  const [revalidating, setRevalidating] = useState(false);
  const [lastRevalidatedAt, setLastRevalidatedAt] = useState<string | null>(null);
  const [lastValidationMs, setLastValidationMs] = useState<number | null>(null);

  const [zoneFilter, setZoneFilter] = useState<ZoneFilterMode>('all');
  const [onlyRvolOrDiv, setOnlyRvolOrDiv] = useState(false);
  const [expandedZoneId, setExpandedZoneId] = useState<string | null>(null);
  const [requireRvolSpike, setRequireRvolSpike] = useState(true);
  const [requireRsiDiv, setRequireRsiDiv] = useState(false);
  const [respectHtfBlock, setRespectHtfBlock] = useState(true);
  const [preferM5Bias, setPreferM5Bias] = useState(false);

  const [expandedStepId, setExpandedStepId] = useState<string | null>('zonas');
  const [showAllReportSections, setShowAllReportSections] = useState(true);
  const [snapshotState, setSnapshotState] = useState<{
    status: 'idle' | 'ok' | 'warn' | 'error' | 'skipped';
    detail: string;
    bytes?: number;
    origin?: string;
    updatedAt?: string;
  }>({ status: 'idle', detail: 'Aún no se capturó el PNG en esta sesión.' });
  const [webhookState, setWebhookState] = useState<{
    status: 'idle' | 'sending' | 'ok' | 'error';
    detail: string;
    updatedAt?: string;
  }>({
    status: 'idle',
    detail: serverStatus.discordEnvConfigured
      ? 'DISCORD_WEBHOOK_URL configurado en servidor y listo.'
      : 'DISCORD_WEBHOOK_URL no configurado en el servidor.',
  });
  const [liveEvents, setLiveEvents] = useState<LiveStepEvent[]>([]);
  const lastFeedSignatureRef = useRef<string>('');

  const pushLiveEvent = useCallback(
    (stage: LiveStepEvent['stage'], level: LiveStepEvent['level'], text: string) => {
      setLiveEvents((prev) => [
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          timeUtc: nowUtcShort(),
          stage,
          level,
          text,
        },
        ...prev,
      ].slice(0, 24));
    },
    [],
  );

  const alertColorClass =
    kairos.alertState === 'READY'
      ? 'text-emerald-400'
      : kairos.alertState === 'BLOCKED'
        ? 'text-rose-400'
        : kairos.alertState === 'CAUTION'
          ? 'text-amber-400'
          : 'text-blue-400';

  // Interactive zone rule re-evaluation (runs locally without reloading)
  const evaluatedZones = useMemo<EvaluatedZone[]>(() => {
    return zones.map((z) => {
      const m5Aligned =
        m5Smc.bias === 'rango' ||
        (z.direction === 'bullish' && m5Smc.bias === 'alcista') ||
        (z.direction === 'bearish' && m5Smc.bias === 'bajista');
      const rvolOk = z.rvol >= 1.5 || z.hasVolumeSpike;
      const divOk = z.hasAlignedDivergence;
      const htfOk = !kairos.htfBlocked;
      const deltaAligned =
        z.direction === 'bullish' ? z.buyPct >= 50 : z.sellPct >= 50;

      const checks = [
        {
          id: 'rvol',
          label: 'RVOL ≥ 1.5x',
          pass: rvolOk,
          detail: `${z.rvol.toFixed(2)}x${z.hasVolumeSpike ? ' (pico activo)' : ' (sin pico)'}`,
        },
        {
          id: 'delta',
          label: 'Lucha C/V favorable',
          pass: deltaAligned,
          detail: `Compra ${z.buyPct}% / Venta ${z.sellPct}% (${z.direction === 'bullish' ? 'exige ≥50% C' : 'exige ≥50% V'})`,
        },
        {
          id: 'div',
          label: 'Divergencia RSI alineada',
          pass: divOk,
          detail: z.divergenceLabel,
        },
        {
          id: 'm5',
          label: 'Alineación sesgo M5',
          pass: m5Aligned,
          detail: `M5: ${m5Smc.bias.toUpperCase()} vs zona ${z.direction === 'bullish' ? 'alcista' : 'bajista'}`,
        },
        {
          id: 'htf',
          label: 'Bloqueo HTF despejado',
          pass: htfOk,
          detail: kairos.htfBlocked ? kairos.htfBlockReason ?? 'Inducement mayor en contra' : 'Sin bloqueo HTF activo',
        },
      ];

      const failedReasons: string[] = [];
      let effectiveVerdict: ZoneConfirmation['verdict'] = z.verdict;

      if (respectHtfBlock && !htfOk) {
        effectiveVerdict = 'Filtrada';
        failedReasons.push('Bloqueada por regla HTF');
      } else if (preferM5Bias && !m5Aligned) {
        effectiveVerdict = 'Filtrada';
        failedReasons.push(`Contra sesgo M5 (${m5Smc.bias})`);
      } else if (requireRvolSpike && !rvolOk) {
        effectiveVerdict = effectiveVerdict === 'Confirmada' ? 'En observación' : effectiveVerdict;
        failedReasons.push(`RVOL bajo (${z.rvol.toFixed(2)}x < 1.5x)`);
      }

      if (requireRsiDiv && !divOk) {
        if (effectiveVerdict === 'Confirmada') effectiveVerdict = 'En observación';
        failedReasons.push('Sin divergencia RSI alineada');
      }

      if (
        effectiveVerdict !== 'Filtrada' &&
        (!requireRvolSpike || rvolOk) &&
        (!requireRsiDiv || divOk) &&
        (!respectHtfBlock || htfOk) &&
        (!preferM5Bias || m5Aligned) &&
        (rvolOk || divOk) &&
        deltaAligned
      ) {
        effectiveVerdict = 'Confirmada';
      }

      return { zone: z, effectiveVerdict, checks, failedReasons };
    });
  }, [
    zones,
    m5Smc.bias,
    kairos.htfBlocked,
    kairos.htfBlockReason,
    requireRvolSpike,
    requireRsiDiv,
    respectHtfBlock,
    preferM5Bias,
  ]);

  const effectiveSummary = useMemo(() => {
    const confirmed = evaluatedZones.filter((e) => e.effectiveVerdict === 'Confirmada').length;
    const watch = evaluatedZones.filter((e) => e.effectiveVerdict === 'En observación').length;
    const filtered = evaluatedZones.filter((e) => e.effectiveVerdict === 'Filtrada').length;
    return { confirmed, watch, filtered, total: evaluatedZones.length };
  }, [evaluatedZones]);

  const filteredEvaluatedZones = useMemo(() => {
    return evaluatedZones.filter((e) => {
      if (onlyRvolOrDiv && !e.zone.hasVolumeSpike && e.zone.rvol < 1.5 && !e.zone.hasAlignedDivergence) {
        return false;
      }
      if (zoneFilter === 'all') return true;
      if (zoneFilter === 'M5') return e.zone.timeframe === 'M5';
      if (zoneFilter === 'EXEC') return e.zone.timeframe !== 'M5';
      return e.effectiveVerdict === zoneFilter;
    });
  }, [evaluatedZones, zoneFilter, onlyRvolOrDiv]);

  const effectiveZonesForReport = useMemo<ZoneConfirmation[]>(
    () =>
      evaluatedZones.map((e) => ({
        ...e.zone,
        verdict: e.effectiveVerdict,
        reason: e.failedReasons.length > 0 ? `${e.zone.reason} · [${e.failedReasons.join(', ')}]` : e.zone.reason,
      })),
    [evaluatedZones],
  );

  // Full deterministic local M5/M1 report (no AI step required)
  const localReport = useMemo(
    () =>
      buildLocalMtfReport({
        symbol,
        execInterval,
        m5Source: m5Src.label,
        m1Source: execSrc.label,
        m5Candles: m5Feed?.candles ?? [],
        m1Candles: execFeed?.candles ?? [],
        m5Smc,
        m1Smc: execSmc,
        m5Quant,
        m1Quant: execQuant,
        zones: effectiveZonesForReport,
        verdict,
        kairos,
        ictContext,
        session,
      }),
    [
      symbol,
      execInterval,
      m5Src.label,
      execSrc.label,
      m5Feed?.candles,
      execFeed?.candles,
      m5Smc,
      execSmc,
      m5Quant,
      execQuant,
      effectiveZonesForReport,
      verdict,
      kairos,
      ictContext,
      session,
    ],
  );

  const compactPreview = useMemo(
    () =>
      formatKairosDiscordAlert({
        pair: symbol,
        execInterval,
        session,
        kairos,
        execQuant,
        sourceLabel: execSrc.label,
      }),
    [symbol, execInterval, session, kairos, execQuant, execSrc.label],
  );

  const activePreviewText =
    previewMode === 'full' ? localReport.report : compactPreview.text;
  const activePreviewTitle =
    previewMode === 'full' ? localReport.title : compactPreview.title;

  // Record feed sync events in the live stepper log automatically
  useEffect(() => {
    if (!m5Feed && !execFeed) return;
    const sig = `${symbol}|${execInterval}|${m5Feed?.fetchedAt ?? ''}|${execFeed?.fetchedAt ?? ''}|${kairos.lastClosedCandleTime ?? ''}`;
    if (sig === lastFeedSignatureRef.current) return;
    lastFeedSignatureRef.current = sig;

    const m5Count = m5Feed?.candles.length ?? 0;
    const execCount = execFeed?.candles.length ?? 0;
    pushLiveEvent(
      'datos',
      isSimulated ? 'warn' : 'ok',
      `${symbol} sincronizado · M5 ${m5Count}v (${m5Src.label}) · ${execLabel} ${execCount}v (${execSrc.label})`,
    );
    pushLiveEvent(
      'zonas',
      effectiveSummary.confirmed > 0 ? 'ok' : effectiveSummary.total > 0 ? 'info' : 'warn',
      `Evaluadas ${effectiveSummary.total} zonas: ${effectiveSummary.confirmed} confirmada(s), ${effectiveSummary.watch} obs., ${effectiveSummary.filtered} filtrada(s).`,
    );
    pushLiveEvent(
      'confluencias',
      kairos.htfBlocked ? 'warn' : kairos.alertState === 'READY' ? 'ok' : 'info',
      `Kairos [${kairos.alertState}] · ${kairos.scenario} · HTF ${kairos.htfBlocked ? 'BLOQ' : 'OK'} · Timing ${kairos.pullbackTimingOk ? 'OK' : 'NO'} · P/D ${ictContext.pdZone.toUpperCase()} (${Math.round(ictContext.pdPct)}%)`,
    );
  }, [
    symbol,
    execInterval,
    execLabel,
    m5Feed,
    execFeed,
    m5Src.label,
    execSrc.label,
    isSimulated,
    kairos.lastClosedCandleTime,
    kairos.alertState,
    kairos.scenario,
    kairos.htfBlocked,
    kairos.pullbackTimingOk,
    ictContext.pdZone,
    ictContext.pdPct,
    effectiveSummary.total,
    effectiveSummary.confirmed,
    effectiveSummary.watch,
    effectiveSummary.filtered,
    pushLiveEvent,
  ]);

  const handleRevalidateLocal = () => {
    setRevalidating(true);
    const t0 = performance.now();
    window.setTimeout(() => {
      const elapsed = Math.max(1, Math.round(performance.now() - t0));
      setLastValidationMs(elapsed);
      setLastRevalidatedAt(nowUtcShort());
      pushLiveEvent(
        'zonas',
        effectiveSummary.confirmed > 0 ? 'ok' : 'info',
        `Re-validación local M5/${execLabel} en ${elapsed} ms: ${effectiveSummary.confirmed} conf. / ${effectiveSummary.watch} obs. / ${effectiveSummary.filtered} filt. (reglas: ${[
          requireRvolSpike ? 'RVOL≥1.5x' : null,
          requireRsiDiv ? 'DIV' : null,
          respectHtfBlock ? 'HTF' : null,
          preferM5Bias ? 'M5' : null,
        ]
          .filter(Boolean)
          .join(', ') || 'ninguna'}).`,
      );
      pushLiveEvent(
        'confluencias',
        'info',
        `Sesgos ${localReport.biasSummary} · RSI ${execQuant.currentRsi.toFixed(1)} · RVOL ${execQuant.currentRvol.toFixed(2)}x.`,
      );
      setRevalidating(false);
    }, 120);
  };

  const handlePreviewSnapshot = () => {
    if (isSimulated) {
      setSnapshotState({
        status: 'skipped',
        detail: 'Feed simulado: captura PNG omitida para evitar alertas falsas.',
        updatedAt: nowUtcShort(),
      });
      pushLiveEvent('snapshot', 'warn', 'Snapshot PNG omitido porque el feed está en modo simulado.');
      return;
    }
    const snap = onCaptureSnapshot();
    const stamp = nowUtcShort();
    if (snap.png) {
      const kb = snap.bytes ? Math.round(snap.bytes / 1024) : null;
      const warnSuffix = snap.warnings?.length ? ` · Avisos: ${snap.warnings.join('; ')}` : '';
      const detail = `PNG listo (${snap.origin === 'offscreen' ? 'respaldo offscreen' : 'canvas vivo'}${kb ? `, ${kb} KB` : ''})${warnSuffix}.`;
      setSnapshotState({
        status: snap.warnings?.length ? 'warn' : 'ok',
        detail,
        bytes: snap.bytes,
        origin: snap.origin,
        updatedAt: stamp,
      });
      pushLiveEvent('snapshot', snap.warnings?.length ? 'warn' : 'ok', detail);
    } else {
      const detail = snap.error || 'No se pudo generar el PNG del gráfico.';
      setSnapshotState({ status: 'error', detail, updatedAt: stamp });
      pushLiveEvent('snapshot', 'error', detail);
    }
  };

  const handleCopyPreview = async () => {
    try {
      await navigator.clipboard.writeText(activePreviewText);
      setCopiedPreview(true);
      setTimeout(() => setCopiedPreview(false), 1800);
    } catch {
      setReportFeedback({
        type: 'error',
        text: 'El navegador bloqueó el portapapeles. Copiá el texto manualmente.',
      });
    }
  };

  const handleSendActiveReport = async () => {
    setSendingReport(true);
    setReportFeedback(null);
    const stamp = nowUtcShort();
    setWebhookState({
      status: 'sending',
      detail: `Enviando ${previewMode === 'full' ? 'reporte completo interno' : 'alerta compacta Kairos'} a /api/discord…`,
      updatedAt: stamp,
    });
    pushLiveEvent(
      'webhook',
      'info',
      `Iniciando envío (${previewMode === 'full' ? 'Completo' : 'Compacto'})${attachChartPng && !isSimulated ? ' + PNG' : ' solo texto'}…`,
    );

    try {
      const res = await onSendMtfReport({
        mode: previewMode,
        title: activePreviewTitle,
        summary: previewMode === 'full' ? compactPreview.text : activePreviewText,
        report: previewMode === 'full' ? localReport.report : undefined,
        color: previewMode === 'full' ? localReport.color : compactPreview.color,
        fields: previewMode === 'full' ? localReport.fields : compactPreview.fields,
        poiKey: compactPreview.poiKey,
      });

      const doneStamp = nowUtcShort();
      if (attachChartPng && !isSimulated) {
        if (res.imageAttached) {
          const kb = res.snapshotBytes ? Math.round(res.snapshotBytes / 1024) : null;
          setSnapshotState({
            status: res.snapshotWarnings?.length ? 'warn' : 'ok',
            detail: `Adjunto en Discord (${res.snapshotOrigin === 'offscreen' ? 'offscreen' : 'canvas'}${kb ? `, ${kb} KB` : ''}).`,
            bytes: res.snapshotBytes,
            origin: res.snapshotOrigin,
            updatedAt: doneStamp,
          });
          pushLiveEvent(
            'snapshot',
            'ok',
            `PNG adjuntado al webhook${kb ? ` (${kb} KB)` : ''}.`,
          );
        } else {
          const why = res.snapshotError || res.attachmentError || 'omitido en envío';
          setSnapshotState({
            status: 'warn',
            detail: `No se adjuntó PNG (${why}). El texto salió igual.`,
            updatedAt: doneStamp,
          });
          pushLiveEvent('snapshot', 'warn', `Fallback sin PNG: ${why}`);
        }
      } else {
        setSnapshotState({
          status: 'skipped',
          detail: isSimulated ? 'Omitido (feed simulado).' : 'Desactivado por el usuario.',
          updatedAt: doneStamp,
        });
      }

      if (res.ok) {
        const text = `Enviado a Discord (${previewMode === 'full' ? 'reporte completo sin IA' : 'compacto Kairos'})${res.imageAttached ? ' con PNG adjunto' : ' en modo texto'}.`;
        setWebhookState({ status: 'ok', detail: text, updatedAt: doneStamp });
        setReportFeedback({ type: 'ok', text });
        pushLiveEvent('webhook', 'ok', text);
      } else {
        const msg = res.error || 'Error al enviar al webhook de Discord.';
        setWebhookState({ status: 'error', detail: msg, updatedAt: doneStamp });
        setReportFeedback({ type: 'error', text: msg });
        pushLiveEvent('webhook', 'error', msg);
      }
    } catch (err) {
      const doneStamp = nowUtcShort();
      const msg = err instanceof Error ? err.message : 'Fallo inesperado enviando a Discord.';
      setWebhookState({ status: 'error', detail: msg, updatedAt: doneStamp });
      setReportFeedback({ type: 'error', text: msg });
      pushLiveEvent('webhook', 'error', msg);
    } finally {
      setSendingReport(false);
    }
  };

  const scenarioTone =
    kairos.scenario === 'Asia Whipsaw / Cycle and Destroy'
      ? 'text-amber-400'
      : kairos.scenario === 'London Knockout'
        ? 'text-blue-400'
        : kairos.scenario === 'Retail Heaven'
          ? 'text-emerald-400'
          : 'text-slate-200';

  const liveSteps = [
    {
      id: 'datos',
      title: '1. Datos cargados',
      status: loading ? 'working' : !m5Feed || !execFeed ? 'idle' : isSimulated ? 'warn' : 'ok',
      summary: loading
        ? 'Sincronizando feeds…'
        : `M5 ${m5Feed?.candles.length ?? 0}v (${m5Src.label}) · ${execLabel} ${execFeed?.candles.length ?? 0}v (${execSrc.label})`,
      details: [
        `Símbolo activo: ${symbol} · Motor: ${execLabel} (respaldo M5)`,
        `Fuente M5: ${m5Src.label}${m5Feed?.fetchedAt ? ` · ${m5Feed.fetchedAt.slice(11, 19)} UTC` : ''}`,
        `Fuente ${execLabel}: ${execSrc.label}${execFeed?.fetchedAt ? ` · ${execFeed.fetchedAt.slice(11, 19)} UTC` : ''}`,
        `Última vela cerrada: ${kairos.lastClosedCandleTime ? new Date(kairos.lastClosedCandleTime * 1000).toISOString().slice(11, 19) + ' UTC' : 'Pendiente'}`,
      ],
    },
    {
      id: 'zonas',
      title: `2. Validaciones M5 / ${execLabel}`,
      status: revalidating
        ? 'working'
        : effectiveSummary.total === 0
          ? 'warn'
          : effectiveSummary.confirmed > 0
            ? 'ok'
            : 'info',
      summary: `${effectiveSummary.confirmed} conf. · ${effectiveSummary.watch} obs. · ${effectiveSummary.filtered} filt.${lastValidationMs ? ` (${lastValidationMs} ms)` : ''}`,
      details: [
        `Total evaluado: ${effectiveSummary.total} zona(s) activas (OB / EQH / EQL)`,
        `Reglas activas: RVOL≥1.5x (${requireRvolSpike ? 'ON' : 'OFF'}), DIV RSI (${requireRsiDiv ? 'ON' : 'OFF'}), HTF (${respectHtfBlock ? 'ON' : 'OFF'}), Sesgo M5 (${preferM5Bias ? 'ON' : 'OFF'})`,
        `Última re-validación: ${lastRevalidatedAt ? `${lastRevalidatedAt} UTC` : 'Automática al cargar datos'}`,
      ],
    },
    {
      id: 'confluencias',
      title: '3. Confluencias SMC / ICT',
      status: kairos.htfBlocked ? 'warn' : kairos.alertState === 'READY' ? 'ok' : 'info',
      summary: `[${kairos.alertState}] ${localReport.biasSummary} · HTF ${kairos.htfBlocked ? 'BLOQ' : 'OK'} · P/D ${Math.round(ictContext.pdPct)}%`,
      details: [
        `Sesión UTC: ${session.name} · Killzone: ${session.isKillzone ? session.killzoneLabel ?? 'Activa' : 'No'}`,
        `Asia: ${kairos.asiaPattern} · Escenario: ${kairos.scenario} · Inducement: ${kairos.dominantInducementTier}`,
        `Timing Pullback: ${kairos.pullbackTimingOk ? 'OK' : 'NO'} · Vector: ${kairos.vector.detected ? `${kairos.vector.consecutiveBars}v (${kairos.vector.maxRvol.toFixed(2)}x)` : 'No'}`,
        `ICT: ${ictContext.pdZone.toUpperCase()} (${Math.round(ictContext.pdPct)}%) · CISD ${ictContext.cisd ?? '—'} · IFVG ${ictContext.ifvg ?? '—'} · Macro ${ictContext.macro.inCautionWindow ? 'Precaución' : 'Despejada'}`,
      ],
    },
    {
      id: 'snapshot',
      title: '4. Snapshot PNG',
      status:
        snapshotState.status === 'ok'
          ? 'ok'
          : snapshotState.status === 'warn' || snapshotState.status === 'skipped'
            ? 'warn'
            : snapshotState.status === 'error'
              ? 'error'
              : 'idle',
      summary: snapshotState.detail,
      details: [
        `Adjunto PNG en envíos: ${attachChartPng && !isSimulated ? 'ACTIVADO' : 'DESACTIVADO'}`,
        `Estado actual: ${snapshotState.detail}`,
        ...(snapshotState.updatedAt ? [`Última verificación: ${snapshotState.updatedAt} UTC`] : []),
      ],
    },
    {
      id: 'webhook',
      title: '5. Webhook Discord',
      status:
        webhookState.status === 'sending'
          ? 'working'
          : webhookState.status === 'ok'
            ? 'ok'
            : webhookState.status === 'error'
              ? 'error'
              : serverStatus.discordEnvConfigured
                ? 'info'
                : 'warn',
      summary: webhookState.detail,
      details: [
        `DISCORD_WEBHOOK_URL en servidor: ${serverStatus.discordEnvConfigured ? 'Configurado' : 'No configurado'}`,
        `Modo vista previa: ${previewMode === 'full' ? 'Reporte completo (sin IA)' : 'Compacto Kairos'} (${activePreviewText.length} car.)`,
        `Auto-alertas: ${isSimulated ? 'Bloqueadas (simulado)' : autoAlertsEnabled ? 'Activas' : 'Pausadas'}`,
        ...(webhookState.updatedAt ? [`Último intento: ${webhookState.updatedAt} UTC`] : []),
      ],
    },
  ] as const;

  return (
    <div className="space-y-5">
      {/* Toolbar */}
      <section className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-800/80">
        <div>
          <h1 className="font-[var(--font-display)] text-xl font-semibold text-slate-100">
            Ejecución Kairos · {execLabel} / M5
          </h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Ciclo diario, inducements y filtros anti-trampa · Deriv {execLabel} como motor principal y M5 como respaldo.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex flex-wrap items-center gap-1 p-1 rounded-lg bg-[#151924] border border-slate-800">
            {DERIV_SYMBOLS.map((sym) => (
              <button
                key={sym.id}
                type="button"
                onClick={() => onChangeSymbol(sym.id)}
                className={`px-2.5 py-1 text-xs rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  symbol === sym.id
                    ? 'bg-[#00F5D4] text-[#05070B] font-bold shadow-[0_0_12px_rgba(0,245,212,0.3)]'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {sym.label}
              </button>
            ))}
          </div>

          <div
            className="flex items-center gap-1 p-1 rounded-lg bg-[#151924] border border-slate-800"
            role="group"
            aria-label="Motor de ejecución Deriv"
          >
            {(['1m', '3m'] as const).map((tf) => (
              <button
                key={tf}
                type="button"
                onClick={() => onChangeExecInterval(tf)}
                className={`px-2.5 py-1 text-xs font-mono rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  execInterval === tf
                    ? 'bg-slate-700 text-slate-100 font-semibold'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {tf.toUpperCase()}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-700 bg-[#151924] hover:bg-slate-800 text-slate-200 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Sincronizar
          </button>

          <button
            type="button"
            onClick={handleRevalidateLocal}
            disabled={revalidating || loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-blue-500/40 bg-blue-500/10 hover:bg-blue-500/20 text-blue-200 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <ShieldCheck className={`w-3.5 h-3.5 ${revalidating ? 'animate-pulse' : ''}`} />
            {revalidating ? 'Re-validando…' : 'Re-validar M5 / ' + execLabel}
          </button>

          <button
            type="button"
            onClick={onAnalyzeWithAi}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-700 bg-[#151924] hover:bg-slate-800 text-slate-300 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            title="Opcional: abrir el panel IA para enriquecer el informe interno con Gemini"
          >
            <Sparkles className="w-3.5 h-3.5 text-blue-400" />
            Enriquecer con IA (opcional)
          </button>
        </div>
      </section>

      {notice && !loading && (
        <div className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200">
          {notice}
        </div>
      )}

      {/* Kairos Daily Cycle & Anti-Trap KPI Strip */}
      <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 rounded-xl border neon-cyan bg-[#0E1118] divide-y sm:divide-y-0 sm:divide-x divide-slate-800/70">
        <div className="p-4">
          <p className="text-xs text-slate-400">Semáforo Kairos (cierre de vela)</p>
          <p className={`mt-1 font-mono text-xl font-semibold ${alertColorClass}`}>
            {kairos.alertState}
          </p>
          <p className="mt-1 text-[11px] text-slate-400 leading-snug">
            {kairos.actionShort}
          </p>
        </div>

        <div className="p-4">
          <p className="text-xs text-slate-400">Pauta de Asia &amp; Escenario</p>
          <p className={`mt-1 font-[var(--font-display)] text-base font-semibold ${scenarioTone}`}>
            {kairos.scenario}
          </p>
          <p className="mt-1 text-[11px] text-slate-400 tabular-nums">
            Pauta: <span className="text-slate-200 font-medium">{kairos.asiaPattern}</span>
            {kairos.levels.asiaIsPreviousSession ? ' · sesión previa' : ' · hoy UTC'}
          </p>
        </div>

        <div className="p-4">
          <p className="text-xs text-slate-400">Inducements &amp; Anti-Trampa</p>
          <p className="mt-1 font-[var(--font-display)] text-base font-semibold text-slate-100">
            {kairos.dominantInducementTier}
            {kairos.inducements[0]?.formation ? (
              <span className="ml-1.5 text-[11px] font-mono font-normal text-slate-400">
                ({kairos.inducements[0].formation})
              </span>
            ) : null}
            <span className={`ml-2 text-xs font-mono ${kairos.htfBlocked ? 'text-rose-400' : 'text-emerald-400'}`}>
              · HTF: {kairos.htfBlocked ? 'BLOQ' : 'OK'}
            </span>
          </p>
          <p className="mt-1 text-[11px] text-slate-400">
            Timing Pullback:{' '}
            <span className={kairos.pullbackTimingOk ? 'text-emerald-400 font-medium' : 'text-amber-400'}>
              {kairos.pullbackTimingOk ? 'OK' : 'NO'}
            </span>
            {kairos.vector.detected ? ` · Vector ${kairos.vector.consecutiveBars}v (S2D)` : ''}
          </p>
        </div>

        <div className="p-4">
          <p className="text-xs text-slate-400">Gatillo activo ({execLabel} / M5)</p>
          <p className="mt-1 font-[var(--font-display)] text-base font-semibold text-slate-100">
            {kairos.trigger.confirmed ? kairos.trigger.kind : 'Esperando gatillo'}
          </p>
          <p className="mt-1 text-[11px] font-mono tabular-nums text-slate-400">
            RSI {execQuant.currentRsi.toFixed(1)} · RVOL {execQuant.currentRvol.toFixed(2)}x · C/V {execQuant.avgBuyRatioPct}/{execQuant.avgSellRatioPct}%
          </p>
        </div>
      </section>

      {/* Kairos Reference Levels Row */}
      <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] px-4 py-3 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 text-xs font-mono tabular-nums">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5">
          <span className="text-slate-400">
            D.O <span className="text-blue-400 font-semibold">{fmtLevel(kairos.levels.dailyOpen)}</span>
          </span>
          <span className="text-slate-400">
            AH <span className="text-teal-400 font-semibold">{fmtLevel(kairos.levels.asiaHigh)}</span>
            {kairos.levels.asiaHighSwept ? <span className="text-amber-400 ml-1 text-[10px]">barr.</span> : null}
          </span>
          <span className="text-slate-400">
            AML <span className="text-slate-200">{fmtLevel(kairos.levels.asiaMidline)}</span>
          </span>
          <span className="text-slate-400">
            AL <span className="text-teal-400 font-semibold">{fmtLevel(kairos.levels.asiaLow)}</span>
            {kairos.levels.asiaLowSwept ? <span className="text-amber-400 ml-1 text-[10px]">barr.</span> : null}
          </span>
          <span className="text-slate-400">
            PDH/PDL{' '}
            <span className="text-violet-300">
              {fmtLevel(kairos.levels.pdh)} / {fmtLevel(kairos.levels.pdl)}
            </span>
          </span>
          <span className="text-slate-400">
            WH/WL{' '}
            <span className="text-slate-300">
              {fmtLevel(kairos.levels.wh)} / {fmtLevel(kairos.levels.wl)}
            </span>
          </span>
        </div>
        <span className="font-sans text-[11px] text-slate-500">
          {kairos.vector.detected ? kairos.vector.note : kairos.scenarioNote}
        </span>
      </section>

      {/* Dual M5 (Respaldo) & M1/M3 (Motor Deriv) Charts */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-5 items-start">
        {loading && !m5Feed ? (
          <div className="h-[540px] rounded-xl border border-slate-800/80 bg-[#0E1118] animate-pulse" />
        ) : (
          <MtfChartCard
            ref={m5ChartRef}
            title={`${symbol} · M5`}
            roleLabel="Mapa y respaldo"
            sourceLabel={m5Src.label}
            isFallback={m5Src.isFallback}
            volumeIsProxy={m5Feed?.volumeIsProxy}
            candles={m5Feed?.candles ?? []}
            smc={m5Smc}
            quant={m5Quant}
            kairosLevels={kairos.levels}
          />
        )}

        {loading && !execFeed ? (
          <div className="h-[540px] rounded-xl border border-slate-800/80 bg-[#0E1118] animate-pulse" />
        ) : (
          <MtfChartCard
            ref={execChartRef}
            title={`${symbol} · ${execLabel}`}
            roleLabel="Motor ejecución Deriv"
            sourceLabel={execSrc.label}
            isFallback={execSrc.isFallback}
            volumeIsProxy={execFeed?.volumeIsProxy}
            candles={execFeed?.candles ?? []}
            smc={execSmc}
            quant={execQuant}
            kairosLevels={kairos.levels}
          />
        )}
      </div>

      {/* Full AI-Independent Internal M5 / M1 Analysis */}
      <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 border-b border-slate-800/70">
          <div>
            <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
              Análisis interno completo · M5 / {execLabel} (sin depender de IA)
            </h2>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Estructura, zonas, validaciones, contexto SMC/ICT, sesgos y plan operativo calculados directamente por el motor local.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-mono text-slate-400">
              {localReport.biasSummary}
            </span>
            <button
              type="button"
              onClick={() => setShowAllReportSections((v) => !v)}
              className="px-2.5 py-1 text-[11px] rounded-md border border-slate-700 bg-[#151924] hover:bg-slate-800 text-slate-300 transition-colors cursor-pointer"
            >
              {showAllReportSections ? 'Contraer' : 'Expandir todo'}
            </button>
          </div>
        </div>

        {showAllReportSections && (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 divide-y md:divide-y-0 md:gap-px bg-slate-800/50">
            {localReport.sections.map((sec) => (
              <div key={sec.id} className="bg-[#0E1118] p-4 space-y-2">
                <h3 className="text-xs font-semibold text-slate-100">{sec.title}</h3>
                <ul className="space-y-1.5 text-[11px] leading-relaxed text-slate-300">
                  {sec.lines.map((line, idx) => (
                    <li key={`${sec.id}-${idx}`} className="flex items-start gap-2">
                      <span className="mt-1.5 h-1 w-1 rounded-full bg-blue-400 shrink-0" aria-hidden="true" />
                      <span>{line}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Discord Webhook Preview & Dispatch */}
      <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 border-b border-slate-800/70">
          <div>
            <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
              Resumen y envío a Discord (M5 / {execLabel})
            </h2>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Webhook gestionado en el servidor vía <span className="font-mono text-slate-300">DISCORD_WEBHOOK_URL</span> ({serverStatus.discordEnvConfigured ? 'configurado' : 'no configurado'}).
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              role="switch"
              aria-checked={attachChartPng && !isSimulated}
              disabled={isSimulated}
              onClick={() => onToggleAttachChartPng(!attachChartPng)}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                attachChartPng && !isSimulated
                  ? 'border-blue-500/50 bg-blue-500/15 text-blue-300'
                  : 'border-slate-700 bg-[#151924] text-slate-400 hover:text-slate-200'
              }`}
            >
              Adjuntar PNG: {attachChartPng && !isSimulated ? 'SÍ' : 'NO'}
            </button>

            <button
              type="button"
              role="switch"
              aria-checked={autoAlertsEnabled && !isSimulated}
              disabled={isSimulated}
              onClick={() => onToggleAutoAlerts(!autoAlertsEnabled)}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                autoAlertsEnabled && !isSimulated
                  ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                  : 'border-slate-700 bg-[#151924] text-slate-400 hover:text-slate-200'
              }`}
            >
              Auto-alertas: {isSimulated ? 'BLOQUEADAS' : autoAlertsEnabled ? 'ACTIVAS' : 'PAUSADAS'}
            </button>

            <button
              type="button"
              onClick={onSendTestAlert}
              disabled={sendingTestAlert}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-700 bg-[#151924] hover:bg-slate-800 disabled:opacity-60 text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Send className="w-3.5 h-3.5" />
              {sendingTestAlert ? 'Probando…' : 'Probar alerta'}
            </button>

            <button
              type="button"
              onClick={() => void handleSendActiveReport()}
              disabled={sendingReport}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded-lg btn-neon-primary disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {sendingReport ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
              {sendingReport ? 'Enviando…' : 'Enviar reporte a Discord'}
            </button>
          </div>
        </div>

        {isSimulated && (
          <div className="px-5 py-2.5 border-b border-amber-500/20 bg-amber-500/10 text-xs text-amber-200">
            Envío automático y adjunto PNG deshabilitados porque el feed activo está en modo datos simulados. Sincronizá con Deriv o Binance en vivo para activar alertas automáticas.
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-slate-800/70">
          <div className="lg:col-span-7 p-4 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1 p-0.5 rounded-lg bg-[#07080D] border border-slate-800">
                <button
                  type="button"
                  onClick={() => setPreviewMode('full')}
                  className={`px-2.5 py-1 text-[11px] rounded-md transition-colors cursor-pointer ${
                    previewMode === 'full'
                      ? 'bg-[#00F5D4] text-[#05070B] font-bold shadow-[0_0_12px_rgba(0,245,212,0.3)]'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Reporte completo
                </button>
                <button
                  type="button"
                  onClick={() => setPreviewMode('compact')}
                  className={`px-2.5 py-1 text-[11px] rounded-md transition-colors cursor-pointer ${
                    previewMode === 'compact'
                      ? 'bg-[#00F5D4] text-[#05070B] font-bold shadow-[0_0_12px_rgba(0,245,212,0.3)]'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Compacto Kairos
                </button>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-[10px] font-mono text-slate-500">
                  {activePreviewText.length} car. · {(previewMode === 'full' ? localReport.fields : compactPreview.fields).length} campos embed
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopyPreview()}
                  className="inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded border border-slate-700 bg-[#151924] hover:bg-slate-800 text-slate-300 cursor-pointer"
                >
                  {copiedPreview ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                  {copiedPreview ? 'Copiado' : 'Copiar'}
                </button>
              </div>
            </div>

            <pre className="max-h-[260px] overflow-y-auto rounded-lg border border-slate-800 bg-[#07080D] p-3 text-[11px] font-mono leading-relaxed text-slate-200 whitespace-pre-wrap">
              {activePreviewText}
            </pre>

            {(reportFeedback || testAlertFeedback) && (
              <p
                className={`text-xs ${
                  (reportFeedback ?? testAlertFeedback)!.type === 'ok' ? 'text-emerald-400' : 'text-rose-400'
                }`}
              >
                {(reportFeedback ?? testAlertFeedback)!.text}
              </p>
            )}
          </div>

          <div className="lg:col-span-5 p-4 space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-[11px] text-slate-400">Registro de alertas Discord</p>
              <span className="text-[10px] font-mono text-slate-500">
                {alertLog.length} eventos
              </span>
            </div>
            {alertLog.length === 0 ? (
              <p className="text-xs text-slate-500 py-4">
                Sin alertas registradas todavía. Activá auto-alertas o presioná «Enviar reporte a Discord».
              </p>
            ) : (
              <div className="divide-y divide-slate-800/50 max-h-[220px] overflow-y-auto">
                {alertLog.slice(0, 8).map((entry) => (
                  <div key={entry.id} className="py-1.5 text-[11px] flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <span className="font-mono font-semibold text-slate-200">
                        [{entry.state}] {entry.status}
                        {entry.imageAttached ? (
                          <span className="ml-1.5 text-[10px] font-normal text-blue-400">+PNG</span>
                        ) : null}
                      </span>
                      <p className="text-slate-400 truncate">{entry.detail}</p>
                    </div>
                    <span className="font-mono text-[10px] text-slate-500 whitespace-nowrap shrink-0">
                      {entry.timestampUtc}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Live Interactive Progress Stepper & Event Log */}
      <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 border-b border-slate-800/70">
          <div>
            <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
              Progreso en vivo del motor M5 / {execLabel}
            </h2>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Seguimiento paso a paso de carga, validaciones de zona, confluencias, snapshot PNG y estado del webhook. Hacé clic en cada paso para ver el detalle.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handlePreviewSnapshot}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium rounded-md border border-slate-700 bg-[#151924] hover:bg-slate-800 text-slate-200 cursor-pointer"
            >
              <ImageIcon className="w-3.5 h-3.5 text-blue-400" />
              Probar snapshot PNG
            </button>
            <button
              type="button"
              onClick={handleRevalidateLocal}
              disabled={revalidating}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium rounded-md border border-blue-500/40 bg-blue-500/10 hover:bg-blue-500/20 text-blue-200 cursor-pointer"
            >
              <RefreshCw className={`w-3 h-3 ${revalidating ? 'animate-spin' : ''}`} />
              Re-validar ahora
            </button>
          </div>
        </div>

        <div className="p-4 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
            {liveSteps.map((step) => {
              const isExpanded = expandedStepId === step.id;
              const borderClass =
                step.status === 'ok'
                  ? 'border-emerald-500/40 bg-emerald-500/5'
                  : step.status === 'warn'
                    ? 'border-amber-500/40 bg-amber-500/5'
                    : step.status === 'error'
                      ? 'border-rose-500/40 bg-rose-500/5'
                      : step.status === 'working'
                        ? 'border-blue-500/50 bg-blue-500/10'
                        : 'border-slate-800 bg-[#07080D]';

              return (
                <button
                  key={step.id}
                  type="button"
                  onClick={() => setExpandedStepId(isExpanded ? null : step.id)}
                  className={`text-left rounded-lg border p-3 transition-colors cursor-pointer ${borderClass} ${
                    isExpanded ? 'ring-1 ring-blue-500/40' : 'hover:border-slate-600'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-slate-100 truncate">
                      {step.title}
                    </span>
                    {step.status === 'ok' ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    ) : step.status === 'warn' ? (
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                    ) : step.status === 'error' ? (
                      <XCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                    ) : step.status === 'working' ? (
                      <Loader2 className="w-3.5 h-3.5 text-blue-400 animate-spin shrink-0" />
                    ) : (
                      <Clock className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                    )}
                  </div>
                  <p className="mt-1.5 text-[10px] leading-snug text-slate-300 line-clamp-2">
                    {step.summary}
                  </p>
                </button>
              );
            })}
          </div>

          {expandedStepId && (
            <div className="rounded-lg border border-slate-800 bg-[#07080D] px-4 py-3 space-y-1.5">
              {(() => {
                const active = liveSteps.find((s) => s.id === expandedStepId);
                if (!active) return null;
                return (
                  <>
                    <div className="text-[11px] font-semibold text-slate-200">{active.title} — detalle</div>
                    <ul className="space-y-1 text-[11px] text-slate-400">
                      {active.details.map((d, idx) => (
                        <li key={`${active.id}-d-${idx}`} className="font-mono">
                          · {d}
                        </li>
                      ))}
                    </ul>
                  </>
                );
              })()}
            </div>
          )}

          <div className="rounded-lg border border-slate-800 bg-[#07080D] p-3 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-slate-300">
                Log en tiempo real de lo que está viendo el motor
              </span>
              <span className="text-[10px] font-mono text-slate-500">
                {liveEvents.length} entradas
              </span>
            </div>
            {liveEvents.length === 0 ? (
              <p className="text-[11px] text-slate-500">
                Esperando sincronización o acción manual…
              </p>
            ) : (
              <div className="max-h-[140px] overflow-y-auto divide-y divide-slate-800/60">
                {liveEvents.map((ev) => (
                  <div key={ev.id} className="py-1 text-[11px] flex items-start gap-2">
                    <span className="font-mono text-[10px] text-slate-500 shrink-0">{ev.timeUtc}</span>
                    <span
                      className={`font-mono text-[10px] uppercase shrink-0 ${
                        ev.level === 'ok'
                          ? 'text-emerald-400'
                          : ev.level === 'warn'
                            ? 'text-amber-400'
                            : ev.level === 'error'
                              ? 'text-rose-400'
                              : 'text-blue-400'
                      }`}
                    >
                      [{ev.stage}]
                    </span>
                    <span className="text-slate-300 leading-snug break-words">{ev.text}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Interactive Zone Confirmation Table */}
      <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b border-slate-800/70">
          <div>
            <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
              Validación interactiva de zonas SMC (Order Blocks y Liquidez)
            </h2>
            <p className="text-[11px] text-slate-400 mt-0.5">
              {verdict.headline} · {kairos.pullbackTimingNote} · Hacé clic en una fila para desplegar cada regla evaluada.
            </p>
          </div>
          <span className="text-[11px] font-mono text-slate-400">
            Mostrando {filteredEvaluatedZones.length} / {evaluatedZones.length}
          </span>
        </div>

        {/* Rule Toggles & Filters */}
        <div className="px-4 py-3 border-b border-slate-800/70 bg-[#07080D]/60 space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1 text-[11px] text-slate-400 mr-1">
              <Filter className="w-3 h-3" />
              Reglas activas:
            </span>
            {[
              {
                label: 'Exigir RVOL ≥ 1.5x',
                checked: requireRvolSpike,
                toggle: () => {
                  const next = !requireRvolSpike;
                  setRequireRvolSpike(next);
                  pushLiveEvent('zonas', 'info', `Regla RVOL ≥ 1.5x ${next ? 'activada' : 'desactivada'}.`);
                },
              },
              {
                label: 'Exigir DIV RSI',
                checked: requireRsiDiv,
                toggle: () => {
                  const next = !requireRsiDiv;
                  setRequireRsiDiv(next);
                  pushLiveEvent('zonas', 'info', `Regla DIV RSI ${next ? 'activada' : 'desactivada'}.`);
                },
              },
              {
                label: 'Respetar bloqueo HTF',
                checked: respectHtfBlock,
                toggle: () => {
                  const next = !respectHtfBlock;
                  setRespectHtfBlock(next);
                  pushLiveEvent('zonas', 'info', `Regla bloqueo HTF ${next ? 'activada' : 'desactivada'}.`);
                },
              },
              {
                label: 'Priorizar sesgo M5',
                checked: preferM5Bias,
                toggle: () => {
                  const next = !preferM5Bias;
                  setPreferM5Bias(next);
                  pushLiveEvent('zonas', 'info', `Regla sesgo M5 ${next ? 'activada' : 'desactivada'}.`);
                },
              },
            ].map((rule) => (
              <button
                key={rule.label}
                type="button"
                role="switch"
                aria-checked={rule.checked}
                onClick={rule.toggle}
                className={`px-2.5 py-1 text-[11px] rounded-md border transition-colors cursor-pointer ${
                  rule.checked
                    ? 'border-blue-500/50 bg-blue-500/15 text-blue-200 font-medium'
                    : 'border-slate-700 bg-[#151924] text-slate-400 hover:text-slate-200'
                }`}
              >
                {rule.label}: {rule.checked ? 'ON' : 'OFF'}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: 'all', label: `Todas (${evaluatedZones.length})` },
                { id: 'M5', label: 'M5' },
                { id: 'EXEC', label: execLabel },
                { id: 'Confirmada', label: `Confirmada (${effectiveSummary.confirmed})` },
                { id: 'En observación', label: `Observación (${effectiveSummary.watch})` },
                { id: 'Filtrada', label: `Filtrada (${effectiveSummary.filtered})` },
              ] as Array<{ id: ZoneFilterMode; label: string }>
            ).map((btn) => (
              <button
                key={btn.id}
                type="button"
                onClick={() => setZoneFilter(btn.id)}
                className={`px-2.5 py-1 text-[11px] rounded-md transition-colors cursor-pointer ${
                  zoneFilter === btn.id
                    ? 'bg-slate-700 text-slate-100 font-medium'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
                }`}
              >
                {btn.label}
              </button>
            ))}

            <button
              type="button"
              onClick={() => setOnlyRvolOrDiv((v) => !v)}
              className={`ml-auto px-2.5 py-1 text-[11px] rounded-md border transition-colors cursor-pointer ${
                onlyRvolOrDiv
                  ? 'border-amber-500/50 bg-amber-500/15 text-amber-200'
                  : 'border-slate-800 text-slate-400 hover:text-slate-200'
              }`}
            >
              Solo RVOL / DIV
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/70 text-[11px] font-medium text-slate-400">
                <th className="py-2.5 px-3 w-7" aria-label="Detalle" />
                <th className="py-2.5 px-3 whitespace-nowrap">TF</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Zona</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Nivel / Rango</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Lucha C / V</th>
                <th className="py-2.5 px-3 text-right whitespace-nowrap">RVOL</th>
                <th className="py-2.5 px-3 whitespace-nowrap">RSI Div.</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Estado</th>
                <th className="py-2.5 px-3 whitespace-nowrap">Diagnóstico</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/50 text-xs">
              {filteredEvaluatedZones.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-8 text-center text-slate-400">
                    {evaluatedZones.length === 0
                      ? 'No hay Order Blocks ni pools EQH/EQL activos para evaluar.'
                      : 'Ninguna zona coincide con los filtros seleccionados.'}
                  </td>
                </tr>
              ) : (
                filteredEvaluatedZones.map((item) => {
                  const z = item.zone;
                  const open = expandedZoneId === z.id;
                  return (
                    <FragmentRow
                      key={z.id}
                      item={item}
                      open={open}
                      onToggle={() => setExpandedZoneId(open ? null : z.id)}
                    />
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function FragmentRow({
  item,
  open,
  onToggle,
}: {
  item: EvaluatedZone;
  open: boolean;
  onToggle: () => void;
}) {
  const z = item.zone;
  return (
    <>
      <tr
        onClick={onToggle}
        className="hover:bg-slate-800/35 transition-colors cursor-pointer"
      >
        <td className="py-2.5 px-3 text-slate-500">
          {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        </td>
        <td className="py-2.5 px-3 font-mono font-semibold text-slate-200 whitespace-nowrap">
          {z.timeframe}
        </td>
        <td className="py-2.5 px-3 font-medium whitespace-nowrap">
          <span className={z.direction === 'bullish' ? 'text-emerald-400' : 'text-rose-400'}>
            {z.zoneType}
          </span>
        </td>
        <td className="py-2.5 px-3 font-mono tabular-nums text-slate-200 whitespace-nowrap">
          {z.priceRangeLabel}
        </td>
        <td className="py-2.5 px-3 whitespace-nowrap">
          <div className="flex items-center gap-2 min-w-[125px]">
            <div className="flex-1 h-1.5 rounded-sm overflow-hidden flex bg-slate-800">
              <div style={{ width: `${z.buyPct}%` }} className="bg-emerald-500 h-full" />
              <div style={{ width: `${z.sellPct}%` }} className="bg-rose-500 h-full" />
            </div>
            <span className="font-mono text-[10px] tabular-nums text-slate-400">
              {z.buyPct}/{z.sellPct}
            </span>
          </div>
        </td>
        <td
          className={`py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap ${
            z.hasVolumeSpike || z.rvol >= 1.5 ? 'text-amber-400 font-semibold' : 'text-slate-400'
          }`}
        >
          {z.rvol.toFixed(2)}x
        </td>
        <td
          className={`py-2.5 px-3 whitespace-nowrap ${
            z.hasAlignedDivergence ? 'text-blue-400 font-medium' : 'text-slate-500'
          }`}
        >
          {z.divergenceLabel}
        </td>
        <td className="py-2.5 px-3 font-medium whitespace-nowrap">
          <span
            className={
              item.effectiveVerdict === 'Confirmada'
                ? 'text-emerald-400'
                : item.effectiveVerdict === 'En observación'
                  ? 'text-amber-400'
                  : 'text-slate-500'
            }
          >
            {item.effectiveVerdict}
          </span>
        </td>
        <td className="py-2.5 px-3 text-slate-400 min-w-[200px]">
          {z.reason}
          {item.failedReasons.length > 0 && (
            <span className="block text-[10px] text-amber-300 mt-0.5">
              Reglas: {item.failedReasons.join(' · ')}
            </span>
          )}
        </td>
      </tr>
      {open && (
        <tr className="bg-[#07080D]/80">
          <td colSpan={9} className="px-5 py-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2">
              {item.checks.map((ch) => (
                <div
                  key={ch.id}
                  className={`rounded-md border px-2.5 py-2 text-[11px] ${
                    ch.pass
                      ? 'border-emerald-500/30 bg-emerald-500/5 text-emerald-200'
                      : 'border-slate-800 bg-[#0E1118] text-slate-400'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1 font-medium">
                    <span>{ch.label}</span>
                    <span className={`font-mono text-[10px] ${ch.pass ? 'text-emerald-400' : 'text-amber-400'}`}>
                      {ch.pass ? 'OK' : 'NO'}
                    </span>
                  </div>
                  <p className="mt-0.5 text-[10px] text-slate-400">{ch.detail}</p>
                </div>
              ))}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
