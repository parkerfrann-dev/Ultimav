import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeExponentialBackoffMs,
  computeVolumeProfileLevels,
  DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG,
  evaluateOrderFlowConfirmation,
  executeWithExponentialBackoff,
  sanitizeOrderFlowSoftFilterConfig,
  validateOrderFlowContext,
} from '../src/lib/orderFlowSoftFilter.ts';
import { computeTechnicalBaseSnapshot } from '../src/lib/indicators.ts';
import { buildOrderFlowSignalSummary } from '../src/lib/orderFlowEngine.ts';
import { evaluateEntryConfirmations } from '../src/lib/entryConfirmations.ts';
import { runKairosBacktest } from '../src/lib/backtest.ts';
import { runSmcAnalysis } from '../src/lib/smc.ts';
import type {
  Candle,
  OrderFlowFootprintBar,
  OrderFlowTapeTrade,
} from '../src/types/market';

function makeCandles(count = 40, startPrice = 84000, step = 15): Candle[] {
  const baseTime = 1_740_000_000;
  const candles: Candle[] = [];
  let px = startPrice;
  for (let i = 0; i < count; i += 1) {
    const open = px;
    const wave = i % 5 === 0 ? -step * 1.4 : step;
    const close = Number((open + wave).toFixed(2));
    const high = Number((Math.max(open, close) + Math.abs(step) * 0.6).toFixed(2));
    const low = Number((Math.min(open, close) - Math.abs(step) * 0.6).toFixed(2));
    candles.push({
      time: baseTime + i * 60,
      open,
      high,
      low,
      close,
      volume: 100 + (i % 7) * 18,
    });
    px = close;
  }
  return candles;
}

test('FALLBACK_MODE: never freezes or skips when footprint, tape, and DOM are missing (Deriv BTC)', () => {
  const candles = makeCandles(35);
  const res = evaluateOrderFlowConfirmation({
    signal_id: 'DERIV-BTC-M1-001',
    symbol: 'cryBTCUSD',
    timeframe: '1m',
    direction: 'long',
    smc_valid: true,
    technical_base: {
      ema15: 84200,
      ema50: 84050,
      rsi14: 48,
      atr: 45,
      atr_stop_distance: 135,
      breakeven_ready: true,
      has_liquidity_sweep: true,
      in_order_block: true,
    },
    candles,
    in_ob_or_liquidity_zone: true,
    feed_available: false,
    is_synthetic_or_simulated: false,
  });

  assert.equal(res.mode, 'FALLBACK_MODE');
  assert.equal(res.fallback_used, true);
  assert.equal(res.smc_valid, true);
  assert.equal(res.decision, 'full');
  assert.equal(res.size_multiplier, 1);
  assert.ok(res.orderflow_score >= 45 && res.orderflow_score <= 78);
  assert.equal(res.optional_hooks_applied.vwap_active, false);
  assert.equal(res.optional_hooks_applied.gamma_active, false);
  assert.equal(res.audit.signal_id, 'DERIV-BTC-M1-001');
  assert.equal(res.audit.fallback_used, true);
  assert.equal(res.audit.smc_valid, true);
});

test('FALLBACK_MODE: simulated/synthetic feed reduces size (0.65x) without rejecting valid technical base', () => {
  const candles = makeCandles(30);
  const res = evaluateOrderFlowConfirmation({
    signal_id: 'SIM-002',
    symbol: 'cryBTCUSD',
    timeframe: '1m',
    direction: 'short',
    smc_valid: true,
    candles,
    is_synthetic_or_simulated: true,
  });

  assert.equal(res.mode, 'FALLBACK_MODE');
  assert.equal(res.fallback_used, true);
  assert.equal(res.decision, 'reduced');
  assert.equal(res.size_multiplier, 0.65);
});

test('Technical base invalidation: smc_valid=false returns skip even in FALLBACK_MODE', () => {
  const candles = makeCandles(25);
  const res = evaluateOrderFlowConfirmation({
    signal_id: 'BAD-SMC-003',
    symbol: 'cryBTCUSD',
    timeframe: '3m',
    direction: 'long',
    smc_valid: false,
    candles,
    feed_available: false,
  });

  assert.equal(res.decision, 'skip');
  assert.equal(res.size_multiplier, 0);
  assert.equal(res.audit.smc_valid, false);
});

test('Schema validation safely strips malformed candles and ticks without throwing', () => {
  const candles = makeCandles(10);
  const validation = validateOrderFlowContext({
    signal_id: 'MALFORMED-004',
    symbol: 'BTCUSDT',
    timeframe: '1m',
    direction: 'long',
    smc_valid: true,
    candles: [
      ...candles,
      { time: NaN, open: -5, high: 10, low: 5, close: 7, volume: 100 },
      { time: 1740009000, open: 100, high: 105, low: 95, close: Infinity, volume: 10 },
    ],
    tape_trades: [
      { timeMs: 1000, price: 84000, qty: 2, side: 'buy' },
      { timeMs: 1100, price: 84000, qty: -10, side: 'sell' },
      { timeMs: NaN, price: 84000, qty: 5, side: 'buy' },
    ],
  });

  assert.equal(validation.context.candles.length, 10);
  assert.equal(validation.context.tape_trades?.length, 1);
  assert.ok(validation.warnings.length >= 2);
});

test('Active Flow confirmation: aligned Absorption + Aggression + Exhaustion + Balance returns full (score >= 62)', () => {
  const candles = makeCandles(36, 84000, 12);
  // Make prior high-volume bearish impulse followed by decaying pull-back candles near support
  const n = candles.length;
  for (let i = n - 10; i < n - 4; i += 1) {
    candles[i].volume = 500;
  }
  for (let i = n - 4; i < n; i += 1) {
    candles[i].volume = 120 - (i - (n - 4)) * 20; // decaying volume
    candles[i].low = 83950 - (i - (n - 4)) * 5;
  }
  const lastPrice = candles[n - 1].close;
  const nowMs = candles[n - 1].time * 1000;

  const footprint: OrderFlowFootprintBar[] = [
    { time: candles[n - 4].time, buyVolume: 80, sellVolume: 190 },
    { time: candles[n - 3].time, buyVolume: 95, sellVolume: 160 },
    { time: candles[n - 2].time, buyVolume: 170, sellVolume: 90 },
    { time: candles[n - 1].time, buyVolume: 260, sellVolume: 85 }, // positive delta shift + imbalance
  ];

  const tape: OrderFlowTapeTrade[] = [
    { timeMs: nowMs - 18000, price: lastPrice - 15, qty: 1.0, side: 'sell' },
    { timeMs: nowMs - 12000, price: lastPrice - 18, qty: 1.2, side: 'buy' },
    { timeMs: nowMs - 3000, price: lastPrice - 10, qty: 4.5, side: 'buy' },
    { timeMs: nowMs - 2000, price: lastPrice + 5, qty: 5.5, side: 'buy' },
    { timeMs: nowMs - 1000, price: lastPrice + 25, qty: 6.0, side: 'buy' },
  ];

  const res = evaluateOrderFlowConfirmation({
    signal_id: 'ACTIVE-BULL-005',
    symbol: 'BTCUSDT',
    timeframe: '1m',
    direction: 'long',
    smc_valid: true,
    candles,
    in_ob_or_liquidity_zone: true,
    feed_available: true,
    is_synthetic_or_simulated: false,
    footprint_bars: footprint,
    tape_trades: tape,
    depth_bids: [
      { price: lastPrice - 1, qty: 25 },
      { price: lastPrice - 2, qty: 20 },
      { price: lastPrice - 3, qty: 18 },
    ],
    depth_asks: [
      { price: lastPrice + 1, qty: 8 },
      { price: lastPrice + 2, qty: 7 },
      { price: lastPrice + 3, qty: 6 },
    ],
    now_ms: nowMs,
  });

  assert.equal(res.mode, 'ACTIVE_FLOW');
  assert.equal(res.fallback_used, false);
  assert.ok(res.orderflow_score >= 62, `Expected score >= 62, got ${res.orderflow_score}`);
  assert.equal(res.decision, 'full');
  assert.equal(res.size_multiplier, 1);
  assert.ok(res.pillars.absorption.score >= 70);
  assert.ok(res.pillars.aggression.score >= 75);
  assert.ok(res.pillars.exhaustion.score >= 75);
  assert.ok(res.volume_profile.poc !== null && res.volume_profile.vah !== null && res.volume_profile.val !== null);
});

test('Extreme multi-pillar contradiction triggers skip ONLY when active feed strongly contradicts', () => {
  const candles = makeCandles(36, 84000, 15);
  const n = candles.length;
  // Prior downward impulse followed by expanding bearish candles (contradicts LONG reversal)
  for (let i = n - 10; i < n - 4; i += 1) {
    candles[i].open = 84600 - (i - (n - 10)) * 30;
    candles[i].close = candles[i].open - 20;
    candles[i].high = candles[i].open + 10;
    candles[i].low = candles[i].close - 10;
    candles[i].volume = 120;
  }
  for (let i = n - 4; i < n; i += 1) {
    candles[i].open = 84350;
    candles[i].close = 84300;
    candles[i].high = 84360;
    candles[i].low = 84290;
    candles[i].volume = 340; // opposing bearish expansion
  }
  // Put last close right below computed VAH (closing bearish) so Balance + Exhaustion both detect contradiction
  const vp = computeVolumeProfileLevels(candles, DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG.balance.vp_lookback_sessions);
  assert.ok(vp.vah !== null);
  candles[n - 1].open = Number((vp.vah * 1.0004).toFixed(2));
  candles[n - 1].high = Number((candles[n - 1].open + 5).toFixed(2));
  candles[n - 1].close = Number((vp.vah * 0.9992).toFixed(2));
  candles[n - 1].low = Number((candles[n - 1].close - 5).toFixed(2));
  const nowMs = candles[n - 1].time * 1000;

  const footprint: OrderFlowFootprintBar[] = [
    { time: candles[n - 4].time, buyVolume: 200, sellVolume: 80 },
    { time: candles[n - 3].time, buyVolume: 140, sellVolume: 190 },
    { time: candles[n - 2].time, buyVolume: 90, sellVolume: 280 },
    { time: candles[n - 1].time, buyVolume: 40, sellVolume: 350 }, // heavy negative imbalance
  ];

  const tape: OrderFlowTapeTrade[] = [
    { timeMs: nowMs - 15000, price: 84340, qty: 1, side: 'buy' },
    { timeMs: nowMs - 3000, price: 84340, qty: 5, side: 'sell' },
    { timeMs: nowMs - 2000, price: 84310, qty: 6, side: 'sell' },
    { timeMs: nowMs - 1000, price: 84260, qty: 8, side: 'sell' },
  ];

  const res = evaluateOrderFlowConfirmation({
    signal_id: 'EXTREME-CONTRA-006',
    symbol: 'BTCUSDT',
    timeframe: '1m',
    direction: 'long',
    smc_valid: true,
    candles,
    in_ob_or_liquidity_zone: true,
    feed_available: true,
    is_synthetic_or_simulated: false,
    footprint_bars: footprint,
    tape_trades: tape,
    depth_bids: [
      { price: 84250, qty: 4 },
      { price: 84240, qty: 5 },
      { price: 84230, qty: 5 },
    ],
    depth_asks: [
      { price: 84260, qty: 40 },
      { price: 84270, qty: 45 },
      { price: 84280, qty: 50 },
    ],
    now_ms: nowMs,
  });

  assert.equal(res.mode, 'ACTIVE_FLOW');
  assert.equal(res.fallback_used, false);
  assert.ok(res.orderflow_score <= 18, `Expected <= 18, got ${res.orderflow_score}`);
  assert.equal(res.decision, 'skip');
  assert.equal(res.size_multiplier, 0);
});

test('Optional VWAP and Gamma hooks remain OFF by default and apply cleanly when enabled', () => {
  const candles = makeCandles(24, 84000, 10);
  const lastClose = candles[candles.length - 1].close;

  const offRes = evaluateOrderFlowConfirmation({
    signal_id: 'HOOKS-OFF-007',
    symbol: 'BTCUSDT',
    timeframe: '1m',
    direction: 'long',
    smc_valid: true,
    candles,
    vwap_context: { vwap: lastClose - 15 },
    gamma_context: { regime: 'positive' },
    in_ob_or_liquidity_zone: true,
  });

  assert.equal(offRes.optional_hooks_applied.vwap_active, false);
  assert.equal(offRes.optional_hooks_applied.gamma_active, false);

  const onRes = evaluateOrderFlowConfirmation(
    {
      signal_id: 'HOOKS-ON-008',
      symbol: 'BTCUSDT',
      timeframe: '1m',
      direction: 'long',
      smc_valid: true,
      candles,
      vwap_context: { vwap: lastClose - 15 },
      gamma_context: { regime: 'positive' },
      in_ob_or_liquidity_zone: true,
    },
    {
      ...DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG,
      optional_hooks: {
        vwap: { enabled: true, max_distance_pct: 0.005, weight_bonus: 8 },
        gamma: {
          enabled: true,
          positive_gamma_reversion_bias: true,
          negative_gamma_acceleration_bias: true,
          weight_bonus: 7,
        },
      },
    },
  );

  assert.equal(onRes.optional_hooks_applied.vwap_active, true);
  assert.equal(onRes.optional_hooks_applied.gamma_active, true);
  assert.equal(onRes.optional_hooks_applied.vwap_adjustment, 8);
  assert.equal(onRes.optional_hooks_applied.gamma_adjustment, 7);
  assert.ok(onRes.orderflow_score > offRes.orderflow_score);
});

test('Resilience exponential backoff respects cap, jitter, and retries transient failures', async () => {
  const d0 = computeExponentialBackoffMs(0, { max_retries: 3, base_delay_ms: 400, max_delay_ms: 1200, jitter_ratio: 0 }, 0.5);
  const d1 = computeExponentialBackoffMs(1, { max_retries: 3, base_delay_ms: 400, max_delay_ms: 1200, jitter_ratio: 0 }, 0.5);
  const d3 = computeExponentialBackoffMs(3, { max_retries: 3, base_delay_ms: 400, max_delay_ms: 1200, jitter_ratio: 0 }, 0.5);

  assert.equal(d0, 400);
  assert.equal(d1, 800);
  assert.equal(d3, 1200);

  let attempts = 0;
  const slept: number[] = [];
  const val = await executeWithExponentialBackoff(
    async () => {
      attempts += 1;
      if (attempts < 3) throw new Error('WS temporary drop');
      return 'connected';
    },
    {
      resilience: { max_retries: 3, base_delay_ms: 100, max_delay_ms: 1000, jitter_ratio: 0 },
      sleepFn: async (ms) => {
        slept.push(ms);
      },
    },
  );

  assert.equal(val, 'connected');
  assert.equal(attempts, 3);
  assert.deepEqual(slept, [100, 200]);
});

test('Decision engine integration: buildOrderFlowSignalSummary, evaluateEntryConfirmations, and runKairosBacktest operate cleanly in FALLBACK_MODE', () => {
  const candles = makeCandles(90, 84000, 18);
  const smc = runSmcAnalysis(candles);

  const summary = buildOrderFlowSignalSummary({
    symbol: 'cryBTCUSD',
    execTf: '1m',
    execCandles: candles,
    execSmc: smc,
    feedMode: 'OFFLINE',
    isSimulated: false,
    smcValid: true,
  });

  assert.ok(summary.softFilter);
  assert.equal(summary.softFilter?.mode, 'FALLBACK_MODE');
  assert.equal(summary.softFilter?.fallback_used, true);
  assert.notEqual(summary.softFilter?.decision, 'skip');

  const confirmations = evaluateEntryConfirmations({
    symbol: 'cryBTCUSD',
    tf: '1m',
    execCandles: candles,
    execSmc: smc,
    orderFlowSummary: summary,
    feedMode: 'OFFLINE',
    isSimulated: false,
  });

  assert.ok(confirmations.latestSignal);
  assert.ok(confirmations.latestSignal?.softFilter);

  const bt = runKairosBacktest(candles, smc.fvgs, smc.structure, smc.atr, {
    mode: 'CANDLE_CLOSE',
    rr: 2,
    entryMode: 'midpoint',
    trendOnly: false,
    sessionFilter: 'all',
    blockOnMayorInducement: false,
    requirePullbackTiming: false,
    requireVolOrRsi: false,
    pair: 'cryBTCUSD',
    timeframeLabel: '1m',
  });

  assert.equal(bt.orderFlowSkippedCount ?? 0, 0);
  assert.ok(Array.isArray(bt.orderFlowAuditLog));
});

test('Zero-volume Deriv BTC candles: Exhaustion stays neutral in FALLBACK_MODE and Volume Profile uses range_proxy', () => {
  const zeroVolCandles = makeCandles(36, 84500, 20).map((c) => ({ ...c, volume: 0 }));

  const vp = computeVolumeProfileLevels(zeroVolCandles, 2);
  assert.equal(vp.volumeSource, 'range_proxy');
  assert.ok(vp.vah !== null && vp.poc !== null && vp.val !== null);
  assert.ok(vp.vah >= vp.poc && vp.poc >= vp.val);

  const res = evaluateOrderFlowConfirmation({
    signal_id: 'DERIV-ZERO-VOL-010',
    symbol: 'cryBTCUSD',
    timeframe: '1m',
    direction: 'long',
    smc_valid: true,
    candles: zeroVolCandles,
    in_ob_or_liquidity_zone: true,
    feed_available: false,
  });

  assert.equal(res.mode, 'FALLBACK_MODE');
  assert.equal(res.fallback_used, true);
  assert.equal(res.pillars.exhaustion.available, false);
  assert.equal(res.pillars.exhaustion.score, 52);
  assert.equal(res.pillars.exhaustion.contradicting, false);
  assert.equal(res.volume_profile.volumeSource, 'range_proxy');
  assert.equal(res.decision, 'full');
});

test('Funded account risk limits: 5% daily loss / 10% total drawdown skip execution and 75% caution caps at 0.5x', () => {
  const candles = makeCandles(32, 84000, 15);

  const dailyBreach = evaluateOrderFlowConfirmation({
    signal_id: 'FUNDED-DAILY-BREACH',
    symbol: 'cryBTCUSD',
    timeframe: '1m',
    direction: 'long',
    smc_valid: true,
    account_risk: { daily_loss_pct: 5.0, total_drawdown_pct: 5.2 },
    candles,
    feed_available: false,
  });
  assert.equal(dailyBreach.account_risk_status, 'breached');
  assert.equal(dailyBreach.decision, 'skip');
  assert.equal(dailyBreach.size_multiplier, 0);

  const totalBreach = evaluateOrderFlowConfirmation({
    signal_id: 'FUNDED-DD-BREACH',
    symbol: 'cryBTCUSD',
    timeframe: '1m',
    direction: 'short',
    smc_valid: true,
    account_risk: { daily_loss_pct: 1.8, total_drawdown_pct: 10.0 },
    candles,
    feed_available: false,
  });
  assert.equal(totalBreach.account_risk_status, 'breached');
  assert.equal(totalBreach.decision, 'skip');
  assert.equal(totalBreach.size_multiplier, 0);

  const caution = evaluateOrderFlowConfirmation({
    signal_id: 'FUNDED-CAUTION',
    symbol: 'cryBTCUSD',
    timeframe: '1m',
    direction: 'long',
    smc_valid: true,
    account_risk: { daily_loss_pct: 4.0, total_drawdown_pct: 4.5 },
    candles,
    feed_available: false,
  });
  assert.equal(caution.account_risk_status, 'caution');
  assert.equal(caution.decision, 'reduced');
  assert.equal(caution.size_multiplier, 0.5);
});

test('Technical base intact: EMA 15/50, RSI 14, ATR x3, and adjusted breakeven compute accurately and preserve config compatibility', () => {
  const candles = makeCandles(70, 84000, 14);
  const smc = runSmcAnalysis(candles);
  const tech = computeTechnicalBaseSnapshot(candles, smc.atr, {
    direction: 'long',
    entryPrice: candles[candles.length - 1].close,
    atrMultiplier: 3,
    adjustedBreakeven: true,
  });

  assert.ok(tech.ema15 !== null && tech.ema50 !== null);
  assert.ok(tech.rsi14 !== null && tech.rsi14 >= 0 && tech.rsi14 <= 100);
  assert.ok(tech.atr !== null && tech.atr > 0);
  assert.equal(tech.atr_stop_distance, Number(((tech.atr ?? 0) * 3).toFixed(2)));
  assert.equal(tech.breakeven_ready, true);
  assert.ok(tech.breakeven_price !== null && tech.breakeven_price > candles[candles.length - 1].close);

  // Config sanitization preserves legacy delta_div_Lookback while defaulting BTC/Deriv + 5%/10%
  const legacySanitized = sanitizeOrderFlowSoftFilterConfig({
    absorption: {
      delta_div_Lookback: 18,
      min_imbalance_ratio: 0.2,
      absorption_weight: 0.3,
    } as unknown as typeof DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG.absorption,
  });
  assert.equal(legacySanitized.asset, 'BTC');
  assert.equal(legacySanitized.deriv_symbol, 'cryBTCUSD');
  assert.equal(legacySanitized.account_risk.max_daily_loss_pct, 5);
  assert.equal(legacySanitized.account_risk.max_total_drawdown_pct, 10);
  assert.equal(legacySanitized.absorption.delta_div_lookback, 18);
});

