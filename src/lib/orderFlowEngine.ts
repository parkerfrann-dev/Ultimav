import type {
  Candle,
  CvdDivergenceKind,
  CvdPoint,
  CvdSummary,
  IctContextSnapshot,
  KairosAnalysis,
  ObiMetric,
  OrderBookFeedMode,
  OrderFlowAccountRiskState,
  OrderFlowFootprintBar,
  OrderFlowGammaContext,
  OrderFlowSignalSummary,
  OrderFlowSoftFilterConfig,
  OrderFlowTapeTrade,
  OrderFlowVwapContext,
  SmcAnalysis,
  VolumePoint,
} from '../types/market';
import { computeIctContext } from './ictContext.ts';
import { computeTechnicalBaseSnapshot, computeVolumeSeries } from './indicators.ts';
import {
  DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG,
  evaluateOrderFlowConfirmation,
} from './orderFlowSoftFilter.ts';
import { runSmcAnalysis } from './smc.ts';

export interface DepthTupleOrObject {
  price: number;
  qty: number;
}

/**
 * Pure, deterministic Order Book Imbalance over bounded top-N depth levels:
 * OBI = (bidVol - askVol) / (bidVol + askVol), in [-1, 1].
 */
export function computeOrderBookImbalance(
  bids: DepthTupleOrObject[],
  asks: DepthTupleOrObject[],
  depth = 30,
): ObiMetric {
  const safeDepth = Math.max(1, Math.min(50, Math.round(depth)));
  const topBids = bids.slice(0, safeDepth);
  const topAsks = asks.slice(0, safeDepth);

  let bidVol = 0;
  for (const level of topBids) {
    if (Number.isFinite(level.qty) && level.qty > 0) bidVol += level.qty;
  }

  let askVol = 0;
  for (const level of topAsks) {
    if (Number.isFinite(level.qty) && level.qty > 0) askVol += level.qty;
  }

  const total = bidVol + askVol;
  const rawObi = total > 0 ? (bidVol - askVol) / total : 0;
  const value = Number(rawObi.toFixed(4));
  const pct = Number((rawObi * 100).toFixed(1));
  const pressure: ObiMetric['pressure'] =
    rawObi >= 0.12 ? 'compra' : rawObi <= -0.12 ? 'venta' : 'equilibrio';

  return {
    value,
    pct,
    bidVol: Number(bidVol.toFixed(3)),
    askVol: Number(askVol.toFixed(3)),
    depthUsed: Math.min(safeDepth, Math.max(topBids.length, topAsks.length)),
    pressure,
  };
}

/**
 * Builds Cumulative Volume Delta (CVD) reusing CLV buyer/seller ratios from
 * indicators.ts `computeVolumeSeries` to avoid duplicating volume estimation logic.
 */
export function computeCvdSeries(
  candles: Candle[],
  precomputedVolume?: VolumePoint[],
): CvdPoint[] {
  if (candles.length === 0) return [];
  const volumeSeries =
    precomputedVolume && precomputedVolume.length === candles.length
      ? precomputedVolume
      : computeVolumeSeries(candles);

  const out: CvdPoint[] = [];
  let running = 0;
  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];
    const vp = volumeSeries[i];
    const buyPct = vp?.buyRatioPct ?? (c.close >= c.open ? 65 : 35);
    const sellPct = vp?.sellRatioPct ?? 100 - buyPct;
    const netRatio = (buyPct - sellPct) / 100;
    const vol = Number.isFinite(c.volume) && c.volume > 0 ? c.volume : 0;
    const delta = vol * netRatio;
    running += delta;
    out.push({
      time: c.time,
      delta: Number(delta.toFixed(2)),
      cvd: Number(running.toFixed(2)),
    });
  }
  return out;
}

/**
 * Detects CVD absorption divergences anchored to SMC swings from smc.ts.
 * - Bullish absorption: price sweeps equal/lower low while CVD makes higher low.
 * - Bearish absorption: price sweeps equal/higher high while CVD makes lower high.
 */
export function evaluateCvdSummary(
  candles: Candle[],
  smc: SmcAnalysis,
  precomputedVolume?: VolumePoint[],
): CvdSummary {
  const cvdSeries = computeCvdSeries(candles, precomputedVolume);
  if (cvdSeries.length === 0) {
    return {
      latest: 0,
      deltaRecent: 0,
      trend: 'lateral',
      divergence: 'none',
      absorptionHint: 'Sin suficientes velas cerradas para calcular CVD.',
      pivotTime: null,
      recentPoints: [],
    };
  }

  const latest = cvdSeries[cvdSeries.length - 1].cvd;
  const lookbackStart = Math.max(0, cvdSeries.length - 10);
  const deltaRecent = Number((latest - cvdSeries[lookbackStart].cvd).toFixed(2));
  const windowAbsDelta = cvdSeries
    .slice(lookbackStart)
    .reduce((sum, pt) => sum + Math.abs(pt.delta), 0);
  const normalizedSlope = windowAbsDelta > 0 ? deltaRecent / windowAbsDelta : 0;

  const trend: CvdSummary['trend'] =
    normalizedSlope >= 0.16 ? 'alcista' : normalizedSlope <= -0.16 ? 'bajista' : 'lateral';

  const cvdByTime = new Map(cvdSeries.map((pt) => [pt.time, pt.cvd]));
  const lastIdx = candles.length - 1;
  let divergence: CvdDivergenceKind = 'none';
  let pivotTime: number | null = null;
  let absorptionHint =
    trend === 'alcista'
      ? 'Flujo neto comprador sostenido (sin divergencia de absorción).'
      : trend === 'bajista'
        ? 'Flujo neto vendedor sostenido (sin divergencia de absorción).'
        : 'CVD equilibrado en rango corto.';

  // Check recent bearish absorption first or whichever swing is more recent
  let latestBull: { time: number; index: number; hint: string } | null = null;
  const lows = smc.swingsLow;
  for (let i = Math.max(1, lows.length - 4); i < lows.length; i += 1) {
    const prev = lows[i - 1];
    const curr = lows[i];
    if (curr.index - prev.index < 3 || curr.index - prev.index > 65) continue;
    if (lastIdx - curr.index > 35) continue;
    const prevCvd = cvdByTime.get(prev.time);
    const currCvd = cvdByTime.get(curr.time);
    if (prevCvd === undefined || currCvd === undefined) continue;
    if (curr.price <= prev.price * 1.0015 && currCvd > prevCvd) {
      latestBull = {
        time: curr.time,
        index: curr.index,
        hint: 'Posible absorción compradora: precio barrió mínimo con CVD más alto.',
      };
    }
  }

  let latestBear: { time: number; index: number; hint: string } | null = null;
  const highs = smc.swingsHigh;
  for (let i = Math.max(1, highs.length - 4); i < highs.length; i += 1) {
    const prev = highs[i - 1];
    const curr = highs[i];
    if (curr.index - prev.index < 3 || curr.index - prev.index > 65) continue;
    if (lastIdx - curr.index > 35) continue;
    const prevCvd = cvdByTime.get(prev.time);
    const currCvd = cvdByTime.get(curr.time);
    if (prevCvd === undefined || currCvd === undefined) continue;
    if (curr.price >= prev.price * 0.9985 && currCvd < prevCvd) {
      latestBear = {
        time: curr.time,
        index: curr.index,
        hint: 'Posible absorción vendedora: precio barrió máximo con CVD más bajo.',
      };
    }
  }

  if (latestBull && (!latestBear || latestBull.index >= latestBear.index)) {
    divergence = 'bullish_absorption';
    pivotTime = latestBull.time;
    absorptionHint = latestBull.hint;
  } else if (latestBear) {
    divergence = 'bearish_absorption';
    pivotTime = latestBear.time;
    absorptionHint = latestBear.hint;
  }

  return {
    latest: Number(latest.toFixed(2)),
    deltaRecent,
    trend,
    divergence,
    absorptionHint,
    pivotTime,
    recentPoints: cvdSeries.slice(-16),
  };
}

function roundLevel(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Number(value.toFixed(value >= 100 ? 2 : 4));
}

function deriveAmdPhase(
  kairos?: Pick<KairosAnalysis, 'scenario' | 'asiaPattern' | 'inducements' | 'levels'> | null,
  ict?: IctContextSnapshot | null,
): string {
  if (kairos) {
    const sweptHigh = kairos.levels.asiaHighSwept || kairos.levels.frankfurtSweptHigh;
    const sweptLow = kairos.levels.asiaLowSwept || kairos.levels.frankfurtSweptLow;
    if (sweptHigh && sweptLow) return `Manipulación doble · ${kairos.scenario}`;
    if (sweptHigh || sweptLow) {
      const side = sweptHigh ? 'AH barrido' : 'AL barrido';
      return `Manipulación (${side}) · ${kairos.scenario}`;
    }
    if (kairos.scenario === 'Consolidación Post-Asia') return 'Acumulación / Rango Post-Asia';
    return `Distribución · ${kairos.scenario}`;
  }
  if (ict?.cisd) {
    return ict.cisd === 'bullish' ? 'Posible transición alcista (CISD)' : 'Posible transición bajista (CISD)';
  }
  return 'Acumulación / Neutral';
}

export interface BuildOrderFlowSummaryInput {
  symbol: string;
  execTf: OrderFlowSignalSummary['execTf'];
  execCandles: Candle[];
  m5Candles?: Candle[];
  execSmc?: SmcAnalysis;
  m5Smc?: SmcAnalysis;
  execVolume?: VolumePoint[];
  ictContext?: IctContextSnapshot;
  kairos?: Pick<
    KairosAnalysis,
    'scenario' | 'asiaPattern' | 'inducements' | 'dominantInducementTier' | 'htfBlocked' | 'pullbackTimingOk' | 'trigger' | 'levels'
  > | null;
  bids?: DepthTupleOrObject[];
  asks?: DepthTupleOrObject[];
  obiOverride?: ObiMetric | null;
  obiDepth?: number;
  feedMode?: OrderBookFeedMode;
  isSimulated?: boolean;
  footprintBars?: OrderFlowFootprintBar[];
  tapeTrades?: OrderFlowTapeTrade[];
  vwapContext?: OrderFlowVwapContext | null;
  gammaContext?: OrderFlowGammaContext | null;
  accountRisk?: OrderFlowAccountRiskState | null;
  softFilterConfig?: Partial<OrderFlowSoftFilterConfig> | null;
  smcValid?: boolean;
  directionOverride?: 'long' | 'short';
}

/**
 * Produces a compact deterministic JSON signal summary reusing smc.ts,
 * ictContext.ts, and indicators.ts. Never includes raw candles or huge order books.
 */
export function buildOrderFlowSignalSummary(
  input: BuildOrderFlowSummaryInput,
): OrderFlowSignalSummary {
  const closedExec =
    input.execCandles.length > 25 ? input.execCandles.slice(0, -1) : input.execCandles;
  const execSmc = input.execSmc ?? runSmcAnalysis(closedExec);
  const m5Smc =
    input.m5Smc ?? (input.m5Candles && input.m5Candles.length >= 20 ? runSmcAnalysis(input.m5Candles) : null);
  const ict = input.ictContext ?? computeIctContext(closedExec, execSmc.fvgs);
  const cvd = evaluateCvdSummary(closedExec, execSmc, input.execVolume);

  const obi: ObiMetric | null =
    input.obiOverride !== undefined
      ? input.obiOverride
      : input.bids && input.asks && input.bids.length > 0 && input.asks.length > 0
        ? computeOrderBookImbalance(input.bids, input.asks, input.obiDepth ?? 30)
        : null;

  const htfBias = m5Smc?.bias ?? execSmc.bias;
  const ltfBias = execSmc.bias;
  const activeEqh = execSmc.liquidity.find((l) => l.type === 'EQH' && !l.swept) ?? execSmc.liquidity.find((l) => l.type === 'EQH') ?? null;
  const activeEql = execSmc.liquidity.find((l) => l.type === 'EQL' && !l.swept) ?? execSmc.liquidity.find((l) => l.type === 'EQL') ?? null;
  const latestOb = [...execSmc.orderBlocks].reverse().find((o) => !o.mitigated) ?? execSmc.orderBlocks[execSmc.orderBlocks.length - 1] ?? null;
  const lastClose = closedExec.length > 0 ? roundLevel(closedExec[closedExec.length - 1].close) : null;

  const activeInd = input.kairos?.inducements.find((i) => i.active) ?? input.kairos?.inducements[0] ?? null;
  const inducement = activeInd
    ? `${activeInd.tier} · ${activeInd.label}`
    : input.kairos?.dominantInducementTier && input.kairos.dominantInducementTier !== 'Ninguno'
      ? input.kairos.dominantInducementTier
      : 'Ninguno';

  // Deterministic confidence scoring (0..100)
  let score = 42;
  const reasons: string[] = [];

  if (htfBias !== 'rango' && htfBias === ltfBias) {
    score += 18;
    reasons.push(`HTF/LTF alineados (${htfBias})`);
  } else if (htfBias !== 'rango' && ltfBias !== 'rango' && htfBias !== ltfBias) {
    score -= 12;
    reasons.push('HTF y LTF en conflicto');
  }

  if (cvd.divergence === 'bullish_absorption' && ltfBias !== 'bajista') {
    score += 14;
    reasons.push('Absorción alcista CVD');
  } else if (cvd.divergence === 'bearish_absorption' && ltfBias !== 'alcista') {
    score += 14;
    reasons.push('Absorción bajista CVD');
  } else if (cvd.divergence !== 'none') {
    score += 6;
    reasons.push('Divergencia CVD detectada');
  }

  if (obi) {
    if ((obi.pressure === 'compra' && htfBias === 'alcista') || (obi.pressure === 'venta' && htfBias === 'bajista')) {
      score += 10;
      reasons.push(`OBI acompaña (${obi.pct > 0 ? '+' : ''}${obi.pct}%)`);
    } else if ((obi.pressure === 'compra' && htfBias === 'bajista') || (obi.pressure === 'venta' && htfBias === 'alcista')) {
      score -= 8;
      reasons.push('OBI contrario al sesgo HTF');
    }
  }

  if (input.kairos?.htfBlocked) {
    score -= 22;
    reasons.push('Bloqueo HTF activo');
  } else if (input.kairos?.trigger.confirmed) {
    score += 14;
    reasons.push(`Gatillo ${input.kairos.trigger.kind}`);
  }

  if (ict.cisd) {
    score += 6;
    reasons.push(`CISD ${ict.cisd === 'bullish' ? 'alcista' : 'bajista'}`);
  }
  if (input.isSimulated) {
    score = Math.min(score, 65);
    reasons.push('Tope por datos simulados');
  }

  const clampedScore = Math.max(5, Math.min(98, Math.round(score)));
  const confidenceLabel: 'baja' | 'media' | 'alta' =
    clampedScore >= 70 ? 'alta' : clampedScore >= 48 ? 'media' : 'baja';

  const resolvedFeedMode: OrderBookFeedMode = input.feedMode
    ? input.feedMode
    : input.isSimulated
      ? 'SIMULATED'
      : 'OFFLINE';

  const lastBar = closedExec[closedExec.length - 1];
  const inferredDirection: 'long' | 'short' =
    input.directionOverride ??
    (input.kairos?.trigger.direction === 'long' || input.kairos?.trigger.direction === 'short'
      ? input.kairos.trigger.direction
      : ltfBias === 'bajista' || htfBias === 'bajista'
        ? 'short'
        : 'long');

  const inObOrLiquidityZone =
    Boolean(latestOb && lastBar && lastBar.close >= latestOb.bottom * 0.9985 && lastBar.close <= latestOb.top * 1.0015) ||
    Boolean(input.kairos?.inducements.some((ind) => ind.active));

  const smcBaseValid =
    input.smcValid !== undefined
      ? input.smcValid
      : Boolean(
          input.kairos?.trigger.confirmed ||
            latestOb ||
            execSmc.fvgs.some((f) => f.mitigation !== 'mitigated') ||
            htfBias !== 'rango' ||
            ltfBias !== 'rango',
        );

  const techBase = computeTechnicalBaseSnapshot(closedExec, execSmc.atr, {
    direction: inferredDirection,
    entryPrice: lastBar?.close ?? null,
    atrMultiplier: input.softFilterConfig?.risk_base?.atr_multiplier ?? 3,
    adjustedBreakeven: input.softFilterConfig?.risk_base?.adjusted_breakeven ?? true,
  });

  const softFilter = evaluateOrderFlowConfirmation(
    {
      signal_id: `FLOW-${input.symbol}-${input.execTf}-${lastBar?.time ?? Math.floor(Date.now() / 1000)}`,
      symbol: input.symbol,
      timeframe: input.execTf,
      direction: inferredDirection,
      smc_valid: smcBaseValid,
      technical_base: {
        ...techBase,
        has_liquidity_sweep: Boolean(
          input.kairos?.levels.asiaHighSwept ||
            input.kairos?.levels.asiaLowSwept ||
            input.kairos?.inducements.some((ind) => ind.active),
        ),
        in_order_block: Boolean(latestOb),
      },
      candles: closedExec,
      in_ob_or_liquidity_zone: inObOrLiquidityZone,
      feed_available: resolvedFeedMode !== 'OFFLINE',
      feed_mode: resolvedFeedMode,
      is_synthetic_or_simulated: Boolean(input.isSimulated) || resolvedFeedMode === 'SIMULATED',
      footprint_bars: input.footprintBars,
      tape_trades: input.tapeTrades,
      depth_bids: input.bids,
      depth_asks: input.asks,
      vwap_context: input.vwapContext ?? null,
      gamma_context: input.gammaContext ?? null,
      account_risk: input.accountRisk ?? null,
      now_ms: lastBar ? lastBar.time * 1000 : Date.now(),
    },
    input.softFilterConfig ?? DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG,
  );

  return {
    symbol: input.symbol,
    execTf: input.execTf,
    htfBias,
    ltfBias,
    amdPhase: deriveAmdPhase(input.kairos, ict),
    inducement,
    pdZone: ict.pdZone,
    pdPct: ict.pdPct,
    cisd: ict.cisd,
    ifvg: ict.ifvg,
    cvd: {
      latest: cvd.latest,
      deltaRecent: cvd.deltaRecent,
      trend: cvd.trend,
      divergence: cvd.divergence,
      absorptionHint: cvd.absorptionHint,
    },
    obi,
    keyLevels: {
      lastClose,
      dailyOpen: roundLevel(input.kairos?.levels.dailyOpen),
      ah: roundLevel(input.kairos?.levels.asiaHigh),
      al: roundLevel(input.kairos?.levels.asiaLow),
      aml: roundLevel(input.kairos?.levels.asiaMidline),
      pdh: roundLevel(input.kairos?.levels.pdh),
      pdl: roundLevel(input.kairos?.levels.pdl),
      eqh: roundLevel(activeEqh?.price),
      eql: roundLevel(activeEql?.price),
      obTop: roundLevel(latestOb?.top),
      obBottom: roundLevel(latestOb?.bottom),
    },
    confidence: {
      score: clampedScore,
      label: confidenceLabel,
      reasons: reasons.slice(0, 4),
    },
    feedMode: resolvedFeedMode,
    isSimulated: Boolean(input.isSimulated),
    timestampUtc: new Date().toISOString(),
    softFilter,
  };
}
