import type {
  CapitalRiskConfig,
  CapitalRiskSummary,
  DailyEquityBar,
  EntryConfirmationRecord,
} from '../types/market.ts';

export const DEFAULT_CAPITAL_RISK_CONFIG: CapitalRiskConfig = {
  initialCapitalUsd: 100,
  profitTargetPct: 10,
  dailyDrawdownLimitPct: 5,
  maxDrawdownLimitPct: 10,
  riskPerTradePct: 1,
  leverage: 20,
};

function clampFinite(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function round2(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

export function sanitizeCapitalRiskConfig(
  raw?: Partial<CapitalRiskConfig> | null,
): CapitalRiskConfig {
  return {
    initialCapitalUsd: round2(
      clampFinite(
        raw?.initialCapitalUsd,
        DEFAULT_CAPITAL_RISK_CONFIG.initialCapitalUsd,
        100,
        10_000_000,
      ),
    ),
    profitTargetPct: round2(
      clampFinite(
        raw?.profitTargetPct,
        DEFAULT_CAPITAL_RISK_CONFIG.profitTargetPct,
        0.1,
        1000,
      ),
    ),
    dailyDrawdownLimitPct: round2(
      clampFinite(
        raw?.dailyDrawdownLimitPct,
        DEFAULT_CAPITAL_RISK_CONFIG.dailyDrawdownLimitPct,
        0.1,
        100,
      ),
    ),
    maxDrawdownLimitPct: round2(
      clampFinite(
        raw?.maxDrawdownLimitPct,
        DEFAULT_CAPITAL_RISK_CONFIG.maxDrawdownLimitPct,
        0.1,
        100,
      ),
    ),
    riskPerTradePct: round2(
      clampFinite(
        raw?.riskPerTradePct,
        DEFAULT_CAPITAL_RISK_CONFIG.riskPerTradePct,
        0.05,
        100,
      ),
    ),
    leverage: round2(
      clampFinite(raw?.leverage, DEFAULT_CAPITAL_RISK_CONFIG.leverage, 1, 1000),
    ),
  };
}

function resolveTradeDateUtc(trade: EntryConfirmationRecord): string {
  if (typeof trade.exitTime === 'number' && Number.isFinite(trade.exitTime) && trade.exitTime > 0) {
    return new Date(trade.exitTime * 1000).toISOString().slice(0, 10);
  }
  if (typeof trade.timestampUtc === 'string' && trade.timestampUtc.length >= 10) {
    const ms = Date.parse(trade.timestampUtc);
    if (Number.isFinite(ms)) {
      return new Date(ms).toISOString().slice(0, 10);
    }
  }
  return new Date(
    (Number.isFinite(trade.candleTime) ? trade.candleTime : Math.floor(Date.now() / 1000)) * 1000,
  )
    .toISOString()
    .slice(0, 10);
}

function resolveTradeSortSeconds(trade: EntryConfirmationRecord): number {
  if (typeof trade.exitTime === 'number' && Number.isFinite(trade.exitTime) && trade.exitTime > 0) {
    return trade.exitTime;
  }
  if (typeof trade.candleTime === 'number' && Number.isFinite(trade.candleTime) && trade.candleTime > 0) {
    return trade.candleTime;
  }
  const ms = Date.parse(trade.timestampUtc);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

function resolveTradeEntryPrice(trade: EntryConfirmationRecord): number {
  if (typeof trade.entryPrice === 'number' && Number.isFinite(trade.entryPrice) && trade.entryPrice > 0) {
    return trade.entryPrice;
  }
  const mid = (trade.zoneLow + trade.zoneHigh) / 2;
  return Number.isFinite(mid) && mid > 0 ? mid : 0;
}

function resolveClosedExitPrice(trade: EntryConfirmationRecord): number | null {
  if (typeof trade.exitPrice === 'number' && Number.isFinite(trade.exitPrice) && trade.exitPrice > 0) {
    return trade.exitPrice;
  }
  if (trade.closedReason === 'SL') return trade.invalidationPrice;
  if (trade.closedReason === 'TP1') return trade.tp1;
  if (trade.closedReason === 'TP2') return trade.tp2;
  return null;
}

function computeClosedTradeRMultiple(trade: EntryConfirmationRecord): number {
  const entry = resolveTradeEntryPrice(trade);
  const sl = trade.invalidationPrice;
  const exit = resolveClosedExitPrice(trade);
  if (entry <= 0 || !Number.isFinite(sl) || exit === null || !Number.isFinite(exit)) {
    if (trade.closedReason === 'SL') return -1;
    if (trade.closedReason === 'TP1') return 2;
    if (trade.closedReason === 'TP2') return 4;
    return 0;
  }
  const riskDist = Math.max(Math.abs(entry - sl), entry * 0.0005, 1e-8);
  const rawR = trade.side === 'LONG' ? (exit - entry) / riskDist : (entry - exit) / riskDist;
  const clamped = Math.min(10, Math.max(-2.5, rawR));
  return Number.isFinite(clamped) ? clamped : 0;
}

export interface ComputeCapitalRiskInput {
  trades: EntryConfirmationRecord[];
  currentPrice?: number | null;
  config?: Partial<CapitalRiskConfig> | null;
  nowMs?: number;
}

/**
 * Pure deterministic Capitalization & Prop Risk aggregator.
 * Computes realized PnL, floating UPL, margin level, HWM drawdown,
 * daily drawdown, and daily equity change series from bot confirmations.
 */
export function computeCapitalRiskSummary(
  input: ComputeCapitalRiskInput,
): CapitalRiskSummary {
  const config = sanitizeCapitalRiskConfig(input.config);
  const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const currentDateUtc = new Date(nowMs).toISOString().slice(0, 10);

  // Deduplicate trades by ID, preserving latest version
  const dedupMap = new Map<string, EntryConfirmationRecord>();
  for (const t of input.trades ?? []) {
    if (t && typeof t.id === 'string' && t.id) {
      dedupMap.set(t.id, t);
    }
  }
  const uniqueTrades = Array.from(dedupMap.values());

  const closedTrades = uniqueTrades
    .filter((t) => t.closedReason === 'SL' || t.closedReason === 'TP1' || t.closedReason === 'TP2')
    .sort((a, b) => resolveTradeSortSeconds(a) - resolveTradeSortSeconds(b));

  const openConfirmedTrades = uniqueTrades.filter(
    (t) => t.state === 'CONFIRMADA' && !t.closedReason,
  );
  const candidatesCount = uniqueTrades.filter(
    (t) => (t.state === 'CANDIDATA_A_VERIFICAR' || t.state === 'RETEST_ZONA') && !t.closedReason,
  ).length;
  const invalidatedCount = uniqueTrades.filter(
    (t) => t.state === 'INVALIDADA' && t.closedReason !== 'SL',
  ).length;

  let balanceUsd = config.initialCapitalUsd;
  let highWaterMarkUsd = config.initialCapitalUsd;
  let maxTotalDrawdownUsd = 0;
  let maxTotalDrawdownPct = 0;
  let maxDailyDrawdownUsd = 0;
  let maxDailyDrawdownPct = 0;
  let winsCount = 0;
  let lossesCount = 0;
  let tp1Count = 0;
  let tp2Count = 0;

  interface DayAccumulator {
    dateUtc: string;
    trades: number;
    wins: number;
    losses: number;
    pnlUsd: number;
    startBalanceUsd: number;
    endBalanceUsd: number;
    dayLowBalanceUsd: number;
  }

  const dayMap = new Map<string, DayAccumulator>();

  for (const trade of closedTrades) {
    const dateUtc = resolveTradeDateUtc(trade);
    let day = dayMap.get(dateUtc);
    if (!day) {
      day = {
        dateUtc,
        trades: 0,
        wins: 0,
        losses: 0,
        pnlUsd: 0,
        startBalanceUsd: balanceUsd,
        endBalanceUsd: balanceUsd,
        dayLowBalanceUsd: balanceUsd,
      };
      dayMap.set(dateUtc, day);
    }

    const effectiveRiskBase = Math.max(config.initialCapitalUsd * 0.25, balanceUsd);
    const riskUsd = effectiveRiskBase * (config.riskPerTradePct / 100);
    const rMult = computeClosedTradeRMultiple(trade);
    const pnlUsd = rMult * riskUsd;

    balanceUsd = Math.max(0, balanceUsd + pnlUsd);
    day.trades += 1;
    if (trade.closedReason === 'TP1') tp1Count += 1;
    if (trade.closedReason === 'TP2') tp2Count += 1;
    if (pnlUsd >= 0) {
      day.wins += 1;
      winsCount += 1;
    } else {
      day.losses += 1;
      lossesCount += 1;
    }
    day.pnlUsd += pnlUsd;
    day.endBalanceUsd = balanceUsd;
    day.dayLowBalanceUsd = Math.min(day.dayLowBalanceUsd, balanceUsd);

    if (balanceUsd > highWaterMarkUsd) {
      highWaterMarkUsd = balanceUsd;
    }
    const ddUsd = Math.max(0, highWaterMarkUsd - balanceUsd);
    const ddPct = highWaterMarkUsd > 0 ? (ddUsd / highWaterMarkUsd) * 100 : 0;
    if (ddUsd > maxTotalDrawdownUsd) {
      maxTotalDrawdownUsd = ddUsd;
    }
    if (ddPct > maxTotalDrawdownPct) {
      maxTotalDrawdownPct = ddPct;
    }
  }

  // Evaluate active floating UPL and margin usage on open CONFIRMADA entries
  let uplUsd = 0;
  let marginUsedUsd = 0;
  const livePrice =
    typeof input.currentPrice === 'number' && Number.isFinite(input.currentPrice) && input.currentPrice > 0
      ? input.currentPrice
      : null;

  for (const openTrade of openConfirmedTrades) {
    const entry = resolveTradeEntryPrice(openTrade);
    const sl = openTrade.invalidationPrice;
    if (entry <= 0 || !Number.isFinite(sl)) continue;
    const riskDist = Math.max(Math.abs(entry - sl), entry * 0.0005, 1e-8);
    const effectiveRiskBase = Math.max(config.initialCapitalUsd * 0.25, balanceUsd);
    const riskUsd = effectiveRiskBase * (config.riskPerTradePct / 100);
    const units = riskUsd / riskDist;
    const notionalUsd = units * entry;
    marginUsedUsd += notionalUsd / config.leverage;

    if (livePrice !== null) {
      const floatingR =
        openTrade.side === 'LONG'
          ? (livePrice - entry) / riskDist
          : (entry - livePrice) / riskDist;
      const clampedR = Math.min(10, Math.max(-2, floatingR));
      uplUsd += clampedR * riskUsd;
    }
  }

  const equityUsd = Math.max(0, balanceUsd + uplUsd);
  if (equityUsd > highWaterMarkUsd) {
    highWaterMarkUsd = equityUsd;
  }

  // Build sorted daily bar series
  const dailySeries: DailyEquityBar[] = Array.from(dayMap.values())
    .sort((a, b) => a.dateUtc.localeCompare(b.dateUtc))
    .map((day) => {
      const isToday = day.dateUtc === currentDateUtc;
      const effectiveLow = isToday ? Math.min(day.dayLowBalanceUsd, equityUsd) : day.dayLowBalanceUsd;
      const dailyDdUsd = Math.max(0, day.startBalanceUsd - effectiveLow);
      const dailyDdPct = day.startBalanceUsd > 0 ? (dailyDdUsd / day.startBalanceUsd) * 100 : 0;
      if (dailyDdUsd > maxDailyDrawdownUsd) {
        maxDailyDrawdownUsd = dailyDdUsd;
      }
      if (dailyDdPct > maxDailyDrawdownPct) {
        maxDailyDrawdownPct = dailyDdPct;
      }
      return {
        dateUtc: day.dateUtc,
        trades: day.trades,
        wins: day.wins,
        losses: day.losses,
        winratePct: day.trades > 0 ? round2((day.wins / day.trades) * 100) : 0,
        pnlUsd: round2(day.pnlUsd),
        pnlPct: day.startBalanceUsd > 0 ? round2((day.pnlUsd / day.startBalanceUsd) * 100) : 0,
        startBalanceUsd: round2(day.startBalanceUsd),
        endBalanceUsd: round2(day.endBalanceUsd),
        dailyDrawdownUsd: round2(dailyDdUsd),
        dailyDrawdownPct: round2(dailyDdPct),
      };
    });

  // Current day drawdown (considering floating UPL even if no trade closed today)
  const todayBar = dayMap.get(currentDateUtc);
  const todayStartBalance = todayBar ? todayBar.startBalanceUsd : balanceUsd;
  const currentDailyLow = todayBar ? Math.min(todayBar.dayLowBalanceUsd, equityUsd) : Math.min(balanceUsd, equityUsd);
  const currentDailyDrawdownUsd = Math.max(0, todayStartBalance - currentDailyLow);
  const currentDailyDrawdownPct =
    todayStartBalance > 0 ? (currentDailyDrawdownUsd / todayStartBalance) * 100 : 0;
  maxDailyDrawdownUsd = Math.max(maxDailyDrawdownUsd, currentDailyDrawdownUsd);
  maxDailyDrawdownPct = Math.max(maxDailyDrawdownPct, currentDailyDrawdownPct);

  const currentTotalDrawdownUsd = Math.max(0, highWaterMarkUsd - equityUsd);
  const currentTotalDrawdownPct =
    highWaterMarkUsd > 0 ? (currentTotalDrawdownUsd / highWaterMarkUsd) * 100 : 0;
  maxTotalDrawdownUsd = Math.max(maxTotalDrawdownUsd, currentTotalDrawdownUsd);
  maxTotalDrawdownPct = Math.max(maxTotalDrawdownPct, currentTotalDrawdownPct);

  const netCumulativePnlUsd = equityUsd - config.initialCapitalUsd;
  const realizedPnlUsd = balanceUsd - config.initialCapitalUsd;
  const totalReturnPct =
    config.initialCapitalUsd > 0 ? (netCumulativePnlUsd / config.initialCapitalUsd) * 100 : 0;
  const uplPct = balanceUsd > 0 ? (uplUsd / balanceUsd) * 100 : 0;

  const profitTargetUsd = config.initialCapitalUsd * (config.profitTargetPct / 100);
  const targetCompletionPct =
    profitTargetUsd > 0 ? (netCumulativePnlUsd / profitTargetUsd) * 100 : 0;
  const targetProgressPct = Math.min(100, Math.max(0, targetCompletionPct));

  const dailyDrawdownLimitUsd = todayStartBalance * (config.dailyDrawdownLimitPct / 100);
  const maxDrawdownLimitUsd = highWaterMarkUsd * (config.maxDrawdownLimitPct / 100);

  const marginLevelPct =
    marginUsedUsd > 0 ? Math.min(99_999, Math.max(0, (equityUsd / marginUsedUsd) * 100)) : null;

  const closedTradesCount = closedTrades.length;
  const winratePct = closedTradesCount > 0 ? (winsCount / closedTradesCount) * 100 : 0;
  const dataSourceLabel =
    uniqueTrades.length > 0
      ? `Alertas y confirmaciones históricas del Radar (${uniqueTrades.length} registros; sin filtro MT5/magic_number conectado)`
      : 'Alertas y confirmaciones del Radar (0 registros todavía — no se inventan operaciones)';

  return {
    config,
    balanceUsd: round2(balanceUsd),
    equityUsd: round2(equityUsd),
    uplUsd: round2(uplUsd),
    uplPct: round2(uplPct),
    realizedPnlUsd: round2(realizedPnlUsd),
    totalReturnPct: round2(totalReturnPct),
    profitTargetUsd: round2(profitTargetUsd),
    targetProgressPct: round2(targetProgressPct),
    targetCompletionPct: round2(targetCompletionPct),
    highWaterMarkUsd: round2(highWaterMarkUsd),
    currentDailyDrawdownUsd: round2(currentDailyDrawdownUsd),
    currentDailyDrawdownPct: round2(currentDailyDrawdownPct),
    maxDailyDrawdownUsd: round2(maxDailyDrawdownUsd),
    maxDailyDrawdownPct: round2(maxDailyDrawdownPct),
    dailyDrawdownLimitUsd: round2(dailyDrawdownLimitUsd),
    currentTotalDrawdownUsd: round2(currentTotalDrawdownUsd),
    currentTotalDrawdownPct: round2(currentTotalDrawdownPct),
    maxTotalDrawdownUsd: round2(maxTotalDrawdownUsd),
    maxTotalDrawdownPct: round2(maxTotalDrawdownPct),
    maxDrawdownLimitUsd: round2(maxDrawdownLimitUsd),
    marginUsedUsd: round2(marginUsedUsd),
    marginLevelPct: marginLevelPct !== null ? round2(marginLevelPct) : null,
    openPositionsCount: openConfirmedTrades.length,
    closedTradesCount,
    winsCount,
    lossesCount,
    tp1Count,
    tp2Count,
    candidatesCount,
    invalidatedCount,
    winratePct: round2(winratePct),
    startingDayEquityUsd: round2(todayStartBalance),
    dataSourceMode: 'radar_confirmations',
    dataSourceLabel,
    magicNumberFilter: null,
    dailySeries,
    currentDateUtc,
    updatedAtUtc: new Date(nowMs).toISOString(),
  };
}
