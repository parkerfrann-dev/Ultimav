import type {
  AsiaPattern,
  Candle,
  InducementEvent,
  InducementTier,
  KairosAlertState,
  KairosAnalysis,
  KairosDailyLevels,
  KairosScenario,
  KairosTriggerInfo,
  KairosVectorInfo,
  QuantitativeOverlay,
  SessionInfo,
  SmcAnalysis,
} from '../types/market';

function utcDayKey(unixSec: number): string {
  const d = new Date(unixSec * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function roundPx(value: number): number {
  const decimals = value >= 1000 ? 2 : value >= 100 ? 2 : 3;
  return Number(value.toFixed(decimals));
}

function groupByUtcDay(candles: Candle[]): Map<string, Candle[]> {
  const map = new Map<string, Candle[]>();
  for (const c of candles) {
    const key = utcDayKey(c.time);
    const list = map.get(key);
    if (list) list.push(c);
    else map.set(key, [c]);
  }
  return map;
}

/**
 * Classifies how an inducement approaches liquidity (INDUCCIONES-2.pdf p.11 & INDENTIFICAR_INDUCCIONES p.3):
 * 1) VOL/VEL: multiple consecutive candles of the same color driving rapidly into liquidity
 * 2) Miniciclo AMD: small tight compression/channel before sweeping liquidity
 */
export function classifyInducementFormation(
  candles: Candle[],
  endIndex: number,
): 'VOL/VEL' | 'Miniciclo AMD' {
  const start = Math.max(0, endIndex - 4);
  const slice = candles.slice(start, endIndex + 1);
  if (slice.length < 3) return 'VOL/VEL';

  let maxSameColor = 1;
  let cur = 1;
  for (let i = 1; i < slice.length; i += 1) {
    const prevBull = slice[i - 1].close >= slice[i - 1].open;
    const curBull = slice[i].close >= slice[i].open;
    if (prevBull === curBull) {
      cur += 1;
      maxSameColor = Math.max(maxSameColor, cur);
    } else {
      cur = 1;
    }
  }
  return maxSameColor >= 3 ? 'VOL/VEL' : 'Miniciclo AMD';
}

function extractAsiaWindow(mapCandles: Candle[]): {
  latestDayCandles: Candle[];
  prevDayCandles: Candle[];
  asiaCandles: Candle[];
  asiaIsPreviousSession: boolean;
} {
  const dayMap = groupByUtcDay(mapCandles);
  const dayKeys = Array.from(dayMap.keys()).sort();
  const latestDayKey = dayKeys[dayKeys.length - 1];
  const latestDayCandles = dayMap.get(latestDayKey) ?? [];
  const prevDayKey = dayKeys.length >= 2 ? dayKeys[dayKeys.length - 2] : null;
  const prevDayCandles = prevDayKey ? dayMap.get(prevDayKey) ?? [] : [];

  // Asia session: 00:00 - 07:00 UTC
  let asiaCandles = latestDayCandles.filter((c) => new Date(c.time * 1000).getUTCHours() < 7);
  let asiaIsPreviousSession = false;

  if (asiaCandles.length < 3 && prevDayCandles.length > 0) {
    const prevAsia = prevDayCandles.filter((c) => new Date(c.time * 1000).getUTCHours() < 7);
    if (prevAsia.length >= 3) {
      asiaCandles = prevAsia;
      asiaIsPreviousSession = true;
    }
  }

  if (asiaCandles.length < 3) {
    const sliceEnd = Math.max(6, Math.floor(mapCandles.length * 0.28));
    asiaCandles = mapCandles.slice(0, sliceEnd);
    asiaIsPreviousSession = true;
  }

  return { latestDayCandles, prevDayCandles, asiaCandles, asiaIsPreviousSession };
}

/**
 * Extracts Kairos daily cycle reference levels from the map timeframe (M15 / M5).
 */
export function computeKairosLevels(
  mapCandles: Candle[],
  htfSmc: SmcAnalysis,
): KairosDailyLevels {
  if (mapCandles.length === 0) {
    return {
      dailyOpen: null,
      asiaHigh: null,
      asiaLow: null,
      asiaMidline: null,
      asiaIsPreviousSession: false,
      asiaHighSwept: false,
      asiaLowSwept: false,
      frankfurtSweptHigh: false,
      frankfurtSweptLow: false,
      pdh: null,
      pdl: null,
      wh: null,
      wl: null,
      htfEqh: null,
      htfEql: null,
    };
  }

  const { latestDayCandles, prevDayCandles, asiaCandles, asiaIsPreviousSession } =
    extractAsiaWindow(mapCandles);

  const dailyOpen = latestDayCandles.length > 0 ? roundPx(latestDayCandles[0].open) : null;

  const asiaHigh = roundPx(Math.max(...asiaCandles.map((c) => c.high)));
  const asiaLow = roundPx(Math.min(...asiaCandles.map((c) => c.low)));
  const asiaMidline = roundPx((asiaHigh + asiaLow) / 2);

  const asiaEndTime = asiaCandles[asiaCandles.length - 1].time;
  const postAsiaCandles = mapCandles.filter((c) => c.time > asiaEndTime);

  const asiaHighSwept = postAsiaCandles.some((c) => c.high > asiaHigh);
  const asiaLowSwept = postAsiaCandles.some((c) => c.low < asiaLow);

  // Frankfurt window (LIQUIDEZ_DE_ASIA.pdf p.1): primera hora exacta post-Asia (07:00 - 08:00 UTC)
  let frankfurtCandles = latestDayCandles.filter((c) => {
    const d = new Date(c.time * 1000);
    const minOfDay = d.getUTCHours() * 60 + d.getUTCMinutes();
    return minOfDay >= 7 * 60 && minOfDay < 8 * 60;
  });
  if (frankfurtCandles.length === 0 && postAsiaCandles.length > 0) {
    frankfurtCandles = postAsiaCandles.slice(0, Math.min(4, postAsiaCandles.length));
  }

  const frankfurtSweptHigh = frankfurtCandles.some((c) => c.high > asiaHigh);
  const frankfurtSweptLow = frankfurtCandles.some((c) => c.low < asiaLow);

  const pdh =
    prevDayCandles.length > 0
      ? roundPx(Math.max(...prevDayCandles.map((c) => c.high)))
      : roundPx(
          Math.max(...mapCandles.slice(0, Math.floor(mapCandles.length * 0.6)).map((c) => c.high)),
        );
  const pdl =
    prevDayCandles.length > 0
      ? roundPx(Math.min(...prevDayCandles.map((c) => c.low)))
      : roundPx(
          Math.min(...mapCandles.slice(0, Math.floor(mapCandles.length * 0.6)).map((c) => c.low)),
        );

  const wh = roundPx(Math.max(...mapCandles.map((c) => c.high)));
  const wl = roundPx(Math.min(...mapCandles.map((c) => c.low)));

  const htfEqh = htfSmc.liquidity.find((l) => l.type === 'EQH')?.price ?? null;
  const htfEql = htfSmc.liquidity.find((l) => l.type === 'EQL')?.price ?? null;

  return {
    dailyOpen,
    asiaHigh,
    asiaLow,
    asiaMidline,
    asiaIsPreviousSession,
    asiaHighSwept,
    asiaLowSwept,
    frankfurtSweptHigh,
    frankfurtSweptLow,
    pdh,
    pdl,
    wh,
    wl,
    htfEqh,
    htfEql,
  };
}

/**
 * Pauta de Asia (LIQUIDEZ_DE_ASIA.pdf p.1–2):
 * Evaluada sobre el desarrollo interno de la propia sesión de Asia (no con el precio de Londres/NY).
 */
function classifyAsiaPattern(
  levels: KairosDailyLevels,
  asiaCandles: Candle[],
  fallbackPrice: number,
): AsiaPattern {
  const { asiaHigh, asiaLow, asiaMidline, dailyOpen } = levels;
  if (asiaHigh === null || asiaLow === null || asiaMidline === null) {
    return 'Rango';
  }
  const range = asiaHigh - asiaLow;
  if (range <= 0) return 'Rango';

  const asiaOpen = asiaCandles.length > 0 ? asiaCandles[0].open : dailyOpen ?? fallbackPrice;
  const asiaClose = asiaCandles.length > 0 ? asiaCandles[asiaCandles.length - 1].close : fallbackPrice;
  const threshold = range * 0.14;
  if (asiaClose > asiaMidline + threshold && asiaClose > asiaOpen) {
    return 'Alcista';
  }
  if (asiaClose < asiaMidline - threshold && asiaClose < asiaOpen) {
    return 'Bajista';
  }
  return 'Rango';
}

function classifyScenario(
  levels: KairosDailyLevels,
  session: SessionInfo,
  mapSmc: SmcAnalysis,
  lastPrice: number,
): { scenario: KairosScenario; note: string } {
  const { asiaHighSwept, asiaLowSwept, asiaHigh, asiaLow, frankfurtSweptHigh, frankfurtSweptLow } =
    levels;

  if (asiaHighSwept && asiaLowSwept) {
    return {
      scenario: 'Asia Whipsaw / Cycle and Destroy',
      note: 'Ambos extremos de Asia (AH y AL) fueron barridos. Precaución: alta probabilidad de trampas bilaterales.',
    };
  }

  const backInsideHigh = asiaHigh !== null && asiaHighSwept && lastPrice < asiaHigh;
  const backInsideLow = asiaLow !== null && asiaLowSwept && lastPrice > asiaLow;

  if (
    (frankfurtSweptHigh || frankfurtSweptLow || session.id === 'london' || session.id === 'overlap') &&
    (backInsideHigh || backInsideLow)
  ) {
    return {
      scenario: 'London Knockout',
      note: backInsideHigh
        ? 'Barrido de AH seguido de rechazo hacia el rango asiático (reacción esperada en AH/AL, AML o D.O).'
        : 'Barrido de AL seguido de recuperación hacia el rango asiático (reacción esperada en AH/AL, AML o D.O).',
    };
  }

  if ((asiaHighSwept && mapSmc.bias === 'alcista') || (asiaLowSwept && mapSmc.bias === 'bajista')) {
    return {
      scenario: 'Retail Heaven',
      note: asiaHighSwept
        ? 'Ruptura y continuación alcista limpia sobre AH alineada con el sesgo estructural (retest en AH, AML o D.O).'
        : 'Ruptura y continuación bajista limpia bajo AL alineada con el sesgo estructural (retest en AL, AML o D.O).',
    };
  }

  return {
    scenario: 'Consolidación Post-Asia',
    note: 'Ningún extremo de Asia barrido aún; vigilar manipulación de Frankfurt (07–08 UTC) / Londres.',
  };
}

function detectInducements(
  closedMap: Candle[],
  closedExec: Candle[],
  levels: KairosDailyLevels,
  mapSmc: SmcAnalysis,
  execSmc: SmcAnalysis,
): InducementEvent[] {
  const events: InducementEvent[] = [];
  const lastMapIdx = Math.max(0, closedMap.length - 1);
  const lastMapTime = closedMap[lastMapIdx]?.time ?? 0;
  const mapFormation = classifyInducementFormation(closedMap, lastMapIdx);

  // 1) MAYOR (HTF / D / W / M — INDUCCIONES-2.pdf p.4 & INDENTIFICAR_INDUCCIONES p.1)
  const recentMap = closedMap.slice(-16);
  if (levels.pdh !== null && recentMap.some((c) => c.high > levels.pdh!)) {
    events.push({
      id: `IND-MAJ-PDH-${lastMapTime}`,
      tier: 'Mayor',
      formation: mapFormation,
      label: 'Barrido PDH (Diario)',
      price: levels.pdh,
      direction: 'bearish_sweep',
      time: lastMapTime,
      active: true,
    });
  }
  if (levels.pdl !== null && recentMap.some((c) => c.low < levels.pdl!)) {
    events.push({
      id: `IND-MAJ-PDL-${lastMapTime}`,
      tier: 'Mayor',
      formation: mapFormation,
      label: 'Barrido PDL (Diario)',
      price: levels.pdl,
      direction: 'bullish_sweep',
      time: lastMapTime,
      active: true,
    });
  }
  if (levels.wh !== null && recentMap.some((c) => c.high >= levels.wh!)) {
    events.push({
      id: `IND-MAJ-WH-${lastMapTime}`,
      tier: 'Mayor',
      formation: mapFormation,
      label: 'Liquidez WH (Semanal)',
      price: levels.wh,
      direction: 'bearish_sweep',
      time: lastMapTime,
      active: true,
    });
  }
  if (levels.wl !== null && recentMap.some((c) => c.low <= levels.wl!)) {
    events.push({
      id: `IND-MAJ-WL-${lastMapTime}`,
      tier: 'Mayor',
      formation: mapFormation,
      label: 'Liquidez WL (Semanal)',
      price: levels.wl,
      direction: 'bullish_sweep',
      time: lastMapTime,
      active: true,
    });
  }
  if (levels.htfEqh !== null && recentMap.some((c) => c.high > levels.htfEqh!)) {
    events.push({
      id: `IND-MAJ-EQH-${lastMapTime}`,
      tier: 'Mayor',
      formation: mapFormation,
      label: 'Barrido EQH HTF (15M/5M)',
      price: levels.htfEqh,
      direction: 'bearish_sweep',
      time: lastMapTime,
      active: true,
    });
  }
  if (levels.htfEql !== null && recentMap.some((c) => c.low < levels.htfEql!)) {
    events.push({
      id: `IND-MAJ-EQL-${lastMapTime}`,
      tier: 'Mayor',
      formation: mapFormation,
      label: 'Barrido EQL HTF (15M/5M)',
      price: levels.htfEql,
      direction: 'bullish_sweep',
      time: lastMapTime,
      active: true,
    });
  }

  // 2) MEDIUM (Session / Multi-day "LQ to the left" — INDUCCIONES-2.pdf p.4)
  if (levels.asiaHighSwept && levels.asiaHigh !== null) {
    events.push({
      id: `IND-MED-AH-${lastMapTime}`,
      tier: 'Medium',
      formation: mapFormation,
      label: 'Barrido Asia High (AH)',
      price: levels.asiaHigh,
      direction: 'bearish_sweep',
      time: lastMapTime,
      active: true,
    });
  }
  if (levels.asiaLowSwept && levels.asiaLow !== null) {
    events.push({
      id: `IND-MED-AL-${lastMapTime}`,
      tier: 'Medium',
      formation: mapFormation,
      label: 'Barrido Asia Low (AL)',
      price: levels.asiaLow,
      direction: 'bullish_sweep',
      time: lastMapTime,
      active: true,
    });
  }

  // Check explicit "LQ to the left" (older half swing swept by recent candles)
  if (closedMap.length >= 60) {
    const olderSlice = closedMap.slice(0, Math.floor(closedMap.length * 0.55));
    const leftHigh = Math.max(...olderSlice.map((c) => c.high));
    const leftLow = Math.min(...olderSlice.map((c) => c.low));
    const lastBar = closedMap[lastMapIdx];
    if (recentMap.some((c) => c.high > leftHigh) && lastBar.close < leftHigh) {
      events.push({
        id: `IND-MED-LQL-H-${lastMapTime}`,
        tier: 'Medium',
        formation: mapFormation,
        label: 'LQ a la izquierda (Alto)',
        price: roundPx(leftHigh),
        direction: 'bearish_sweep',
        time: lastMapTime,
        active: true,
      });
    }
    if (recentMap.some((c) => c.low < leftLow) && lastBar.close > leftLow) {
      events.push({
        id: `IND-MED-LQL-L-${lastMapTime}`,
        tier: 'Medium',
        formation: mapFormation,
        label: 'LQ a la izquierda (Bajo)',
        price: roundPx(leftLow),
        direction: 'bullish_sweep',
        time: lastMapTime,
        active: true,
      });
    }
  }

  for (const liq of mapSmc.liquidity.slice(0, 2)) {
    if (liq.swept) {
      events.push({
        id: `IND-MED-${liq.id}`,
        tier: 'Medium',
        formation: mapFormation,
        label: `Sesión ${liq.type} barrido`,
        price: liq.price,
        direction: liq.type === 'EQL' ? 'bullish_sweep' : 'bearish_sweep',
        time: liq.lastTime,
        active: true,
      });
    }
  }

  // 3) MINOR (LTF internal structure — M1/M3 and partial M5)
  const lastExecIdx = Math.max(0, closedExec.length - 1);
  const lastExecTime = closedExec[lastExecIdx]?.time ?? 0;
  const execFormation = classifyInducementFormation(closedExec, lastExecIdx);
  for (const liq of execSmc.liquidity.slice(0, 2)) {
    if (liq.swept) {
      events.push({
        id: `IND-MIN-${liq.id}`,
        tier: 'Minor',
        formation: execFormation,
        label: `LTF ${liq.type} barrido`,
        price: liq.price,
        direction: liq.type === 'EQL' ? 'bullish_sweep' : 'bearish_sweep',
        time: lastExecTime,
        active: true,
      });
    }
  }

  const order: Record<InducementTier, number> = { Mayor: 0, Medium: 1, Minor: 2 };
  return events.sort((a, b) => order[a.tier] - order[b.tier]);
}

function detectVectorImpulse(
  closedExec: Candle[],
  quant: QuantitativeOverlay,
  atr: number,
): KairosVectorInfo {
  if (closedExec.length < 5) {
    return {
      detected: false,
      direction: 'none',
      consecutiveBars: 0,
      maxRvol: 1,
      prioritizeS2d: false,
      note: 'Velas insuficientes para detectar impulso Vector.',
    };
  }

  const tail = closedExec.slice(-6);
  const volTail = quant.volumeSeries.slice(-7, -1);
  let streakDir: 'bullish' | 'bearish' | 'none' = 'none';
  let streak = 0;

  for (let i = tail.length - 1; i >= 0; i -= 1) {
    const c = tail[i];
    const dir = c.close >= c.open ? 'bullish' : 'bearish';
    if (streakDir === 'none') {
      streakDir = dir;
      streak = 1;
    } else if (dir === streakDir) {
      streak += 1;
    } else {
      break;
    }
  }

  const maxRvol = volTail.slice(-streak).reduce((m, v) => Math.max(m, v.rvol), 1);
  const moveSize =
    streak >= 3
      ? Math.abs(tail[tail.length - 1].close - tail[tail.length - streak].open)
      : 0;
  const detected =
    streak >= 3 && (maxRvol >= 1.45 || (atr > 0 && moveSize >= atr * 2.1));

  if (detected) {
    return {
      detected: true,
      direction: streakDir,
      consecutiveBars: streak,
      maxRvol: Number(maxRvol.toFixed(2)),
      prioritizeS2d: true,
      note: `Vector ${streakDir === 'bullish' ? 'alcista' : 'bajista'} (${streak}v, RVOL ${maxRvol.toFixed(2)}x): no esperar al extremo; priorizar zona S2D / transición LTF.`,
    };
  }

  return {
    detected: false,
    direction: 'none',
    consecutiveBars: streak,
    maxRvol: Number(maxRvol.toFixed(2)),
    prioritizeS2d: false,
    note: 'Sin impulso Vector en V activo.',
  };
}

/**
 * Timing del Pullback (CLASE_1 p.7):
 * - Uptrend: buy pullback ONLY IF price tapped Supply before returning to Demand
 * - Downtrend: sell pullback ONLY IF price tapped Demand before returning to Supply
 */
export function evaluatePullbackTiming(
  closedMap: Candle[],
  mapSmc: SmcAnalysis,
): { ok: boolean; note: string } {
  if (closedMap.length < 15) {
    return { ok: false, note: 'Historial corto para validar Timing del Pullback.' };
  }
  const recent = closedMap.slice(-18);

  if (mapSmc.bias === 'alcista') {
    const supplyZones = mapSmc.orderBlocks.filter((o) => o.direction === 'bearish');
    const demandZones = mapSmc.orderBlocks.filter((o) => o.direction === 'bullish');
    const tappedSupply = supplyZones.some((sz) => recent.some((c) => c.high >= sz.bottom));
    const latestDemand = demandZones[demandZones.length - 1];
    const returnedToDemand = latestDemand
      ? recent[recent.length - 1].low <= latestDemand.top * 1.002
      : true;

    if (tappedSupply && returnedToDemand) {
      return { ok: true, note: 'OK: el precio tocó oferta antes de retornar a demanda.' };
    }
    if (!tappedSupply) {
      return { ok: false, note: 'NO: aún no tocó oferta previa al retroceso hacia demanda.' };
    }
    return { ok: false, note: 'En camino: ya tocó oferta; esperando retorno limpio a demanda.' };
  }

  if (mapSmc.bias === 'bajista') {
    const demandZones = mapSmc.orderBlocks.filter((o) => o.direction === 'bullish');
    const supplyZones = mapSmc.orderBlocks.filter((o) => o.direction === 'bearish');
    const tappedDemand = demandZones.some((dz) => recent.some((c) => c.low <= dz.top));
    const latestSupply = supplyZones[supplyZones.length - 1];
    const returnedToSupply = latestSupply
      ? recent[recent.length - 1].high >= latestSupply.bottom * 0.998
      : true;

    if (tappedDemand && returnedToSupply) {
      return { ok: true, note: 'OK: el precio tocó demanda antes de retornar a oferta.' };
    }
    if (!tappedDemand) {
      return { ok: false, note: 'NO: aún no tocó demanda previa al retroceso hacia oferta.' };
    }
    return { ok: false, note: 'En camino: ya tocó demanda; esperando retorno limpio a oferta.' };
  }

  return { ok: false, note: 'Estructura en rango; esperar dirección clara para Timing.' };
}

export interface PdfCandlePatternMatch {
  mode: 'CANDLE_CLOSE' | 'ZONE_CLOSE';
  direction: 'long' | 'short';
  entryPrice: number;
  stopLoss: number;
  rejectionLabel: 'Pinbar' | 'Doji' | 'Rechazo';
  imbalanceTop: number;
  imbalanceBottom: number;
  imbalancePct: number;
  detail: string;
}

/**
 * Shared pattern evaluator directly implementing CLASE_1 p.13–16:
 * - Candle 0 (prev reference): establishes horizontal liquidity level
 * - Candle 1 (rejection): sweeps liquidity and closes with valid rejection (Pinbar / Doji / strong wick)
 *   Rejects engulfing without prior rejection or engulfing with tiny imbalance ("Env. poco deseq.")
 * - Candle 2 (engulfing + imbalance): engulfs candle 1 leaving clear FVG/imbalance
 * - Candle 3 (confirmation bar at `idx`):
 *     * If it closes/mitigates back across the imbalance -> CANDLE_CLOSE
 *     * Otherwise (imbalance left unclosed or liquidity built prior to zone) -> ZONE_CLOSE
 */
export function detectPdfCandlePatternAtBar(
  candles: Candle[],
  idx: number,
  atr: number,
): PdfCandlePatternMatch | null {
  if (idx < 6 || idx >= candles.length) return null;

  const refLookback = candles.slice(Math.max(0, idx - 12), idx - 2);
  const c1 = candles[idx - 2]; // rejection candle
  const c2 = candles[idx - 1]; // engulfing + imbalance candle
  const c3 = candles[idx];     // 3rd candle closing imbalance (or leaving zone open)

  const c1Range = Math.max(1e-9, c1.high - c1.low);
  const c1Body = Math.abs(c1.close - c1.open);
  const lowerWick = Math.min(c1.open, c1.close) - c1.low;
  const upperWick = c1.high - Math.max(c1.open, c1.close);
  const isDoji = c1Body / c1Range <= 0.22 && (lowerWick / c1Range >= 0.3 || upperWick / c1Range >= 0.3);

  const minImb = atr > 0 ? atr * 0.14 : c2.close * 0.0004;

  // --- BULLISH (Long): sweep below prior low + rejection + bullish engulfing with imbalance ---
  const priorLow = Math.min(...refLookback.map((c) => c.low));
  const bullSweep = c1.low < priorLow && c1.close >= priorLow * 0.9992;
  const bullRejectionValid = lowerWick / c1Range >= 0.38 || (isDoji && lowerWick >= upperWick * 0.9);
  const bullEngulf = c2.close > c2.open && c2.close > c1.high;
  const bullImbSize = c2.close - c1.high;
  const hasRealBullImb = bullImbSize >= minImb;

  if (bullSweep && bullRejectionValid && bullEngulf && hasRealBullImb) {
    const rejectionLabel = isDoji ? 'Doji' : lowerWick / c1Range >= 0.55 ? 'Pinbar' : 'Rechazo';
    const imbBottom = c1.high;
    const imbTop = c2.high;
    const imbMid = (imbBottom + imbTop) / 2;
    const closedImbalance = c3.low <= imbTop && c3.close >= imbBottom && c3.close > c3.open;
    const builtLiquidityBeforeZone =
      Math.abs(c3.low - c2.low) / Math.max(1e-9, c2.high - c2.low) > 0.35 && !closedImbalance;

    if (closedImbalance && !builtLiquidityBeforeZone) {
      return {
        mode: 'CANDLE_CLOSE',
        direction: 'long',
        entryPrice: c3.close,
        stopLoss: Math.min(c1.low, c2.low),
        rejectionLabel,
        imbalanceTop: imbTop,
        imbalanceBottom: imbBottom,
        imbalancePct: Number(((bullImbSize / Math.max(1e-9, c2.close)) * 100).toFixed(3)),
        detail: `Barrido bajista + ${rejectionLabel} + envolvente con desequilibrio cerrado por 3.ª vela.`,
      };
    }

    return {
      mode: 'ZONE_CLOSE',
      direction: 'long',
      entryPrice: imbMid,
      stopLoss: Math.min(c1.low, c2.low),
      rejectionLabel,
      imbalanceTop: imbTop,
      imbalanceBottom: imbBottom,
      imbalancePct: Number(((bullImbSize / Math.max(1e-9, c2.close)) * 100).toFixed(3)),
      detail: `Cierre de vela descartado (desequilibrio abierto o liquidez previa): entrada por Cierre de Zona (${rejectionLabel}).`,
    };
  }

  // --- BEARISH (Short): sweep above prior high + rejection + bearish engulfing with imbalance ---
  const priorHigh = Math.max(...refLookback.map((c) => c.high));
  const bearSweep = c1.high > priorHigh && c1.close <= priorHigh * 1.0008;
  const bearRejectionValid = upperWick / c1Range >= 0.38 || (isDoji && upperWick >= lowerWick * 0.9);
  const bearEngulf = c2.close < c2.open && c2.close < c1.low;
  const bearImbSize = c1.low - c2.close;
  const hasRealBearImb = bearImbSize >= minImb;

  if (bearSweep && bearRejectionValid && bearEngulf && hasRealBearImb) {
    const rejectionLabel = isDoji ? 'Doji' : upperWick / c1Range >= 0.55 ? 'Pinbar' : 'Rechazo';
    const imbTop = c1.low;
    const imbBottom = c2.low;
    const imbMid = (imbBottom + imbTop) / 2;
    const closedImbalance = c3.high >= imbBottom && c3.close <= imbTop && c3.close < c3.open;
    const builtLiquidityBeforeZone =
      Math.abs(c2.high - c3.high) / Math.max(1e-9, c2.high - c2.low) > 0.35 && !closedImbalance;

    if (closedImbalance && !builtLiquidityBeforeZone) {
      return {
        mode: 'CANDLE_CLOSE',
        direction: 'short',
        entryPrice: c3.close,
        stopLoss: Math.max(c1.high, c2.high),
        rejectionLabel,
        imbalanceTop: imbTop,
        imbalanceBottom: imbBottom,
        imbalancePct: Number(((bearImbSize / Math.max(1e-9, c2.close)) * 100).toFixed(3)),
        detail: `Barrido alcista + ${rejectionLabel} + envolvente bajista con desequilibrio cerrado por 3.ª vela.`,
      };
    }

    return {
      mode: 'ZONE_CLOSE',
      direction: 'short',
      entryPrice: imbMid,
      stopLoss: Math.max(c1.high, c2.high),
      rejectionLabel,
      imbalanceTop: imbTop,
      imbalanceBottom: imbBottom,
      imbalancePct: Number(((bearImbSize / Math.max(1e-9, c2.close)) * 100).toFixed(3)),
      detail: `Cierre de vela descartado (desequilibrio abierto o liquidez previa): entrada por Cierre de Zona (${rejectionLabel}).`,
    };
  }

  return null;
}

/**
 * Detects Kairos' 3 execution triggers strictly on closed candles:
 * 1) Cierre de Vela (CLASE_1 p.14)
 * 2) Cierre de Zona (CLASE_1 p.14–16)
 * 3) Transición (slow compression + internal CHoCH/BOS + pullback to POI)
 */
function detectKairosTrigger(
  closedExec: Candle[],
  execSmc: SmcAnalysis,
): KairosTriggerInfo {
  const none: KairosTriggerInfo = {
    kind: 'Ninguno',
    direction: 'none',
    confirmed: false,
    candleTime: closedExec[closedExec.length - 1]?.time ?? null,
    poiId: 'none',
    poiLabel: 'Sin POI disparado',
    detail: 'Esperando confirmación en cierre de vela.',
  };

  if (closedExec.length < 10) return none;
  const lastIdx = closedExec.length - 1;
  const c3 = closedExec[lastIdx];

  // 1) & 2) PDF Pattern: CANDLE_CLOSE or ZONE_CLOSE
  const patternMatch = detectPdfCandlePatternAtBar(closedExec, lastIdx, execSmc.atr);
  if (patternMatch) {
    return {
      kind: patternMatch.mode === 'CANDLE_CLOSE' ? 'Cierre de Vela' : 'Cierre de Zona',
      direction: patternMatch.direction,
      confirmed: true,
      candleTime: c3.time,
      poiId: `${patternMatch.mode === 'CANDLE_CLOSE' ? 'CV' : 'CZ'}-${patternMatch.direction.toUpperCase()}-${c3.time}`,
      poiLabel: `${patternMatch.rejectionLabel} ${roundPx(patternMatch.entryPrice)}`,
      detail: patternMatch.detail,
    };
  }

  // Fallback Cierre de Zona check: swept prior liquidity before active OB + firm close outside zone
  const recentLiq = execSmc.liquidity.slice(0, 4);
  const activeObs = execSmc.orderBlocks.filter((o) => !o.mitigated).slice(-3).reverse();
  const c2 = closedExec[lastIdx - 1];
  for (const ob of activeObs) {
    if (ob.direction === 'bullish') {
      const priorLiqSwept = recentLiq.some(
        (l) =>
          l.type === 'EQL' &&
          l.swept &&
          l.price >= ob.bottom * 0.998 &&
          l.price <= ob.top * 1.004,
      );
      const tappedAndClosedOut =
        (c2.low <= ob.top || c3.low <= ob.top) && c3.close > ob.top && c3.close > c3.open;
      if (priorLiqSwept && tappedAndClosedOut) {
        return {
          kind: 'Cierre de Zona',
          direction: 'long',
          confirmed: true,
          candleTime: c3.time,
          poiId: ob.id,
          poiLabel: `OB Demanda ${roundPx(ob.bottom)}–${roundPx(ob.top)}`,
          detail: 'Liquidez previa barrida antes del OB demanda y cierre firme por encima de la zona.',
        };
      }
    } else {
      const priorLiqSwept = recentLiq.some(
        (l) =>
          l.type === 'EQH' &&
          l.swept &&
          l.price <= ob.top * 1.002 &&
          l.price >= ob.bottom * 0.996,
      );
      const tappedAndClosedOut =
        (c2.high >= ob.bottom || c3.high >= ob.bottom) && c3.close < ob.bottom && c3.close < c3.open;
      if (priorLiqSwept && tappedAndClosedOut) {
        return {
          kind: 'Cierre de Zona',
          direction: 'short',
          confirmed: true,
          candleTime: c3.time,
          poiId: ob.id,
          poiLabel: `OB Oferta ${roundPx(ob.bottom)}–${roundPx(ob.top)}`,
          detail: 'Liquidez previa barrida antes del OB oferta y cierre firme por debajo de la zona.',
        };
      }
    }
  }

  // 3) Transición (slow compression + internal CHoCH/BOS + pullback to POI)
  const lastStruct = execSmc.lastStructure;
  if (lastStruct && lastIdx - lastStruct.barIndex <= 10) {
    const dir: 'long' | 'short' = lastStruct.direction === 'bullish' ? 'long' : 'short';
    const matchingFvg = [...execSmc.fvgs]
      .reverse()
      .find((f) => f.direction === lastStruct.direction && f.mitigation !== 'mitigated');
    const inPullback = matchingFvg
      ? dir === 'long'
        ? c3.low <= matchingFvg.top * 1.002 && c3.close >= matchingFvg.bottom
        : c3.high >= matchingFvg.bottom * 0.998 && c3.close <= matchingFvg.top
      : lastStruct.kind === 'CHoCH';

    if (inPullback) {
      return {
        kind: 'Transición',
        direction: dir,
        confirmed: true,
        candleTime: c3.time,
        poiId: matchingFvg?.id ?? lastStruct.id,
        poiLabel: matchingFvg
          ? `FVG ${roundPx(matchingFvg.bottom)}–${roundPx(matchingFvg.top)}`
          : `${lastStruct.kind} ${roundPx(lastStruct.price)}`,
        detail: `${lastStruct.kind} interno ${dir === 'long' ? 'alcista' : 'bajista'} con retroceso al POI al cierre.`,
      };
    }
  }

  return none;
}

/**
 * Full Kairos TRADING framework analysis operating strictly on closed candles.
 */
export function runKairosAnalysis(params: {
  mapCandles: Candle[];
  execCandles: Candle[];
  mapSmc: SmcAnalysis;
  execSmc: SmcAnalysis;
  execQuant: QuantitativeOverlay;
  session: SessionInfo;
}): KairosAnalysis {
  const { mapCandles, execCandles, mapSmc, execSmc, execQuant, session } = params;

  // Exclude live forming bar so triggers & Discord alerts fire ONLY on closed candles
  const closedMap = mapCandles.length > 25 ? mapCandles.slice(0, -1) : mapCandles;
  const closedExec = execCandles.length > 25 ? execCandles.slice(0, -1) : execCandles;

  const levels = computeKairosLevels(closedMap, mapSmc);
  const { asiaCandles } = closedMap.length > 0 ? extractAsiaWindow(closedMap) : { asiaCandles: [] };
  const lastPrice =
    closedExec[closedExec.length - 1]?.close ?? closedMap[closedMap.length - 1]?.close ?? 0;
  const asiaPattern = classifyAsiaPattern(levels, asiaCandles, lastPrice);
  const { scenario, note: scenarioNote } = classifyScenario(levels, session, mapSmc, lastPrice);
  const inducements = detectInducements(closedMap, closedExec, levels, mapSmc, execSmc);
  const dominantInducementTier = inducements[0]?.tier ?? 'Ninguno';
  const vector = detectVectorImpulse(closedExec, execQuant, execSmc.atr);
  const timing = evaluatePullbackTiming(closedMap, mapSmc);
  const trigger = detectKairosTrigger(closedExec, execSmc);

  // HTF Block rule (CLASE_1 p.10-11 & INDUCCIONES-2):
  // A daily/weekly/HTF inducement cannot be stopped by an LTF counter-trend zone.
  const mayorInducement = inducements.find((e) => e.tier === 'Mayor');
  let htfBlocked = false;
  let htfBlockReason: string | null = null;
  if (mayorInducement && trigger.confirmed) {
    const isCounterLong = mayorInducement.direction === 'bearish_sweep' && trigger.direction === 'long';
    const isCounterShort = mayorInducement.direction === 'bullish_sweep' && trigger.direction === 'short';
    if (isCounterLong) {
      htfBlocked = true;
      htfBlockReason = `Bloqueado: ${mayorInducement.label} invalida compras LTF contra-flujo.`;
    } else if (isCounterShort) {
      htfBlocked = true;
      htfBlockReason = `Bloqueado: ${mayorInducement.label} invalida ventas LTF contra-flujo.`;
    }
  }

  // Semáforo de estado Kairos
  const isWhipsaw = scenario === 'Asia Whipsaw / Cycle and Destroy';
  let alertState: KairosAlertState = 'WATCH';
  let actionShort = 'Monitorear reacción en zona y esperar cierre de vela confirmado.';

  if (htfBlocked) {
    alertState = 'BLOCKED';
    actionShort = htfBlockReason || 'Entrada bloqueada por inducement Mayor HTF.';
  } else if (isWhipsaw) {
    alertState = 'CAUTION';
    actionShort = 'Precaución por Asia Whipsaw: reducir riesgo o esperar nueva estructura clara.';
  } else if (
    trigger.confirmed &&
    (execQuant.currentRvol >= 1.25 || execQuant.recentSpikes >= 1 || vector.detected) &&
    (timing.ok || vector.prioritizeS2d)
  ) {
    alertState = 'READY';
    actionShort = `${trigger.direction === 'long' ? 'Buscar LONG' : 'Buscar SHORT'} en ${trigger.poiLabel} (${trigger.kind}${vector.prioritizeS2d ? ' · S2D' : ''}).`;
  } else if (trigger.confirmed) {
    alertState = 'WATCH';
    actionShort = `Gatillo ${trigger.kind} detectado; confirmar volumen RVOL/RSI y Timing.`;
  }

  return {
    levels,
    asiaPattern,
    scenario,
    scenarioNote,
    inducements,
    dominantInducementTier,
    htfBlocked,
    htfBlockReason,
    pullbackTimingOk: timing.ok,
    pullbackTimingNote: timing.note,
    vector,
    trigger,
    alertState,
    actionShort,
    lastClosedCandleTime: closedExec[closedExec.length - 1]?.time ?? null,
  };
}
