import type {
  Candle,
  FairValueGap,
  IctContextSnapshot,
  IctMacroFlag,
  IctPdZone,
} from '../types/market';

const nyTimeFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hour12: false,
  hour: '2-digit',
  minute: '2-digit',
});

export function getNyMinutesOfDay(unixSec: number): number {
  const parts = nyTimeFormatter.formatToParts(new Date(unixSec * 1000));
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 0) % 24;
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  return h * 60 + m;
}

/**
 * Evaluates NY macro windows from Resumen_Bootcamp_Trading_ICT_LP_Trading.pdf (p.4 & p.6):
 * - 08:30 NY (±10 min): CPI / PPI / NFP
 * - 14:00 NY (±10 min): FOMC
 * Informational caution flag; never blocks uncorrelated feeds by default.
 */
export function evaluateMacroWindowAtBar(unixSec: number): IctMacroFlag {
  const mins = getNyMinutesOfDay(unixSec);
  const ny0830 = 8 * 60 + 30;
  const ny1400 = 14 * 60;

  if (Math.abs(mins - ny0830) <= 10) {
    return {
      inCautionWindow: true,
      windowLabel: 'Ventana macro 08:30 NY (±10m)',
      detail: 'Precaución CPI/PPI/NFP: alta volatilidad inicial (flag informativo).',
    };
  }
  if (Math.abs(mins - ny1400) <= 10) {
    return {
      inCautionWindow: true,
      windowLabel: 'Ventana macro 14:00 NY (±10m)',
      detail: 'Precaución FOMC: picos de spread/volatilidad (flag informativo).',
    };
  }
  return {
    inCautionWindow: false,
    windowLabel: null,
    detail: 'Fuera de ventanas macro 08:30 / 14:00 NY.',
  };
}

/**
 * Data High / Data Low (PDF p.6): High & Low of the 08:30 NY candle inside the closed window.
 */
export function findDataHighLow(closedCandles: Candle[]): {
  dataHigh: number | null;
  dataLow: number | null;
} {
  const ny0830 = 8 * 60 + 30;
  for (let i = closedCandles.length - 1; i >= 0; i -= 1) {
    const c = closedCandles[i];
    if (getNyMinutesOfDay(c.time) === ny0830) {
      return { dataHigh: c.high, dataLow: c.low };
    }
  }
  return { dataHigh: null, dataLow: null };
}

/**
 * Premium / Discount (50% equilibrium) over a relevant swing window (PDF p.3, Día 8).
 */
export function computePremiumDiscountAtBar(
  candles: Candle[],
  idx: number,
  lookback = 40,
): {
  zone: IctPdZone;
  rangeHigh: number;
  rangeLow: number;
  equilibrium: number;
  pct: number;
} {
  const start = Math.max(0, idx - lookback);
  const slice = candles.slice(start, idx + 1);
  if (slice.length === 0) {
    return { zone: 'equilibrium', rangeHigh: 0, rangeLow: 0, equilibrium: 0, pct: 50 };
  }
  const rangeHigh = Math.max(...slice.map((c) => c.high));
  const rangeLow = Math.min(...slice.map((c) => c.low));
  const equilibrium = (rangeHigh + rangeLow) / 2;
  const span = rangeHigh - rangeLow;
  const price = candles[idx].close;
  const pct = span > 0 ? Math.max(0, Math.min(100, ((price - rangeLow) / span) * 100)) : 50;
  const zone: IctPdZone =
    pct >= 52 ? 'premium' : pct <= 48 ? 'discount' : 'equilibrium';
  return {
    zone,
    rangeHigh,
    rangeLow,
    equilibrium,
    pct: Number(pct.toFixed(1)),
  };
}

/**
 * CISD — Change in the State of Delivery (PDF p.4–5, Día 10):
 * After a liquidity sweep, a candle BODY CLOSE crosses beyond the open of the
 * last consecutive sequence (>= 2 candles) of opposing candles.
 */
export function detectCisdAtBar(
  candles: Candle[],
  idx: number,
): 'bullish' | 'bearish' | null {
  if (idx < 14 || idx >= candles.length) return null;
  const cur = candles[idx];
  const prevRef = candles.slice(Math.max(0, idx - 20), idx - 2);
  if (prevRef.length < 5) return null;

  const priorLow = Math.min(...prevRef.map((c) => c.low));
  const priorHigh = Math.max(...prevRef.map((c) => c.high));

  // Scan back from idx-1 to find last consecutive sequence of >= 2 candles
  let bearSeqStart = -1;
  let bearCount = 0;
  for (let i = idx - 1; i >= Math.max(0, idx - 8); i -= 1) {
    if (candles[i].close < candles[i].open) {
      bearCount += 1;
      bearSeqStart = i;
    } else if (bearCount > 0) {
      break;
    }
  }
  if (bearCount >= 2 && bearSeqStart >= 0) {
    const seqOpen = candles[bearSeqStart].open;
    const sweptLow = candles.slice(bearSeqStart, idx + 1).some((c) => c.low < priorLow);
    if (sweptLow && cur.close > seqOpen && cur.close > cur.open) {
      return 'bullish';
    }
  }

  let bullSeqStart = -1;
  let bullCount = 0;
  for (let i = idx - 1; i >= Math.max(0, idx - 8); i -= 1) {
    if (candles[i].close > candles[i].open) {
      bullCount += 1;
      bullSeqStart = i;
    } else if (bullCount > 0) {
      break;
    }
  }
  if (bullCount >= 2 && bullSeqStart >= 0) {
    const seqOpen = candles[bullSeqStart].open;
    const sweptHigh = candles.slice(bullSeqStart, idx + 1).some((c) => c.high > priorHigh);
    if (sweptHigh && cur.close < seqOpen && cur.close < cur.open) {
      return 'bearish';
    }
  }

  return null;
}

/**
 * IFVG — Inverse Fair Value Gap (PDF p.5, Día 12):
 * Strictly requires a FULL BODY CLOSE beyond the opposite side of a prior FVG
 * (wicks alone do not invert polarity).
 */
export function detectIfvgAtBar(
  candles: Candle[],
  fvgs: FairValueGap[],
  idx: number,
  maxAgeBars = 35,
): 'bullish' | 'bearish' | null {
  if (idx < 3 || idx >= candles.length) return null;
  const cur = candles[idx];
  for (let i = fvgs.length - 1; i >= 0; i -= 1) {
    const f = fvgs[i];
    if (f.barIndex >= idx || idx - f.barIndex > maxAgeBars) continue;
    // Bearish FVG inverted by full body close ABOVE top -> bullish IFVG
    if (f.direction === 'bearish' && cur.close > f.top) {
      return 'bullish';
    }
    // Bullish FVG inverted by full body close BELOW bottom -> bearish IFVG
    if (f.direction === 'bullish' && cur.close < f.bottom) {
      return 'bearish';
    }
  }
  return null;
}

/**
 * Checks whether CISD or IFVG appeared recently up to `idx` (within `window` bars).
 */
export function hasRecentCisd(
  candles: Candle[],
  idx: number,
  direction: 'long' | 'short',
  window = 6,
): boolean {
  const want = direction === 'long' ? 'bullish' : 'bearish';
  for (let i = idx; i >= Math.max(14, idx - window); i -= 1) {
    if (detectCisdAtBar(candles, i) === want) return true;
  }
  return false;
}

export function hasRecentIfvg(
  candles: Candle[],
  fvgs: FairValueGap[],
  idx: number,
  direction: 'long' | 'short',
  window = 6,
): boolean {
  const want = direction === 'long' ? 'bullish' : 'bearish';
  for (let i = idx; i >= Math.max(3, idx - window); i -= 1) {
    if (detectIfvgAtBar(candles, fvgs, i) === want) return true;
  }
  return false;
}

/**
 * LRLR — Low Resistance Liquidity Run (PDF p.6, Ep. 15):
 * Identifies clean consecutive un-swept highs (buy-side runner target) or lows (sell-side runner target).
 */
export function detectLrlrTarget(closedCandles: Candle[]): {
  direction: 'bullish' | 'bearish' | 'none';
  count: number;
  targetPrice: number | null;
} {
  if (closedCandles.length < 15) {
    return { direction: 'none', count: 0, targetPrice: null };
  }
  const tail = closedCandles.slice(-24);
  const lastClose = tail[tail.length - 1].close;

  // Descending clean highs above price (target for longs)
  let cleanHighs = 0;
  let highestClean: number | null = null;
  for (let i = tail.length - 3; i >= 1; i -= 1) {
    const isPivotHigh = tail[i].high > tail[i - 1].high && tail[i].high > tail[i + 1].high;
    if (isPivotHigh && tail[i].high > lastClose) {
      const sweptLater = tail.slice(i + 1).some((c) => c.high > tail[i].high);
      if (!sweptLater) {
        cleanHighs += 1;
        highestClean = highestClean === null ? tail[i].high : Math.max(highestClean, tail[i].high);
      }
    }
  }

  // Ascending clean lows below price (target for shorts)
  let cleanLows = 0;
  let lowestClean: number | null = null;
  for (let i = tail.length - 3; i >= 1; i -= 1) {
    const isPivotLow = tail[i].low < tail[i - 1].low && tail[i].low < tail[i + 1].low;
    if (isPivotLow && tail[i].low < lastClose) {
      const sweptLater = tail.slice(i + 1).some((c) => c.low < tail[i].low);
      if (!sweptLater) {
        cleanLows += 1;
        lowestClean = lowestClean === null ? tail[i].low : Math.min(lowestClean, tail[i].low);
      }
    }
  }

  if (cleanHighs >= 2 && cleanHighs >= cleanLows) {
    return { direction: 'bullish', count: cleanHighs, targetPrice: highestClean };
  }
  if (cleanLows >= 2) {
    return { direction: 'bearish', count: cleanLows, targetPrice: lowestClean };
  }
  return { direction: 'none', count: 0, targetPrice: null };
}

/**
 * Full secondary ICT context snapshot strictly on closed candles (non-blocking by default).
 */
export function computeIctContext(
  closedCandles: Candle[],
  fvgs: FairValueGap[],
): IctContextSnapshot {
  if (closedCandles.length < 15) {
    return {
      pdZone: 'equilibrium',
      pdPct: 50,
      rangeHigh: null,
      rangeLow: null,
      equilibrium: null,
      cisd: null,
      ifvg: null,
      lrlr: { direction: 'none', count: 0, targetPrice: null },
      macro: {
        inCautionWindow: false,
        windowLabel: null,
        detail: 'Historial insuficiente para evaluar ventanas macro NY.',
      },
      dataHigh: null,
      dataLow: null,
      smtNote: 'SMT ignorado (sin par correlacionado activo).',
    };
  }

  const lastIdx = closedCandles.length - 1;
  const pd = computePremiumDiscountAtBar(closedCandles, lastIdx, Math.min(48, lastIdx));

  let cisd: 'bullish' | 'bearish' | null = null;
  for (let i = lastIdx; i >= Math.max(14, lastIdx - 5); i -= 1) {
    const found = detectCisdAtBar(closedCandles, i);
    if (found) {
      cisd = found;
      break;
    }
  }

  let ifvg: 'bullish' | 'bearish' | null = null;
  for (let i = lastIdx; i >= Math.max(3, lastIdx - 5); i -= 1) {
    const found = detectIfvgAtBar(closedCandles, fvgs, i);
    if (found) {
      ifvg = found;
      break;
    }
  }

  const lrlr = detectLrlrTarget(closedCandles);
  const macro = evaluateMacroWindowAtBar(closedCandles[lastIdx].time);
  const { dataHigh, dataLow } = findDataHighLow(closedCandles);

  return {
    pdZone: pd.zone,
    pdPct: pd.pct,
    rangeHigh: Number(pd.rangeHigh.toFixed(pd.rangeHigh >= 100 ? 2 : 3)),
    rangeLow: Number(pd.rangeLow.toFixed(pd.rangeLow >= 100 ? 2 : 3)),
    equilibrium: Number(pd.equilibrium.toFixed(pd.equilibrium >= 100 ? 2 : 3)),
    cisd,
    ifvg,
    lrlr: {
      direction: lrlr.direction,
      count: lrlr.count,
      targetPrice:
        lrlr.targetPrice !== null
          ? Number(lrlr.targetPrice.toFixed(lrlr.targetPrice >= 100 ? 2 : 3))
          : null,
    },
    macro,
    dataHigh: dataHigh !== null ? Number(dataHigh.toFixed(dataHigh >= 100 ? 2 : 3)) : null,
    dataLow: dataLow !== null ? Number(dataLow.toFixed(dataLow >= 100 ? 2 : 3)) : null,
    smtNote: 'SMT ignorado (sin par correlacionado activo).',
  };
}
