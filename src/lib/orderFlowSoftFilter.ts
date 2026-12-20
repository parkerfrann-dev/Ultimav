import type {
  Candle,
  OrderFlowAuditRecord,
  OrderFlowEvaluationContext,
  OrderFlowFootprintBar,
  OrderFlowPillarScore,
  OrderFlowSoftFilterConfig,
  OrderFlowSoftFilterDecision,
  OrderFlowSoftFilterEvaluation,
  OrderFlowTapeTrade,
  OrderFlowVolumeProfile,
} from '../types/market';

export const DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG: OrderFlowSoftFilterConfig = {
  asset: 'BTC',
  deriv_symbol: 'cryBTCUSD',
  enabled: true,
  mode: 'soft_filter',
  account_risk: {
    max_daily_loss_pct: 5,
    max_total_drawdown_pct: 10,
    caution_threshold_ratio: 0.75,
  },
  fallback_mode: {
    allow_without_dom_or_tape: true,
    neutral_score: 52,
    default_decision: 'full',
    reduced_when_simulated: true,
  },
  scoring: {
    full_size_min_score: 62,
    reduced_size_min_score: 35,
    extreme_contradiction_skip_score: 18,
    min_contradicting_pillars_for_skip: 3,
  },
  absorption: {
    delta_div_lookback: 12,
    min_imbalance_ratio: 0.18,
    absorption_weight: 0.3,
  },
  aggression: {
    tape_velocity_window_ms: 5000,
    spike_multiplier: 1.75,
    aggression_weight: 0.25,
  },
  exhaustion: {
    exhaustion_bars: 4,
    vol_decay_threshold: 0.62,
    exhaustion_weight: 0.2,
  },
  balance: {
    vp_lookback_sessions: 2,
    va_rejection_tolerance: 0.0025,
    balance_weight: 0.25,
  },
  risk_base: {
    atr_multiplier: 3,
    adjusted_breakeven: true,
    ema_fast: 15,
    ema_slow: 50,
    rsi_period: 14,
  },
  optional_hooks: {
    vwap: {
      enabled: false,
      max_distance_pct: 0.004,
      weight_bonus: 8,
    },
    gamma: {
      enabled: false,
      positive_gamma_reversion_bias: true,
      negative_gamma_acceleration_bias: true,
      weight_bonus: 8,
    },
  },
  resilience: {
    max_retries: 4,
    base_delay_ms: 400,
    max_delay_ms: 12000,
    jitter_ratio: 0.2,
  },
};

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

export function sanitizeOrderFlowSoftFilterConfig(
  raw?: Partial<OrderFlowSoftFilterConfig> | null,
): OrderFlowSoftFilterConfig {
  const base = DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG;
  if (!raw || typeof raw !== 'object') {
    return JSON.parse(JSON.stringify(base)) as OrderFlowSoftFilterConfig;
  }

  const rawAbsorption = raw.absorption as (Partial<OrderFlowSoftFilterConfig['absorption']> & { delta_div_Lookback?: number }) | undefined;

  return {
    asset: typeof raw.asset === 'string' && raw.asset.trim() ? raw.asset.trim().slice(0, 16) : base.asset,
    deriv_symbol:
      typeof raw.deriv_symbol === 'string' && raw.deriv_symbol.trim()
        ? raw.deriv_symbol.trim().slice(0, 24)
        : base.deriv_symbol,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : base.enabled,
    mode: 'soft_filter',
    account_risk: {
      max_daily_loss_pct: clamp(
        Number(raw.account_risk?.max_daily_loss_pct ?? base.account_risk.max_daily_loss_pct),
        1,
        25,
      ),
      max_total_drawdown_pct: clamp(
        Number(
          raw.account_risk?.max_total_drawdown_pct ?? base.account_risk.max_total_drawdown_pct,
        ),
        2,
        50,
      ),
      caution_threshold_ratio: clamp(
        Number(
          raw.account_risk?.caution_threshold_ratio ?? base.account_risk.caution_threshold_ratio,
        ),
        0.4,
        0.95,
      ),
    },
    fallback_mode: {
      allow_without_dom_or_tape:
        typeof raw.fallback_mode?.allow_without_dom_or_tape === 'boolean'
          ? raw.fallback_mode.allow_without_dom_or_tape
          : base.fallback_mode.allow_without_dom_or_tape,
      neutral_score: clamp(
        Number(raw.fallback_mode?.neutral_score ?? base.fallback_mode.neutral_score),
        35,
        75,
      ),
      default_decision:
        raw.fallback_mode?.default_decision === 'reduced' ? 'reduced' : 'full',
      reduced_when_simulated:
        typeof raw.fallback_mode?.reduced_when_simulated === 'boolean'
          ? raw.fallback_mode.reduced_when_simulated
          : base.fallback_mode.reduced_when_simulated,
    },
    scoring: {
      full_size_min_score: clamp(
        Number(raw.scoring?.full_size_min_score ?? base.scoring.full_size_min_score),
        45,
        90,
      ),
      reduced_size_min_score: clamp(
        Number(raw.scoring?.reduced_size_min_score ?? base.scoring.reduced_size_min_score),
        15,
        65,
      ),
      extreme_contradiction_skip_score: clamp(
        Number(
          raw.scoring?.extreme_contradiction_skip_score ??
            base.scoring.extreme_contradiction_skip_score,
        ),
        0,
        35,
      ),
      min_contradicting_pillars_for_skip: Math.round(
        clamp(
          Number(
            raw.scoring?.min_contradicting_pillars_for_skip ??
              base.scoring.min_contradicting_pillars_for_skip,
          ),
          2,
          4,
        ),
      ),
    },
    absorption: {
      delta_div_lookback: Math.round(
        clamp(
          Number(
            rawAbsorption?.delta_div_lookback ??
              rawAbsorption?.delta_div_Lookback ??
              base.absorption.delta_div_lookback,
          ),
          4,
          40,
        ),
      ),
      min_imbalance_ratio: clamp(
        Number(raw.absorption?.min_imbalance_ratio ?? base.absorption.min_imbalance_ratio),
        0.05,
        0.8,
      ),
      absorption_weight: clamp(
        Number(raw.absorption?.absorption_weight ?? base.absorption.absorption_weight),
        0,
        1,
      ),
    },
    aggression: {
      tape_velocity_window_ms: Math.round(
        clamp(
          Number(raw.aggression?.tape_velocity_window_ms ?? base.aggression.tape_velocity_window_ms),
          1000,
          60000,
        ),
      ),
      spike_multiplier: clamp(
        Number(raw.aggression?.spike_multiplier ?? base.aggression.spike_multiplier),
        1.1,
        5.0,
      ),
      aggression_weight: clamp(
        Number(raw.aggression?.aggression_weight ?? base.aggression.aggression_weight),
        0,
        1,
      ),
    },
    exhaustion: {
      exhaustion_bars: Math.round(
        clamp(
          Number(raw.exhaustion?.exhaustion_bars ?? base.exhaustion.exhaustion_bars),
          2,
          12,
        ),
      ),
      vol_decay_threshold: clamp(
        Number(raw.exhaustion?.vol_decay_threshold ?? base.exhaustion.vol_decay_threshold),
        0.2,
        0.95,
      ),
      exhaustion_weight: clamp(
        Number(raw.exhaustion?.exhaustion_weight ?? base.exhaustion.exhaustion_weight),
        0,
        1,
      ),
    },
    balance: {
      vp_lookback_sessions: Math.round(
        clamp(
          Number(raw.balance?.vp_lookback_sessions ?? base.balance.vp_lookback_sessions),
          1,
          5,
        ),
      ),
      va_rejection_tolerance: clamp(
        Number(raw.balance?.va_rejection_tolerance ?? base.balance.va_rejection_tolerance),
        0.0005,
        0.02,
      ),
      balance_weight: clamp(
        Number(raw.balance?.balance_weight ?? base.balance.balance_weight),
        0,
        1,
      ),
    },
    risk_base: {
      atr_multiplier: clamp(
        Number(raw.risk_base?.atr_multiplier ?? base.risk_base.atr_multiplier),
        1,
        6,
      ),
      adjusted_breakeven:
        typeof raw.risk_base?.adjusted_breakeven === 'boolean'
          ? raw.risk_base.adjusted_breakeven
          : base.risk_base.adjusted_breakeven,
      ema_fast: base.risk_base.ema_fast,
      ema_slow: base.risk_base.ema_slow,
      rsi_period: base.risk_base.rsi_period,
    },
    optional_hooks: {
      vwap: {
        enabled:
          typeof raw.optional_hooks?.vwap?.enabled === 'boolean'
            ? raw.optional_hooks.vwap.enabled
            : base.optional_hooks.vwap.enabled,
        max_distance_pct: clamp(
          Number(
            raw.optional_hooks?.vwap?.max_distance_pct ??
              base.optional_hooks.vwap.max_distance_pct,
          ),
          0.0005,
          0.05,
        ),
        weight_bonus: clamp(
          Number(
            raw.optional_hooks?.vwap?.weight_bonus ?? base.optional_hooks.vwap.weight_bonus,
          ),
          0,
          20,
        ),
      },
      gamma: {
        enabled:
          typeof raw.optional_hooks?.gamma?.enabled === 'boolean'
            ? raw.optional_hooks.gamma.enabled
            : base.optional_hooks.gamma.enabled,
        positive_gamma_reversion_bias:
          typeof raw.optional_hooks?.gamma?.positive_gamma_reversion_bias === 'boolean'
            ? raw.optional_hooks.gamma.positive_gamma_reversion_bias
            : base.optional_hooks.gamma.positive_gamma_reversion_bias,
        negative_gamma_acceleration_bias:
          typeof raw.optional_hooks?.gamma?.negative_gamma_acceleration_bias === 'boolean'
            ? raw.optional_hooks.gamma.negative_gamma_acceleration_bias
            : base.optional_hooks.gamma.negative_gamma_acceleration_bias,
        weight_bonus: clamp(
          Number(
            raw.optional_hooks?.gamma?.weight_bonus ?? base.optional_hooks.gamma.weight_bonus,
          ),
          0,
          20,
        ),
      },
    },
    resilience: {
      max_retries: Math.round(
        clamp(Number(raw.resilience?.max_retries ?? base.resilience.max_retries), 0, 8),
      ),
      base_delay_ms: Math.round(
        clamp(Number(raw.resilience?.base_delay_ms ?? base.resilience.base_delay_ms), 100, 5000),
      ),
      max_delay_ms: Math.round(
        clamp(Number(raw.resilience?.max_delay_ms ?? base.resilience.max_delay_ms), 500, 60000),
      ),
      jitter_ratio: clamp(
        Number(raw.resilience?.jitter_ratio ?? base.resilience.jitter_ratio),
        0,
        0.5,
      ),
    },
  };
}

/**
 * Exponential backoff delay calculation with deterministic/random jitter support.
 */
export function computeExponentialBackoffMs(
  attempt: number,
  resilience: OrderFlowSoftFilterConfig['resilience'] = DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG.resilience,
  randomFactor = Math.random(),
): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const rawDelay = resilience.base_delay_ms * 2 ** safeAttempt;
  const capped = Math.min(resilience.max_delay_ms, rawDelay);
  const jitterWindow = capped * resilience.jitter_ratio;
  const jitterOffset = (clamp(randomFactor, 0, 1) * 2 - 1) * jitterWindow;
  return Math.max(50, Math.round(capped + jitterOffset));
}

export async function executeWithExponentialBackoff<T>(
  task: (attempt: number) => Promise<T>,
  options?: {
    resilience?: OrderFlowSoftFilterConfig['resilience'];
    shouldRetry?: (err: unknown) => boolean;
    sleepFn?: (ms: number) => Promise<void>;
  },
): Promise<T> {
  const resCfg = options?.resilience ?? DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG.resilience;
  const sleep =
    options?.sleepFn ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let lastError: unknown;

  for (let attempt = 0; attempt <= resCfg.max_retries; attempt += 1) {
    try {
      return await task(attempt);
    } catch (err) {
      lastError = err;
      const canRetry =
        attempt < resCfg.max_retries &&
        (options?.shouldRetry ? options.shouldRetry(err) : true);
      if (!canRetry) break;
      const delayMs = computeExponentialBackoffMs(attempt, resCfg);
      await sleep(delayMs);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Fallo tras reintentos con backoff.');
}

/**
 * Strict schema validation & sanitization for incoming Order Flow contexts.
 * Never throws on malformed or incomplete feeds; records diagnostic warnings.
 */
export function validateOrderFlowContext(raw: unknown): {
  valid: boolean;
  context: OrderFlowEvaluationContext;
  warnings: string[];
} {
  const warnings: string[] = [];
  const obj =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};

  const symbol =
    typeof obj.symbol === 'string' && obj.symbol.trim()
      ? obj.symbol.trim().slice(0, 24)
      : 'cryBTCUSD';
  const timeframe =
    typeof obj.timeframe === 'string' && obj.timeframe.trim()
      ? obj.timeframe.trim().slice(0, 8)
      : '1m';
  const direction: 'long' | 'short' = obj.direction === 'short' ? 'short' : 'long';
  const smc_valid = typeof obj.smc_valid === 'boolean' ? obj.smc_valid : false;

  const rawCandles = Array.isArray(obj.candles) ? obj.candles : [];
  const candles: Candle[] = [];
  for (const item of rawCandles.slice(-260)) {
    if (!item || typeof item !== 'object') continue;
    const c = item as Record<string, unknown>;
    const time = Number(c.time);
    const open = Number(c.open);
    const high = Number(c.high);
    const low = Number(c.low);
    const close = Number(c.close);
    const volume = Number(c.volume ?? 0);
    if (
      Number.isFinite(time) &&
      time > 0 &&
      Number.isFinite(open) &&
      open > 0 &&
      Number.isFinite(high) &&
      high > 0 &&
      Number.isFinite(low) &&
      low > 0 &&
      Number.isFinite(close) &&
      close > 0
    ) {
      candles.push({
        time,
        open,
        high: Math.max(high, open, close, low),
        low: Math.min(low, open, close, high),
        close,
        volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
      });
    }
  }
  if (rawCandles.length > 0 && candles.length === 0) {
    warnings.push('Velas recibidas con esquema inválido; se omitieron del cálculo.');
  } else if (rawCandles.length > 0 && candles.length < rawCandles.length) {
    warnings.push('Algunas velas fueron descartadas por esquema inválido.');
  }

  const rawFp = Array.isArray(obj.footprint_bars) ? obj.footprint_bars : [];
  const footprint_bars: OrderFlowFootprintBar[] = [];
  for (const item of rawFp.slice(-120)) {
    if (!item || typeof item !== 'object') continue;
    const fp = item as Record<string, unknown>;
    const time = Number(fp.time);
    const buyVolume = Number(fp.buyVolume);
    const sellVolume = Number(fp.sellVolume);
    if (
      Number.isFinite(time) &&
      time > 0 &&
      Number.isFinite(buyVolume) &&
      buyVolume >= 0 &&
      Number.isFinite(sellVolume) &&
      sellVolume >= 0
    ) {
      const delta =
        fp.delta !== undefined && Number.isFinite(Number(fp.delta))
          ? Number(fp.delta)
          : buyVolume - sellVolume;
      footprint_bars.push({
        time,
        buyVolume,
        sellVolume,
        delta,
        high: Number.isFinite(Number(fp.high)) ? Number(fp.high) : undefined,
        low: Number.isFinite(Number(fp.low)) ? Number(fp.low) : undefined,
        close: Number.isFinite(Number(fp.close)) ? Number(fp.close) : undefined,
      });
    }
  }
  if (rawFp.length > 0 && footprint_bars.length < rawFp.length) {
    warnings.push('Algunas barras de footprint fueron descartadas por schema inválido.');
  }

  const rawTape = Array.isArray(obj.tape_trades) ? obj.tape_trades : [];
  const tape_trades: OrderFlowTapeTrade[] = [];
  for (const item of rawTape.slice(-500)) {
    if (!item || typeof item !== 'object') continue;
    const t = item as Record<string, unknown>;
    const timeMs = Number(t.timeMs);
    const price = Number(t.price);
    const qty = Number(t.qty);
    const side = t.side === 'sell' ? 'sell' : t.side === 'buy' ? 'buy' : null;
    if (
      side &&
      Number.isFinite(timeMs) &&
      timeMs > 0 &&
      Number.isFinite(price) &&
      price > 0 &&
      Number.isFinite(qty) &&
      qty > 0
    ) {
      tape_trades.push({ timeMs, price, qty, side });
    }
  }
  if (rawTape.length > 0 && tape_trades.length < rawTape.length) {
    warnings.push('Algunos ticks del tape fueron descartados por schema inválido.');
  }

  const sanitizeLevels = (arr: unknown): Array<{ price: number; qty: number }> => {
    if (!Array.isArray(arr)) return [];
    const out: Array<{ price: number; qty: number }> = [];
    for (const item of arr.slice(0, 60)) {
      if (!item || typeof item !== 'object') continue;
      const lvl = item as Record<string, unknown>;
      const price = Number(lvl.price);
      const qty = Number(lvl.qty);
      if (Number.isFinite(price) && price > 0 && Number.isFinite(qty) && qty > 0) {
        out.push({ price, qty });
      }
    }
    return out;
  };

  const depth_bids = sanitizeLevels(obj.depth_bids);
  const depth_asks = sanitizeLevels(obj.depth_asks);

  const signal_id =
    typeof obj.signal_id === 'string' && obj.signal_id.trim()
      ? obj.signal_id.trim().slice(0, 64)
      : `SIG-${symbol.replace(/[^A-Za-z0-9]/g, '').slice(0, 8)}-${timeframe}-${direction.toUpperCase()}-${candles[candles.length - 1]?.time ?? Math.floor(Date.now() / 1000)}`;

  const vwapObj =
    obj.vwap_context && typeof obj.vwap_context === 'object' && !Array.isArray(obj.vwap_context)
      ? (obj.vwap_context as Record<string, unknown>)
      : null;
  const vwap_context =
    vwapObj && Number.isFinite(Number(vwapObj.vwap)) && Number(vwapObj.vwap) > 0
      ? {
          vwap: Number(vwapObj.vwap),
          upperBand: Number.isFinite(Number(vwapObj.upperBand))
            ? Number(vwapObj.upperBand)
            : undefined,
          lowerBand: Number.isFinite(Number(vwapObj.lowerBand))
            ? Number(vwapObj.lowerBand)
            : undefined,
        }
      : null;

  const gammaObj =
    obj.gamma_context &&
    typeof obj.gamma_context === 'object' &&
    !Array.isArray(obj.gamma_context)
      ? (obj.gamma_context as Record<string, unknown>)
      : null;
  const gamma_context =
    gammaObj &&
    (gammaObj.regime === 'positive' ||
      gammaObj.regime === 'negative' ||
      gammaObj.regime === 'neutral')
      ? {
          regime: gammaObj.regime as 'positive' | 'negative' | 'neutral',
          netGex: Number.isFinite(Number(gammaObj.netGex)) ? Number(gammaObj.netGex) : undefined,
          flipLevel: Number.isFinite(Number(gammaObj.flipLevel))
            ? Number(gammaObj.flipLevel)
            : undefined,
        }
      : null;

  const accountRiskObj =
    obj.account_risk && typeof obj.account_risk === 'object' && !Array.isArray(obj.account_risk)
      ? (obj.account_risk as Record<string, unknown>)
      : null;
  const account_risk = accountRiskObj
    ? {
        daily_loss_pct: Number.isFinite(Number(accountRiskObj.daily_loss_pct))
          ? Math.max(0, Number(accountRiskObj.daily_loss_pct))
          : undefined,
        total_drawdown_pct: Number.isFinite(Number(accountRiskObj.total_drawdown_pct))
          ? Math.max(0, Number(accountRiskObj.total_drawdown_pct))
          : undefined,
      }
    : null;

  const context: OrderFlowEvaluationContext = {
    signal_id,
    symbol,
    timeframe,
    direction,
    smc_valid,
    technical_base:
      obj.technical_base && typeof obj.technical_base === 'object'
        ? (obj.technical_base as OrderFlowEvaluationContext['technical_base'])
        : undefined,
    account_risk,
    candles,
    in_ob_or_liquidity_zone:
      typeof obj.in_ob_or_liquidity_zone === 'boolean'
        ? obj.in_ob_or_liquidity_zone
        : undefined,
    feed_available: typeof obj.feed_available === 'boolean' ? obj.feed_available : undefined,
    feed_mode: typeof obj.feed_mode === 'string' ? (obj.feed_mode as OrderFlowEvaluationContext['feed_mode']) : undefined,
    is_synthetic_or_simulated: Boolean(obj.is_synthetic_or_simulated),
    footprint_bars,
    tape_trades,
    depth_bids,
    depth_asks,
    vwap_context,
    gamma_context,
    now_ms: Number.isFinite(Number(obj.now_ms)) ? Number(obj.now_ms) : undefined,
  };

  return {
    valid: candles.length >= 3 || footprint_bars.length >= 3 || tape_trades.length >= 4,
    context,
    warnings,
  };
}

/**
 * Computes Session Volume Profile (POC, VAH, VAL) across lookback windows using 70% Value Area.
 */
export function computeVolumeProfileLevels(
  candles: Candle[],
  vpLookbackSessions = 2,
): OrderFlowVolumeProfile {
  if (candles.length < 5) {
    return { vah: null, poc: null, val: null, totalVolume: 0, sessionsEvaluated: 0 };
  }

  const barsPerSession = 90;
  const maxBars = Math.min(candles.length, Math.max(24, vpLookbackSessions * barsPerSession));
  const slice = candles.slice(-maxBars);
  let minLow = Infinity;
  let maxHigh = -Infinity;
  let totalVolume = 0;

  for (const c of slice) {
    if (c.low < minLow) minLow = c.low;
    if (c.high > maxHigh) maxHigh = c.high;
    totalVolume += Math.max(0, c.volume);
  }

  if (!Number.isFinite(minLow) || !Number.isFinite(maxHigh) || maxHigh <= minLow) {
    return { vah: null, poc: null, val: null, totalVolume: 0, sessionsEvaluated: vpLookbackSessions };
  }

  // Deriv BTC candle feeds occasionally report 0 volume; fall back cleanly to price-range activity weight
  const volumeSource: 'real' | 'range_proxy' = totalVolume > 0 ? 'real' : 'range_proxy';
  const binCount = 24;
  const step = (maxHigh - minLow) / binCount;
  const bins = new Array<number>(binCount).fill(0);
  let effectiveTotal = 0;

  for (const c of slice) {
    const typical = (c.high + c.low + c.close) / 3;
    const idx = clamp(Math.floor((typical - minLow) / step), 0, binCount - 1);
    const weight =
      volumeSource === 'real'
        ? Math.max(0, c.volume)
        : Math.max(c.high - c.low, c.close * 0.0001);
    bins[idx] += weight;
    effectiveTotal += weight;
  }

  if (effectiveTotal <= 0) {
    return { vah: null, poc: null, val: null, totalVolume: 0, sessionsEvaluated: vpLookbackSessions };
  }

  let pocIdx = 0;
  for (let i = 1; i < binCount; i += 1) {
    if (bins[i] > bins[pocIdx]) pocIdx = i;
  }

  // Expand 70% Value Area around POC
  let coveredVol = bins[pocIdx];
  let lowIdx = pocIdx;
  let highIdx = pocIdx;
  const targetVol = effectiveTotal * 0.7;

  while (coveredVol < targetVol && (lowIdx > 0 || highIdx < binCount - 1)) {
    const nextLow = lowIdx > 0 ? bins[lowIdx - 1] : -1;
    const nextHigh = highIdx < binCount - 1 ? bins[highIdx + 1] : -1;
    if (nextHigh >= nextLow && highIdx < binCount - 1) {
      highIdx += 1;
      coveredVol += bins[highIdx];
    } else if (lowIdx > 0) {
      lowIdx -= 1;
      coveredVol += bins[lowIdx];
    } else {
      break;
    }
  }

  const roundPx = (v: number) => Number(v.toFixed(v >= 100 ? 2 : 4));
  const poc = roundPx(minLow + (pocIdx + 0.5) * step);
  const val = roundPx(minLow + lowIdx * step);
  const vah = roundPx(minLow + (highIdx + 1) * step);

  return {
    vah,
    poc,
    val,
    totalVolume: Number((volumeSource === 'real' ? totalVolume : effectiveTotal).toFixed(2)),
    sessionsEvaluated: vpLookbackSessions,
    volumeSource,
  };
}

function evaluateAbsorptionPillar(
  ctx: OrderFlowEvaluationContext,
  cfg: OrderFlowSoftFilterConfig['absorption'],
): OrderFlowPillarScore {
  const fp = ctx.footprint_bars ?? [];
  const bids = ctx.depth_bids ?? [];
  const asks = ctx.depth_asks ?? [];
  const hasDepth = bids.length >= 3 && asks.length >= 3;
  const inZone = Boolean(
    ctx.in_ob_or_liquidity_zone ||
      ctx.technical_base?.in_order_block ||
      ctx.technical_base?.has_liquidity_sweep,
  );

  if (fp.length < 3 && !hasDepth) {
    return {
      name: 'absorption',
      label: 'Absorción (Footprint/Delta)',
      score: 50,
      weight: cfg.absorption_weight,
      available: false,
      contradicting: false,
      detail: 'Sin footprint ni DOM en vivo; pilar neutral en FALLBACK_MODE.',
    };
  }

  let score = 50;
  let contradicting = false;
  const notes: string[] = [];

  if (fp.length >= 3) {
    const window = fp.slice(-Math.min(fp.length, cfg.delta_div_lookback));
    const firstHalf = window.slice(0, Math.floor(window.length / 2));
    const secondHalf = window.slice(Math.floor(window.length / 2));

    const sumDelta = (bars: OrderFlowFootprintBar[]) =>
      bars.reduce((acc, b) => acc + (b.delta ?? b.buyVolume - b.sellVolume), 0);
    const recentDelta = sumDelta(secondHalf);
    const priorDelta = sumDelta(firstHalf);

    const lastBar = window[window.length - 1];
    const totalVol = Math.max(1e-9, lastBar.buyVolume + lastBar.sellVolume);
    const imbalanceRatio = (lastBar.buyVolume - lastBar.sellVolume) / totalVol;

    const candleSlice = ctx.candles.slice(-window.length);
    const priceMadeLowerLow =
      candleSlice.length >= 4 &&
      candleSlice[candleSlice.length - 1].low <=
        Math.min(...candleSlice.slice(0, -1).map((c) => c.low)) * 1.001;
    const priceMadeHigherHigh =
      candleSlice.length >= 4 &&
      candleSlice[candleSlice.length - 1].high >=
        Math.max(...candleSlice.slice(0, -1).map((c) => c.high)) * 0.999;

    if (ctx.direction === 'long') {
      const bullishDiv = (priceMadeLowerLow || inZone) && recentDelta > priorDelta;
      if (bullishDiv && imbalanceRatio >= cfg.min_imbalance_ratio) {
        score = 86;
        notes.push(
          `Absorción compradora en zona (imbalance +${(imbalanceRatio * 100).toFixed(0)}%, delta en giro).`,
        );
      } else if (recentDelta > 0 || imbalanceRatio >= cfg.min_imbalance_ratio) {
        score = 70;
        notes.push('Delta comprador acompaña defensa de soporte.');
      } else if (imbalanceRatio <= -cfg.min_imbalance_ratio * 1.5 && recentDelta < 0) {
        score = 18;
        contradicting = true;
        notes.push('Fuerte presión vendedora sin absorción compradora.');
      }
    } else {
      const bearishDiv = (priceMadeHigherHigh || inZone) && recentDelta < priorDelta;
      if (bearishDiv && imbalanceRatio <= -cfg.min_imbalance_ratio) {
        score = 86;
        notes.push(
          `Absorción vendedora en techo (imbalance ${(imbalanceRatio * 100).toFixed(0)}%, delta bajista).`,
        );
      } else if (recentDelta < 0 || imbalanceRatio <= -cfg.min_imbalance_ratio) {
        score = 70;
        notes.push('Delta vendedor defiende zona de oferta.');
      } else if (imbalanceRatio >= cfg.min_imbalance_ratio * 1.5 && recentDelta > 0) {
        score = 18;
        contradicting = true;
        notes.push('Presión compradora agresiva sin absorción vendedora.');
      }
    }
  }

  if (hasDepth) {
    const bidSum = bids.slice(0, 20).reduce((s, l) => s + l.qty, 0);
    const askSum = asks.slice(0, 20).reduce((s, l) => s + l.qty, 0);
    const obi = bidSum + askSum > 0 ? (bidSum - askSum) / (bidSum + askSum) : 0;
    if (ctx.direction === 'long') {
      if (obi >= cfg.min_imbalance_ratio) {
        score = Math.min(95, score + 10);
        notes.push(`DOM OBI comprador (+${(obi * 100).toFixed(0)}%).`);
      } else if (obi <= -cfg.min_imbalance_ratio * 1.8) {
        score = Math.max(10, score - 22);
        if (score <= 30) contradicting = true;
        notes.push(`DOM OBI vendedor en contra (${(obi * 100).toFixed(0)}%).`);
      }
    } else {
      if (obi <= -cfg.min_imbalance_ratio) {
        score = Math.min(95, score + 10);
        notes.push(`DOM OBI vendedor (${(obi * 100).toFixed(0)}%).`);
      } else if (obi >= cfg.min_imbalance_ratio * 1.8) {
        score = Math.max(10, score - 22);
        if (score <= 30) contradicting = true;
        notes.push(`DOM OBI comprador en contra (+${(obi * 100).toFixed(0)}%).`);
      }
    }
  }

  return {
    name: 'absorption',
    label: 'Absorción (Footprint/Delta)',
    score: Math.round(clamp(score, 0, 100)),
    weight: cfg.absorption_weight,
    available: true,
    contradicting,
    detail: notes.join(' ') || 'Flujo delta/DOM equilibrado.',
  };
}

function evaluateAggressionPillar(
  ctx: OrderFlowEvaluationContext,
  cfg: OrderFlowSoftFilterConfig['aggression'],
): OrderFlowPillarScore {
  const trades = ctx.tape_trades ?? [];
  if (trades.length < 4) {
    return {
      name: 'aggression',
      label: 'Agresión (Tape Velocity)',
      score: 50,
      weight: cfg.aggression_weight,
      available: false,
      contradicting: false,
      detail: 'Sin cinta/tape en vivo; pilar neutral en FALLBACK_MODE.',
    };
  }

  const sorted = [...trades].sort((a, b) => a.timeMs - b.timeMs);
  const endMs = ctx.now_ms ?? sorted[sorted.length - 1].timeMs;
  const winStart = endMs - cfg.tape_velocity_window_ms;
  const recent = sorted.filter((t) => t.timeMs >= winStart && t.timeMs <= endMs);
  const prior = sorted.filter((t) => t.timeMs < winStart);

  if (recent.length === 0) {
    return {
      name: 'aggression',
      label: 'Agresión (Tape Velocity)',
      score: 50,
      weight: cfg.aggression_weight,
      available: false,
      contradicting: false,
      detail: 'Sin ticks dentro de la ventana reciente de velocidad.',
    };
  }

  const recentVol = recent.reduce((s, t) => s + t.qty, 0);
  const priorSpanMs =
    prior.length >= 2 ? Math.max(cfg.tape_velocity_window_ms, prior[prior.length - 1].timeMs - prior[0].timeMs) : cfg.tape_velocity_window_ms;
  const priorVolRate = prior.length > 0 ? prior.reduce((s, t) => s + t.qty, 0) / (priorSpanMs / cfg.tape_velocity_window_ms) : recentVol;
  const velocityRatio = priorVolRate > 0 ? recentVol / priorVolRate : 1;

  const buyVol = recent.filter((t) => t.side === 'buy').reduce((s, t) => s + t.qty, 0);
  const sellVol = recent.filter((t) => t.side === 'sell').reduce((s, t) => s + t.qty, 0);
  const netSide: 'buy' | 'sell' | 'flat' =
    buyVol > sellVol * 1.2 ? 'buy' : sellVol > buyVol * 1.2 ? 'sell' : 'flat';

  const firstPx = recent[0].price;
  const lastPx = recent[recent.length - 1].price;
  const pxMovePct = firstPx > 0 ? (lastPx - firstPx) / firstPx : 0;
  const isStalled = Math.abs(pxMovePct) < 0.00025;
  const isSpike = velocityRatio >= cfg.spike_multiplier;

  let score = 55;
  let contradicting = false;
  let detail = `Velocidad cinta ${velocityRatio.toFixed(2)}x (${recent.length} ticks).`;

  if (ctx.direction === 'long') {
    if (isSpike && netSide === 'buy' && pxMovePct > 0.00025) {
      score = 88;
      detail = `Ráfaga compradora (${velocityRatio.toFixed(2)}x) con desplazamiento alcista limpio.`;
    } else if (isSpike && netSide === 'sell' && isStalled) {
      score = 78;
      detail = `Ráfaga vendedora (${velocityRatio.toFixed(2)}x) frenada sin ruptura bajista (absorción pasiva).`;
    } else if (isSpike && netSide === 'sell' && pxMovePct < -0.0003) {
      score = 16;
      contradicting = true;
      detail = `Agresión vendedora acelerando (${velocityRatio.toFixed(2)}x) en contra del Long.`;
    } else if (isSpike && netSide === 'buy' && isStalled) {
      score = 32;
      detail = 'Ráfaga compradora frenada por muro vendedor; reducir tamaño.';
    }
  } else {
    if (isSpike && netSide === 'sell' && pxMovePct < -0.00025) {
      score = 88;
      detail = `Ráfaga vendedora (${velocityRatio.toFixed(2)}x) con desplazamiento bajista limpio.`;
    } else if (isSpike && netSide === 'buy' && isStalled) {
      score = 78;
      detail = `Ráfaga compradora (${velocityRatio.toFixed(2)}x) frenada en techo sin romper.`;
    } else if (isSpike && netSide === 'buy' && pxMovePct > 0.0003) {
      score = 16;
      contradicting = true;
      detail = `Agresión compradora acelerando (${velocityRatio.toFixed(2)}x) en contra del Short.`;
    } else if (isSpike && netSide === 'sell' && isStalled) {
      score = 32;
      detail = 'Ráfaga vendedora frenada por muro comprador; reducir tamaño.';
    }
  }

  return {
    name: 'aggression',
    label: 'Agresión (Tape Velocity)',
    score: Math.round(clamp(score, 0, 100)),
    weight: cfg.aggression_weight,
    available: true,
    contradicting,
    detail,
  };
}

function evaluateExhaustionPillar(
  ctx: OrderFlowEvaluationContext,
  cfg: OrderFlowSoftFilterConfig['exhaustion'],
): OrderFlowPillarScore {
  const n = cfg.exhaustion_bars;
  if (ctx.candles.length < n + 4) {
    return {
      name: 'exhaustion',
      label: 'Agotamiento (Volumen)',
      score: 52,
      weight: cfg.exhaustion_weight,
      available: false,
      contradicting: false,
      detail: 'Velas insuficientes para medir decaimiento de volumen en extremos.',
    };
  }

  const recent = ctx.candles.slice(-n);
  const priorImpulse = ctx.candles.slice(-(n + 6), -n);
  const hasRealVolume =
    recent.some((c) => c.volume > 0) && priorImpulse.some((c) => c.volume > 0);
  if (!hasRealVolume) {
    return {
      name: 'exhaustion',
      label: 'Agotamiento (Volumen)',
      score: 52,
      weight: cfg.exhaustion_weight,
      available: false,
      contradicting: false,
      detail: 'Feed sin volumen por vela (Deriv); pilar de agotamiento neutral en FALLBACK_MODE.',
    };
  }
  const recentAvgVol = recent.reduce((s, c) => s + c.volume, 0) / recent.length;
  const impulsePeakVol = Math.max(...priorImpulse.map((c) => c.volume), 1e-9);
  const impulseAvgVol = Math.max(
    1e-9,
    priorImpulse.reduce((s, c) => s + c.volume, 0) / priorImpulse.length,
  );
  const decayRatio = recentAvgVol / impulsePeakVol;
  const expansionRatio = recentAvgVol / impulseAvgVol;

  const lastBar = recent[recent.length - 1];
  const prevBar = priorImpulse[0];
  const priorTrend: 'up' | 'down' =
    recent[0].close >= prevBar.open ? 'up' : 'down';

  let score = 54;
  let contradicting = false;
  let detail = `Ratio volumen reciente vs impulso ${decayRatio.toFixed(2)}.`;

  // Ideal reversal exhaustion: prior opposing push loses volume cleanly near extreme
  const isDecaying = decayRatio <= cfg.vol_decay_threshold && lastBar.volume <= recent[0].volume * 1.05;
  const opposingExpanding =
    ((ctx.direction === 'long' && priorTrend === 'down' && lastBar.close < lastBar.open) ||
      (ctx.direction === 'short' && priorTrend === 'up' && lastBar.close > lastBar.open)) &&
    expansionRatio >= 1.4;

  if (isDecaying) {
    score = 80;
    detail = `Agotamiento detectado: volumen cayó a ${(decayRatio * 100).toFixed(0)}% del impulso en ${n} velas.`;
  } else if (opposingExpanding) {
    score = 18;
    contradicting = true;
    detail = `Sin agotamiento: volumen contrario expandiéndose (${expansionRatio.toFixed(2)}x).`;
  }

  return {
    name: 'exhaustion',
    label: 'Agotamiento (Volumen)',
    score: Math.round(clamp(score, 0, 100)),
    weight: cfg.exhaustion_weight,
    available: true,
    contradicting,
    detail,
  };
}

function evaluateBalancePillar(
  ctx: OrderFlowEvaluationContext,
  cfg: OrderFlowSoftFilterConfig['balance'],
): { pillar: OrderFlowPillarScore; profile: OrderFlowVolumeProfile } {
  const profile = computeVolumeProfileLevels(ctx.candles, cfg.vp_lookback_sessions);
  const lastPrice = ctx.candles[ctx.candles.length - 1]?.close ?? null;

  if (profile.vah === null || profile.poc === null || profile.val === null || lastPrice === null) {
    return {
      profile,
      pillar: {
        name: 'balance',
        label: 'Balance (Volume Profile)',
        score: 52,
        weight: cfg.balance_weight,
        available: false,
        contradicting: false,
        detail: 'Sin Volume Profile suficiente; nivel neutral.',
      },
    };
  }

  const tol = cfg.va_rejection_tolerance;
  const distToVah = (profile.vah - lastPrice) / lastPrice;
  const distBelowVal = (profile.val - lastPrice) / lastPrice;
  const distToPoc = Math.abs(lastPrice - profile.poc) / lastPrice;

  let score = 58;
  let contradicting = false;
  let detail = `VAH ${profile.vah} · POC ${profile.poc} · VAL ${profile.val}.`;

  if (ctx.direction === 'long') {
    // Penalize chasing buys right below VAH resistance
    if (distToVah >= 0 && distToVah <= tol) {
      score = 22;
      contradicting = true;
      detail = `Compra perseguida justo bajo VAH (${profile.vah}); riesgo de rechazo en techo de valor.`;
    } else if (Math.abs(lastPrice - profile.val) / lastPrice <= tol * 1.4 || distToPoc <= tol * 1.2) {
      score = 82;
      detail = `Long alineado en soporte de Value Area (VAL ${profile.val} / POC ${profile.poc}).`;
    }
  } else {
    // Penalize chasing sells right after losing VAL without retest
    if (distBelowVal > 0 && distBelowVal <= tol * 1.5) {
      score = 22;
      contradicting = true;
      detail = `Venta perseguida bajo VAL (${profile.val}) sin retesteo limpio.`;
    } else if (Math.abs(lastPrice - profile.vah) / lastPrice <= tol * 1.4 || distToPoc <= tol * 1.2) {
      score = 82;
      detail = `Short alineado en resistencia de Value Area (VAH ${profile.vah} / POC ${profile.poc}).`;
    }
  }

  return {
    profile,
    pillar: {
      name: 'balance',
      label: 'Balance (Volume Profile)',
      score: Math.round(clamp(score, 0, 100)),
      weight: cfg.balance_weight,
      available: true,
      contradicting,
      detail,
    },
  };
}

/**
 * Pure, deterministic, non-blocking Order Flow Soft Filter evaluation.
 * Keeps SMC/ICT + EMA 15/50 + RSI 14 + ATR x3 + adjusted breakeven intact.
 */
export function evaluateOrderFlowConfirmation(
  rawCtx: OrderFlowEvaluationContext,
  rawConfig?: Partial<OrderFlowSoftFilterConfig> | null,
): OrderFlowSoftFilterEvaluation {
  const cfg = sanitizeOrderFlowSoftFilterConfig(rawConfig);
  const validated = validateOrderFlowContext(rawCtx);
  const ctx = validated.context;
  const warnings = [...validated.warnings];

  const hasFootprint = (ctx.footprint_bars?.length ?? 0) >= 3;
  const hasTape = (ctx.tape_trades?.length ?? 0) >= 4;
  const hasDepth = (ctx.depth_bids?.length ?? 0) >= 3 && (ctx.depth_asks?.length ?? 0) >= 3;
  const hasRealMicroFeed =
    ctx.feed_available !== false &&
    !ctx.is_synthetic_or_simulated &&
    (hasFootprint || hasTape || hasDepth);

  const fallback_used = !hasRealMicroFeed;
  const mode: OrderFlowSoftFilterEvaluation['mode'] = fallback_used
    ? 'FALLBACK_MODE'
    : 'ACTIVE_FLOW';

  const absorption = evaluateAbsorptionPillar(ctx, cfg.absorption);
  const aggression = evaluateAggressionPillar(ctx, cfg.aggression);
  const exhaustion = evaluateExhaustionPillar(ctx, cfg.exhaustion);
  const { pillar: balance, profile: volume_profile } = evaluateBalancePillar(ctx, cfg.balance);

  const pillarList = [absorption, aggression, exhaustion, balance];
  let weightedSum = 0;
  let totalActiveWeight = 0;
  let contradictingCount = 0;

  for (const p of pillarList) {
    if (p.available) {
      weightedSum += p.score * p.weight;
      totalActiveWeight += p.weight;
      if (p.contradicting) contradictingCount += 1;
    }
  }

  let baseScore =
    totalActiveWeight > 0 ? weightedSum / totalActiveWeight : cfg.fallback_mode.neutral_score;

  // In FALLBACK_MODE, anchor missing DOM/footprint softly around neutral_score so missing feeds never penalize into skip
  if (fallback_used) {
    baseScore = cfg.fallback_mode.neutral_score * 0.65 + baseScore * 0.35;
    baseScore = clamp(baseScore, 45, 78);
    warnings.push(
      'Feed de footprint/tape/DOM no disponible o sintético; operando en FALLBACK_MODE con base técnica + riesgo.',
    );
  }

  // Optional disabled-by-default hooks (VWAP + Gamma Regime)
  let vwap_active = false;
  let vwap_adjustment = 0;
  let vwap_note: string | null = null;
  const lastClose = ctx.candles[ctx.candles.length - 1]?.close ?? null;
  if (cfg.optional_hooks.vwap.enabled && ctx.vwap_context && lastClose !== null) {
    vwap_active = true;
    const distPct = Math.abs(lastClose - ctx.vwap_context.vwap) / lastClose;
    const favorableSide =
      (ctx.direction === 'long' && lastClose >= ctx.vwap_context.vwap * 0.999) ||
      (ctx.direction === 'short' && lastClose <= ctx.vwap_context.vwap * 1.001);
    if (favorableSide && distPct <= cfg.optional_hooks.vwap.max_distance_pct) {
      vwap_adjustment = cfg.optional_hooks.vwap.weight_bonus;
      vwap_note = `VWAP favorable (${ctx.vwap_context.vwap}).`;
    } else if (!favorableSide && distPct > cfg.optional_hooks.vwap.max_distance_pct) {
      vwap_adjustment = -Math.round(cfg.optional_hooks.vwap.weight_bonus * 0.75);
      vwap_note = `Precio extendido contra VWAP (${ctx.vwap_context.vwap}).`;
    }
  }

  let gamma_active = false;
  let gamma_adjustment = 0;
  let gamma_note: string | null = null;
  if (cfg.optional_hooks.gamma.enabled && ctx.gamma_context) {
    gamma_active = true;
    if (
      ctx.gamma_context.regime === 'positive' &&
      cfg.optional_hooks.gamma.positive_gamma_reversion_bias
    ) {
      gamma_adjustment = ctx.in_ob_or_liquidity_zone
        ? cfg.optional_hooks.gamma.weight_bonus
        : -Math.round(cfg.optional_hooks.gamma.weight_bonus * 0.5);
      gamma_note = 'Gamma positiva: sesgo de reversión/freno en extremos.';
    } else if (
      ctx.gamma_context.regime === 'negative' &&
      cfg.optional_hooks.gamma.negative_gamma_acceleration_bias
    ) {
      gamma_adjustment = Math.round(cfg.optional_hooks.gamma.weight_bonus * 0.75);
      gamma_note = 'Gamma negativa: sesgo de aceleración direccional.';
    }
  }

  const orderflow_score = Math.round(
    clamp(baseScore + vwap_adjustment + gamma_adjustment, 0, 100),
  );

  // Funded account risk limits check (5% daily loss / 10% total drawdown)
  const dailyLossPct = Math.max(0, Number(ctx.account_risk?.daily_loss_pct ?? 0));
  const totalDdPct = Math.max(0, Number(ctx.account_risk?.total_drawdown_pct ?? 0));
  const dailyBreached = dailyLossPct >= cfg.account_risk.max_daily_loss_pct;
  const totalBreached = totalDdPct >= cfg.account_risk.max_total_drawdown_pct;
  const dailyCaution =
    !dailyBreached &&
    dailyLossPct >= cfg.account_risk.max_daily_loss_pct * cfg.account_risk.caution_threshold_ratio;
  const totalCaution =
    !totalBreached &&
    totalDdPct >= cfg.account_risk.max_total_drawdown_pct * cfg.account_risk.caution_threshold_ratio;
  const account_risk_status: OrderFlowSoftFilterEvaluation['account_risk_status'] =
    dailyBreached || totalBreached ? 'breached' : dailyCaution || totalCaution ? 'caution' : 'ok';

  // Soft Filter Decision Logic (base technical entry remains valid unless extreme active contradiction or funded risk breach)
  const technical_base_valid = Boolean(ctx.smc_valid);
  let decision: OrderFlowSoftFilterDecision = 'full';
  let size_multiplier = 1.0;
  let reason = '';

  if (account_risk_status === 'breached') {
    decision = 'skip';
    size_multiplier = 0;
    const breachParts: string[] = [];
    if (dailyBreached) {
      breachParts.push(`pérdida diaria ${dailyLossPct.toFixed(2)}% >= ${cfg.account_risk.max_daily_loss_pct}%`);
    }
    if (totalBreached) {
      breachParts.push(`drawdown total ${totalDdPct.toFixed(2)}% >= ${cfg.account_risk.max_total_drawdown_pct}%`);
    }
    reason = `Límite de cuenta fondeada alcanzado (${breachParts.join(' · ')}); ejecución bloqueada por riesgo.`;
  } else if (!technical_base_valid) {
    decision = 'skip';
    size_multiplier = 0;
    reason = 'Estructura base SMC/ICT o filtros técnicos no válidos.';
  } else if (!cfg.enabled) {
    decision = 'full';
    size_multiplier = 1.0;
    reason = 'Soft filter Order Flow desactivado; operando base técnica al 100%.';
  } else if (fallback_used) {
    if (ctx.is_synthetic_or_simulated && cfg.fallback_mode.reduced_when_simulated) {
      decision = 'reduced';
      size_multiplier = 0.65;
      reason = 'FALLBACK_MODE (feed sintético/simulado): base técnica válida, tamaño reducido por precaución.';
    } else {
      decision = cfg.fallback_mode.default_decision;
      size_multiplier = decision === 'full' ? 1.0 : 0.75;
      reason =
        'FALLBACK_MODE: sin footprint/tape real; entrada base SMC/ICT + EMAs/RSI/ATR x3 válida sin bloqueo.';
    }
  } else if (
    orderflow_score <= cfg.scoring.extreme_contradiction_skip_score &&
    contradictingCount >= cfg.scoring.min_contradicting_pillars_for_skip
  ) {
    decision = 'skip';
    size_multiplier = 0;
    reason = `Contradicción extrema de Order Flow (${orderflow_score}/100, ${contradictingCount} pilares en contra).`;
  } else if (orderflow_score >= cfg.scoring.full_size_min_score) {
    decision = 'full';
    size_multiplier = 1.0;
    reason = `Order Flow confirma entrada (${orderflow_score}/100) — tamaño completo.`;
  } else {
    decision = 'reduced';
    size_multiplier = orderflow_score >= cfg.scoring.reduced_size_min_score ? 0.65 : 0.5;
    reason = `Order Flow mixto/cauteloso (${orderflow_score}/100) — tamaño reducido (${size_multiplier}x) sin bloquear base técnica.`;
  }

  if (account_risk_status === 'caution' && decision !== 'skip') {
    decision = 'reduced';
    size_multiplier = Math.min(size_multiplier, 0.5);
    reason = `${reason} Riesgo fondeada en precaución (diaria ${dailyLossPct.toFixed(1)}% / DD ${totalDdPct.toFixed(1)}%) — tamaño limitado a ${size_multiplier}x.`;
    warnings.push('Cuenta acercándose a límite de drawdown de fondeo; tamaño reducido a 0.5x.');
  }

  const timestamp_utc = new Date(ctx.now_ms ?? Date.now()).toISOString();
  const audit: OrderFlowAuditRecord = {
    signal_id: ctx.signal_id ?? `SIG-${Date.now()}`,
    smc_valid: technical_base_valid,
    orderflow_score,
    fallback_used,
    decision,
    size_multiplier,
    reason,
    symbol: ctx.symbol,
    timeframe: ctx.timeframe,
    direction: ctx.direction,
    timestamp_utc,
    account_risk_status,
    pillar_scores: {
      absorption: absorption.score,
      aggression: aggression.score,
      exhaustion: exhaustion.score,
      balance: balance.score,
    },
  };

  return {
    mode,
    fallback_used,
    smc_valid: technical_base_valid,
    technical_base_valid,
    orderflow_score,
    decision,
    size_multiplier,
    reason,
    account_risk_status,
    pillars: {
      absorption,
      aggression,
      exhaustion,
      balance,
    },
    volume_profile,
    optional_hooks_applied: {
      vwap_active,
      vwap_adjustment,
      vwap_note,
      gamma_active,
      gamma_adjustment,
      gamma_note,
    },
    warnings,
    audit,
  };
}
