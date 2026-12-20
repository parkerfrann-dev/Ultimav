import type {
  AdaptiveFilterAction,
  AdaptiveFilterRuleJson,
  AdaptiveRuleOosValidation,
  AuditContextComparisonRow,
  AuditedTradeRecord,
  AuditPatternSummary,
  AuditRuleProposal,
  Candle,
  EntryConfirmationRecord,
  QuantAuditReport,
} from '../types/market';

export const OOS_MIN_TRADES = 20;
export const OOS_MIN_PROFIT_FACTOR = 1.35;
const MAX_IMPORT_BYTES = 512 * 1024;
const MAX_IMPORT_ROWS = 2500;

export interface BarRegimeSnapshot {
  ema15: number | null;
  ema50: number | null;
  emaAlignment: string;
  rsi14: number | null;
  rsiBand: string;
  atr: number | null;
  atrRatio: number | null;
  atrRegime: string;
  sessionUtc: string;
  sessionGmt3: string;
  hourUtc: number;
  hourGmt3: number;
}

export function classifySessionFromHourUtc(hourUtc: number): {
  sessionUtc: string;
  sessionGmt3: string;
} {
  const h = ((Math.floor(hourUtc) % 24) + 24) % 24;
  if (h < 7) {
    return { sessionUtc: 'Asia (00-07 UTC)', sessionGmt3: 'Asia (21-04 GMT-3)' };
  }
  if (h === 7) {
    return { sessionUtc: 'Frankfurt (07-08 UTC)', sessionGmt3: 'Frankfurt (04-05 GMT-3)' };
  }
  if (h < 12) {
    return { sessionUtc: 'Londres (08-12 UTC)', sessionGmt3: 'Londres (05-09 GMT-3)' };
  }
  if (h < 16) {
    return { sessionUtc: 'Overlap LON/NY (12-16 UTC)', sessionGmt3: 'Overlap LON/NY (09-13 GMT-3)' };
  }
  if (h < 21) {
    return { sessionUtc: 'Nueva York (16-21 UTC)', sessionGmt3: 'Nueva York (13-18 GMT-3)' };
  }
  return { sessionUtc: 'Cierre (21-00 UTC)', sessionGmt3: 'Cierre (18-21 GMT-3)' };
}

export function formatDualTimestamps(unixSec: number): {
  timestampSec: number;
  timestampUtc: string;
  timestampGmt3: string;
  hourUtc: number;
  hourGmt3: number;
  sessionUtc: string;
  sessionGmt3: string;
} {
  const safeSec = Number.isFinite(unixSec) && unixSec > 0 ? Math.floor(unixSec) : Math.floor(Date.now() / 1000);
  const utcDate = new Date(safeSec * 1000);
  const gmt3Date = new Date((safeSec - 3 * 3600) * 1000);

  const fmt = (d: Date) => {
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mi = String(d.getUTCMinutes()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
  };

  const hourUtc = utcDate.getUTCHours();
  const hourGmt3 = gmt3Date.getUTCHours();
  const { sessionUtc, sessionGmt3 } = classifySessionFromHourUtc(hourUtc);

  return {
    timestampSec: safeSec,
    timestampUtc: `${fmt(utcDate)} UTC`,
    timestampGmt3: `${fmt(gmt3Date)} GMT-3`,
    hourUtc,
    hourGmt3,
    sessionUtc,
    sessionGmt3,
  };
}

export function parseTimestampToUnixSec(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) {
        return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
      }
    }
    const normalized = trimmed.replace(' UTC', 'Z').replace(' GMT-3', '-03:00');
    const ms = Date.parse(normalized);
    if (Number.isFinite(ms)) return Math.floor(ms / 1000);
    const msFallback = Date.parse(trimmed);
    if (Number.isFinite(msFallback)) return Math.floor(msFallback / 1000);
  }
  return null;
}

export function computeEmaSeries(values: number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  if (values.length < period || period <= 0) return out;
  let sum = 0;
  for (let i = 0; i < period; i += 1) {
    sum += values[i];
  }
  let ema = sum / period;
  out[period - 1] = ema;
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i += 1) {
    ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

export function computeWilderRsiAtIndexSeries(candles: Candle[], period = 14): Array<number | null> {
  const out: Array<number | null> = new Array(candles.length).fill(null);
  if (candles.length <= period) return out;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i += 1) {
    const diff = candles[i].close - candles[i - 1].close;
    if (diff >= 0) avgGain += diff;
    else avgLoss += Math.abs(diff);
  }
  avgGain /= period;
  avgLoss /= period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < candles.length; i += 1) {
    const diff = candles[i].close - candles[i - 1].close;
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

export function computeAtrSeries(candles: Candle[], period = 14): Array<number | null> {
  const out: Array<number | null> = new Array(candles.length).fill(null);
  if (candles.length <= period) return out;
  const trs: number[] = new Array(candles.length).fill(0);
  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];
    if (i === 0) {
      trs[i] = Math.max(0, c.high - c.low);
    } else {
      const prevClose = candles[i - 1].close;
      trs[i] = Math.max(
        c.high - c.low,
        Math.abs(c.high - prevClose),
        Math.abs(c.low - prevClose),
      );
    }
  }
  let sum = 0;
  for (let i = 1; i <= period; i += 1) sum += trs[i];
  let atr = sum / period;
  out[period] = atr;
  for (let i = period + 1; i < candles.length; i += 1) {
    atr = (atr * (period - 1) + trs[i]) / period;
    out[i] = atr;
  }
  return out;
}

export function classifyEmaAlignment(
  ema15: number | null,
  ema50: number | null,
  prevEma15: number | null,
  refPrice: number,
): string {
  if (ema15 === null || ema50 === null || !Number.isFinite(ema15) || !Number.isFinite(ema50)) {
    return 'sin_dato';
  }
  const priceBase = refPrice > 0 ? refPrice : Math.max(1, ema50);
  const spreadPct = Math.abs(ema15 - ema50) / priceBase;
  if (spreadPct < 0.00045) {
    return 'plana_cruce';
  }
  const slope = prevEma15 !== null ? ema15 - prevEma15 : 0;
  if (ema15 > ema50) {
    return slope >= 0 ? 'alcista_alineada' : 'alcista_debilitada';
  }
  return slope <= 0 ? 'bajista_alineada' : 'bajista_debilitada';
}

export function classifyRsiBand(rsi14: number | null): string {
  if (rsi14 === null || !Number.isFinite(rsi14)) return 'sin_dato';
  if (rsi14 < 30) return 'sobreventa (<30)';
  if (rsi14 < 45) return 'debilidad (30-45)';
  if (rsi14 <= 55) return 'neutral (45-55)';
  if (rsi14 <= 70) return 'fuerza (55-70)';
  return 'sobrecompra (>70)';
}

export function classifyAtrRegime(atrRatio: number | null): string {
  if (atrRatio === null || !Number.isFinite(atrRatio) || atrRatio <= 0) return 'normal';
  if (atrRatio < 0.78) return 'baja';
  if (atrRatio <= 1.28) return 'normal';
  if (atrRatio <= 1.75) return 'alta';
  return 'extrema';
}

export interface CandleRegimeSeries {
  ema15: Array<number | null>;
  ema50: Array<number | null>;
  rsi14: Array<number | null>;
  atr14: Array<number | null>;
}

export function buildCandleRegimeSeries(candles: Candle[]): CandleRegimeSeries {
  const closes = candles.map((c) => c.close);
  return {
    ema15: computeEmaSeries(closes, 15),
    ema50: computeEmaSeries(closes, 50),
    rsi14: computeWilderRsiAtIndexSeries(candles, 14),
    atr14: computeAtrSeries(candles, 14),
  };
}

export function getRegimeSnapshotAtBar(
  candles: Candle[],
  series: CandleRegimeSeries,
  barIndex: number,
): BarRegimeSnapshot {
  const idx = Math.max(0, Math.min(candles.length - 1, barIndex));
  const c = candles[idx];
  const dual = formatDualTimestamps(c?.time ?? Math.floor(Date.now() / 1000));
  const ema15 = series.ema15[idx] ?? null;
  const ema50 = series.ema50[idx] ?? null;
  const prevEma15 = idx >= 3 ? series.ema15[idx - 3] ?? null : null;
  const rsi14 = series.rsi14[idx] ?? null;
  const atr = series.atr14[idx] ?? null;

  const atrWindowStart = Math.max(0, idx - 48);
  const atrVals: number[] = [];
  for (let i = atrWindowStart; i <= idx; i += 1) {
    const v = series.atr14[i];
    if (v !== null && v > 0) atrVals.push(v);
  }
  let atrRatio: number | null = null;
  if (atr !== null && atrVals.length >= 5) {
    const sorted = [...atrVals].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    if (median > 0) atrRatio = Number((atr / median).toFixed(2));
  }

  return {
    ema15: ema15 !== null ? Number(ema15.toFixed(2)) : null,
    ema50: ema50 !== null ? Number(ema50.toFixed(2)) : null,
    emaAlignment: classifyEmaAlignment(ema15, ema50, prevEma15, c?.close ?? 1),
    rsi14: rsi14 !== null ? Number(rsi14.toFixed(2)) : null,
    rsiBand: classifyRsiBand(rsi14),
    atr: atr !== null ? Number(atr.toFixed(2)) : null,
    atrRatio,
    atrRegime: classifyAtrRegime(atrRatio),
    sessionUtc: dual.sessionUtc,
    sessionGmt3: dual.sessionGmt3,
    hourUtc: dual.hourUtc,
    hourGmt3: dual.hourGmt3,
  };
}

function findClosestBarIndex(candles: Candle[], targetUnixSec: number): number {
  if (candles.length === 0) return -1;
  let lo = 0;
  let hi = candles.length - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (candles[mid].time < targetUnixSec) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(candles[lo - 1].time - targetUnixSec) < Math.abs(candles[lo].time - targetUnixSec)) {
    return lo - 1;
  }
  return lo;
}

function buildPatternSignatureLabel(parts: {
  explicitPattern?: string;
  direction: 'long' | 'short';
  hasBos: boolean;
  hasSweep: boolean;
  hasFvg: boolean;
  smcPhase?: string;
}): string {
  const dirLabel = parts.direction === 'long' ? 'LONG' : 'SHORT';
  if (parts.explicitPattern && parts.explicitPattern.trim()) {
    const clean = parts.explicitPattern.trim();
    return clean.toUpperCase().includes(dirLabel) ? clean : `${clean} (${dirLabel})`;
  }
  const tags: string[] = [];
  if (parts.hasBos) tags.push('BOS');
  if (parts.hasSweep) tags.push('Barrido Liquidez');
  if (parts.hasFvg) tags.push('FVG sin mitigar');
  if (tags.length === 0 && parts.smcPhase && parts.smcPhase.trim()) {
    tags.push(parts.smcPhase.trim());
  }
  if (tags.length === 0) {
    tags.push('Setup SMC/ICT');
  }
  return `${tags.join(' + ')} (${dirLabel})`;
}

export function mapConfirmationsToAuditedTrades(
  confirmations: EntryConfirmationRecord[],
  candlesByTf: Partial<Record<'1m' | '3m' | '5m' | string, Candle[]>>,
): AuditedTradeRecord[] {
  const regimeCache = new Map<string, { candles: Candle[]; series: CandleRegimeSeries }>();
  const getSeriesForTf = (tf: string, snapshotCandles?: Candle[]) => {
    const baseCandles = candlesByTf[tf];
    if (baseCandles && baseCandles.length >= 20) {
      let cached = regimeCache.get(tf);
      if (!cached || cached.candles !== baseCandles) {
        cached = { candles: baseCandles, series: buildCandleRegimeSeries(baseCandles) };
        regimeCache.set(tf, cached);
      }
      return cached;
    }
    if (snapshotCandles && snapshotCandles.length >= 20) {
      return { candles: snapshotCandles, series: buildCandleRegimeSeries(snapshotCandles) };
    }
    return null;
  };

  return confirmations.map((rec) => {
    const direction: 'long' | 'short' = rec.side === 'LONG' ? 'long' : 'short';
    const outcome: AuditedTradeRecord['outcome'] =
      rec.closedReason === 'TP1' || rec.closedReason === 'TP2'
        ? 'win'
        : rec.closedReason === 'SL' || rec.closedReason === 'INVALIDADA' || rec.state === 'INVALIDADA'
          ? 'loss'
          : 'open';

    const rMultiple =
      rec.closedReason === 'TP2'
        ? 4
        : rec.closedReason === 'TP1'
          ? 2
          : rec.closedReason === 'SL'
            ? -1
            : rec.closedReason === 'INVALIDADA' || rec.state === 'INVALIDADA'
              ? -0.5
              : 0;

    const snap = rec.preTradeSnapshot;
    const hasBos = Boolean(snap?.lastStructure && snap.lastStructure.kind === 'BOS');
    const hasSweep = Boolean(
      snap?.liquidityPools.some((l) => l.swept) ||
        rec.reason.toLowerCase().includes('barr') ||
        rec.smcPhase.toLowerCase().includes('sweep') ||
        rec.smcPhase.toLowerCase().includes('barr'),
    );
    const hasFvg = Boolean(
      snap?.activeFvgs.some((f) => f.mitigation !== 'mitigated') ||
        rec.retestZone.toLowerCase().includes('fvg') ||
        rec.reason.toLowerCase().includes('fvg'),
    );

    const dual = formatDualTimestamps(rec.candleTime);
    const tfKey = rec.tf === '1m' || rec.tf === '3m' || rec.tf === '5m' ? rec.tf : '1m';
    const candleCtx = getSeriesForTf(tfKey, snap?.contextCandles);

    let ema15: number | null = null;
    let ema50: number | null = null;
    let emaAlignment = rec.htfBias === 'alcista' ? 'alcista_alineada' : rec.htfBias === 'bajista' ? 'bajista_alineada' : 'plana_cruce';
    let rsi14: number | null = null;
    let rsiBand = 'neutral (45-55)';
    let atr: number | null = null;
    let atrRatio: number | null = null;
    let atrRegime = 'normal';
    let enrichedFromCandles = false;

    if (candleCtx && candleCtx.candles.length >= 20) {
      const idx = findClosestBarIndex(candleCtx.candles, rec.candleTime);
      if (idx >= 0 && Math.abs(candleCtx.candles[idx].time - rec.candleTime) <= 60 * 30) {
        const reg = getRegimeSnapshotAtBar(candleCtx.candles, candleCtx.series, idx);
        ema15 = reg.ema15;
        ema50 = reg.ema50;
        emaAlignment = reg.emaAlignment;
        rsi14 = reg.rsi14;
        rsiBand = reg.rsiBand;
        atr = reg.atr;
        atrRatio = reg.atrRatio;
        atrRegime = reg.atrRegime;
        enrichedFromCandles = true;
      }
    }

    const patternSignature = buildPatternSignatureLabel({
      direction,
      hasBos,
      hasSweep,
      hasFvg,
      smcPhase: rec.smcPhase,
    });

    return {
      id: `radar-${rec.id}`,
      source: 'radar',
      symbol: rec.symbol,
      timeframe: rec.tf,
      direction,
      outcome,
      closedReason: rec.closedReason ?? (rec.state === 'INVALIDADA' ? 'INVALIDADA' : undefined),
      timestampSec: dual.timestampSec,
      timestampUtc: dual.timestampUtc,
      timestampGmt3: dual.timestampGmt3,
      sessionUtc: dual.sessionUtc,
      sessionGmt3: dual.sessionGmt3,
      hourUtc: dual.hourUtc,
      hourGmt3: dual.hourGmt3,
      entryPrice: rec.entryPrice ?? Number(((rec.zoneLow + rec.zoneHigh) / 2).toFixed(2)),
      exitPrice: rec.exitPrice ?? null,
      stopLoss: rec.invalidationPrice,
      takeProfit: rec.tp1,
      rMultiple,
      pnlUsd: null,
      spreadBps: null,
      spreadAbnormal: false,
      patternSignature,
      hasBos,
      hasLiquiditySweep: hasSweep,
      hasUnmitigatedFvg: hasFvg,
      ema15,
      ema50,
      emaAlignment,
      rsi14,
      rsiBand,
      atr,
      atrRatio,
      atrRegime,
      enrichedFromCandles,
      notes: rec.failureDiagnosis || rec.reason,
    };
  });
}

function parseCsvMatrix(text: string): string[][] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return [];
  const firstLine = lines[0];
  const commaCount = (firstLine.match(/,/g) ?? []).length;
  const semiCount = (firstLine.match(/;/g) ?? []).length;
  const sep = semiCount > commaCount ? ';' : ',';

  const rows: string[][] = [];
  for (const line of lines) {
    const cells: string[] = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === sep && !inQuotes) {
        cells.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    cells.push(current.trim());
    rows.push(cells);
  }
  return rows;
}

function toBoolFlag(val: unknown): boolean {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val > 0;
  if (typeof val === 'string') {
    const v = val.trim().toLowerCase();
    return v === 'true' || v === '1' || v === 'yes' || v === 'si' || v === 'sí';
  }
  return false;
}

function toOptionalNum(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const cleaned = val.replace(/[$,%]/g, '').trim();
    if (!cleaned) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function normalizeImportedRow(
  raw: Record<string, unknown>,
  rowIdx: number,
  sourceType: 'imported_json' | 'imported_csv',
  candlesByTf: Partial<Record<'1m' | '3m' | '5m' | string, Candle[]>>,
): { record?: AuditedTradeRecord; error?: string } {
  const lowerMap = new Map<string, unknown>();
  for (const [k, v] of Object.entries(raw)) {
    lowerMap.set(k.trim().toLowerCase().replace(/[\s-]+/g, '_'), v);
  }
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      if (lowerMap.has(k)) {
        const val = lowerMap.get(k);
        if (val !== undefined && val !== null && String(val).trim() !== '') return val;
      }
    }
    return undefined;
  };

  const tsRaw = pick('timestamp', 'timestamp_utc', 'entry_time', 'time', 'date', 'fecha', 'open_time');
  const tsSec = parseTimestampToUnixSec(tsRaw);
  if (!tsSec) {
    return { error: `Fila ${rowIdx + 1}: falta marca de tiempo válida (timestamp/time/date).` };
  }
  const dual = formatDualTimestamps(tsSec);

  const symbol = String(pick('symbol', 'pair', 'activo', 'instrument') ?? 'cryBTCUSD').trim().slice(0, 24);
  const rawTf = String(pick('timeframe', 'tf', 'interval') ?? '1m').trim().toLowerCase();
  const timeframe = rawTf === 'm1' ? '1m' : rawTf === 'm3' ? '3m' : rawTf === 'm5' ? '5m' : rawTf;

  const sideStr = String(pick('direction', 'side', 'tipo', 'type') ?? '').trim().toLowerCase();
  const direction: 'long' | 'short' =
    sideStr.includes('short') || sideStr.includes('sell') || sideStr.includes('venta') || sideStr === 's'
      ? 'short'
      : 'long';

  const outcomeStr = String(pick('outcome', 'result', 'status', 'resultado') ?? '').trim().toLowerCase();
  const closedReasonStr = String(pick('closed_reason', 'close_reason', 'motivo', 'exit_reason') ?? '').trim().toUpperCase();
  const pnlNum = toOptionalNum(pick('pnl', 'pnl_usd', 'profit'));
  const rRaw = toOptionalNum(pick('r_multiple', 'r', 'rr'));

  let outcome: AuditedTradeRecord['outcome'] = 'open';
  if (
    outcomeStr.includes('win') ||
    outcomeStr.includes('tp') ||
    outcomeStr.includes('gan') ||
    closedReasonStr.startsWith('TP') ||
    (pnlNum !== null && pnlNum > 0) ||
    (rRaw !== null && rRaw > 0)
  ) {
    outcome = 'win';
  } else if (
    outcomeStr.includes('loss') ||
    outcomeStr.includes('sl') ||
    outcomeStr.includes('perd') ||
    outcomeStr.includes('stop') ||
    closedReasonStr === 'SL' ||
    (pnlNum !== null && pnlNum < 0) ||
    (rRaw !== null && rRaw < 0)
  ) {
    outcome = 'loss';
  }

  const rMultiple =
    rRaw !== null
      ? Number(rRaw.toFixed(2))
      : outcome === 'win'
        ? 2
        : outcome === 'loss'
          ? -1
          : 0;

  const entryPrice = toOptionalNum(pick('entry_price', 'entry', 'open_price', 'price')) ?? 0;
  const exitPrice = toOptionalNum(pick('exit_price', 'exit', 'close_price'));
  const stopLoss = toOptionalNum(pick('stop_loss', 'sl'));
  const takeProfit = toOptionalNum(pick('take_profit', 'tp'));
  const spreadBps = toOptionalNum(pick('spread_bps', 'spread'));
  const spreadAbnormal =
    toBoolFlag(pick('spread_abnormal', 'anomalia_spread')) ||
    (spreadBps !== null && spreadBps >= 8);

  const explicitPattern = pick('pattern_signature', 'pattern', 'setup', 'combo');
  const patternStr = typeof explicitPattern === 'string' ? explicitPattern.trim() : '';
  const hasBos =
    toBoolFlag(pick('has_bos', 'bos')) ||
    patternStr.toLowerCase().includes('bos');
  const hasLiquiditySweep =
    toBoolFlag(pick('has_sweep', 'liquidity_sweep', 'sweep', 'barrido')) ||
    patternStr.toLowerCase().includes('barr') ||
    patternStr.toLowerCase().includes('sweep');
  const hasUnmitigatedFvg =
    toBoolFlag(pick('has_fvg', 'fvg_unmitigated', 'fvg')) ||
    patternStr.toLowerCase().includes('fvg');

  const patternSignature = buildPatternSignatureLabel({
    explicitPattern: patternStr || undefined,
    direction,
    hasBos,
    hasSweep: hasLiquiditySweep,
    hasFvg: hasUnmitigatedFvg,
  });

  let ema15 = toOptionalNum(pick('ema15', 'ema_15'));
  let ema50 = toOptionalNum(pick('ema50', 'ema_50'));
  const explicitEmaAlign = pick('ema_alignment', 'ema_slope', 'ema');
  let emaAlignment =
    typeof explicitEmaAlign === 'string' && explicitEmaAlign.trim()
      ? explicitEmaAlign.trim().toLowerCase()
      : ema15 !== null && ema50 !== null
        ? classifyEmaAlignment(ema15, ema50, null, entryPrice || 1)
        : 'sin_dato';

  let rsi14 = toOptionalNum(pick('rsi14', 'rsi_14', 'rsi'));
  const explicitRsiBand = pick('rsi_band');
  let rsiBand =
    typeof explicitRsiBand === 'string' && explicitRsiBand.trim()
      ? explicitRsiBand.trim()
      : classifyRsiBand(rsi14);

  let atr = toOptionalNum(pick('atr', 'atr14'));
  let atrRatio = toOptionalNum(pick('atr_ratio'));
  const explicitAtrRegime = pick('atr_regime', 'volatility_regime', 'vol_regime');
  let atrRegime =
    typeof explicitAtrRegime === 'string' && explicitAtrRegime.trim()
      ? explicitAtrRegime.trim().toLowerCase()
      : classifyAtrRegime(atrRatio);

  let enrichedFromCandles = false;
  const matchingCandles = candlesByTf[timeframe] ?? candlesByTf['1m'];
  if (
    matchingCandles &&
    matchingCandles.length >= 20 &&
    (emaAlignment === 'sin_dato' || rsiBand === 'sin_dato' || atr === null)
  ) {
    const idx = findClosestBarIndex(matchingCandles, tsSec);
    if (idx >= 0 && Math.abs(matchingCandles[idx].time - tsSec) <= 60 * 30) {
      const series = buildCandleRegimeSeries(matchingCandles);
      const reg = getRegimeSnapshotAtBar(matchingCandles, series, idx);
      if (ema15 === null) ema15 = reg.ema15;
      if (ema50 === null) ema50 = reg.ema50;
      if (emaAlignment === 'sin_dato') emaAlignment = reg.emaAlignment;
      if (rsi14 === null) rsi14 = reg.rsi14;
      if (rsiBand === 'sin_dato') rsiBand = reg.rsiBand;
      if (atr === null) atr = reg.atr;
      if (atrRatio === null) atrRatio = reg.atrRatio;
      if (!explicitAtrRegime) atrRegime = reg.atrRegime;
      enrichedFromCandles = true;
    }
  }

  if (emaAlignment === 'sin_dato') emaAlignment = 'no_informada';
  if (rsiBand === 'sin_dato') rsiBand = 'no_informada';

  const rawId = pick('id', 'trade_id', 'order_id');
  const id =
    typeof rawId === 'string' && rawId.trim()
      ? `imp-${rawId.trim().slice(0, 48)}`
      : `imp-${symbol}-${timeframe}-${dual.timestampSec}-${rowIdx}`;

  const closedReason =
    closedReasonStr || (outcome === 'loss' ? 'SL' : outcome === 'win' ? 'TP' : undefined);

  const rawNotes = pick('notes', 'nota', 'comment');

  return {
    record: {
      id,
      source: sourceType,
      symbol,
      timeframe,
      direction,
      outcome,
      closedReason,
      timestampSec: dual.timestampSec,
      timestampUtc: dual.timestampUtc,
      timestampGmt3: dual.timestampGmt3,
      sessionUtc: dual.sessionUtc,
      sessionGmt3: dual.sessionGmt3,
      hourUtc: dual.hourUtc,
      hourGmt3: dual.hourGmt3,
      entryPrice,
      exitPrice,
      stopLoss,
      takeProfit,
      rMultiple,
      pnlUsd: pnlNum,
      spreadBps,
      spreadAbnormal,
      patternSignature,
      hasBos,
      hasLiquiditySweep,
      hasUnmitigatedFvg,
      ema15,
      ema50,
      emaAlignment,
      rsi14,
      rsiBand,
      atr,
      atrRatio,
      atrRegime,
      enrichedFromCandles,
      notes: typeof rawNotes === 'string' ? rawNotes.slice(0, 220) : undefined,
    },
  };
}

export function parseImportedTradesPayload(
  rawText: string,
  candlesByTf: Partial<Record<'1m' | '3m' | '5m' | string, Candle[]>> = {},
): {
  records: AuditedTradeRecord[];
  errors: string[];
  formatDetected: 'json' | 'csv' | 'unknown';
} {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { records: [], errors: ['Pegá o cargá un lote JSON o CSV antes de importar.'], formatDetected: 'unknown' };
  }
  if (trimmed.length > MAX_IMPORT_BYTES) {
    return {
      records: [],
      errors: [`El archivo/texto excede el límite seguro de ${Math.round(MAX_IMPORT_BYTES / 1024)} KB.`],
      formatDetected: 'unknown',
    };
  }

  const errors: string[] = [];
  const records: AuditedTradeRecord[] = [];

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      return {
        records: [],
        errors: [`JSON inválido: ${err instanceof Error ? err.message : 'error de sintaxis'}`],
        formatDetected: 'json',
      };
    }

    const rawArray = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object'
        ? (parsed as Record<string, unknown>).trades ??
          (parsed as Record<string, unknown>).records ??
          (parsed as Record<string, unknown>).history
        : null;

    if (!Array.isArray(rawArray)) {
      return {
        records: [],
        errors: ['El JSON debe ser un arreglo de operaciones o contener la clave "trades" / "records".'],
        formatDetected: 'json',
      };
    }

    const capped = rawArray.slice(0, MAX_IMPORT_ROWS);
    if (rawArray.length > MAX_IMPORT_ROWS) {
      errors.push(`Se procesaron las primeras ${MAX_IMPORT_ROWS} filas del lote.`);
    }
    for (let i = 0; i < capped.length; i += 1) {
      const row = capped[i];
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        errors.push(`Fila ${i + 1}: objeto inválido.`);
        continue;
      }
      const res = normalizeImportedRow(row as Record<string, unknown>, i, 'imported_json', candlesByTf);
      if (res.record) records.push(res.record);
      else if (res.error) errors.push(res.error);
    }

    return { records, errors: errors.slice(0, 8), formatDetected: 'json' };
  }

  // CSV path
  const matrix = parseCsvMatrix(trimmed);
  if (matrix.length < 2) {
    return {
      records: [],
      errors: ['El CSV necesita una fila de encabezados y al menos una operación.'],
      formatDetected: 'csv',
    };
  }
  const headers = matrix[0];
  const dataRows = matrix.slice(1, MAX_IMPORT_ROWS + 1);
  if (matrix.length - 1 > MAX_IMPORT_ROWS) {
    errors.push(`Se procesaron las primeras ${MAX_IMPORT_ROWS} filas del CSV.`);
  }
  for (let i = 0; i < dataRows.length; i += 1) {
    const cells = dataRows[i];
    const obj: Record<string, unknown> = {};
    for (let c = 0; c < headers.length; c += 1) {
      obj[headers[c]] = cells[c] ?? '';
    }
    const res = normalizeImportedRow(obj, i, 'imported_csv', candlesByTf);
    if (res.record) records.push(res.record);
    else if (res.error) errors.push(res.error);
  }

  return { records, errors: errors.slice(0, 8), formatDetected: 'csv' };
}

/**
 * Append-only merge preserving 100% of prior wins and losses.
 * Updates an entry only if the exact same deterministic ID already exists (preserving closed status).
 */
export function mergeAuditedLedgers(
  existing: AuditedTradeRecord[],
  incoming: AuditedTradeRecord[],
): AuditedTradeRecord[] {
  const map = new Map<string, AuditedTradeRecord>();
  for (const item of existing) {
    map.set(item.id, item);
  }
  for (const next of incoming) {
    const prev = map.get(next.id);
    if (!prev) {
      map.set(next.id, next);
      continue;
    }
    // Never overwrite a closed historical outcome with an open placeholder
    const keepPrevOutcome = prev.outcome !== 'open' && next.outcome === 'open';
    map.set(next.id, {
      ...prev,
      ...next,
      outcome: keepPrevOutcome ? prev.outcome : next.outcome,
      closedReason: keepPrevOutcome ? prev.closedReason : next.closedReason ?? prev.closedReason,
      rMultiple: keepPrevOutcome ? prev.rMultiple : next.rMultiple,
    });
  }
  return Array.from(map.values()).sort((a, b) => b.timestampSec - a.timestampSec);
}

function calcBucketStats(rows: AuditedTradeRecord[]) {
  let wins = 0;
  let losses = 0;
  let open = 0;
  let netR = 0;
  let grossWin = 0;
  let grossLoss = 0;
  for (const r of rows) {
    if (r.outcome === 'win') {
      wins += 1;
      const rr = r.rMultiple > 0 ? r.rMultiple : 2;
      netR += rr;
      grossWin += rr;
    } else if (r.outcome === 'loss') {
      losses += 1;
      const lossR = r.rMultiple < 0 ? Math.abs(r.rMultiple) : 1;
      netR -= lossR;
      grossLoss += lossR;
    } else {
      open += 1;
    }
  }
  const closed = wins + losses;
  const winRatePct = closed > 0 ? Number(((wins / closed) * 100).toFixed(1)) : 0;
  const profitFactor =
    grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 9.99 : 0;
  return {
    total: rows.length,
    closed,
    wins,
    losses,
    open,
    winRatePct,
    profitFactor: closed > 0 ? profitFactor : null,
    netR: Number(netR.toFixed(2)),
  };
}

function buildHourDistribution(rows: AuditedTradeRecord[], mode: 'utc' | 'gmt3') {
  const buckets = new Map<number, AuditedTradeRecord[]>();
  for (const r of rows) {
    const h = mode === 'utc' ? r.hourUtc : r.hourGmt3;
    const arr = buckets.get(h) ?? [];
    arr.push(r);
    buckets.set(h, arr);
  }
  return Array.from(buckets.entries())
    .map(([hour, items]) => {
      const stats = calcBucketStats(items);
      return {
        label: `${String(hour).padStart(2, '0')}:00 ${mode === 'utc' ? 'UTC' : 'GMT-3'}`,
        total: stats.total,
        wins: stats.wins,
        losses: stats.losses,
        winRatePct: stats.winRatePct,
      };
    })
    .sort((a, b) => b.total - a.total)
    .slice(0, 4);
}

const SESSION_GMT3_HINT: Record<string, string> = {
  'Asia (00-07 UTC)': '21-04 GMT-3',
  'Frankfurt (07-08 UTC)': '04-05 GMT-3',
  'Londres (08-12 UTC)': '05-09 GMT-3',
  'Overlap LON/NY (12-16 UTC)': '09-13 GMT-3',
  'Nueva York (16-21 UTC)': '13-18 GMT-3',
  'Cierre (21-00 UTC)': '18-21 GMT-3',
};

export function runQuantAudit(
  ledger: AuditedTradeRecord[],
  options?: {
    timeframeFilter?: 'all' | '1m' | '3m' | '5m';
    outcomeFilter?: 'all' | 'loss' | 'win';
    oosValidationsByRuleId?: Record<string, AdaptiveRuleOosValidation>;
    scopeLabel?: string;
  },
): QuantAuditReport {
  const tfFilter = options?.timeframeFilter ?? 'all';
  const outFilter = options?.outcomeFilter ?? 'all';
  const oosMap = options?.oosValidationsByRuleId ?? {};

  const filtered = ledger.filter((r) => {
    if (tfFilter !== 'all' && r.timeframe.toLowerCase() !== tfFilter) return false;
    if (outFilter !== 'all' && r.outcome !== outFilter) return false;
    return true;
  });

  const overall = calcBucketStats(filtered);
  const byPattern = new Map<string, AuditedTradeRecord[]>();
  for (const r of filtered) {
    const arr = byPattern.get(r.patternSignature) ?? [];
    arr.push(r);
    byPattern.set(r.patternSignature, arr);
  }

  const patterns: AuditPatternSummary[] = [];
  const contextComparisons: AuditContextComparisonRow[] = [];
  const proposals: AuditRuleProposal[] = [];

  const sortedPatterns = Array.from(byPattern.entries()).sort((a, b) => b[1].length - a[1].length);

  for (const [patternSignature, rows] of sortedPatterns) {
    const stats = calcBucketStats(rows);
    patterns.push({
      patternSignature,
      total: stats.total,
      closed: stats.closed,
      wins: stats.wins,
      lossesSl: stats.losses,
      openCount: stats.open,
      winRatePct: stats.winRatePct,
      profitFactor: stats.profitFactor,
      netR: stats.netR,
      topHoursUtc: buildHourDistribution(rows, 'utc'),
      topHoursGmt3: buildHourDistribution(rows, 'gmt3'),
      spreadAbnormalCount: rows.filter((r) => r.spreadAbnormal).length,
    });

    const dimensions: Array<{
      dim: AuditContextComparisonRow['dimension'];
      label: string;
      getter: (r: AuditedTradeRecord) => string;
    }> = [
      { dim: 'session_utc', label: 'Sesión UTC / GMT-3', getter: (r) => r.sessionUtc },
      { dim: 'atr_regime', label: 'Volatilidad ATR', getter: (r) => r.atrRegime },
      { dim: 'ema_alignment', label: 'EMA 15/50', getter: (r) => r.emaAlignment },
      { dim: 'rsi_band', label: 'Banda RSI 14', getter: (r) => r.rsiBand },
    ];

    const patternContextRows: AuditContextComparisonRow[] = [];
    for (const d of dimensions) {
      const grouped = new Map<string, AuditedTradeRecord[]>();
      for (const r of rows) {
        const key = d.getter(r) || 'no_informada';
        const list = grouped.get(key) ?? [];
        list.push(r);
        grouped.set(key, list);
      }
      for (const [bucketValue, bRows] of grouped.entries()) {
        const bStats = calcBucketStats(bRows);
        let status: AuditContextComparisonRow['status'] = 'neutral';
        if (bStats.closed < 3) {
          status = 'insufficient';
        } else if ((bStats.profitFactor ?? 0) >= 1.25 && bStats.winRatePct >= 45) {
          status = 'worked';
        } else if ((bStats.profitFactor ?? 0) < 1.0 || bStats.winRatePct <= 35) {
          status = 'failed';
        }
        const row: AuditContextComparisonRow = {
          patternSignature,
          dimension: d.dim,
          dimensionLabel: d.label,
          bucketValue,
          bucketGmt3Hint: d.dim === 'session_utc' ? SESSION_GMT3_HINT[bucketValue] : undefined,
          total: bStats.total,
          wins: bStats.wins,
          losses: bStats.losses,
          winRatePct: bStats.winRatePct,
          profitFactor: bStats.profitFactor,
          netR: bStats.netR,
          status,
        };
        patternContextRows.push(row);
        contextComparisons.push(row);
      }
    }

    // Build candidate rule proposal per repeated pattern (or patterns with >= 2 losses)
    if (stats.total >= 2 || stats.losses >= 1) {
      const positiveRows = patternContextRows
        .filter((c) => c.status === 'worked')
        .sort((a, b) => (b.profitFactor ?? 0) - (a.profitFactor ?? 0));
      const failedRows = patternContextRows
        .filter((c) => c.status === 'failed' || (c.losses >= 2 && c.winRatePct < 45))
        .sort((a, b) => b.losses - a.losses || a.winRatePct - b.winRatePct);

      const bestSession =
        patternContextRows.find((c) => c.dimension === 'session_utc' && c.status === 'worked') ??
        positiveRows[0] ??
        null;
      const worstSession =
        patternContextRows
          .filter((c) => c.dimension === 'session_utc')
          .sort((a, b) => b.losses - a.losses || a.winRatePct - b.winRatePct)[0] ?? null;
      const worstAtr =
        patternContextRows
          .filter((c) => c.dimension === 'atr_regime')
          .sort((a, b) => b.losses - a.losses || a.winRatePct - b.winRatePct)[0] ?? null;
      const worstEma =
        patternContextRows
          .filter((c) => c.dimension === 'ema_alignment')
          .sort((a, b) => b.losses - a.losses || a.winRatePct - b.winRatePct)[0] ?? null;
      const worstRsi =
        patternContextRows
          .filter((c) => c.dimension === 'rsi_band')
          .sort((a, b) => b.losses - a.losses || a.winRatePct - b.winRatePct)[0] ?? null;

      const conditionSession = worstSession?.bucketValue ?? 'Cualquier sesión UTC';
      const conditionAtr = worstAtr?.bucketValue ?? 'normal';
      const conditionEma = worstEma?.bucketValue ?? 'no_informada';
      const conditionRsi = worstRsi?.bucketValue ?? 'no_informada';

      // Evaluate specific failing sub-context subset
      const matchingSubContext = rows.filter(
        (r) =>
          (!worstSession || r.sessionUtc === worstSession.bucketValue) &&
          (!worstAtr || worstAtr.bucketValue === 'no_informada' || r.atrRegime === worstAtr.bucketValue),
      );
      const subStats = calcBucketStats(matchingSubContext.length > 0 ? matchingSubContext : rows);
      const spreadAbnormalRate = rows.length > 0 ? rows.filter((r) => r.spreadAbnormal).length / rows.length : 0;

      // Determine diagnostic candidate hypothesis
      let candidateHypothesis: AdaptiveFilterAction = 'HOLD';
      const hasPositiveCounterContext = positiveRows.length > 0;
      const hasConsistentFailure = (stats.profitFactor ?? 0) < 0.95 && stats.closed >= 6;
      const hasSubContextFailure =
        failedRows.length > 0 && (subStats.profitFactor ?? 0) < 0.95 && subStats.losses >= 3;

      if (hasPositiveCounterContext && hasSubContextFailure && spreadAbnormalRate < 0.25) {
        candidateHypothesis = 'INVERT_DIRECTION';
      } else if (hasConsistentFailure || (spreadAbnormalRate >= 0.3 && stats.losses >= 3)) {
        candidateHypothesis = 'BLOCK';
      } else if (hasSubContextFailure && !hasPositiveCounterContext) {
        candidateHypothesis = 'BLOCK';
      }

      const ruleId = `rule-${patternSignature.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48)}`;
      const oosValidation = oosMap[ruleId] ?? null;
      const oosPassed = Boolean(
        oosValidation &&
          oosValidation.passedThreshold &&
          oosValidation.oosTrades >= OOS_MIN_TRADES &&
          (oosValidation.oosProfitFactor ?? 0) >= OOS_MIN_PROFIT_FACTOR,
      );

      // Strict gate: keep HOLD until OOS >= 20 ops and PF >= 1.35 passes
      const finalAction: AdaptiveFilterAction =
        oosPassed && candidateHypothesis !== 'HOLD' ? candidateHypothesis : 'HOLD';

      const overfittingRisks: string[] = [];
      if (stats.closed < OOS_MIN_TRADES) {
        overfittingRisks.push(
          `Muestra insuficiente (${stats.closed} ops cerradas < ${OOS_MIN_TRADES} mínimas requeridas).`,
        );
      }
      if (matchingSubContext.length < 10) {
        overfittingRisks.push(
          `Sub-contexto con pocos casos (${matchingSubContext.length} ops): alto riesgo de sobreajuste por sesión/indicador.`,
        );
      }
      if (!oosValidation) {
        overfittingRisks.push(
          `Sin validación Out-of-Sample (OOS) ejecutada todavía; requiere >= ${OOS_MIN_TRADES} ops y PF >= ${OOS_MIN_PROFIT_FACTOR}.`,
        );
      } else if (!oosPassed) {
        overfittingRisks.push(
          `OOS aún no alcanza umbral (${oosValidation.oosTrades} ops, PF ${oosValidation.oosProfitFactor ?? 'N/D'}; exige >= ${OOS_MIN_TRADES} ops y PF >= ${OOS_MIN_PROFIT_FACTOR}).`,
        );
      }
      if (spreadAbnormalRate >= 0.2) {
        overfittingRisks.push(
          `${Math.round(spreadAbnormalRate * 100)}% de las operaciones presentaron spread anómalo (evitar INVERT_DIRECTION; preferir BLOCK).`,
        );
      }

      const cooldownMinutes =
        candidateHypothesis === 'BLOCK' ? (stats.losses >= 5 ? 45 : 30) : candidateHypothesis === 'INVERT_DIRECTION' ? 15 : 0;

      const confidenceNotes =
        finalAction === 'HOLD'
          ? candidateHypothesis === 'HOLD'
            ? `OBSERVAR / HOLD: muestra ${stats.closed} ops cerradas (PF ${stats.profitFactor ?? 'N/D'}). Mantener en observación hasta reunir >= ${OOS_MIN_TRADES} ops y PF >= ${OOS_MIN_PROFIT_FACTOR} en OOS.`
            : `HOLD obligatorio previo a promoción. Hipótesis candidata: ${candidateHypothesis} (fallos en ${conditionSession} / ATR ${conditionAtr}). Exige validación OOS >= ${OOS_MIN_TRADES} ops y PF >= ${OOS_MIN_PROFIT_FACTOR}.`
          : `Promovida tras validar OOS (${oosValidation?.oosTrades} ops, PF ${oosValidation?.oosProfitFactor}). Acción: ${finalAction}.`;

      const ruleJson: AdaptiveFilterRuleJson = {
        pattern_signature: patternSignature,
        failures_window: subStats.losses,
        action: finalAction,
        cooldown_minutes: cooldownMinutes,
        context_conditions: {
          session_utc: conditionSession,
          atr_regime: conditionAtr,
          ema_alignment: conditionEma,
          rsi_band: conditionRsi,
        },
        confidence_notes: confidenceNotes,
        requires_backtest_validation: !oosPassed,
      };

      proposals.push({
        id: ruleId,
        patternSignature,
        candidateHypothesis,
        rule: ruleJson,
        bestPositiveContext: bestSession
          ? `${bestSession.dimensionLabel}: ${bestSession.bucketValue} (WR ${bestSession.winRatePct}%, PF ${bestSession.profitFactor ?? 'N/D'})`
          : null,
        worstFailureContext: worstSession
          ? `${worstSession.bucketValue} · ${worstSession.bucketGmt3Hint ?? ''} (WR ${worstSession.winRatePct}%, SL ${worstSession.losses})`
          : null,
        totalSample: stats.closed,
        failuresInContext: subStats.losses,
        contextWinRatePct: subStats.winRatePct,
        contextProfitFactor: subStats.profitFactor,
        positiveContextWinRatePct: bestSession ? bestSession.winRatePct : null,
        positiveContextProfitFactor: bestSession ? bestSession.profitFactor : null,
        overfittingRisks,
        minValidationRequirement: `Mínimo ${OOS_MIN_TRADES} operaciones y Profit Factor >= ${OOS_MIN_PROFIT_FACTOR} en Out-of-Sample (OOS) antes de promover de HOLD a ${candidateHypothesis === 'HOLD' ? 'BLOCK / INVERT_DIRECTION' : candidateHypothesis}.`,
        oosValidation,
        promotedToProduction: oosPassed && finalAction !== 'HOLD',
      });
    }
  }

  const globalOverfittingWarnings: string[] = [];
  if (overall.closed < OOS_MIN_TRADES) {
    globalOverfittingWarnings.push(
      `El lote filtrado tiene ${overall.closed} operaciones cerradas; se requieren al menos ${OOS_MIN_TRADES} ops OOS y Profit Factor >= ${OOS_MIN_PROFIT_FACTOR} para promover reglas.`,
    );
  }
  const hasSimOrUnenriched = filtered.some((r) => !r.enrichedFromCandles && r.emaAlignment === 'no_informada');
  if (hasSimOrUnenriched) {
    globalOverfittingWarnings.push(
      'Algunas filas importadas no incluían EMA 15/50, RSI 14 ni ATR y no coincidieron con velas cargadas; conectar feed BTCUSD M1/M3/M5 o incluir columnas técnicas para mayor precisión.',
    );
  }
  globalOverfittingWarnings.push(
    'Auditoría de solo lectura: nunca borra fallos ni éxitos históricos y no emite señales en vivo ni modifica órdenes abiertas.',
  );

  const strictTextReport = buildStrictFourPartReportText({
    patterns,
    contextComparisons,
    proposals,
    globalOverfittingWarnings,
    scopeLabel: options?.scopeLabel ?? 'BTCUSD / Deriv M1, M3 y M5',
  });

  return {
    generatedAtUtc: new Date().toISOString(),
    scopeLabel: options?.scopeLabel ?? 'BTCUSD / Deriv M1, M3 y M5',
    totalRecordsInLedger: ledger.length,
    auditedClosedCount: overall.closed,
    winsCount: overall.wins,
    lossesSlCount: overall.losses,
    openCount: overall.open,
    overallWinRatePct: overall.winRatePct,
    overallProfitFactor: overall.profitFactor,
    overallNetR: overall.netR,
    patterns,
    contextComparisons,
    proposals,
    globalOverfittingWarnings,
    strictTextReport,
  };
}

function buildStrictFourPartReportText(params: {
  patterns: AuditPatternSummary[];
  contextComparisons: AuditContextComparisonRow[];
  proposals: AuditRuleProposal[];
  globalOverfittingWarnings: string[];
  scopeLabel: string;
}): string {
  const lines: string[] = [];
  lines.push(`AUDITORÍA CUANTITATIVA SMC/ICT · ${params.scopeLabel}`);
  lines.push('(Solo lectura histórica: no emite señales en vivo ni modifica órdenes abiertas)');
  lines.push('');
  lines.push('1. Resumen de patrones repetidos (con conteo, win rate y horarios UTC / GMT-3)');
  if (params.patterns.length === 0) {
    lines.push('- Sin patrones cerrados suficientes en el lote actual.');
  } else {
    for (const p of params.patterns) {
      const utcTop = p.topHoursUtc.map((h) => `${h.label} (${h.total} ops, WR ${h.winRatePct}%)`).join(' | ') || 'N/D';
      const gmt3Top = p.topHoursGmt3.map((h) => `${h.label} (${h.total} ops, WR ${h.winRatePct}%)`).join(' | ') || 'N/D';
      lines.push(
        `- ${p.patternSignature}: ${p.total} ops (${p.wins} TP / ${p.lossesSl} SL / ${p.openCount} abiertas) | WR ${p.winRatePct}% | PF ${p.profitFactor ?? 'N/D'} | Net ${p.netR}R`,
      );
      lines.push(`  Horarios UTC: ${utcTop}`);
      lines.push(`  Horarios GMT-3 (Argentina): ${gmt3Top}`);
    }
  }

  lines.push('');
  lines.push('2. Comparativa de contextos (dónde funcionó vs. dónde falló el mismo combo)');
  if (params.contextComparisons.length === 0) {
    lines.push('- Sin datos de contexto suficientes para comparar regímenes.');
  } else {
    const worked = params.contextComparisons.filter((c) => c.status === 'worked').slice(0, 6);
    const failed = params.contextComparisons.filter((c) => c.status === 'failed').slice(0, 6);
    lines.push('  Dónde FUNCIONÓ:');
    if (worked.length === 0) lines.push('  - Ningún sub-contexto alcanzó PF >= 1.25 con >= 3 ops.');
    for (const c of worked) {
      lines.push(
        `  - [${c.patternSignature}] ${c.dimensionLabel}: ${c.bucketValue}${c.bucketGmt3Hint ? ` (${c.bucketGmt3Hint})` : ''} -> ${c.wins}W/${c.losses}L (WR ${c.winRatePct}%, PF ${c.profitFactor ?? 'N/D'})`,
      );
    }
    lines.push('  Dónde FALLÓ:');
    if (failed.length === 0) lines.push('  - Ningún sub-contexto alcanzó umbral de fallo sistemático.');
    for (const c of failed) {
      lines.push(
        `  - [${c.patternSignature}] ${c.dimensionLabel}: ${c.bucketValue}${c.bucketGmt3Hint ? ` (${c.bucketGmt3Hint})` : ''} -> ${c.wins}W/${c.losses}L (WR ${c.winRatePct}%, PF ${c.profitFactor ?? 'N/D'})`,
      );
    }
  }

  lines.push('');
  lines.push('3. Propuesta de regla por patrón (JSON listo para validar en backtest)');
  if (params.proposals.length === 0) {
    lines.push('- Sin reglas propuestas por muestra insuficiente.');
  } else {
    for (const prop of params.proposals) {
      lines.push(`# Patrón: ${prop.patternSignature} (Hipótesis: ${prop.candidateHypothesis})`);
      lines.push(JSON.stringify(prop.rule, null, 2));
    }
  }

  lines.push('');
  lines.push('4. Riesgos de overfitting y métrica mínima exigida antes de pasar esa regla a producción');
  lines.push(
    `- Métrica mínima obligatoria OOS: >= ${OOS_MIN_TRADES} operaciones cerradas y Profit Factor >= ${OOS_MIN_PROFIT_FACTOR} en Out-of-Sample antes de promover de HOLD a BLOCK o INVERT_DIRECTION.`,
  );
  for (const w of params.globalOverfittingWarnings) {
    lines.push(`- ${w}`);
  }
  for (const prop of params.proposals) {
    if (prop.overfittingRisks.length > 0) {
      lines.push(`- [${prop.patternSignature}]: ${prop.overfittingRisks.join(' ')}`);
    }
  }

  return lines.join('\n');
}

export function buildSampleAuditDatasetCsv(): string {
  const header =
    'id,timestamp,symbol,timeframe,direction,outcome,closed_reason,entry_price,stop_loss,take_profit,r_multiple,spread_bps,bos,liquidity_sweep,fvg_unmitigated,ema15,ema50,rsi14,atr_regime,notes';
  const rows: string[] = [header];
  const baseSec = Math.floor(Date.UTC(2026, 11, 10, 0, 0, 0) / 1000);
  // 28 realistic BTCUSD M1/M3/M5 sample trades across Asia (failing long continuation) vs Overlap/London (working)
  for (let i = 0; i < 28; i += 1) {
    const isAsia = i % 2 === 0; // 14 Asia (02:00-05:00 UTC = 23:00-02:00 GMT-3), 14 Overlap (13:00-15:00 UTC = 10:00-12:00 GMT-3)
    const hourUtc = isAsia ? 2 + (i % 4) : 13 + (i % 3);
    const ts = new Date((baseSec + i * 3600 * 6) * 1000);
    ts.setUTCHours(hourUtc, (i * 11) % 60, 0, 0);
    const tf = i % 3 === 0 ? '1m' : i % 3 === 1 ? '3m' : '5m';
    const isWin = isAsia ? i % 7 === 0 : i % 5 !== 0; // Asia fails 12/14, Overlap works 11/14
    const outcome = isWin ? 'win' : 'loss';
    const closedReason = isWin ? 'TP1' : 'SL';
    const rMult = isWin ? '2.0' : '-1.0';
    const ema15 = isAsia ? '94120' : '94480';
    const ema50 = isAsia ? '94260' : '94190';
    const rsi = isAsia ? '66' : '52';
    const atrReg = isAsia ? 'baja' : 'normal';
    const entry = 94200 + i * 15;
    rows.push(
      `sample-btc-${i + 1},${ts.toISOString()},cryBTCUSD,${tf},long,${outcome},${closedReason},${entry},${entry - 120},${entry + 240},${rMult},2.1,true,true,true,${ema15},${ema50},${rsi},${atrReg},"${isAsia ? 'Fallo continuación en Asia baja volatilidad' : 'Continuación limpia en Overlap LON/NY'}"`,
    );
  }
  return rows.join('\n');
}
