import type {
  AdaptiveFilterRuleJson,
  AdaptiveRuleOosValidation,
  AuditedTradeRecord,
  AuditRuleProposal,
  BacktestComboSummary,
  BacktestLossReason,
  BacktestMode,
  BacktestModeMetrics,
  BacktestOverfittingReport,
  BacktestResult,
  BacktestSessionBreakdown,
  BacktestSessionBucket,
  BacktestSessionFilter,
  BacktestTraceParameters,
  BacktestTrade,
  Candle,
  FairValueGap,
  IctFilterFlags,
  KairosAnalysis,
  OrderFlowAuditRecord,
  OrderFlowFootprintBar,
  OrderFlowSoftFilterConfig,
  QuantitativeOverlay,
  StructureEvent,
} from '../types/market';
import {
  computeIctContext,
  computePremiumDiscountAtBar,
  evaluateMacroWindowAtBar,
  hasRecentCisd,
  hasRecentIfvg,
} from './ictContext';
import { detectPdfCandlePatternAtBar } from './kairos';
import { computeTechnicalBaseSnapshot } from './indicators';
import {
  DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG,
  evaluateOrderFlowConfirmation,
} from './orderFlowSoftFilter';
import {
  buildCandleRegimeSeries,
  getRegimeSnapshotAtBar,
  OOS_MIN_PROFIT_FACTOR,
  OOS_MIN_TRADES,
  type CandleRegimeSeries,
} from './quantAuditEngine';

export const DEFAULT_ICT_FILTERS: IctFilterFlags = {
  pd: false,
  cisd: false,
  ifvg: false,
  avoidMacro: false,
};

export interface ActiveAdaptiveBacktestRule {
  rule: AdaptiveFilterRuleJson;
  appliedMode: 'BLOCK' | 'INVERT_DIRECTION';
}

export interface BacktestOptions {
  mode: BacktestMode;
  rr: number;
  entryMode: 'midpoint' | 'edge';
  trendOnly: boolean;
  sessionFilter: BacktestSessionFilter;
  blockOnMayorInducement: boolean;
  requirePullbackTiming: boolean;
  requireVolOrRsi: boolean;
  ictFilters?: IctFilterFlags;
  adaptiveRule?: ActiveAdaptiveBacktestRule | null;
  softFilterConfig?: Partial<OrderFlowSoftFilterConfig> | null;
  footprintByTime?: Map<number, OrderFlowFootprintBar>;
  pair?: string;
  timeframeLabel?: string;
}

function passesIctFiltersAtBar(
  candles: Candle[],
  fvgs: FairValueGap[],
  idx: number,
  direction: 'long' | 'short',
  filters: IctFilterFlags,
): boolean {
  if (filters.avoidMacro && evaluateMacroWindowAtBar(candles[idx].time).inCautionWindow) {
    return false;
  }
  if (filters.pd) {
    const pd = computePremiumDiscountAtBar(candles, idx, 40);
    if (direction === 'long' && pd.zone === 'premium') return false;
    if (direction === 'short' && pd.zone === 'discount') return false;
  }
  if (filters.cisd && !hasRecentCisd(candles, idx, direction, 6)) {
    return false;
  }
  if (filters.ifvg && !hasRecentIfvg(candles, fvgs, idx, direction, 6)) {
    return false;
  }
  return true;
}

export interface BacktestTraceContextInput {
  pair: string;
  timeframeLabel: string;
  feedSource: string;
  isSimulated: boolean;
  kairos?: KairosAnalysis;
  quant?: QuantitativeOverlay;
}

const MODE_LABELS: Record<BacktestMode, string> = {
  CANDLE_CLOSE: 'Cierre de Vela',
  ZONE_CLOSE: 'Cierre de Zona',
  TRANSITION: 'Transición',
  FVG_LEGACY: 'FVG Legacy',
};

const ALL_MODES: BacktestMode[] = ['CANDLE_CLOSE', 'ZONE_CLOSE', 'TRANSITION', 'FVG_LEGACY'];
const GRID_RRS = [2, 5, 10];

const SESSION_BUCKETS: Array<{
  bucket: BacktestSessionBucket;
  label: string;
  windowUtc: string;
}> = [
  { bucket: 'asia', label: 'Asia', windowUtc: '00–07 UTC' },
  { bucket: 'frankfurt', label: 'Frankfurt', windowUtc: '07–08 UTC' },
  { bucket: 'london', label: 'Londres', windowUtc: '08–12 UTC' },
  { bucket: 'overlap', label: 'Overlap LON/NY', windowUtc: '12–16 UTC' },
  { bucket: 'ny', label: 'Nueva York', windowUtc: '16–21 UTC' },
  { bucket: 'close', label: 'Cierre', windowUtc: '21–00 UTC' },
];

const LOSS_REASONS: BacktestLossReason[] = [
  'SL temprano',
  'Falta de timing',
  'Bloqueo HTF',
  'Whipsaw',
  'SL estructural',
];

function classifySessionBucket(unixSec: number): BacktestSessionBucket {
  const hour = new Date(unixSec * 1000).getUTCHours();
  if (hour < 7) return 'asia';
  if (hour === 7) return 'frankfurt';
  if (hour < 12) return 'london';
  if (hour < 16) return 'overlap';
  if (hour < 21) return 'ny';
  return 'close';
}

function emptyLossBreakdown(): Record<BacktestLossReason, number> {
  return {
    'SL temprano': 0,
    'Falta de timing': 0,
    'Bloqueo HTF': 0,
    Whipsaw: 0,
    'SL estructural': 0,
  };
}

function computeDominantLossReason(
  breakdown: Record<BacktestLossReason, number>,
): BacktestLossReason | 'Sin pérdidas' {
  let best: BacktestLossReason | 'Sin pérdidas' = 'Sin pérdidas';
  let maxCount = 0;
  for (const r of LOSS_REASONS) {
    if (breakdown[r] > maxCount) {
      maxCount = breakdown[r];
      best = r;
    }
  }
  return best;
}

function classifyLossReason(
  candles: Candle[],
  signalBar: number,
  entryBar: number,
  exitBar: number | undefined,
  direction: 'long' | 'short',
): BacktestLossReason {
  if (isBlockedByMayorInducementAtBar(candles, signalBar, direction)) {
    return 'Bloqueo HTF';
  }
  if (signalBar >= 20) {
    const ref = candles.slice(Math.max(0, signalBar - 28), Math.max(1, signalBar - 8));
    const recent = candles.slice(Math.max(0, signalBar - 8), Math.min(candles.length, entryBar + 1));
    if (ref.length >= 6 && recent.length >= 2) {
      const refHi = Math.max(...ref.map((c) => c.high));
      const refLo = Math.min(...ref.map((c) => c.low));
      const sweptBoth =
        recent.some((c) => c.high > refHi) && recent.some((c) => c.low < refLo);
      if (sweptBoth) return 'Whipsaw';
    }
  }
  if (!passesPullbackTimingAtBar(candles, signalBar, direction)) {
    return 'Falta de timing';
  }
  const barsHeld = exitBar !== undefined ? Math.max(0, exitBar - entryBar) : 99;
  if (barsHeld <= 3) {
    return 'SL temprano';
  }
  return 'SL estructural';
}

function getBiasAtBar(structure: StructureEvent[], barIndex: number): 'alcista' | 'bajista' | 'rango' {
  let bias: 'alcista' | 'bajista' | 'rango' = 'rango';
  for (const ev of structure) {
    if (ev.barIndex <= barIndex) {
      bias = ev.direction === 'bullish' ? 'alcista' : 'bajista';
    } else {
      break;
    }
  }
  return bias;
}

function passesSessionFilter(unixSec: number, filter: BacktestSessionFilter): boolean {
  if (filter === 'all') return true;
  const hour = new Date(unixSec * 1000).getUTCHours();
  if (filter === 'killzone') {
    // London Killzone (07-10 UTC) + London/NY Overlap (12-16 UTC)
    return (hour >= 7 && hour < 10) || (hour >= 12 && hour < 16);
  }
  // Post-Asia (London + NY: 07-21 UTC)
  return hour >= 7 && hour < 21;
}

/**
 * Checks if a recent Mayor/daily sweep opposes the trade direction.
 * Directly reflects CLASE_1 p.10-11: daily/weekly inducement invalidates counter-trend LTF zones.
 */
function isBlockedByMayorInducementAtBar(
  candles: Candle[],
  idx: number,
  direction: 'long' | 'short',
): boolean {
  if (idx < 30) return false;
  const refWindow = candles.slice(Math.max(0, idx - 60), Math.max(1, idx - 12));
  const recentWindow = candles.slice(Math.max(0, idx - 12), idx + 1);
  if (refWindow.length < 10) return false;

  const refHigh = Math.max(...refWindow.map((c) => c.high));
  const refLow = Math.min(...refWindow.map((c) => c.low));

  if (direction === 'long') {
    const sweptMayorHigh = recentWindow.some((c) => c.high > refHigh);
    const rejectedBackDown = candles[idx].close < refHigh;
    return sweptMayorHigh && rejectedBackDown;
  }
  const sweptMayorLow = recentWindow.some((c) => c.low < refLow);
  const rejectedBackUp = candles[idx].close > refLow;
  return sweptMayorLow && rejectedBackUp;
}

/**
 * Evaluates Timing del Pullback (CLASE_1 p.7) at bar `idx`:
 * - Long: must have pushed up to a prior high/supply before pulling back toward discount/demand
 * - Short: must have pushed down to a prior low/demand before pulling back toward premium/supply
 */
function passesPullbackTimingAtBar(
  candles: Candle[],
  idx: number,
  direction: 'long' | 'short',
): boolean {
  if (idx < 16) return true;
  const lookback = candles.slice(Math.max(0, idx - 20), idx);
  const hi = Math.max(...lookback.map((c) => c.high));
  const lo = Math.min(...lookback.map((c) => c.low));
  const mid = (hi + lo) / 2;

  if (direction === 'long') {
    const tappedUpperHalf = lookback.some((c) => c.high >= mid + (hi - lo) * 0.25);
    const pulledBack = candles[idx].low <= mid + (hi - lo) * 0.1;
    return tappedUpperHalf && pulledBack;
  }
  const tappedLowerHalf = lookback.some((c) => c.low <= mid - (hi - lo) * 0.25);
  const pulledBack = candles[idx].high >= mid - (hi - lo) * 0.1;
  return tappedLowerHalf && pulledBack;
}

function passesVolOrRsiAtBar(
  quant: QuantitativeOverlay | undefined,
  barTime: number,
  direction: 'long' | 'short',
): boolean {
  if (!quant) return true;
  const volPt = quant.volumeSeries.find((v) => v.time === barTime);
  if (volPt && volPt.rvol >= 1.25) return true;
  const divAligned = quant.divergences.some(
    (d) =>
      Math.abs(d.time - barTime) <= 60 * 30 &&
      ((direction === 'long' && d.kind === 'bullish') ||
        (direction === 'short' && d.kind === 'bearish')),
  );
  return divAligned;
}

function evaluateTradeOutcome(
  candles: Candle[],
  entryBar: number,
  direction: 'long' | 'short',
  entryPrice: number,
  stopLoss: number,
  rr: number,
): { outcome: BacktestTrade['outcome']; exitBar?: number; exitTime?: number; takeProfit: number; rMultiple: number } {
  const isLong = direction === 'long';
  const risk = Math.abs(entryPrice - stopLoss);
  const takeProfit = isLong ? entryPrice + risk * rr : entryPrice - risk * rr;

  let outcome: BacktestTrade['outcome'] = 'open';
  let exitBar: number | undefined;
  let exitTime: number | undefined;

  // Conservative rule: always verify Stop Loss before Take Profit on the same bar
  for (let i = entryBar; i < candles.length; i += 1) {
    const c = candles[i];
    if (isLong) {
      if (c.low <= stopLoss) {
        outcome = 'loss';
        exitBar = i;
        exitTime = c.time;
        break;
      }
      if (i > entryBar && c.high >= takeProfit) {
        outcome = 'win';
        exitBar = i;
        exitTime = c.time;
        break;
      }
    } else {
      if (c.high >= stopLoss) {
        outcome = 'loss';
        exitBar = i;
        exitTime = c.time;
        break;
      }
      if (i > entryBar && c.low <= takeProfit) {
        outcome = 'win';
        exitBar = i;
        exitTime = c.time;
        break;
      }
    }
  }

  const rMultiple = outcome === 'win' ? rr : outcome === 'loss' ? -1 : 0;
  return { outcome, exitBar, exitTime, takeProfit, rMultiple };
}

function computeStatsForTrades(
  mode: BacktestMode,
  candles: Candle[],
  trades: BacktestTrade[],
  counters: {
    blockedByHtf: number;
    blockedByTiming: number;
    blockedBySession: number;
    blockedByVolRsi: number;
    blockedByIct: number;
  },
): {
  metrics: BacktestModeMetrics;
  equityCurve: Array<{ time: number; equity: number }>;
  lossBreakdown: Record<BacktestLossReason, number>;
  dominantLossReason: BacktestLossReason | 'Sin pérdidas';
} {
  let wins = 0;
  let losses = 0;
  let open = 0;
  let netR = 0;
  let grossWinR = 0;
  let grossLossR = 0;
  let peakR = 0;
  let maxDrawdownR = 0;

  const equityCurve: Array<{ time: number; equity: number }> = [];
  if (candles.length > 0) {
    equityCurve.push({ time: candles[0].time, equity: 0 });
  }

  const lossBreakdown = emptyLossBreakdown();
  for (const t of trades) {
    if (t.outcome === 'win') {
      wins += 1;
      netR += t.rMultiple;
      grossWinR += t.rMultiple;
      peakR = Math.max(peakR, netR);
      maxDrawdownR = Math.max(maxDrawdownR, peakR - netR);
      equityCurve.push({ time: t.exitTime ?? t.entryTime, equity: Number(netR.toFixed(2)) });
    } else if (t.outcome === 'loss') {
      losses += 1;
      netR += t.rMultiple;
      grossLossR += Math.abs(t.rMultiple);
      peakR = Math.max(peakR, netR);
      maxDrawdownR = Math.max(maxDrawdownR, peakR - netR);
      lossBreakdown[t.lossReason ?? 'SL estructural'] += 1;
      equityCurve.push({ time: t.exitTime ?? t.entryTime, equity: Number(netR.toFixed(2)) });
    } else {
      open += 1;
    }
  }

  const closed = wins + losses;
  const winRate = closed > 0 ? Number(((wins / closed) * 100).toFixed(1)) : 0;
  const expectancyR = closed > 0 ? Number((netR / closed).toFixed(2)) : 0;
  const profitFactor =
    grossLossR > 0 ? Number((grossWinR / grossLossR).toFixed(2)) : grossWinR > 0 ? null : 0;
  const dominantLossReason = computeDominantLossReason(lossBreakdown);

  return {
    metrics: {
      mode,
      label: MODE_LABELS[mode],
      total: trades.length,
      wins,
      losses,
      open,
      winRate,
      netR: Number(netR.toFixed(2)),
      expectancyR,
      maxDrawdownR: Number(maxDrawdownR.toFixed(2)),
      profitFactor,
      dominantLossReason,
      ...counters,
    },
    equityCurve,
    lossBreakdown,
    dominantLossReason,
  };
}

function buildSessionBreakdown(tradesAsc: BacktestTrade[]): BacktestSessionBreakdown[] {
  return SESSION_BUCKETS.map(({ bucket, label, windowUtc }) => {
    const group = tradesAsc.filter((t) => (t.sessionBucket ?? classifySessionBucket(t.entryTime)) === bucket);
    let wins = 0;
    let losses = 0;
    let open = 0;
    let netR = 0;
    let grossWinR = 0;
    let grossLossR = 0;
    let peakR = 0;
    let maxDrawdownR = 0;
    const lossMap = emptyLossBreakdown();

    for (const t of group) {
      if (t.outcome === 'win') {
        wins += 1;
        netR += t.rMultiple;
        grossWinR += t.rMultiple;
        peakR = Math.max(peakR, netR);
        maxDrawdownR = Math.max(maxDrawdownR, peakR - netR);
      } else if (t.outcome === 'loss') {
        losses += 1;
        netR += t.rMultiple;
        grossLossR += Math.abs(t.rMultiple);
        peakR = Math.max(peakR, netR);
        maxDrawdownR = Math.max(maxDrawdownR, peakR - netR);
        lossMap[t.lossReason ?? 'SL estructural'] += 1;
      } else {
        open += 1;
      }
    }

    const closed = wins + losses;
    return {
      bucket,
      label,
      windowUtc,
      total: group.length,
      wins,
      losses,
      open,
      winRate: closed > 0 ? Number(((wins / closed) * 100).toFixed(1)) : 0,
      expectancyR: closed > 0 ? Number((netR / closed).toFixed(2)) : 0,
      netR: Number(netR.toFixed(2)),
      maxDrawdownR: Number(maxDrawdownR.toFixed(2)),
      profitFactor:
        grossLossR > 0 ? Number((grossWinR / grossLossR).toFixed(2)) : grossWinR > 0 ? null : 0,
      dominantLossReason: computeDominantLossReason(lossMap),
    };
  });
}

function buildOverfittingReport(
  closedTrades: number,
  sessionBreakdown: BacktestSessionBreakdown[],
  isSimulatedData: boolean,
): BacktestOverfittingReport {
  const sampleLevel: BacktestOverfittingReport['sampleLevel'] =
    closedTrades < 15
      ? 'insuficiente'
      : closedTrades < 30
        ? 'pequena'
        : closedTrades < 50
          ? 'moderada'
          : 'solida';

  let dominantSessionLabel: string | null = null;
  let dominantClosed = 0;
  for (const s of sessionBreakdown) {
    const c = s.wins + s.losses;
    if (c > dominantClosed) {
      dominantClosed = c;
      dominantSessionLabel = s.label;
    }
  }
  const dominantSessionSharePct =
    closedTrades > 0 ? Math.round((dominantClosed / closedTrades) * 100) : 0;
  const singleSessionDominant = closedTrades >= 3 && dominantSessionSharePct >= 70;

  const warnings: string[] = [];
  if (sampleLevel === 'insuficiente') {
    warnings.push(`Muestra insuficiente (${closedTrades} trades cerrados, mín. recomendado 30–50): alto riesgo de sobreajuste.`);
  } else if (sampleLevel === 'pequena') {
    warnings.push(`Muestra chica (${closedTrades} trades cerrados): validar entre 30 y 50 operaciones cerradas antes de concluir.`);
  } else if (sampleLevel === 'moderada') {
    warnings.push(`Muestra moderada (${closedTrades} trades cerrados): ideal ampliar a 50+ para mayor robustez.`);
  }
  if (singleSessionDominant && dominantSessionLabel) {
    warnings.push(
      `Dependencia de un solo régimen: ${dominantSessionSharePct}% de los trades cerrados ocurrieron en ${dominantSessionLabel}.`,
    );
  }
  if (isSimulatedData) {
    warnings.push('Feed simulado activo: revalidar obligatoriamente en velas cerradas reales.');
  }

  return {
    sampleLevel,
    closedTrades,
    singleSessionDominant,
    dominantSessionLabel,
    dominantSessionSharePct,
    isSimulatedData,
    requiresClosedCandleValidation: isSimulatedData || sampleLevel !== 'solida' || singleSessionDominant,
    warnings,
  };
}

function matchesAdaptiveContextAtBar(
  candles: Candle[],
  regimeSeries: CandleRegimeSeries | null,
  idx: number,
  rule: AdaptiveFilterRuleJson,
): boolean {
  if (!regimeSeries) return false;
  const snap = getRegimeSnapshotAtBar(candles, regimeSeries, idx);
  const cond = rule.context_conditions;

  let matchedCount = 0;
  let checkedCount = 0;

  if (cond.session_utc && !cond.session_utc.toLowerCase().includes('cualquier')) {
    checkedCount += 1;
    if (snap.sessionUtc === cond.session_utc) matchedCount += 1;
  }
  if (cond.atr_regime && cond.atr_regime !== 'no_informada') {
    checkedCount += 1;
    if (snap.atrRegime === cond.atr_regime) matchedCount += 1;
  }
  if (cond.ema_alignment && cond.ema_alignment !== 'no_informada') {
    checkedCount += 1;
    if (snap.emaAlignment === cond.ema_alignment) matchedCount += 1;
  }
  if (cond.rsi_band && cond.rsi_band !== 'no_informada') {
    checkedCount += 1;
    if (snap.rsiBand === cond.rsi_band) matchedCount += 1;
  }

  if (checkedCount === 0) return false;
  // Match when session + at least one regime condition align, or majority of conditions match
  return matchedCount >= Math.min(2, checkedCount);
}

function runSingleMode(
  mode: BacktestMode,
  closedCandles: Candle[],
  fvgs: FairValueGap[],
  structure: StructureEvent[],
  atr: number,
  options: BacktestOptions,
  quant?: QuantitativeOverlay,
  regimeSeries?: CandleRegimeSeries | null,
): {
  trades: BacktestTrade[];
  tradesAsc: BacktestTrade[];
  metrics: BacktestModeMetrics;
  equityCurve: Array<{ time: number; equity: number }>;
  lossBreakdown: Record<BacktestLossReason, number>;
  dominantLossReason: BacktestLossReason | 'Sin pérdidas';
  orderFlowAuditLog: OrderFlowAuditRecord[];
  orderFlowSkippedCount: number;
} {
  const {
    rr,
    entryMode,
    trendOnly,
    sessionFilter,
    blockOnMayorInducement,
    requirePullbackTiming,
    requireVolOrRsi,
  } = options;
  const ictFilters = options.ictFilters ?? DEFAULT_ICT_FILTERS;
  const anyIctFilterOn =
    ictFilters.pd || ictFilters.cisd || ictFilters.ifvg || ictFilters.avoidMacro;
  const adaptive = options.adaptiveRule ?? null;
  const trades: BacktestTrade[] = [];
  const orderFlowAuditLog: OrderFlowAuditRecord[] = [];
  let orderFlowSkippedCount = 0;
  const counters = {
    blockedByHtf: 0,
    blockedByTiming: 0,
    blockedBySession: 0,
    blockedByVolRsi: 0,
    blockedByIct: 0,
  };
  const buffer = atr > 0 ? atr * 0.12 : 0;
  let lastExitBar = -1;

  const evaluateSoftFilterForTrade = (
    signalId: string,
    barIdx: number,
    direction: 'long' | 'short',
    inZone: boolean,
  ) => {
    const windowStart = Math.max(0, barIdx - 60);
    const windowCandles = closedCandles.slice(windowStart, barIdx + 1);
    const footprintWindow: OrderFlowFootprintBar[] = [];
    if (options.footprintByTime) {
      for (const c of windowCandles) {
        const fp = options.footprintByTime.get(c.time);
        if (fp) footprintWindow.push(fp);
      }
    }
    const techBase = computeTechnicalBaseSnapshot(windowCandles, atr, {
      direction,
      entryPrice: closedCandles[barIdx]?.close ?? null,
      atrMultiplier: options.softFilterConfig?.risk_base?.atr_multiplier ?? 3,
      adjustedBreakeven: options.softFilterConfig?.risk_base?.adjusted_breakeven ?? true,
    });
    const evalRes = evaluateOrderFlowConfirmation(
      {
        signal_id: signalId,
        symbol: options.pair ?? 'cryBTCUSD',
        timeframe: options.timeframeLabel ?? '1m',
        direction,
        smc_valid: true,
        technical_base: {
          ...techBase,
          in_order_block: inZone,
        },
        candles: windowCandles,
        in_ob_or_liquidity_zone: inZone,
        feed_available: footprintWindow.length >= 3,
        is_synthetic_or_simulated: footprintWindow.length < 3,
        footprint_bars: footprintWindow.length > 0 ? footprintWindow : undefined,
        now_ms: (closedCandles[barIdx]?.time ?? 0) * 1000,
      },
      options.softFilterConfig ?? DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG,
    );
    orderFlowAuditLog.push(evalRes.audit);
    if (evalRes.decision === 'skip' && !evalRes.fallback_used) {
      orderFlowSkippedCount += 1;
    }
    return evalRes;
  };

  if (mode === 'FVG_LEGACY') {
    for (const fvg of fvgs) {
      if (fvg.barIndex >= closedCandles.length - 1 || fvg.barIndex < lastExitBar) continue;
      if (!passesSessionFilter(fvg.time, sessionFilter)) {
        counters.blockedBySession += 1;
        continue;
      }

      const direction: 'long' | 'short' = fvg.direction === 'bullish' ? 'long' : 'short';
      if (trendOnly) {
        const bias = getBiasAtBar(structure, fvg.barIndex);
        if ((bias === 'alcista' && direction !== 'long') || (bias === 'bajista' && direction !== 'short') || bias === 'rango') {
          continue;
        }
      }
      if (blockOnMayorInducement && isBlockedByMayorInducementAtBar(closedCandles, fvg.barIndex, direction)) {
        counters.blockedByHtf += 1;
        continue;
      }
      if (requirePullbackTiming && !passesPullbackTimingAtBar(closedCandles, fvg.barIndex, direction)) {
        counters.blockedByTiming += 1;
        continue;
      }
      if (requireVolOrRsi && !passesVolOrRsiAtBar(quant, fvg.time, direction)) {
        counters.blockedByVolRsi += 1;
        continue;
      }
      if (anyIctFilterOn && !passesIctFiltersAtBar(closedCandles, fvgs, fvg.barIndex, direction, ictFilters)) {
        counters.blockedByIct += 1;
        continue;
      }

      let activeDirection: 'long' | 'short' = direction;
      let adaptiveTag = '';
      if (adaptive && regimeSeries && matchesAdaptiveContextAtBar(closedCandles, regimeSeries, fvg.barIndex, adaptive.rule)) {
        if (adaptive.appliedMode === 'BLOCK') {
          counters.blockedByIct += 1;
          continue;
        }
        activeDirection = direction === 'long' ? 'short' : 'long';
        adaptiveTag = ' [Filtro Adaptativo: INVERTIDA]';
      }

      const isLong = activeDirection === 'long';
      const entryPrice = entryMode === 'midpoint' ? fvg.midpoint : isLong ? fvg.top : fvg.bottom;
      const bandWidth = Math.max(atr * 0.5, Math.abs(fvg.top - fvg.bottom));
      const stopLoss =
        adaptiveTag
          ? isLong
            ? entryPrice - bandWidth - buffer
            : entryPrice + bandWidth + buffer
          : isLong
            ? fvg.bottom - buffer
            : fvg.top + buffer;
      const risk = Math.abs(entryPrice - stopLoss);
      if (risk <= 0 || risk / entryPrice > 0.08 || risk / entryPrice < 0.0004) continue;

      let entryBar = -1;
      const maxWait = Math.min(closedCandles.length - 1, fvg.barIndex + 35);
      for (let i = fvg.barIndex + 1; i <= maxWait; i += 1) {
        const c = closedCandles[i];
        if ((isLong && c.low <= entryPrice) || (!isLong && c.high >= entryPrice)) {
          entryBar = i;
          break;
        }
      }
      if (entryBar === -1) continue;

      const tradeId = `FVG-${fvg.barIndex}`;
      const softEval = evaluateSoftFilterForTrade(tradeId, entryBar, activeDirection, true);
      if (softEval.decision === 'skip' && !softEval.fallback_used) {
        continue;
      }

      const evalRes = evaluateTradeOutcome(closedCandles, entryBar, activeDirection, entryPrice, stopLoss, rr);
      const entryTime = closedCandles[entryBar].time;
      const barsHeld = evalRes.exitBar !== undefined ? Math.max(0, evalRes.exitBar - entryBar) : undefined;
      trades.push({
        id: tradeId,
        mode,
        patternLabel: `FVG Legacy${adaptiveTag}`,
        fvgId: fvg.id,
        direction: activeDirection,
        entryTime,
        exitTime: evalRes.exitTime,
        entryPrice: Number(entryPrice.toFixed(entryPrice >= 100 ? 2 : 3)),
        stopLoss: Number(stopLoss.toFixed(stopLoss >= 100 ? 2 : 3)),
        takeProfit: Number(evalRes.takeProfit.toFixed(evalRes.takeProfit >= 100 ? 2 : 3)),
        outcome: evalRes.outcome,
        rMultiple: evalRes.rMultiple,
        fvgSizePct: fvg.sizePct,
        entryMode,
        filterNotes: `Mitigación FVG heredada${adaptiveTag}`,
        sessionBucket: classifySessionBucket(entryTime),
        barsHeld,
        lossReason:
          evalRes.outcome === 'loss'
            ? classifyLossReason(closedCandles, fvg.barIndex, entryBar, evalRes.exitBar, activeDirection)
            : undefined,
        orderFlowSoftFilterScore: softEval.orderflow_score,
        orderFlowDecision: softEval.decision,
        orderFlowFallbackUsed: softEval.fallback_used,
        orderFlowSizeMultiplier: softEval.size_multiplier,
      });
      lastExitBar = evalRes.exitBar !== undefined ? Math.max(lastExitBar, evalRes.exitBar) : closedCandles.length;
    }
  } else if (mode === 'CANDLE_CLOSE' || mode === 'ZONE_CLOSE') {
    for (let idx = 8; idx < closedCandles.length - 1; idx += 1) {
      if (idx < lastExitBar) continue;
      const match = detectPdfCandlePatternAtBar(closedCandles, idx, atr);
      if (!match || match.mode !== mode) continue;

      const bar = closedCandles[idx];
      if (!passesSessionFilter(bar.time, sessionFilter)) {
        counters.blockedBySession += 1;
        continue;
      }
      if (trendOnly) {
        const bias = getBiasAtBar(structure, idx);
        if ((bias === 'alcista' && match.direction !== 'long') || (bias === 'bajista' && match.direction !== 'short') || bias === 'rango') {
          continue;
        }
      }
      if (blockOnMayorInducement && isBlockedByMayorInducementAtBar(closedCandles, idx, match.direction)) {
        counters.blockedByHtf += 1;
        continue;
      }
      if (requirePullbackTiming && !passesPullbackTimingAtBar(closedCandles, idx, match.direction)) {
        counters.blockedByTiming += 1;
        continue;
      }
      if (requireVolOrRsi && !passesVolOrRsiAtBar(quant, bar.time, match.direction)) {
        counters.blockedByVolRsi += 1;
        continue;
      }
      if (anyIctFilterOn && !passesIctFiltersAtBar(closedCandles, fvgs, idx, match.direction, ictFilters)) {
        counters.blockedByIct += 1;
        continue;
      }

      let activeDirection: 'long' | 'short' = match.direction;
      let adaptiveTag = '';
      if (adaptive && regimeSeries && matchesAdaptiveContextAtBar(closedCandles, regimeSeries, idx, adaptive.rule)) {
        if (adaptive.appliedMode === 'BLOCK') {
          counters.blockedByIct += 1;
          continue;
        }
        activeDirection = match.direction === 'long' ? 'short' : 'long';
        adaptiveTag = ' [Filtro Adaptativo: INVERTIDA]';
      }

      const isLong = activeDirection === 'long';
      const entryPrice =
        mode === 'CANDLE_CLOSE'
          ? match.entryPrice
          : entryMode === 'midpoint'
            ? (match.imbalanceTop + match.imbalanceBottom) / 2
            : isLong
              ? match.imbalanceTop
              : match.imbalanceBottom;
      const baseRiskDist = Math.max(atr * 0.45, Math.abs(match.entryPrice - match.stopLoss));
      const stopLoss = adaptiveTag
        ? isLong
          ? entryPrice - baseRiskDist - buffer
          : entryPrice + baseRiskDist + buffer
        : isLong
          ? match.stopLoss - buffer
          : match.stopLoss + buffer;
      const risk = Math.abs(entryPrice - stopLoss);
      if (risk <= 0 || risk / entryPrice > 0.08 || risk / entryPrice < 0.0003) continue;

      let entryBar = idx;
      if (mode === 'ZONE_CLOSE') {
        entryBar = -1;
        const maxWait = Math.min(closedCandles.length - 1, idx + 20);
        for (let i = idx + 1; i <= maxWait; i += 1) {
          const c = closedCandles[i];
          if ((isLong && c.low <= entryPrice) || (!isLong && c.high >= entryPrice)) {
            entryBar = i;
            break;
          }
        }
        if (entryBar === -1) continue;
      }

      const tradeId = `${mode === 'CANDLE_CLOSE' ? 'CV' : 'CZ'}-${idx}`;
      const softEval = evaluateSoftFilterForTrade(tradeId, entryBar, activeDirection, true);
      if (softEval.decision === 'skip' && !softEval.fallback_used) {
        continue;
      }

      const evalRes = evaluateTradeOutcome(closedCandles, entryBar, activeDirection, entryPrice, stopLoss, rr);
      const entryTime = closedCandles[entryBar].time;
      const barsHeld = evalRes.exitBar !== undefined ? Math.max(0, evalRes.exitBar - entryBar) : undefined;
      trades.push({
        id: tradeId,
        mode,
        patternLabel: `${MODE_LABELS[mode]} · ${match.rejectionLabel}${adaptiveTag}`,
        fvgId: `${mode}-${idx}`,
        direction: activeDirection,
        entryTime,
        exitTime: evalRes.exitTime,
        entryPrice: Number(entryPrice.toFixed(entryPrice >= 100 ? 2 : 3)),
        stopLoss: Number(stopLoss.toFixed(stopLoss >= 100 ? 2 : 3)),
        takeProfit: Number(evalRes.takeProfit.toFixed(evalRes.takeProfit >= 100 ? 2 : 3)),
        outcome: evalRes.outcome,
        rMultiple: evalRes.rMultiple,
        fvgSizePct: match.imbalancePct,
        entryMode,
        filterNotes: `${match.detail}${adaptiveTag}`,
        sessionBucket: classifySessionBucket(entryTime),
        barsHeld,
        lossReason:
          evalRes.outcome === 'loss'
            ? classifyLossReason(closedCandles, idx, entryBar, evalRes.exitBar, activeDirection)
            : undefined,
        orderFlowSoftFilterScore: softEval.orderflow_score,
        orderFlowDecision: softEval.decision,
        orderFlowFallbackUsed: softEval.fallback_used,
        orderFlowSizeMultiplier: softEval.size_multiplier,
      });
      lastExitBar = evalRes.exitBar !== undefined ? Math.max(lastExitBar, evalRes.exitBar) : closedCandles.length;
    }
  } else {
    // TRANSITION: internal CHoCH / BOS + pullback into POI following compression
    for (const ev of structure) {
      if (ev.barIndex >= closedCandles.length - 2 || ev.barIndex < lastExitBar) continue;
      if (!passesSessionFilter(ev.time, sessionFilter)) {
        counters.blockedBySession += 1;
        continue;
      }
      const direction: 'long' | 'short' = ev.direction === 'bullish' ? 'long' : 'short';
      if (blockOnMayorInducement && isBlockedByMayorInducementAtBar(closedCandles, ev.barIndex, direction)) {
        counters.blockedByHtf += 1;
        continue;
      }
      if (requirePullbackTiming && !passesPullbackTimingAtBar(closedCandles, ev.barIndex, direction)) {
        counters.blockedByTiming += 1;
        continue;
      }
      if (requireVolOrRsi && !passesVolOrRsiAtBar(quant, ev.time, direction)) {
        counters.blockedByVolRsi += 1;
        continue;
      }
      if (anyIctFilterOn && !passesIctFiltersAtBar(closedCandles, fvgs, ev.barIndex, direction, ictFilters)) {
        counters.blockedByIct += 1;
        continue;
      }

      let activeDirection: 'long' | 'short' = direction;
      let adaptiveTag = '';
      if (adaptive && regimeSeries && matchesAdaptiveContextAtBar(closedCandles, regimeSeries, ev.barIndex, adaptive.rule)) {
        if (adaptive.appliedMode === 'BLOCK') {
          counters.blockedByIct += 1;
          continue;
        }
        activeDirection = direction === 'long' ? 'short' : 'long';
        adaptiveTag = ' [Filtro Adaptativo: INVERTIDA]';
      }

      const isLong = activeDirection === 'long';

      // Find nearest matching FVG created around the transition, or use structural pullback zone
      const nearFvg = fvgs.find(
        (f) =>
          f.direction === ev.direction &&
          f.barIndex >= Math.max(0, ev.barIndex - 6) &&
          f.barIndex <= ev.barIndex + 3,
      );
      const lookback = closedCandles.slice(Math.max(0, ev.barIndex - 8), ev.barIndex + 1);
      const refStop = isLong
        ? nearFvg
          ? nearFvg.bottom
          : Math.min(...lookback.map((c) => c.low))
        : nearFvg
          ? nearFvg.top
          : Math.max(...lookback.map((c) => c.high));
      const entryPrice = nearFvg
        ? entryMode === 'midpoint'
          ? nearFvg.midpoint
          : isLong
            ? nearFvg.top
            : nearFvg.bottom
        : ev.price;
      const fallbackRisk = Math.max(atr * 0.5, Math.abs(entryPrice - refStop));
      const stopLoss = adaptiveTag
        ? isLong
          ? entryPrice - fallbackRisk - buffer
          : entryPrice + fallbackRisk + buffer
        : isLong
          ? refStop - buffer
          : refStop + buffer;
      const risk = Math.abs(entryPrice - stopLoss);
      if (risk <= 0 || risk / entryPrice > 0.08 || risk / entryPrice < 0.0003) continue;

      let entryBar = -1;
      const maxWait = Math.min(closedCandles.length - 1, ev.barIndex + 25);
      for (let i = ev.barIndex + 1; i <= maxWait; i += 1) {
        const c = closedCandles[i];
        if ((isLong && c.low <= entryPrice) || (!isLong && c.high >= entryPrice)) {
          entryBar = i;
          break;
        }
      }
      if (entryBar === -1) continue;

      const tradeId = `TR-${ev.barIndex}`;
      const softEval = evaluateSoftFilterForTrade(tradeId, entryBar, activeDirection, Boolean(nearFvg));
      if (softEval.decision === 'skip' && !softEval.fallback_used) {
        continue;
      }

      const evalRes = evaluateTradeOutcome(closedCandles, entryBar, activeDirection, entryPrice, stopLoss, rr);
      const entryTime = closedCandles[entryBar].time;
      const barsHeld = evalRes.exitBar !== undefined ? Math.max(0, evalRes.exitBar - entryBar) : undefined;
      trades.push({
        id: tradeId,
        mode,
        patternLabel: `Transición · ${ev.kind}${adaptiveTag}`,
        fvgId: nearFvg?.id ?? ev.id,
        direction: activeDirection,
        entryTime,
        exitTime: evalRes.exitTime,
        entryPrice: Number(entryPrice.toFixed(entryPrice >= 100 ? 2 : 3)),
        stopLoss: Number(stopLoss.toFixed(stopLoss >= 100 ? 2 : 3)),
        takeProfit: Number(evalRes.takeProfit.toFixed(evalRes.takeProfit >= 100 ? 2 : 3)),
        outcome: evalRes.outcome,
        rMultiple: evalRes.rMultiple,
        fvgSizePct: nearFvg?.sizePct ?? Number(((risk / entryPrice) * 100).toFixed(2)),
        entryMode,
        filterNotes: `${ev.kind} interno + retroceso al POI${adaptiveTag}`,
        sessionBucket: classifySessionBucket(entryTime),
        barsHeld,
        lossReason:
          evalRes.outcome === 'loss'
            ? classifyLossReason(closedCandles, ev.barIndex, entryBar, evalRes.exitBar, activeDirection)
            : undefined,
        orderFlowSoftFilterScore: softEval.orderflow_score,
        orderFlowDecision: softEval.decision,
        orderFlowFallbackUsed: softEval.fallback_used,
        orderFlowSizeMultiplier: softEval.size_multiplier,
      });
      lastExitBar = evalRes.exitBar !== undefined ? Math.max(lastExitBar, evalRes.exitBar) : closedCandles.length;
    }
  }

  const { metrics, equityCurve, lossBreakdown, dominantLossReason } = computeStatsForTrades(
    mode,
    closedCandles,
    trades,
    counters,
  );
  return {
    trades: [...trades].reverse(),
    tradesAsc: trades,
    metrics,
    equityCurve,
    lossBreakdown,
    dominantLossReason,
    orderFlowAuditLog: [...orderFlowAuditLog].reverse(),
    orderFlowSkippedCount,
  };
}

/**
 * Multi-mode Kairos backtest strictly evaluating CLOSED candles (excludes live forming bar)
 * and computing comparative metrics across CANDLE_CLOSE, ZONE_CLOSE, TRANSITION, and FVG_LEGACY.
 */
export function runKairosBacktest(
  candles: Candle[],
  fvgs: FairValueGap[],
  structure: StructureEvent[],
  atr: number,
  options: BacktestOptions,
  quant?: QuantitativeOverlay,
  traceInput?: BacktestTraceContextInput,
): BacktestResult {
  const closedCandles = candles.length > 25 ? candles.slice(0, -1) : candles;
  const regimeSeries = options.adaptiveRule ? buildCandleRegimeSeries(closedCandles) : null;
  const resultsByMode = new Map<BacktestMode, ReturnType<typeof runSingleMode>>();

  for (const m of ALL_MODES) {
    resultsByMode.set(
      m,
      runSingleMode(m, closedCandles, fvgs, structure, atr, { ...options, mode: m }, quant, regimeSeries),
    );
  }

  const active = resultsByMode.get(options.mode)!;
  const modeComparison = ALL_MODES.map((m) => resultsByMode.get(m)!.metrics);
  const sessionBreakdown = buildSessionBreakdown(active.tradesAsc);

  // Build compact combination grid (4 modes × RR 2/5/10) using active filters
  const combinationGrid: BacktestComboSummary[] = [];
  for (const m of ALL_MODES) {
    for (const gridRr of GRID_RRS) {
      const run =
        gridRr === options.rr
          ? resultsByMode.get(m)!
          : runSingleMode(
              m,
              closedCandles,
              fvgs,
              structure,
              atr,
              { ...options, mode: m, rr: gridRr },
              quant,
            );
      const closed = run.metrics.wins + run.metrics.losses;
      combinationGrid.push({
        key: `${m}-1:${gridRr}-${options.sessionFilter}`,
        mode: m,
        modeLabel: MODE_LABELS[m],
        rr: gridRr,
        sessionFilter: options.sessionFilter,
        total: run.metrics.total,
        closed,
        winRate: run.metrics.winRate,
        expectancyR: run.metrics.expectancyR,
        netR: run.metrics.netR,
        maxDrawdownR: run.metrics.maxDrawdownR,
        profitFactor: run.metrics.profitFactor,
        dominantLossReason: run.dominantLossReason,
        smallSample: closed < 30,
      });
    }
  }

  const closedCount = active.metrics.wins + active.metrics.losses;
  const overfitting = buildOverfittingReport(
    closedCount,
    sessionBreakdown,
    traceInput?.isSimulated ?? false,
  );

  const activeSessionsCovered =
    options.sessionFilter === 'all'
      ? ['Asia', 'Frankfurt', 'Londres', 'Overlap LON/NY', 'Nueva York', 'Cierre']
      : options.sessionFilter === 'killzone'
        ? ['Frankfurt (07–08)', 'Londres KZ (08–10)', 'Overlap LON/NY (12–16)']
        : ['Frankfurt', 'Londres', 'Overlap LON/NY', 'Nueva York'];

  const ictFilters = options.ictFilters ?? DEFAULT_ICT_FILTERS;
  const ictContext = computeIctContext(closedCandles, fvgs);
  const kairos = traceInput?.kairos;
  const traceQuant = traceInput?.quant ?? quant;
  const trace: BacktestTraceParameters | undefined = traceInput
    ? {
        pair: traceInput.pair,
        timeframeLabel: traceInput.timeframeLabel,
        feedSource: traceInput.feedSource,
        isSimulated: traceInput.isSimulated,
        closedCandlesOnly: true,
        evaluatedClosedCandles: closedCandles.length,
        mode: options.mode,
        rr: options.rr,
        entryMode: options.entryMode,
        trendOnly: options.trendOnly,
        sessionFilter: options.sessionFilter,
        activeSessionsCovered,
        asiaPattern: kairos?.asiaPattern ?? 'N/D',
        asiaLevels: {
          ah: kairos?.levels.asiaHigh ?? null,
          al: kairos?.levels.asiaLow ?? null,
          aml: kairos?.levels.asiaMidline ?? null,
          dailyOpen: kairos?.levels.dailyOpen ?? null,
        },
        inducement: {
          dominantTier: kairos?.dominantInducementTier ?? 'Ninguno',
          htfBlocked: kairos?.htfBlocked ?? false,
          blockOnMayorInducement: options.blockOnMayorInducement,
          countsByTier: {
            mayor: kairos ? kairos.inducements.filter((i) => i.tier === 'Mayor').length : 0,
            medium: kairos ? kairos.inducements.filter((i) => i.tier === 'Medium').length : 0,
            minor: kairos ? kairos.inducements.filter((i) => i.tier === 'Minor').length : 0,
          },
        },
        pullbackTiming: {
          filterRequired: options.requirePullbackTiming,
          currentlyOk: kairos ? kairos.pullbackTimingOk : null,
        },
        vector: {
          detected: kairos?.vector.detected ?? false,
          direction: kairos?.vector.direction ?? 'none',
          prioritizeS2d: Boolean(kairos?.vector.prioritizeS2d),
          maxRvol: kairos ? kairos.vector.maxRvol : null,
        },
        volumeRsi: {
          filterRequired: options.requireVolOrRsi,
          currentRvol: traceQuant ? traceQuant.currentRvol : null,
          recentSpikes: traceQuant ? traceQuant.recentSpikes : null,
          currentRsi: traceQuant ? traceQuant.currentRsi : null,
          lastDivergence: traceQuant?.lastDivergence
            ? `${traceQuant.lastDivergence.kind} (RSI ${traceQuant.lastDivergence.rsi.toFixed(1)})`
            : null,
        },
        cooldownRule: 'Sin solapamiento de posiciones (backtest) · 5 min por POI en alertas reales',
        ictContext: {
          pdZone: ictContext.pdZone,
          pdPct: ictContext.pdPct,
          cisd: ictContext.cisd,
          ifvg: ictContext.ifvg,
          lrlrDirection: ictContext.lrlr.direction,
          lrlrCount: ictContext.lrlr.count,
          lrlrTargetPrice: ictContext.lrlr.targetPrice,
          macroCaution: ictContext.macro.inCautionWindow,
          macroWindowLabel: ictContext.macro.windowLabel,
          dataHigh: ictContext.dataHigh,
          dataLow: ictContext.dataLow,
          smtNote: ictContext.smtNote,
          filtersEnabled: ictFilters,
        },
      }
    : undefined;

  return {
    mode: options.mode,
    rr: options.rr,
    entryMode: options.entryMode,
    trendOnly: options.trendOnly,
    sessionFilter: options.sessionFilter,
    blockOnMayorInducement: options.blockOnMayorInducement,
    requirePullbackTiming: options.requirePullbackTiming,
    requireVolOrRsi: options.requireVolOrRsi,
    total: active.metrics.total,
    wins: active.metrics.wins,
    losses: active.metrics.losses,
    open: active.metrics.open,
    winRate: active.metrics.winRate,
    netR: active.metrics.netR,
    expectancyR: active.metrics.expectancyR,
    maxDrawdownR: active.metrics.maxDrawdownR,
    profitFactor: active.metrics.profitFactor,
    blockedByHtf: active.metrics.blockedByHtf,
    blockedByTiming: active.metrics.blockedByTiming,
    blockedBySession: active.metrics.blockedBySession,
    blockedByVolRsi: active.metrics.blockedByVolRsi,
    blockedByIct: active.metrics.blockedByIct ?? 0,
    ictFilters,
    ictContext,
    evaluatedClosedCandles: closedCandles.length,
    trades: active.trades,
    equityCurve: active.equityCurve,
    modeComparison,
    lossBreakdown: active.lossBreakdown,
    dominantLossReason: active.dominantLossReason,
    sessionBreakdown,
    combinationGrid,
    overfitting,
    trace,
    orderFlowAuditLog: active.orderFlowAuditLog,
    orderFlowSkippedCount: active.orderFlowSkippedCount,
  };
}

export function evaluateAdaptiveRuleOnBacktestOos(params: {
  candles: Candle[];
  fvgs: FairValueGap[];
  structure: StructureEvent[];
  atr: number;
  options: BacktestOptions;
  proposal: AuditRuleProposal;
  appliedMode: 'BLOCK' | 'INVERT_DIRECTION';
  datasetLabel: string;
  timeframe: string;
  quant?: QuantitativeOverlay;
}): AdaptiveRuleOosValidation {
  const closedCandles = params.candles.length > 25 ? params.candles.slice(0, -1) : params.candles;
  const regimeSeries = buildCandleRegimeSeries(closedCandles);

  const baselineRun = runSingleMode(
    params.options.mode,
    closedCandles,
    params.fvgs,
    params.structure,
    params.atr,
    { ...params.options, adaptiveRule: null },
    params.quant,
    null,
  );
  const adaptiveRun = runSingleMode(
    params.options.mode,
    closedCandles,
    params.fvgs,
    params.structure,
    params.atr,
    {
      ...params.options,
      adaptiveRule: { rule: params.proposal.rule, appliedMode: params.appliedMode },
    },
    params.quant,
    regimeSeries,
  );

  // Use strict chronological OOS tail (second half) when it has sufficient closed samples, else full closed series
  const splitTime =
    closedCandles.length >= 60 ? closedCandles[Math.floor(closedCandles.length * 0.5)].time : 0;
  const baseTail = baselineRun.tradesAsc.filter((t) => t.entryTime >= splitTime && t.outcome !== 'open');
  const adaptTail = adaptiveRun.tradesAsc.filter((t) => t.entryTime >= splitTime && t.outcome !== 'open');

  const useFullClosed = adaptTail.length < OOS_MIN_TRADES;
  const baseSlice = useFullClosed
    ? baselineRun.tradesAsc.filter((t) => t.outcome !== 'open')
    : baseTail;
  const adaptSlice = useFullClosed
    ? adaptiveRun.tradesAsc.filter((t) => t.outcome !== 'open')
    : adaptTail;

  const calc = (items: BacktestTrade[]) => {
    let wins = 0;
    let losses = 0;
    let grossWin = 0;
    let grossLoss = 0;
    let netR = 0;
    for (const t of items) {
      if (t.outcome === 'win') {
        wins += 1;
        netR += t.rMultiple;
        grossWin += t.rMultiple;
      } else if (t.outcome === 'loss') {
        losses += 1;
        netR += t.rMultiple;
        grossLoss += Math.abs(t.rMultiple);
      }
    }
    const closed = wins + losses;
    const winRate = closed > 0 ? Number(((wins / closed) * 100).toFixed(1)) : 0;
    const pf = grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 9.99 : 0;
    return { closed, wins, losses, winRate, pf: closed > 0 ? pf : null, netR: Number(netR.toFixed(2)) };
  };

  const baseStats = calc(baseSlice);
  const adaptStats = calc(adaptSlice);
  const passedThreshold =
    adaptStats.closed >= OOS_MIN_TRADES && (adaptStats.pf ?? 0) >= OOS_MIN_PROFIT_FACTOR;

  return {
    evaluatedAtUtc: new Date().toISOString(),
    datasetLabel: params.datasetLabel,
    timeframe: params.timeframe,
    oosTrades: adaptStats.closed,
    oosWins: adaptStats.wins,
    oosLosses: adaptStats.losses,
    oosWinRate: adaptStats.winRate,
    oosProfitFactor: adaptStats.pf,
    oosNetR: adaptStats.netR,
    baselineOosTrades: baseStats.closed,
    baselineOosProfitFactor: baseStats.pf,
    baselineOosNetR: baseStats.netR,
    passedThreshold,
    appliedMode: params.appliedMode,
    summary: passedThreshold
      ? `APROBADA OOS (${useFullClosed ? 'serie completa cerrada' : 'ventana OOS 50%'}): ${adaptStats.closed} ops, PF ${adaptStats.pf}, WR ${adaptStats.winRate}% (cumple >= ${OOS_MIN_TRADES} ops y PF >= ${OOS_MIN_PROFIT_FACTOR}).`
      : `NO PROMOVIDA (${useFullClosed ? 'serie completa cerrada' : 'ventana OOS 50%'}): ${adaptStats.closed} ops, PF ${adaptStats.pf ?? 'N/D'} (exige >= ${OOS_MIN_TRADES} ops y PF >= ${OOS_MIN_PROFIT_FACTOR}).`,
  };
}

export function evaluateAdaptiveRuleOnLedgerOos(
  ledger: AuditedTradeRecord[],
  proposal: AuditRuleProposal,
  appliedMode: 'BLOCK' | 'INVERT_DIRECTION',
): AdaptiveRuleOosValidation {
  const closedAsc = [...ledger]
    .filter((r) => r.outcome !== 'open')
    .sort((a, b) => a.timestampSec - b.timestampSec);

  const oosStart = closedAsc.length >= 40 ? Math.floor(closedAsc.length * 0.5) : 0;
  const oosSlice = closedAsc.slice(oosStart);
  const cond = proposal.rule.context_conditions;

  const matchesRow = (r: AuditedTradeRecord) => {
    let matches = 0;
    let checks = 0;
    if (cond.session_utc && !cond.session_utc.toLowerCase().includes('cualquier')) {
      checks += 1;
      if (r.sessionUtc === cond.session_utc) matches += 1;
    }
    if (cond.atr_regime && cond.atr_regime !== 'no_informada') {
      checks += 1;
      if (r.atrRegime === cond.atr_regime) matches += 1;
    }
    if (cond.ema_alignment && cond.ema_alignment !== 'no_informada') {
      checks += 1;
      if (r.emaAlignment === cond.ema_alignment) matches += 1;
    }
    if (cond.rsi_band && cond.rsi_band !== 'no_informada') {
      checks += 1;
      if (r.rsiBand === cond.rsi_band) matches += 1;
    }
    return checks > 0 && matches >= Math.min(2, checks);
  };

  let baseWins = 0;
  let baseLosses = 0;
  let baseGrossWin = 0;
  let baseGrossLoss = 0;
  let baseNetR = 0;

  let adaptWins = 0;
  let adaptLosses = 0;
  let adaptGrossWin = 0;
  let adaptGrossLoss = 0;
  let adaptNetR = 0;

  for (const r of oosSlice) {
    const rVal = r.outcome === 'win' ? Math.max(1, r.rMultiple) : -Math.max(1, Math.abs(r.rMultiple));
    if (rVal > 0) {
      baseWins += 1;
      baseGrossWin += rVal;
    } else {
      baseLosses += 1;
      baseGrossLoss += Math.abs(rVal);
    }
    baseNetR += rVal;

    const isPatternMatch = r.patternSignature === proposal.patternSignature && matchesRow(r);
    if (isPatternMatch && appliedMode === 'BLOCK') {
      continue;
    }
    const adjR = isPatternMatch && appliedMode === 'INVERT_DIRECTION' ? -rVal : rVal;
    if (adjR > 0) {
      adaptWins += 1;
      adaptGrossWin += adjR;
    } else {
      adaptLosses += 1;
      adaptGrossLoss += Math.abs(adjR);
    }
    adaptNetR += adjR;
  }

  const baseClosed = baseWins + baseLosses;
  const adaptClosed = adaptWins + adaptLosses;
  const basePf =
    baseGrossLoss > 0 ? Number((baseGrossWin / baseGrossLoss).toFixed(2)) : baseGrossWin > 0 ? 9.99 : 0;
  const adaptPf =
    adaptGrossLoss > 0 ? Number((adaptGrossWin / adaptGrossLoss).toFixed(2)) : adaptGrossWin > 0 ? 9.99 : 0;
  const adaptWr = adaptClosed > 0 ? Number(((adaptWins / adaptClosed) * 100).toFixed(1)) : 0;
  const passedThreshold = adaptClosed >= OOS_MIN_TRADES && adaptPf >= OOS_MIN_PROFIT_FACTOR;

  return {
    evaluatedAtUtc: new Date().toISOString(),
    datasetLabel: 'Libro Histórico Auditado (OOS)',
    timeframe: 'M1/M3/M5',
    oosTrades: adaptClosed,
    oosWins: adaptWins,
    oosLosses: adaptLosses,
    oosWinRate: adaptWr,
    oosProfitFactor: adaptClosed > 0 ? adaptPf : null,
    oosNetR: Number(adaptNetR.toFixed(2)),
    baselineOosTrades: baseClosed,
    baselineOosProfitFactor: baseClosed > 0 ? basePf : null,
    baselineOosNetR: Number(baseNetR.toFixed(2)),
    passedThreshold,
    appliedMode,
    summary: passedThreshold
      ? `APROBADA OOS (Libro Histórico): ${adaptClosed} ops, PF ${adaptPf}, WR ${adaptWr}% (cumple >= ${OOS_MIN_TRADES} ops y PF >= ${OOS_MIN_PROFIT_FACTOR}).`
      : `NO PROMOVIDA (Libro Histórico): ${adaptClosed} ops, PF ${adaptClosed > 0 ? adaptPf : 'N/D'} (exige >= ${OOS_MIN_TRADES} ops y PF >= ${OOS_MIN_PROFIT_FACTOR}).`,
  };
}

// Legacy alias kept for compatibility with callers expecting runFvgBacktest
export function runFvgBacktest(
  candles: Candle[],
  fvgs: FairValueGap[],
  structure: StructureEvent[],
  atr: number,
  options: { rr: number; entryMode: 'midpoint' | 'edge'; trendOnly: boolean },
): BacktestResult {
  return runKairosBacktest(candles, fvgs, structure, atr, {
    ...options,
    mode: 'FVG_LEGACY',
    sessionFilter: 'all',
    blockOnMayorInducement: false,
    requirePullbackTiming: false,
    requireVolOrRsi: false,
  });
}
