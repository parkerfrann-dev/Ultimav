import type { Candle, Timeframe } from '../types/market';

const INTERVAL_SECONDS: Record<Timeframe, number> = {
  '1m': 60,
  '3m': 180,
  '5m': 300,
  '15m': 900,
  '1h': 3600,
  '4h': 14400,
  '1d': 86400,
};

function createSeededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/**
 * Generates realistic, inversely correlated BTCUSDT and DXY candle series
 * when live market endpoints are unavailable (CORS / network block).
 */
export function generateSimulatedPair(
  interval: Timeframe,
  count = 220,
  startPrice = 94200,
): { btc: Candle[]; dxy: Candle[] } {
  const stepSec = INTERVAL_SECONDS[interval];
  const nowSec = Math.floor(Date.now() / 1000);
  const endSec = Math.floor(nowSec / stepSec) * stepSec;
  const seed = Math.floor(endSec / (stepSec * 6)) + stepSec + Math.round(startPrice);
  const rand = createSeededRandom(seed);

  const volScale =
    interval === '1m'
      ? 0.0011
      : interval === '3m'
        ? 0.0017
        : interval === '5m'
          ? 0.0022
          : interval === '15m'
            ? 0.0038
            : interval === '1h'
              ? 0.0075
              : interval === '4h'
                ? 0.0135
                : 0.026;

  let btcPrice = startPrice;
  let dxyPrice = 104.35;

  const btc: Candle[] = [];
  const dxy: Candle[] = [];

  for (let i = 0; i < count; i += 1) {
    const time = endSec - (count - 1 - i) * stepSec;

    // Structured institutional wave + occasional displacement impulse + EQH/EQL shelves
    const wave =
      Math.sin(i / 18) * volScale * 0.45 +
      Math.cos(i / 43) * volScale * 0.3;
    const isDisplacement = i % 37 === 12 || i % 37 === 13;
    const impulseDir = Math.sin(i / 25) >= 0 ? 1 : -1;
    const noise = (rand() - 0.5) * 2 * volScale;
    const shock = isDisplacement ? impulseDir * volScale * 2.15 : 0;

    // Build deliberate Equal Highs / Lows shelves periodically
    const btcDeltaPct = wave + noise + shock;
    const open = btcPrice;
    const close = open * (1 + btcDeltaPct);
    const wickScale = Math.abs(btcDeltaPct) * (0.4 + rand() * 0.6) + volScale * 0.35;
    const high = Math.max(open, close) * (1 + wickScale * (0.45 + rand() * 0.65));
    const low = Math.min(open, close) * (1 - wickScale * (0.45 + rand() * 0.65));
    const volume = (450 + rand() * 900) * (isDisplacement ? 2.6 : 1);

    btc.push({
      time,
      open: Number(open.toFixed(2)),
      high: Number(high.toFixed(2)),
      low: Number(low.toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: Number(volume.toFixed(2)),
    });
    btcPrice = close;

    // DXY moves inversely ~72% of the time with an intentional SMT divergence near recent bars
    const isDivergenceZone = i >= count - 18 && i < count - 6;
    const dxySign = isDivergenceZone ? 0.35 : -0.82;
    const dxyNoise = (rand() - 0.5) * 0.0014;
    const dxyDeltaPct = btcDeltaPct * 0.14 * dxySign + dxyNoise;
    const dOpen = dxyPrice;
    const dClose = dOpen * (1 + dxyDeltaPct);
    const dWick = Math.abs(dxyDeltaPct) * 0.55 + 0.00055;
    const dHigh = Math.max(dOpen, dClose) * (1 + dWick * (0.5 + rand() * 0.5));
    const dLow = Math.min(dOpen, dClose) * (1 - dWick * (0.5 + rand() * 0.5));

    dxy.push({
      time,
      open: Number(dOpen.toFixed(4)),
      high: Number(dHigh.toFixed(4)),
      low: Number(dLow.toFixed(4)),
      close: Number(dClose.toFixed(4)),
      volume: 0,
    });
    dxyPrice = dClose;
  }

  return { btc, dxy };
}
