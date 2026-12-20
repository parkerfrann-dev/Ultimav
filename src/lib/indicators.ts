import type {
  Candle,
  MtfVerdict,
  QuantitativeOverlay,
  RsiDivergence,
  RsiPoint,
  SmcAnalysis,
  VolumePoint,
  ZoneConfirmation,
} from '../types/market';

function formatZonePrice(price: number): string {
  const decimals = price >= 1000 ? 2 : price >= 100 ? 2 : 3;
  return price.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

/**
 * Computes Wilder's RSI(14) series aligned with candle timestamps.
 */
export function computeRsiSeries(candles: Candle[], period = 14): RsiPoint[] {
  if (candles.length <= period) return [];

  const points: RsiPoint[] = [];
  let avgGain = 0;
  let avgLoss = 0;

  for (let i = 1; i <= period; i += 1) {
    const diff = candles[i].close - candles[i - 1].close;
    if (diff >= 0) avgGain += diff;
    else avgLoss += Math.abs(diff);
  }
  avgGain /= period;
  avgLoss /= period;

  const firstRsi = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  points.push({ time: candles[period].time, value: Number(firstRsi.toFixed(2)) });

  for (let i = period + 1; i < candles.length; i += 1) {
    const diff = candles[i].close - candles[i - 1].close;
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    const rsi = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    points.push({ time: candles[i].time, value: Number(rsi.toFixed(2)) });
  }

  return points;
}

/**
 * Computes Exponential Moving Average (EMA) over closing prices and returns the latest value.
 */
export function computeLatestEma(candles: Candle[], period: number): number | null {
  if (candles.length < period || period <= 0) return null;
  let sum = 0;
  for (let i = 0; i < period; i += 1) {
    sum += candles[i].close;
  }
  let ema = sum / period;
  const k = 2 / (period + 1);
  for (let i = period; i < candles.length; i += 1) {
    ema = candles[i].close * k + ema * (1 - k);
  }
  return Number(ema.toFixed(ema >= 100 ? 2 : 4));
}

/**
 * Computes intact technical base snapshot: EMA 15/50, RSI 14, ATR x3 stop distance, and adjusted breakeven.
 */
export function computeTechnicalBaseSnapshot(
  candles: Candle[],
  atr: number,
  options?: {
    direction?: 'long' | 'short';
    entryPrice?: number | null;
    atrMultiplier?: number;
    adjustedBreakeven?: boolean;
  },
): {
  ema15: number | null;
  ema50: number | null;
  rsi14: number | null;
  atr: number | null;
  atr_stop_distance: number | null;
  breakeven_ready: boolean;
  breakeven_price: number | null;
} {
  const ema15 = computeLatestEma(candles, 15);
  const ema50 = computeLatestEma(candles, 50);
  const rsiSeries = computeRsiSeries(candles, 14);
  const rsi14 = rsiSeries.length > 0 ? rsiSeries[rsiSeries.length - 1].value : null;
  const safeAtr = Number.isFinite(atr) && atr > 0 ? Number(atr.toFixed(atr >= 100 ? 2 : 4)) : null;
  const mult = options?.atrMultiplier ?? 3;
  const atr_stop_distance = safeAtr !== null ? Number((safeAtr * mult).toFixed(safeAtr >= 100 ? 2 : 4)) : null;
  const entry = options?.entryPrice ?? candles[candles.length - 1]?.close ?? null;
  const beBuffer = safeAtr !== null ? safeAtr * 0.1 : entry ? entry * 0.0003 : 0;
  const breakeven_price =
    entry !== null && Number.isFinite(entry) && (options?.adjustedBreakeven ?? true)
      ? Number(
          (options?.direction === 'short' ? entry - beBuffer : entry + beBuffer).toFixed(
            entry >= 100 ? 2 : 4,
          ),
        )
      : null;

  return {
    ema15,
    ema50,
    rsi14,
    atr: safeAtr,
    atr_stop_distance,
    breakeven_ready: options?.adjustedBreakeven ?? true,
    breakeven_price,
  };
}

/**
 * Computes Relative Volume (RVOL) against rolling 20-bar mean and estimates
 * buyer vs seller fight percentage using close-location value (CLV).
 */
export function computeVolumeSeries(candles: Candle[], windowSize = 20): VolumePoint[] {
  const result: VolumePoint[] = [];

  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];
    const start = Math.max(0, i - windowSize + 1);
    let sum = 0;
    let count = 0;
    for (let j = start; j <= i; j += 1) {
      sum += candles[j].volume;
      count += 1;
    }
    const avgVolume = count > 0 ? sum / count : c.volume;
    const rvol = avgVolume > 0 ? c.volume / avgVolume : 1;

    const range = c.high - c.low;
    const rawClv = range > 0 ? (c.close - c.low) / range : c.close >= c.open ? 0.65 : 0.35;
    const buyRatioPct = Math.round(Math.max(5, Math.min(95, rawClv * 100)));
    const sellRatioPct = 100 - buyRatioPct;

    result.push({
      time: c.time,
      volume: Number(c.volume.toFixed(2)),
      avgVolume: Number(avgVolume.toFixed(2)),
      rvol: Number(rvol.toFixed(2)),
      isSpike: rvol >= 1.5,
      buyRatioPct,
      sellRatioPct,
      deltaSign: c.close >= c.open ? 'buy' : 'sell',
    });
  }

  return result;
}

/**
 * Detects classic regular RSI divergences anchored to SMC swing highs/lows.
 */
export function detectRsiDivergences(
  candles: Candle[],
  rsiSeries: RsiPoint[],
  smc: SmcAnalysis,
): RsiDivergence[] {
  if (rsiSeries.length < 10) return [];
  const rsiByTime = new Map(rsiSeries.map((r) => [r.time, r.value]));
  const divergences: RsiDivergence[] = [];

  // Bullish divergences: lower or equal price low + higher RSI low
  const lows = smc.swingsLow;
  for (let i = 1; i < lows.length; i += 1) {
    const prev = lows[i - 1];
    const curr = lows[i];
    if (curr.index - prev.index < 4 || curr.index - prev.index > 60) continue;
    const prevRsi = rsiByTime.get(prev.time);
    const currRsi = rsiByTime.get(curr.time);
    if (prevRsi === undefined || currRsi === undefined) continue;

    if (curr.price <= prev.price * 1.0012 && currRsi >= prevRsi + 2.5 && currRsi < 55) {
      divergences.push({
        id: `DIV-BULL-${curr.time}`,
        kind: 'bullish',
        time: curr.time,
        barIndex: curr.index,
        price: Number(curr.price.toFixed(2)),
        prevPrice: Number(prev.price.toFixed(2)),
        rsi: currRsi,
        prevRsi,
      });
    }
  }

  // Bearish divergences: higher or equal price high + lower RSI high
  const highs = smc.swingsHigh;
  for (let i = 1; i < highs.length; i += 1) {
    const prev = highs[i - 1];
    const curr = highs[i];
    if (curr.index - prev.index < 4 || curr.index - prev.index > 60) continue;
    const prevRsi = rsiByTime.get(prev.time);
    const currRsi = rsiByTime.get(curr.time);
    if (prevRsi === undefined || currRsi === undefined) continue;

    if (curr.price >= prev.price * 0.9988 && currRsi <= prevRsi - 2.5 && currRsi > 45) {
      divergences.push({
        id: `DIV-BEAR-${curr.time}`,
        kind: 'bearish',
        time: curr.time,
        barIndex: curr.index,
        price: Number(curr.price.toFixed(2)),
        prevPrice: Number(prev.price.toFixed(2)),
        rsi: currRsi,
        prevRsi,
      });
    }
  }

  return divergences.sort((a, b) => a.time - b.time);
}

export function computeQuantitativeOverlay(
  candles: Candle[],
  smc: SmcAnalysis,
): QuantitativeOverlay {
  const rsiSeries = computeRsiSeries(candles, 14);
  const volumeSeries = computeVolumeSeries(candles, 20);
  const divergences = detectRsiDivergences(candles, rsiSeries, smc);

  const recentVol = volumeSeries.slice(-15);
  const avgBuyRatioPct =
    recentVol.length > 0
      ? Math.round(recentVol.reduce((s, v) => s + v.buyRatioPct, 0) / recentVol.length)
      : 50;
  const recentSpikes = volumeSeries.slice(-20).filter((v) => v.isSpike).length;

  return {
    rsiSeries,
    volumeSeries,
    divergences,
    currentRsi: rsiSeries[rsiSeries.length - 1]?.value ?? 50,
    currentRvol: volumeSeries[volumeSeries.length - 1]?.rvol ?? 1,
    avgBuyRatioPct,
    avgSellRatioPct: 100 - avgBuyRatioPct,
    recentSpikes,
    lastDivergence: divergences.length > 0 ? divergences[divergences.length - 1] : null,
  };
}

/**
 * Evaluates Order Blocks and EQH/EQL liquidity zones against volume spikes (RVOL),
 * buyer/seller pressure, and nearby RSI divergences.
 */
export function evaluateZonesConfirmation(
  timeframe: 'M5' | 'M3' | 'M1',
  candles: Candle[],
  smc: SmcAnalysis,
  quant: QuantitativeOverlay,
): ZoneConfirmation[] {
  const confirmations: ZoneConfirmation[] = [];
  const volByTime = new Map(quant.volumeSeries.map((v) => [v.time, v]));

  const activeObs = smc.orderBlocks.filter((ob) => !ob.mitigated).slice(-3).reverse();
  for (const ob of activeObs) {
    const startIdx = Math.max(0, ob.barIndex - 1);
    const endIdx = Math.min(candles.length - 1, ob.barIndex + 3);
    let maxRvol = 1;
    let buySum = 0;
    let count = 0;
    for (let i = startIdx; i <= endIdx; i += 1) {
      const vp = volByTime.get(candles[i].time);
      if (vp) {
        maxRvol = Math.max(maxRvol, vp.rvol);
        buySum += vp.buyRatioPct;
        count += 1;
      }
    }
    const buyPct = count > 0 ? Math.round(buySum / count) : 50;
    const sellPct = 100 - buyPct;
    const hasVolumeSpike = maxRvol >= 1.45;
    const isBull = ob.direction === 'bullish';

    const alignedDiv = quant.divergences.find(
      (d) =>
        d.kind === (isBull ? 'bullish' : 'bearish') &&
        Math.abs(d.barIndex - ob.barIndex) <= 12,
    );
    const pressureAligned = isBull ? buyPct >= 53 : sellPct >= 53;

    let verdict: ZoneConfirmation['verdict'] = 'Filtrada';
    let reason = 'Volumen bajo sin confirmación de impulso.';
    if (hasVolumeSpike && (alignedDiv || pressureAligned)) {
      verdict = 'Confirmada';
      reason = alignedDiv
        ? `Pico RVOL ${maxRvol.toFixed(2)}x + divergencia RSI ${isBull ? 'alcista' : 'bajista'}.`
        : `Pico RVOL ${maxRvol.toFixed(2)}x con dominio ${isBull ? `comprador (${buyPct}%)` : `vendedor (${sellPct}%)`}.`;
    } else if (hasVolumeSpike || alignedDiv || pressureAligned) {
      verdict = 'En observación';
      reason = hasVolumeSpike
        ? 'Hay volumen pero falta presión/divergencia alineada.'
        : alignedDiv
          ? 'Divergencia RSI presente; esperar pico de volumen.'
          : 'Presión direccional sin pico de volumen institucional.';
    }

    confirmations.push({
      id: `${timeframe}-${ob.id}`,
      timeframe,
      zoneType: isBull ? 'OB Demanda' : 'OB Oferta',
      priceRangeLabel: `${formatZonePrice(ob.bottom)} – ${formatZonePrice(ob.top)}`,
      direction: ob.direction,
      rvol: Number(maxRvol.toFixed(2)),
      hasVolumeSpike,
      buyPct,
      sellPct,
      divergenceLabel: alignedDiv
        ? `DIV ${alignedDiv.kind === 'bullish' ? 'Alcista' : 'Bajista'}`
        : 'Sin divergencia',
      hasAlignedDivergence: Boolean(alignedDiv),
      verdict,
      reason,
    });
  }

  const keyLiq = smc.liquidity.slice(0, 3);
  for (const lvl of keyLiq) {
    const recentSlice = quant.volumeSeries.slice(-12);
    const maxRvol = recentSlice.reduce((m, v) => Math.max(m, v.rvol), 1);
    const buyPct =
      recentSlice.length > 0
        ? Math.round(recentSlice.reduce((s, v) => s + v.buyRatioPct, 0) / recentSlice.length)
        : 50;
    const sellPct = 100 - buyPct;
    const hasVolumeSpike = maxRvol >= 1.5;

    // For EQH sweep reversal we look for bearish divergence; for EQL sweep we look for bullish divergence
    const expectedDir: 'bullish' | 'bearish' = lvl.type === 'EQL' ? 'bullish' : 'bearish';
    const recentDiv = [...quant.divergences]
      .reverse()
      .find((d) => d.kind === expectedDir && candles.length - d.barIndex <= 28);

    let verdict: ZoneConfirmation['verdict'] = 'Filtrada';
    let reason = lvl.swept
      ? 'Barrido sin volumen suficiente para validar giro.'
      : 'Liquidez vigente; esperar barrido y confirmación.';
    if (lvl.swept && hasVolumeSpike && recentDiv) {
      verdict = 'Confirmada';
      reason = `Barrido con RVOL ${maxRvol.toFixed(2)}x y divergencia RSI ${expectedDir === 'bullish' ? 'alcista' : 'bajista'}.`;
    } else if (hasVolumeSpike || recentDiv) {
      verdict = 'En observación';
      reason = recentDiv
        ? 'Divergencia RSI detectada cerca del pool de liquidez.'
        : `Actividad RVOL ${maxRvol.toFixed(2)}x; vigilar reacción en el nivel.`;
    }

    confirmations.push({
      id: `${timeframe}-${lvl.id}`,
      timeframe,
      zoneType: lvl.type,
      priceRangeLabel: `${formatZonePrice(lvl.price)}${lvl.swept ? ' (barr.)' : ''}`,
      direction: expectedDir,
      rvol: Number(maxRvol.toFixed(2)),
      hasVolumeSpike,
      buyPct,
      sellPct,
      divergenceLabel: recentDiv
        ? `DIV ${recentDiv.kind === 'bullish' ? 'Alcista' : 'Bajista'}`
        : 'Sin divergencia',
      hasAlignedDivergence: Boolean(recentDiv),
      verdict,
      reason,
    });
  }

  return confirmations;
}

export function computeMtfVerdict(
  m5Smc: SmcAnalysis,
  m1Smc: SmcAnalysis,
  m1Quant: QuantitativeOverlay,
  zones: ZoneConfirmation[],
): MtfVerdict {
  const confirmed = zones.filter((z) => z.verdict === 'Confirmada');
  const filtered = zones.filter((z) => z.verdict === 'Filtrada');
  const m5Bias = m5Smc.bias;
  const m1Bias = m1Smc.bias;
  const hasImpulse = m1Quant.currentRvol >= 1.35 || m1Quant.recentSpikes >= 2;

  if (m5Bias === 'alcista' && m1Bias === 'alcista' && (confirmed.some((z) => z.direction === 'bullish') || hasImpulse)) {
    return {
      state: 'long_aligned',
      headline: 'Ejecución Long Alineada',
      summary: 'M5 sostiene estructura alcista y M1 confirma ruptura con impulso/volumen. Buscar gatillo en OB demanda o FVG M1.',
      m5Bias,
      m1Bias,
      alignedZonesCount: confirmed.length,
      filteredZonesCount: filtered.length,
    };
  }

  if (m5Bias === 'bajista' && m1Bias === 'bajista' && (confirmed.some((z) => z.direction === 'bearish') || hasImpulse)) {
    return {
      state: 'short_aligned',
      headline: 'Ejecución Short Alineada',
      summary: 'M5 sostiene flujo bajista y M1 confirma continuidad con presión vendedora. Buscar mitigación en OB oferta o FVG M1.',
      m5Bias,
      m1Bias,
      alignedZonesCount: confirmed.length,
      filteredZonesCount: filtered.length,
    };
  }

  if (
    (m5Bias === 'alcista' && m1Bias === 'bajista' && !m1Quant.lastDivergence) ||
    (m5Bias === 'bajista' && m1Bias === 'alcista' && !m1Quant.lastDivergence)
  ) {
    return {
      state: 'filtered_false',
      headline: 'Posible Reversión Prematura (Filtrada)',
      summary: 'M1 se mueve contra la tendencia principal de M5 sin divergencia RSI reciente confirmatoria. Evitar entradas apresuradas.',
      m5Bias,
      m1Bias,
      alignedZonesCount: confirmed.length,
      filteredZonesCount: filtered.length,
    };
  }

  return {
    state: 'wait_confirmation',
    headline: 'Esperar Confirmación M1',
    summary: 'Falta alineación simultánea entre estructura M5, microestructura M1 y pico de volumen RVOL o divergencia RSI.',
    m5Bias,
    m1Bias,
    alignedZonesCount: confirmed.length,
    filteredZonesCount: filtered.length,
  };
}
