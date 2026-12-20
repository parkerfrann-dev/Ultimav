import type {
  Candle,
  DxyMacroFilter,
  FairValueGap,
  LiquidityLevel,
  OrderBlock,
  SmcAnalysis,
  StructureEvent,
} from '../types/market';

export function computeAtr(candles: Candle[], period = 14): number {
  if (candles.length < 2) return 0;
  const start = Math.max(1, candles.length - period);
  let sum = 0;
  let count = 0;
  for (let i = start; i < candles.length; i += 1) {
    const prevClose = candles[i - 1].close;
    const c = candles[i];
    const tr = Math.max(
      c.high - c.low,
      Math.abs(c.high - prevClose),
      Math.abs(c.low - prevClose),
    );
    sum += tr;
    count += 1;
  }
  return count > 0 ? sum / count : 0;
}

function detectSwings(candles: Candle[], lookback = 3) {
  const swingsHigh: Array<{ index: number; time: number; price: number }> = [];
  const swingsLow: Array<{ index: number; time: number; price: number }> = [];

  for (let i = lookback; i < candles.length - lookback; i += 1) {
    const current = candles[i];
    let isHigh = true;
    let isLow = true;

    for (let j = i - lookback; j <= i + lookback; j += 1) {
      if (j === i) continue;
      if (candles[j].high >= current.high) isHigh = false;
      if (candles[j].low <= current.low) isLow = false;
      if (!isHigh && !isLow) break;
    }

    if (isHigh) {
      swingsHigh.push({ index: i, time: current.time, price: current.high });
    }
    if (isLow) {
      swingsLow.push({ index: i, time: current.time, price: current.low });
    }
  }

  return { swingsHigh, swingsLow };
}

function detectEqualLevels(
  swings: Array<{ index: number; time: number; price: number }>,
  candles: Candle[],
  type: 'EQH' | 'EQL',
  tolerancePct: number,
): LiquidityLevel[] {
  const clusters: Array<Array<{ index: number; time: number; price: number }>> = [];

  for (const swing of swings) {
    let placed = false;
    for (const cluster of clusters) {
      const avg = cluster.reduce((s, item) => s + item.price, 0) / cluster.length;
      if (Math.abs(swing.price - avg) / avg <= tolerancePct) {
        cluster.push(swing);
        placed = true;
        break;
      }
    }
    if (!placed) {
      clusters.push([swing]);
    }
  }

  const levels: LiquidityLevel[] = [];
  for (const cluster of clusters) {
    if (cluster.length < 2) continue;
    const avgPrice =
      type === 'EQH'
        ? Math.max(...cluster.map((c) => c.price))
        : Math.min(...cluster.map((c) => c.price));
    const lastSwing = cluster[cluster.length - 1];
    const firstSwing = cluster[0];

    let swept = false;
    for (let i = lastSwing.index + 1; i < candles.length; i += 1) {
      if (type === 'EQH' && candles[i].high > avgPrice) {
        swept = true;
        break;
      }
      if (type === 'EQL' && candles[i].low < avgPrice) {
        swept = true;
        break;
      }
    }

    levels.push({
      id: `${type}-${lastSwing.time}`,
      type,
      price: Number(avgPrice.toFixed(2)),
      touches: cluster.length,
      firstTime: firstSwing.time,
      lastTime: lastSwing.time,
      swept,
    });
  }

  // Prefer unswept levels, sorted by recency
  return levels.sort((a, b) => {
    if (a.swept !== b.swept) return a.swept ? 1 : -1;
    return b.lastTime - a.lastTime;
  });
}

function detectFairValueGaps(candles: Candle[]): FairValueGap[] {
  const fvgs: FairValueGap[] = [];
  for (let i = 2; i < candles.length; i += 1) {
    const c1 = candles[i - 2];
    const c3 = candles[i];

    // Bullish FVG: low of candle 3 above high of candle 1
    if (c3.low > c1.high) {
      const top = c3.low;
      const bottom = c1.high;
      const midpoint = (top + bottom) / 2;
      const sizePct = ((top - bottom) / bottom) * 100;
      if (sizePct >= 0.04) {
        let mitigation: FairValueGap['mitigation'] = 'active';
        let mitigatedTime: number | undefined;
        for (let k = i + 1; k < candles.length; k += 1) {
          if (candles[k].low <= midpoint) {
            mitigation = candles[k].low <= bottom ? 'mitigated' : 'partial';
            mitigatedTime = candles[k].time;
            break;
          }
          if (candles[k].low < top) {
            mitigation = 'partial';
          }
        }
        fvgs.push({
          id: `FVG-BULL-${c3.time}`,
          direction: 'bullish',
          top: Number(top.toFixed(2)),
          bottom: Number(bottom.toFixed(2)),
          midpoint: Number(midpoint.toFixed(2)),
          sizePct: Number(sizePct.toFixed(3)),
          time: c3.time,
          barIndex: i,
          mitigation,
          mitigatedTime,
        });
      }
    }

    // Bearish FVG: high of candle 3 below low of candle 1
    if (c3.high < c1.low) {
      const top = c1.low;
      const bottom = c3.high;
      const midpoint = (top + bottom) / 2;
      const sizePct = ((top - bottom) / bottom) * 100;
      if (sizePct >= 0.04) {
        let mitigation: FairValueGap['mitigation'] = 'active';
        let mitigatedTime: number | undefined;
        for (let k = i + 1; k < candles.length; k += 1) {
          if (candles[k].high >= midpoint) {
            mitigation = candles[k].high >= top ? 'mitigated' : 'partial';
            mitigatedTime = candles[k].time;
            break;
          }
          if (candles[k].high > bottom) {
            mitigation = 'partial';
          }
        }
        fvgs.push({
          id: `FVG-BEAR-${c3.time}`,
          direction: 'bearish',
          top: Number(top.toFixed(2)),
          bottom: Number(bottom.toFixed(2)),
          midpoint: Number(midpoint.toFixed(2)),
          sizePct: Number(sizePct.toFixed(3)),
          time: c3.time,
          barIndex: i,
          mitigation,
          mitigatedTime,
        });
      }
    }
  }
  return fvgs;
}

function detectOrderBlocks(candles: Candle[], atr: number): OrderBlock[] {
  const blocks: OrderBlock[] = [];
  if (atr <= 0) return blocks;

  for (let i = 2; i < candles.length - 1; i += 1) {
    const prev = candles[i - 1];
    const imp = candles[i];
    const impBody = Math.abs(imp.close - imp.open);

    if (impBody < atr * 1.35) continue;

    // Bullish OB: last bearish candle before strong bullish impulse
    if (imp.close > imp.open && prev.close < prev.open) {
      const impulsePct = ((imp.close - imp.open) / imp.open) * 100;
      let mitigated = false;
      for (let k = i + 1; k < candles.length; k += 1) {
        if (candles[k].close < prev.low) {
          mitigated = true;
          break;
        }
      }
      blocks.push({
        id: `OB-BULL-${prev.time}`,
        direction: 'bullish',
        top: Number(prev.high.toFixed(2)),
        bottom: Number(prev.low.toFixed(2)),
        time: prev.time,
        barIndex: i - 1,
        impulsePct: Number(impulsePct.toFixed(2)),
        mitigated,
      });
    }

    // Bearish OB: last bullish candle before strong bearish impulse
    if (imp.close < imp.open && prev.close > prev.open) {
      const impulsePct = ((imp.open - imp.close) / imp.open) * 100;
      let mitigated = false;
      for (let k = i + 1; k < candles.length; k += 1) {
        if (candles[k].close > prev.high) {
          mitigated = true;
          break;
        }
      }
      blocks.push({
        id: `OB-BEAR-${prev.time}`,
        direction: 'bearish',
        top: Number(prev.high.toFixed(2)),
        bottom: Number(prev.low.toFixed(2)),
        time: prev.time,
        barIndex: i - 1,
        impulsePct: Number(impulsePct.toFixed(2)),
        mitigated,
      });
    }
  }

  return blocks;
}

function detectStructure(
  candles: Candle[],
  swingsHigh: Array<{ index: number; time: number; price: number }>,
  swingsLow: Array<{ index: number; time: number; price: number }>,
): { events: StructureEvent[]; bias: 'alcista' | 'bajista' | 'rango' } {
  const events: StructureEvent[] = [];
  let trend: 'alcista' | 'bajista' | 'rango' = 'rango';

  let lastHighIdx = -1;
  let lastLowIdx = -1;
  let highBroken = false;
  let lowBroken = false;

  const swingHighMap = new Map(swingsHigh.map((s) => [s.index, s]));
  const swingLowMap = new Map(swingsLow.map((s) => [s.index, s]));

  for (let i = 0; i < candles.length; i += 1) {
    // Confirm swings with 3-bar lag so structure doesn't look ahead
    const confirmIdx = i - 3;
    const confirmedHigh = swingHighMap.get(confirmIdx);
    const confirmedLow = swingLowMap.get(confirmIdx);

    if (confirmedHigh) {
      lastHighIdx = confirmedHigh.index;
      highBroken = false;
    }
    if (confirmedLow) {
      lastLowIdx = confirmedLow.index;
      lowBroken = false;
    }

    const c = candles[i];

    if (lastHighIdx >= 0 && !highBroken && c.close > candles[lastHighIdx].high) {
      const kind: 'BOS' | 'CHoCH' = trend === 'bajista' ? 'CHoCH' : 'BOS';
      events.push({
        id: `${kind}-BULL-${c.time}`,
        kind,
        direction: 'bullish',
        price: Number(candles[lastHighIdx].high.toFixed(2)),
        time: c.time,
        barIndex: i,
      });
      trend = 'alcista';
      highBroken = true;
    } else if (lastLowIdx >= 0 && !lowBroken && c.close < candles[lastLowIdx].low) {
      const kind: 'BOS' | 'CHoCH' = trend === 'alcista' ? 'CHoCH' : 'BOS';
      events.push({
        id: `${kind}-BEAR-${c.time}`,
        kind,
        direction: 'bearish',
        price: Number(candles[lastLowIdx].low.toFixed(2)),
        time: c.time,
        barIndex: i,
      });
      trend = 'bajista';
      lowBroken = true;
    }
  }

  return { events, bias: trend };
}

export function runSmcAnalysis(candles: Candle[]): SmcAnalysis {
  if (candles.length < 20) {
    return {
      bias: 'rango',
      atr: 0,
      swingsHigh: [],
      swingsLow: [],
      liquidity: [],
      fvgs: [],
      orderBlocks: [],
      structure: [],
      lastStructure: null,
    };
  }

  const atr = computeAtr(candles, 14);
  const lastPrice = candles[candles.length - 1].close;
  const atrPct = lastPrice > 0 ? atr / lastPrice : 0.002;
  const eqTolerance = Math.max(0.0012, Math.min(0.0038, atrPct * 0.45));

  const { swingsHigh, swingsLow } = detectSwings(candles, 3);
  const eqh = detectEqualLevels(swingsHigh, candles, 'EQH', eqTolerance);
  const eql = detectEqualLevels(swingsLow, candles, 'EQL', eqTolerance);
  const liquidity = [...eqh.slice(0, 4), ...eql.slice(0, 4)].sort((a, b) => {
    if (a.swept !== b.swept) return a.swept ? 1 : -1;
    return Math.abs(a.price - lastPrice) - Math.abs(b.price - lastPrice);
  });

  const fvgs = detectFairValueGaps(candles);
  const orderBlocks = detectOrderBlocks(candles, atr);
  const { events: structure, bias } = detectStructure(candles, swingsHigh, swingsLow);

  return {
    bias,
    atr: Number(atr.toFixed(2)),
    swingsHigh,
    swingsLow,
    liquidity,
    fvgs,
    orderBlocks,
    structure,
    lastStructure: structure.length > 0 ? structure[structure.length - 1] : null,
  };
}

function pearsonCorrelation(xs: number[], ys: number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 5) return 0;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i += 1) {
    sumX += xs[i];
    sumY += ys[i];
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const denom = Math.sqrt(denX * denY);
  if (denom === 0) return 0;
  return Math.max(-1, Math.min(1, num / denom));
}

function classifyTrend(changePct: number, threshold: number): 'alcista' | 'bajista' | 'lateral' {
  if (changePct > threshold) return 'alcista';
  if (changePct < -threshold) return 'bajista';
  return 'lateral';
}

export function computeDxyMacroFilter(btc: Candle[], dxy: Candle[]): DxyMacroFilter {
  if (btc.length < 15 || dxy.length < 10) {
    return {
      correlation: 0,
      dxyPrice: dxy[dxy.length - 1]?.close ?? 0,
      dxyChangePct: 0,
      btcChangePct: 0,
      dxyTrend: 'lateral',
      btcTrend: 'lateral',
      alignment: 'neutral',
      label: 'Datos insuficientes',
      summary: 'No hay suficientes velas alineadas para evaluar correlación BTC/DXY.',
      alignedBars: 0,
    };
  }

  // Align each DXY bar to nearest BTC bar within a generous window
  const pairs: Array<{ btcClose: number; dxyClose: number }> = [];
  let j = 0;
  for (let i = 0; i < btc.length; i += 1) {
    const bt = btc[i].time;
    while (j < dxy.length - 1 && Math.abs(dxy[j + 1].time - bt) <= Math.abs(dxy[j].time - bt)) {
      j += 1;
    }
    const diff = Math.abs(dxy[j].time - bt);
    if (diff <= 86400 * 2) {
      pairs.push({ btcClose: btc[i].close, dxyClose: dxy[j].close });
    }
  }

  const recentPairs = pairs.slice(-45);
  const btcReturns: number[] = [];
  const dxyReturns: number[] = [];
  for (let i = 1; i < recentPairs.length; i += 1) {
    const bp = recentPairs[i - 1].btcClose;
    const dp = recentPairs[i - 1].dxyClose;
    if (bp > 0 && dp > 0) {
      btcReturns.push((recentPairs[i].btcClose - bp) / bp);
      dxyReturns.push((recentPairs[i].dxyClose - dp) / dp);
    }
  }

  const correlation = Number(pearsonCorrelation(btcReturns, dxyReturns).toFixed(2));

  const lookback = Math.min(20, recentPairs.length - 1, btc.length - 1, dxy.length - 1);
  const btcNow = btc[btc.length - 1].close;
  const btcPrev = btc[btc.length - 1 - Math.max(1, lookback)].close;
  const btcChangePct = btcPrev > 0 ? Number((((btcNow - btcPrev) / btcPrev) * 100).toFixed(2)) : 0;

  const dxyNow = dxy[dxy.length - 1].close;
  const dxyPrev = dxy[dxy.length - 1 - Math.max(1, lookback)].close;
  const dxyChangePct = dxyPrev > 0 ? Number((((dxyNow - dxyPrev) / dxyPrev) * 100).toFixed(2)) : 0;

  const btcTrend = classifyTrend(btcChangePct, 0.25);
  const dxyTrend = classifyTrend(dxyChangePct, 0.08);

  let alignment: DxyMacroFilter['alignment'] = 'neutral';
  let label = 'Neutral / Transición';
  let summary = 'Sin señal extrema entre BTC y DXY; priorizar estructura interna de BTC.';

  if (btcTrend === 'alcista' && dxyTrend === 'bajista') {
    alignment = 'confluencia_alcista';
    label = 'Confluencia Alcista';
    summary = 'BTC expande al alza mientras el DXY cede terreno (correlación inversa saludable).';
  } else if (btcTrend === 'bajista' && dxyTrend === 'alcista') {
    alignment = 'confluencia_bajista';
    label = 'Confluencia Bajista';
    summary = 'DXY fortalecido presiona a BTC a la baja (flujo macro Risk-Off).';
  } else if (btcTrend === 'bajista' && dxyTrend === 'bajista') {
    alignment = 'divergencia_alcista';
    label = 'Divergencia Inversa Alcista';
    summary = 'BTC cae pero el DXY no confirma fuerza: posible barrido de liquidez (EQL) previo a giro alcista.';
  } else if (btcTrend === 'alcista' && dxyTrend === 'alcista') {
    alignment = 'divergencia_bajista';
    label = 'Divergencia Inversa Bajista';
    summary = 'BTC sube pese a un DXY alcista: cautela ante posible distribución o fakeout sobre EQH.';
  }

  return {
    correlation,
    dxyPrice: Number(dxyNow.toFixed(3)),
    dxyChangePct,
    btcChangePct,
    dxyTrend,
    btcTrend,
    alignment,
    label,
    summary,
    alignedBars: recentPairs.length,
  };
}
