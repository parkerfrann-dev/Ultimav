import type {
  Candle,
  EntryConfirmationRecord,
  EntryConfirmationSide,
  EntryConfirmationState,
  EntryPreTradeSnapshot,
  FairValueGap,
  IctContextSnapshot,
  KairosAnalysis,
  OrderBlock,
  OrderBookFeedMode,
  OrderFlowFootprintBar,
  OrderFlowGammaContext,
  OrderFlowSignalSummary,
  OrderFlowSoftFilterConfig,
  OrderFlowTapeTrade,
  OrderFlowVwapContext,
  SmcAnalysis,
  Timeframe,
  WatcherAiReview,
} from '../types/market';
import { computeIctContext } from './ictContext';
import { computeTechnicalBaseSnapshot } from './indicators';
import { buildOrderFlowSignalSummary } from './orderFlowEngine';
import {
  DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG,
  evaluateOrderFlowConfirmation,
} from './orderFlowSoftFilter';
import { runSmcAnalysis } from './smc';

function roundPx(price: number): number {
  if (!Number.isFinite(price)) return 0;
  return Number(price.toFixed(price >= 100 ? 2 : 4));
}

function fmtZoneRange(low: number, high: number): string {
  const dec = high >= 100 ? 2 : 4;
  return `${low.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec })} – ${high.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec })}`;
}

function makeShortSignalId(symbol: string, tf: string, side: EntryConfirmationSide, candleTime: number, tag: string): string {
  const sym = symbol.replace(/^cry/i, '').toUpperCase().slice(0, 6);
  const stamp = Math.abs(Math.floor(candleTime)) % 100000;
  return `${sym}-${tf.toUpperCase()}-${side[0]}-${tag}-${stamp}`;
}

function buildLevelsForZone(params: {
  side: EntryConfirmationSide;
  zoneLow: number;
  zoneHigh: number;
  atr: number;
  entryPrice?: number | null;
}) {
  const { side, zoneLow, zoneHigh, atr } = params;
  const low = Math.min(zoneLow, zoneHigh);
  const high = Math.max(zoneLow, zoneHigh);
  const mid = (low + high) / 2;
  const safeAtr = atr > 0 ? atr : Math.max(mid * 0.0015, high - low);
  const entry = params.entryPrice && Number.isFinite(params.entryPrice) ? params.entryPrice : mid;

  const buffer = safeAtr * 0.35;
  const invalidation = side === 'LONG' ? low - buffer : high + buffer;
  const risk = Math.max(safeAtr * 0.6, Math.abs(entry - invalidation));

  const tp1 = side === 'LONG' ? entry + risk * 2 : entry - risk * 2;
  const tp2 = side === 'LONG' ? entry + risk * 4 : entry - risk * 4;

  return {
    entryPrice: roundPx(entry),
    zoneLow: roundPx(low),
    zoneHigh: roundPx(high),
    invalidationPrice: roundPx(invalidation),
    tp1: roundPx(tp1),
    tp2: roundPx(tp2),
  };
}

function resolveAiStatus(review?: WatcherAiReview | null, signalTime?: number): { aiStatus: string; aiNote: string | null } {
  if (!review) {
    return { aiStatus: 'Sin opinión IA', aiNote: null };
  }
  const timeMatches =
    !signalTime ||
    Math.abs(review.closedCandleTime - signalTime) <= 30 * 60;
  if (!timeMatches) {
    return { aiStatus: 'Pendiente', aiNote: null };
  }
  if (review.fallback) {
    const label = review.aiError?.toLowerCase().includes('cuota') || review.aiError?.includes('429')
      ? 'Sin cuota'
      : 'Fallback local';
    return { aiStatus: label, aiNote: review.summaryText || review.reason || null };
  }
  return {
    aiStatus: review.verdict,
    aiNote: (review.summaryText || review.reason || '').slice(0, 320) || null,
  };
}

export interface EvaluateEntryConfirmationsInput {
  symbol: string;
  tf: Timeframe;
  execCandles: Candle[];
  m5Candles?: Candle[];
  execSmc?: SmcAnalysis;
  m5Smc?: SmcAnalysis;
  ictContext?: IctContextSnapshot;
  kairos?: KairosAnalysis | null;
  orderFlowSummary?: OrderFlowSignalSummary | null;
  lastAiReview?: WatcherAiReview | null;
  feedMode: OrderBookFeedMode;
  isSimulated: boolean;
  softFilterConfig?: Partial<OrderFlowSoftFilterConfig> | null;
  footprintBars?: OrderFlowFootprintBar[];
  tapeTrades?: OrderFlowTapeTrade[];
  bids?: Array<{ price: number; qty: number }>;
  asks?: Array<{ price: number; qty: number }>;
  vwapContext?: OrderFlowVwapContext | null;
  gammaContext?: OrderFlowGammaContext | null;
}

export interface EntryConfirmationsSnapshot {
  latestSignal: EntryConfirmationRecord | null;
  activeZones: EntryConfirmationRecord[];
  history: EntryConfirmationRecord[];
  orderFlowSummary: OrderFlowSignalSummary;
}

/**
 * Deterministic entry confirmation & retest zone engine.
 * Reuses existing SMC, ICT, Kairos, and order flow logic.
 * Always produces signals/zones even if Gemini has not opined or hit quota.
 */
export function evaluateEntryConfirmations(
  input: EvaluateEntryConfirmationsInput,
): EntryConfirmationsSnapshot {
  const closed =
    input.execCandles.length > 25 ? input.execCandles.slice(0, -1) : input.execCandles;
  const execSmc = input.execSmc ?? runSmcAnalysis(closed);
  const m5Smc =
    input.m5Smc ??
    (input.m5Candles && input.m5Candles.length >= 20 ? runSmcAnalysis(input.m5Candles) : null);
  const ict = input.ictContext ?? computeIctContext(closed, execSmc.fvgs);

  const flow =
    input.orderFlowSummary ??
    buildOrderFlowSignalSummary({
      symbol: input.symbol,
      execTf: input.tf,
      execCandles: closed,
      m5Candles: input.m5Candles,
      execSmc,
      m5Smc: m5Smc ?? undefined,
      ictContext: ict,
      kairos: input.kairos,
      bids: input.bids,
      asks: input.asks,
      feedMode: input.feedMode,
      isSimulated: input.isSimulated,
      footprintBars: input.footprintBars,
      tapeTrades: input.tapeTrades,
      vwapContext: input.vwapContext,
      gammaContext: input.gammaContext,
      softFilterConfig: input.softFilterConfig,
    });

  const lastCandle = closed[closed.length - 1];
  const lastPrice = lastCandle?.close ?? 0;
  const lastTime = lastCandle?.time ?? Math.floor(Date.now() / 1000);
  const timestampUtc = new Date(lastTime * 1000).toISOString();
  const atr = execSmc.atr > 0 ? execSmc.atr : lastPrice * 0.002;
  const { aiStatus, aiNote } = resolveAiStatus(input.lastAiReview, lastTime);

  const records: EntryConfirmationRecord[] = [];
  const activeZones: EntryConfirmationRecord[] = [];

  const buildPreTradeSnapshot = (signalTime: number): EntryPreTradeSnapshot => {
    const uptoIdx = closed.findIndex((c) => c.time >= signalTime);
    const sliceEnd = uptoIdx >= 0 ? Math.min(closed.length, uptoIdx + 30) : closed.length;
    const sliceStart = Math.max(0, (uptoIdx >= 0 ? uptoIdx : closed.length - 1) - 35);
    const contextCandles = closed.slice(sliceStart, sliceEnd).slice(-65);

    const lastStructure = execSmc.lastStructure
      ? {
          kind: execSmc.lastStructure.kind,
          direction: execSmc.lastStructure.direction,
          price: roundPx(execSmc.lastStructure.price),
          time: execSmc.lastStructure.time,
        }
      : null;

    const liquidityPools = execSmc.liquidity
      .slice(-8)
      .map((l) => ({
        type: l.type,
        price: roundPx(l.price),
        swept: Boolean(l.swept),
      }))
      .slice(-6);

    const activeFvgs = execSmc.fvgs
      .filter((f) => f.mitigation !== 'mitigated')
      .slice(-4)
      .map((f) => ({
        direction: f.direction,
        bottom: roundPx(f.bottom),
        top: roundPx(f.top),
        midpoint: roundPx(f.midpoint),
        mitigation: f.mitigation,
      }));

    const activeOrderBlocks = execSmc.orderBlocks
      .filter((o) => !o.mitigated)
      .slice(-3)
      .map((o) => ({
        direction: o.direction,
        bottom: roundPx(o.bottom),
        top: roundPx(o.top),
        impulsePct: Number(o.impulsePct.toFixed(2)),
      }));

    return {
      capturedAtUtc: new Date(signalTime * 1000).toISOString(),
      biasHtf: flow.htfBias,
      biasLtf: flow.ltfBias,
      lastStructure,
      liquidityPools,
      activeFvgs,
      activeOrderBlocks,
      pdZone: ict.pdZone,
      pdPct: Math.round(ict.pdPct),
      cisd: ict.cisd,
      ifvg: ict.ifvg,
      cvdDelta: flow.cvd.deltaRecent,
      cvdDivergence: flow.cvd.divergence,
      obi: flow.obi ? flow.obi.value : null,
      contextCandles,
    };
  };

  const evaluateOutcomeAndDiagnosis = (params: {
    side: EntryConfirmationSide;
    signalTime: number;
    entry: number;
    sl: number;
    tp1: number;
    tp2: number;
    baseState: EntryConfirmationState;
    snapshot: EntryPreTradeSnapshot;
  }): {
    state: EntryConfirmationState;
    exitPrice: number | null;
    exitTime: number | null;
    closedReason: 'SL' | 'TP1' | 'TP2' | 'INVALIDADA' | null;
    failureDiagnosis: string | null;
  } => {
    const after = closed.filter((c) => c.time > params.signalTime);
    let hitSl: Candle | null = null;
    let hitTp1: Candle | null = null;
    let hitTp2: Candle | null = null;

    for (const c of after) {
      if (params.side === 'LONG') {
        if (!hitSl && c.low <= params.sl) {
          hitSl = c;
          break;
        }
        if (!hitTp2 && c.high >= params.tp2) {
          hitTp2 = c;
          break;
        }
        if (!hitTp1 && c.high >= params.tp1) {
          hitTp1 = c;
        }
      } else {
        if (!hitSl && c.high >= params.sl) {
          hitSl = c;
          break;
        }
        if (!hitTp2 && c.low <= params.tp2) {
          hitTp2 = c;
          break;
        }
        if (!hitTp1 && c.low <= params.tp1) {
          hitTp1 = c;
        }
      }
    }

    if (hitSl) {
      const reasons: string[] = [];
      const againstHtf =
        (params.side === 'LONG' && params.snapshot.biasHtf === 'bajista') ||
        (params.side === 'SHORT' && params.snapshot.biasHtf === 'alcista');
      if (againstHtf) {
        reasons.push(`En contra del sesgo HTF (${params.snapshot.biasHtf.toUpperCase()}).`);
      }
      const opposingFvg = params.snapshot.activeFvgs.some((f) =>
        params.side === 'LONG' ? f.direction === 'bearish' : f.direction === 'bullish',
      );
      if (opposingFvg) {
        reasons.push('Existía FVG contrario vigente sin mitigar.');
      }
      const unsweptPool = params.snapshot.liquidityPools.some((p) => !p.swept);
      if (unsweptPool) {
        reasons.push('Liquidez cercana aún sin barrer actuó de imán.');
      }
      const weakCvd =
        (params.side === 'LONG' && params.snapshot.cvdDivergence !== 'bullish_absorption' && params.snapshot.cvdDelta < 0) ||
        (params.side === 'SHORT' && params.snapshot.cvdDivergence !== 'bearish_absorption' && params.snapshot.cvdDelta > 0);
      if (weakCvd) {
        reasons.push('CVD sin absorción favorable al momento del gatillo.');
      }
      if (params.side === 'LONG' && params.snapshot.pdZone === 'premium') {
        reasons.push('Compra ejecutada en zona Premium.');
      } else if (params.side === 'SHORT' && params.snapshot.pdZone === 'discount') {
        reasons.push('Venta ejecutada en zona Discount.');
      }
      return {
        state: 'INVALIDADA',
        exitPrice: roundPx(params.sl),
        exitTime: hitSl.time,
        closedReason: 'SL',
        failureDiagnosis:
          reasons.length > 0
            ? reasons.join(' ')
            : 'Stop Loss tocado por expansión contraria tras la entrada.',
      };
    }

    if (hitTp2) {
      return {
        state: 'EJECUTADA',
        exitPrice: roundPx(params.tp2),
        exitTime: hitTp2.time,
        closedReason: 'TP2',
        failureDiagnosis: null,
      };
    }
    if (hitTp1) {
      return {
        state: 'EJECUTADA',
        exitPrice: roundPx(params.tp1),
        exitTime: hitTp1.time,
        closedReason: 'TP1',
        failureDiagnosis: null,
      };
    }

    return {
      state: params.baseState,
      exitPrice: null,
      exitTime: null,
      closedReason: params.baseState === 'INVALIDADA' ? 'INVALIDADA' : null,
      failureDiagnosis:
        params.baseState === 'INVALIDADA'
          ? 'Zona invalidada por cierre fuera de nivel estructural.'
          : null,
    };
  };

  const pushFromZone = (params: {
    tag: string;
    side: EntryConfirmationSide;
    zoneLow: number;
    zoneHigh: number;
    time: number;
    state: EntryConfirmationState;
    retestCondition: string;
    reason: string;
    entryOverride?: number | null;
    includeAiNote?: boolean;
  }) => {
    const lvls = buildLevelsForZone({
      side: params.side,
      zoneLow: params.zoneLow,
      zoneHigh: params.zoneHigh,
      atr,
      entryPrice: params.entryOverride,
    });
    const snapshot = buildPreTradeSnapshot(params.time);
    const outcome = evaluateOutcomeAndDiagnosis({
      side: params.side,
      signalTime: params.time,
      entry: lvls.entryPrice,
      sl: lvls.invalidationPrice,
      tp1: lvls.tp1,
      tp2: lvls.tp2,
      baseState: params.state,
      snapshot,
    });
    const signalId = makeShortSignalId(input.symbol, input.tf, params.side, params.time, params.tag);
    const techBase = computeTechnicalBaseSnapshot(closed, atr, {
      direction: params.side === 'LONG' ? 'long' : 'short',
      entryPrice: lvls.entryPrice,
      atrMultiplier: input.softFilterConfig?.risk_base?.atr_multiplier ?? 3,
      adjustedBreakeven: input.softFilterConfig?.risk_base?.adjusted_breakeven ?? true,
    });
    const softFilter = evaluateOrderFlowConfirmation(
      {
        signal_id: signalId,
        symbol: input.symbol,
        timeframe: input.tf,
        direction: params.side === 'LONG' ? 'long' : 'short',
        smc_valid: outcome.state !== 'INVALIDADA',
        technical_base: {
          ...techBase,
          has_liquidity_sweep: Boolean(
            input.kairos?.levels.asiaHighSwept ||
              input.kairos?.levels.asiaLowSwept ||
              input.kairos?.inducements.some((i) => i.active),
          ),
          in_order_block: params.tag === 'OB' || params.tag === 'K',
        },
        candles: closed,
        in_ob_or_liquidity_zone:
          params.tag === 'OB' || params.tag === 'K' || outcome.state === 'RETEST_ZONA',
        feed_available: input.feedMode !== 'OFFLINE',
        feed_mode: input.feedMode,
        is_synthetic_or_simulated: input.isSimulated || input.feedMode === 'SIMULATED',
        footprint_bars: input.footprintBars,
        tape_trades: input.tapeTrades,
        depth_bids: input.bids,
        depth_asks: input.asks,
        vwap_context: input.vwapContext ?? null,
        gamma_context: input.gammaContext ?? null,
        now_ms: params.time * 1000,
      },
      input.softFilterConfig ?? DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG,
    );

    const rec: EntryConfirmationRecord = {
      id: signalId,
      symbol: input.symbol,
      tf: input.tf,
      side: params.side,
      state: outcome.state,
      timestampUtc: new Date(params.time * 1000).toISOString(),
      candleTime: params.time,
      entryPrice:
        outcome.state === 'CONFIRMADA' ||
        outcome.state === 'EJECUTADA' ||
        outcome.closedReason === 'SL'
          ? lvls.entryPrice
          : null,
      zoneLow: lvls.zoneLow,
      zoneHigh: lvls.zoneHigh,
      retestZone: fmtZoneRange(lvls.zoneLow, lvls.zoneHigh),
      retestCondition: params.retestCondition,
      invalidationPrice: lvls.invalidationPrice,
      tp1: lvls.tp1,
      tp2: lvls.tp2,
      cvdDelta: flow.cvd.deltaRecent,
      cvdDivergence: flow.cvd.divergence,
      obi: flow.obi ? flow.obi.value : null,
      htfBias: flow.htfBias,
      ltfBias: flow.ltfBias,
      smcPhase: flow.amdPhase,
      feedMode: input.feedMode,
      isSimulated: input.isSimulated,
      aiStatus,
      aiNote: params.includeAiNote ? aiNote : null,
      reason: params.reason,
      exitPrice: outcome.exitPrice,
      exitTime: outcome.exitTime,
      closedReason: outcome.closedReason,
      failureDiagnosis: outcome.failureDiagnosis,
      preTradeSnapshot: snapshot,
      softFilter,
    };
    records.push(rec);
    if (rec.state !== 'INVALIDADA' && rec.state !== 'EJECUTADA') {
      activeZones.push(rec);
    }
    return rec;
  };

  // 1) Primary Kairos closed-candle trigger (highest priority)
  const kairosTrigger = input.kairos?.trigger;
  if (kairosTrigger && kairosTrigger.confirmed && kairosTrigger.direction !== 'none') {
    const side: EntryConfirmationSide = kairosTrigger.direction === 'long' ? 'LONG' : 'SHORT';
    const matchedOb: OrderBlock | undefined = [...execSmc.orderBlocks]
      .reverse()
      .find((ob) => (side === 'LONG' ? ob.direction === 'bullish' : ob.direction === 'bearish') && !ob.mitigated);
    const zoneLow = matchedOb ? matchedOb.bottom : lastPrice - atr * 0.4;
    const zoneHigh = matchedOb ? matchedOb.top : lastPrice + atr * 0.4;
    const state: EntryConfirmationState = input.kairos?.htfBlocked ? 'CANDIDATA_A_VERIFICAR' : 'CONFIRMADA';
    pushFromZone({
      tag: 'K',
      side,
      zoneLow,
      zoneHigh,
      time: kairosTrigger.candleTime ?? lastTime,
      state,
      retestCondition:
        side === 'LONG'
          ? 'barrido de mínimo + cierre alcista en zona'
          : 'barrido de máximo + cierre bajista en zona',
      reason: input.kairos?.htfBlocked
        ? `Gatillo ${kairosTrigger.kind} frenado por bloqueo HTF (${input.kairos.htfBlockReason ?? 'revisar M5'}).`
        : `Gatillo ${kairosTrigger.kind} confirmado al cierre en ${kairosTrigger.poiLabel}.`,
      entryOverride: lastPrice,
      includeAiNote: true,
    });
  }

  // 2) Active Order Blocks (RETEST_ZONA if price returned inside zone, else CANDIDATA_A_VERIFICAR / CONFIRMADA)
  const recentObs = execSmc.orderBlocks.slice(-6).reverse();
  for (const ob of recentObs) {
    if (records.length >= 10) break;
    const side: EntryConfirmationSide = ob.direction === 'bullish' ? 'LONG' : 'SHORT';
    const insideZone = lastPrice >= ob.bottom * 0.9992 && lastPrice <= ob.top * 1.0008;
    const invalidated =
      ob.mitigated &&
      ((side === 'LONG' && lastPrice < ob.bottom - atr * 0.35) ||
        (side === 'SHORT' && lastPrice > ob.top + atr * 0.35));
    const alignedHtf =
      (side === 'LONG' && flow.htfBias === 'alcista') ||
      (side === 'SHORT' && flow.htfBias === 'bajista');
    const cvdConfirms =
      (side === 'LONG' && flow.cvd.divergence === 'bullish_absorption') ||
      (side === 'SHORT' && flow.cvd.divergence === 'bearish_absorption');

    let state: EntryConfirmationState = 'CANDIDATA_A_VERIFICAR';
    let reason = `OB ${side === 'LONG' ? 'demanda' : 'oferta'} vigente (${ob.impulsePct.toFixed(2)}% impulso).`;

    if (invalidated) {
      state = 'INVALIDADA';
      reason = `OB perdido con cierre fuera de ${side === 'LONG' ? 'piso' : 'techo'} estructural.`;
    } else if (insideZone) {
      state = alignedHtf && cvdConfirms ? 'CONFIRMADA' : 'RETEST_ZONA';
      reason =
        state === 'CONFIRMADA'
          ? `Retesteo activo en OB con HTF alineado y absorción CVD.`
          : `Precio retesteando zona OB; esperar cierre de confirmación.`;
    } else if (ob.mitigated) {
      const targetHit =
        (side === 'LONG' && lastPrice >= ob.top + atr * 2.2) ||
        (side === 'SHORT' && lastPrice <= ob.bottom - atr * 2.2);
      state = targetHit ? 'EJECUTADA' : 'CANDIDATA_A_VERIFICAR';
      reason = targetHit
        ? `Zona mitigada con expansión alc./baj. hacia objetivo (+2R aprox).`
        : `Zona parcialmente trabajada; vigilar reacción si regresa.`;
    } else if (alignedHtf && cvdConfirms && flow.confidence.score >= 68) {
      state = 'CONFIRMADA';
      reason = `Confluencia HTF + absorción CVD + confianza ${flow.confidence.score}%.`;
    }

    pushFromZone({
      tag: 'OB',
      side,
      zoneLow: ob.bottom,
      zoneHigh: ob.top,
      time: ob.time,
      state,
      retestCondition:
        side === 'LONG'
          ? 'regreso al OB + rechazo con absorción'
          : 'regreso al OB + rechazo vendedor',
      reason,
      includeAiNote: records.length === 0,
    });
  }

  // 3) Active FVGs as retest zones
  const recentFvgs: FairValueGap[] = execSmc.fvgs.slice(-5).reverse();
  for (const fvg of recentFvgs) {
    if (records.length >= 14) break;
    const side: EntryConfirmationSide = fvg.direction === 'bullish' ? 'LONG' : 'SHORT';
    const inFvg = lastPrice >= fvg.bottom && lastPrice <= fvg.top;
    const isBroken =
      fvg.mitigation === 'mitigated' &&
      ((side === 'LONG' && lastPrice < fvg.bottom) || (side === 'SHORT' && lastPrice > fvg.top));

    const state: EntryConfirmationState = isBroken
      ? 'INVALIDADA'
      : inFvg
        ? 'RETEST_ZONA'
        : fvg.mitigation === 'mitigated'
          ? 'EJECUTADA'
          : 'CANDIDATA_A_VERIFICAR';

    pushFromZone({
      tag: 'FVG',
      side,
      zoneLow: fvg.bottom,
      zoneHigh: fvg.top,
      time: fvg.time,
      state,
      retestCondition:
        side === 'LONG'
          ? 'retesteo 50% CE FVG + cierre sobre CE'
          : 'retesteo 50% CE FVG + cierre bajo CE',
      reason: isBroken
        ? `FVG rellenado e invalidado al cierre.`
        : inFvg
          ? `Precio dentro del imbalance (CE ${roundPx(fvg.midpoint)}).`
          : `Imbalance activo ${fvg.sizePct.toFixed(2)}% pendiente de retesteo.`,
    });
  }

  // Always guarantee at least 1 deterministic zone reference if candles exist
  if (records.length === 0 && lastPrice > 0) {
    const side: EntryConfirmationSide = flow.htfBias === 'bajista' ? 'SHORT' : 'LONG';
    pushFromZone({
      tag: 'REF',
      side,
      zoneLow: lastPrice - atr * 0.6,
      zoneHigh: lastPrice + atr * 0.6,
      time: lastTime,
      state: 'CANDIDATA_A_VERIFICAR',
      retestCondition: 'esperar barrido de liquidez + cierre en zona',
      reason: `Nivel de referencia derivado de ATR14 (${roundPx(atr)}) sin OB/FVG pendiente.`,
      includeAiNote: true,
    });
  }

  // Deduplicate IDs and pick highest-priority latest signal (CONFIRMADA > RETEST_ZONA > CANDIDATA > EJECUTADA > INVALIDADA)
  const priority: Record<EntryConfirmationState, number> = {
    CONFIRMADA: 5,
    RETEST_ZONA: 4,
    CANDIDATA_A_VERIFICAR: 3,
    EJECUTADA: 2,
    INVALIDADA: 1,
  };

  const uniqueById = new Map<string, EntryConfirmationRecord>();
  for (const rec of records) {
    if (!uniqueById.has(rec.id)) {
      uniqueById.set(rec.id, rec);
    }
  }
  const deduped = Array.from(uniqueById.values());
  const sortedByPriority = [...deduped].sort((a, b) => {
    const pDiff = priority[b.state] - priority[a.state];
    if (pDiff !== 0) return pDiff;
    return b.candleTime - a.candleTime;
  });

  const latestSignal = sortedByPriority[0] ?? null;
  if (latestSignal && !latestSignal.timestampUtc) {
    latestSignal.timestampUtc = timestampUtc;
  }

  return {
    latestSignal,
    activeZones: activeZones.slice(0, 6),
    history: deduped.sort((a, b) => b.candleTime - a.candleTime).slice(0, 25),
    orderFlowSummary: flow,
  };
}

/**
 * Merges incoming confirmation snapshots into session history preserving
 * status transitions without spamming duplicate entries.
 */
export function mergeConfirmationHistory(
  existing: EntryConfirmationRecord[],
  incoming: EntryConfirmationRecord[],
  maxItems = 40,
): EntryConfirmationRecord[] {
  const map = new Map<string, EntryConfirmationRecord>();
  for (const item of existing) {
    map.set(item.id, item);
  }
  for (const item of incoming) {
    const prev = map.get(item.id);
    if (
      !prev ||
      prev.state !== item.state ||
      prev.aiStatus !== item.aiStatus ||
      prev.closedReason !== item.closedReason ||
      prev.exitPrice !== item.exitPrice
    ) {
      map.set(item.id, {
        ...item,
        // Preserve the original pre-trade snapshot captured when the signal first formed
        // so post-mortem SL reviews reflect structure/liquidity/FVGs prior to stop out.
        preTradeSnapshot: prev?.preTradeSnapshot
          ? {
              ...prev.preTradeSnapshot,
              contextCandles:
                item.preTradeSnapshot?.contextCandles &&
                item.preTradeSnapshot.contextCandles.length >= prev.preTradeSnapshot.contextCandles.length
                  ? item.preTradeSnapshot.contextCandles
                  : prev.preTradeSnapshot.contextCandles,
            }
          : item.preTradeSnapshot ?? null,
      });
    }
  }
  return Array.from(map.values())
    .sort((a, b) => b.candleTime - a.candleTime)
    .slice(0, maxItems);
}
