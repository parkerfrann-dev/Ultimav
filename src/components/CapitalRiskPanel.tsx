import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  RotateCcw,
  Send,
  SlidersHorizontal,
  TrendingDown,
  TrendingUp,
  X,
} from 'lucide-react';
import type {
  CapitalRiskConfig,
  CapitalRiskSummary,
  CapitalRiskUnit,
  DailyEquityBar,
  DerivSymbol,
} from '../types/market';
import { DEFAULT_CAPITAL_RISK_CONFIG } from '../lib/capitalRiskEngine';

export type CapitalRiskQuickFilter =
  | 'CONFIRMADA'
  | 'EJECUTADA'
  | 'SL_CLOSED'
  | 'RETEST_ZONA';

interface CapitalRiskPanelProps {
  summary: CapitalRiskSummary;
  config: CapitalRiskConfig;
  onChangeConfig: (next: CapitalRiskConfig) => void;
  selectedDateFilter: string | null;
  onSelectDateFilter: (dateUtc: string | null) => void;
  serverSynced?: boolean;
  symbol: DerivSymbol;
  execInterval: '1m' | '3m';
  isSimulated: boolean;
  watcherLabel: string;
  onExportDiscord: (unit: CapitalRiskUnit) => void;
  exportingDiscord?: boolean;
  exportFeedback?: { type: 'ok' | 'error'; text: string } | null;
  onSelectQuickFilter?: (mode: CapitalRiskQuickFilter) => void;
}

function fmtUsd(value: number, signed = false): string {
  const safe = Number.isFinite(value) ? value : 0;
  const abs = Math.abs(safe).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (safe < 0) return `-$${abs}`;
  if (signed && safe > 0) return `+$${abs}`;
  return `$${abs}`;
}

function fmtPct(value: number, signed = false): string {
  const safe = Number.isFinite(value) ? value : 0;
  const abs = Math.abs(safe).toFixed(2);
  if (safe < 0) return `-${abs}%`;
  if (signed && safe > 0) return `+${abs}%`;
  return `${abs}%`;
}

function drawdownBarClass(ratio: number): string {
  if (ratio >= 0.9) return 'bg-rose-500';
  if (ratio >= 0.6) return 'bg-amber-400';
  return 'bg-emerald-400';
}

function drawdownTextClass(ratio: number): string {
  if (ratio >= 0.9) return 'text-rose-400';
  if (ratio >= 0.6) return 'text-amber-300';
  return 'text-slate-100';
}

export function CapitalRiskPanel({
  summary,
  config,
  onChangeConfig,
  selectedDateFilter,
  onSelectDateFilter,
  serverSynced = false,
  symbol,
  execInterval,
  isSimulated,
  watcherLabel,
  onExportDiscord,
  exportingDiscord = false,
  exportFeedback = null,
  onSelectQuickFilter,
}: CapitalRiskPanelProps) {
  const [unit, setUnit] = useState<CapitalRiskUnit>('USD');
  const [configOpen, setConfigOpen] = useState(false);
  const [configDrafts, setConfigDrafts] = useState<Record<keyof CapitalRiskConfig, string>>(() => ({
    initialCapitalUsd: String(config.initialCapitalUsd),
    profitTargetPct: String(config.profitTargetPct),
    dailyDrawdownLimitPct: String(config.dailyDrawdownLimitPct),
    maxDrawdownLimitPct: String(config.maxDrawdownLimitPct),
    riskPerTradePct: String(config.riskPerTradePct),
    leverage: String(config.leverage),
  }));
  const focusedFieldRef = useRef<keyof CapitalRiskConfig | null>(null);
  const [hoveredBar, setHoveredBar] = useState<{
    bar: DailyEquityBar;
    index: number;
  } | null>(null);

  useEffect(() => {
    setConfigDrafts((prev) => {
      const next = { ...prev };
      (Object.keys(prev) as Array<keyof CapitalRiskConfig>).forEach((field) => {
        if (focusedFieldRef.current !== field) {
          next[field] = String(config[field]);
        }
      });
      return next;
    });
  }, [config]);

  const netPnlUsd = summary.equityUsd - summary.config.initialCapitalUsd;
  const isPositiveNet = netPnlUsd >= 0;

  // Circular gauge SVG parameters
  const gaugeRadius = 56;
  const gaugeCircumference = 2 * Math.PI * gaugeRadius;
  const gaugeFillPct = isPositiveNet
    ? Math.min(100, Math.max(0, summary.targetProgressPct))
    : Math.min(100, Math.max(4, Math.abs(summary.targetCompletionPct)));
  const gaugeOffset = gaugeCircumference * (1 - gaugeFillPct / 100);

  // Daily drawdown utilization
  const dailyRatio =
    summary.config.dailyDrawdownLimitPct > 0
      ? summary.maxDailyDrawdownPct / summary.config.dailyDrawdownLimitPct
      : 0;
  const maxDdRatio =
    summary.config.maxDrawdownLimitPct > 0
      ? summary.maxTotalDrawdownPct / summary.config.maxDrawdownLimitPct
      : 0;

  // Daily bar chart scaling
  const visibleBars = useMemo(() => summary.dailySeries.slice(-21), [summary.dailySeries]);
  const maxAbsBarValue = useMemo(() => {
    let maxVal = unit === 'USD' ? 25 : 0.25;
    for (const bar of visibleBars) {
      const val = Math.abs(unit === 'USD' ? bar.pnlUsd : bar.pnlPct);
      if (val > maxVal) maxVal = val;
    }
    return maxVal;
  }, [visibleBars, unit]);

  const handleDraftChange = (field: keyof CapitalRiskConfig, rawValue: string) => {
    // Allow empty string, digits, and decimal separators (`.` or `,`) while typing freely
    const normalizedInput = rawValue.replace(/,/g, '.');
    if (normalizedInput !== '' && !/^\d*\.?\d*$/.test(normalizedInput)) {
      return;
    }
    setConfigDrafts((prev) => ({ ...prev, [field]: rawValue }));
    if (normalizedInput === '' || normalizedInput === '.' || normalizedInput.endsWith('.')) {
      return;
    }
    const parsed = Number(normalizedInput);
    if (Number.isFinite(parsed) && parsed > 0) {
      onChangeConfig({
        ...config,
        [field]: parsed,
      });
    }
  };

  const handleDraftBlur = (field: keyof CapitalRiskConfig) => {
    focusedFieldRef.current = null;
    const raw = (configDrafts[field] ?? '').replace(/,/g, '.').trim();
    const parsed = Number(raw);
    if (raw !== '' && Number.isFinite(parsed) && parsed > 0) {
      onChangeConfig({
        ...config,
        [field]: parsed,
      });
      setConfigDrafts((prev) => ({ ...prev, [field]: String(parsed) }));
    } else {
      setConfigDrafts((prev) => ({ ...prev, [field]: String(config[field]) }));
    }
  };

  return (
    <section
      aria-label="Capitalización y Riesgo"
      className={`rounded-xl border bg-[#0E1118] overflow-hidden ${
        isPositiveNet ? 'neon-emerald' : 'neon-rose'
      }`}
    >
      {/* 1. Header: Equity actual, variación %, selector USD / % y Exportar a Discord */}
      <div className="p-4 flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/75">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
              Capitalización &amp; Riesgo
            </h2>
            <span className="text-[10px] font-mono px-2 py-0.5 rounded border border-slate-700/80 bg-[#07080D] text-slate-300">
              {serverSynced ? 'Backend activo' : 'Cálculo local'}
            </span>
            <span className="text-[10px] font-mono px-2 py-0.5 rounded border border-slate-700/70 bg-[#07080D] text-cyan-200">
              {symbol} · {execInterval.toUpperCase()} · {watcherLabel}
            </span>
            {isSimulated && (
              <span className="text-[10px] font-mono px-2 py-0.5 rounded border border-amber-500/40 bg-amber-500/15 text-amber-200">
                SIMULATED
              </span>
            )}
            {summary.openPositionsCount > 0 && (
              <span className="text-[10px] font-mono px-2 py-0.5 rounded border border-cyan-500/40 bg-cyan-500/10 text-cyan-200 tabular-nums">
                {summary.openPositionsCount} abierta{summary.openPositionsCount > 1 ? 's' : ''}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-baseline gap-2.5">
            <span className="font-mono text-xl sm:text-2xl font-bold text-slate-50 tabular-nums">
              {fmtUsd(summary.equityUsd)}
            </span>
            <span
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-xs font-semibold tabular-nums ${
                isPositiveNet
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  : 'border-rose-500/40 bg-rose-500/15 text-rose-300'
              }`}
            >
              {isPositiveNet ? (
                <TrendingUp className="w-3.5 h-3.5" />
              ) : (
                <TrendingDown className="w-3.5 h-3.5" />
              )}
              {fmtPct(summary.totalReturnPct, true)}
            </span>
            <span className="text-[11px] font-mono text-slate-400 tabular-nums">
              ({fmtUsd(netPnlUsd, true)} vs inicial {fmtUsd(summary.config.initialCapitalUsd)})
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            className="inline-flex items-center rounded-lg border border-slate-800 bg-[#07080D] p-1"
            role="radiogroup"
            aria-label="Unidad de visualización"
          >
            <button
              type="button"
              role="radio"
              aria-checked={unit === 'USD'}
              onClick={() => setUnit('USD')}
              className={`px-3 py-1 text-xs font-mono font-semibold rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                unit === 'USD'
                  ? 'bg-[#00F5D4] text-[#05070B] font-bold'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              USD
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={unit === 'PCT'}
              onClick={() => setUnit('PCT')}
              className={`px-3 py-1 text-xs font-mono font-semibold rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                unit === 'PCT'
                  ? 'bg-[#00F5D4] text-[#05070B] font-bold'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              %
            </button>
          </div>

          <button
            type="button"
            onClick={() => setConfigOpen((prev) => !prev)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
              configOpen
                ? 'border-blue-500/50 bg-blue-500/15 text-blue-200'
                : 'border-slate-700 bg-[#151924] text-slate-200 hover:bg-slate-800'
            }`}
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            Metas
          </button>

          <button
            type="button"
            onClick={() => onExportDiscord(unit)}
            disabled={exportingDiscord}
            title="Enviar resumen estructurado de Capitalización & Riesgo a Discord (webhook)"
            className="inline-flex items-center gap-1.5 rounded-lg border border-blue-500/45 bg-blue-500/15 px-3 py-1.5 text-xs font-medium text-blue-200 hover:bg-blue-500/25 disabled:opacity-60 transition-colors whitespace-nowrap cursor-pointer"
          >
            <Send className="w-3.5 h-3.5" />
            {exportingDiscord ? 'Exportando…' : 'Exportar a Discord'}
          </button>
        </div>
      </div>

      {exportFeedback && (
        <div
          className={`px-4 py-2 border-b text-xs ${
            exportFeedback.type === 'ok'
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
              : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
          }`}
        >
          {exportFeedback.text}
        </div>
      )}

      {/* Optional compact inline configuration */}
      {configOpen && (
        <div className="px-4 py-3 border-b border-slate-800/75 bg-[#07080D] flex flex-wrap items-end gap-3 text-xs">
          <label className="space-y-1">
            <span className="block text-[10px] text-slate-400">Capital inicial ($)</span>
            <input
              type="text"
              inputMode="decimal"
              value={configDrafts.initialCapitalUsd}
              onFocus={() => {
                focusedFieldRef.current = 'initialCapitalUsd';
              }}
              onChange={(e) => handleDraftChange('initialCapitalUsd', e.target.value)}
              onBlur={() => handleDraftBlur('initialCapitalUsd')}
              className="w-28 rounded-md border border-slate-700 bg-[#0E1118] px-2.5 py-1 font-mono text-xs text-slate-100 tabular-nums focus:outline-none focus:border-blue-500"
            />
          </label>
          <label className="space-y-1">
            <span className="block text-[10px] text-slate-400">Profit Target (%)</span>
            <input
              type="text"
              inputMode="decimal"
              value={configDrafts.profitTargetPct}
              onFocus={() => {
                focusedFieldRef.current = 'profitTargetPct';
              }}
              onChange={(e) => handleDraftChange('profitTargetPct', e.target.value)}
              onBlur={() => handleDraftBlur('profitTargetPct')}
              className="w-24 rounded-md border border-slate-700 bg-[#0E1118] px-2.5 py-1 font-mono text-xs text-slate-100 tabular-nums focus:outline-none focus:border-blue-500"
            />
          </label>
          <label className="space-y-1">
            <span className="block text-[10px] text-slate-400">Límite diario (%)</span>
            <input
              type="text"
              inputMode="decimal"
              value={configDrafts.dailyDrawdownLimitPct}
              onFocus={() => {
                focusedFieldRef.current = 'dailyDrawdownLimitPct';
              }}
              onChange={(e) => handleDraftChange('dailyDrawdownLimitPct', e.target.value)}
              onBlur={() => handleDraftBlur('dailyDrawdownLimitPct')}
              className="w-24 rounded-md border border-slate-700 bg-[#0E1118] px-2.5 py-1 font-mono text-xs text-slate-100 tabular-nums focus:outline-none focus:border-blue-500"
            />
          </label>
          <label className="space-y-1">
            <span className="block text-[10px] text-slate-400">Max Drawdown (%)</span>
            <input
              type="text"
              inputMode="decimal"
              value={configDrafts.maxDrawdownLimitPct}
              onFocus={() => {
                focusedFieldRef.current = 'maxDrawdownLimitPct';
              }}
              onChange={(e) => handleDraftChange('maxDrawdownLimitPct', e.target.value)}
              onBlur={() => handleDraftBlur('maxDrawdownLimitPct')}
              className="w-24 rounded-md border border-slate-700 bg-[#0E1118] px-2.5 py-1 font-mono text-xs text-slate-100 tabular-nums focus:outline-none focus:border-blue-500"
            />
          </label>
          <label className="space-y-1">
            <span className="block text-[10px] text-slate-400">Riesgo / op (%)</span>
            <input
              type="text"
              inputMode="decimal"
              value={configDrafts.riskPerTradePct}
              onFocus={() => {
                focusedFieldRef.current = 'riskPerTradePct';
              }}
              onChange={(e) => handleDraftChange('riskPerTradePct', e.target.value)}
              onBlur={() => handleDraftBlur('riskPerTradePct')}
              className="w-24 rounded-md border border-slate-700 bg-[#0E1118] px-2.5 py-1 font-mono text-xs text-slate-100 tabular-nums focus:outline-none focus:border-blue-500"
            />
          </label>
          <button
            type="button"
            onClick={() => {
              focusedFieldRef.current = null;
              onChangeConfig({ ...DEFAULT_CAPITAL_RISK_CONFIG });
              setConfigDrafts({
                initialCapitalUsd: String(DEFAULT_CAPITAL_RISK_CONFIG.initialCapitalUsd),
                profitTargetPct: String(DEFAULT_CAPITAL_RISK_CONFIG.profitTargetPct),
                dailyDrawdownLimitPct: String(DEFAULT_CAPITAL_RISK_CONFIG.dailyDrawdownLimitPct),
                maxDrawdownLimitPct: String(DEFAULT_CAPITAL_RISK_CONFIG.maxDrawdownLimitPct),
                riskPerTradePct: String(DEFAULT_CAPITAL_RISK_CONFIG.riskPerTradePct),
                leverage: String(DEFAULT_CAPITAL_RISK_CONFIG.leverage),
              });
            }}
            className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-[#151924] px-2.5 py-1.5 text-[11px] text-slate-300 hover:text-white cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
            Restablecer
          </button>
        </div>
      )}

      {/* Middle grid: Circular Gauge + 2 Risk Cards + Daily Change in Equity Bar Chart */}
      <div className="p-4 grid grid-cols-1 xl:grid-cols-12 gap-4 items-stretch">
        {/* 2. Gauge circular: PnL neto acumulado vs Profit Target */}
        <div className="xl:col-span-4 rounded-lg border border-slate-800/80 bg-[#07080D] p-4 flex flex-col justify-between gap-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-300">
              PnL Neto vs Profit Target
            </span>
            <span className="font-mono text-[11px] text-slate-400 tabular-nums">
              Meta:{' '}
              {unit === 'USD'
                ? fmtUsd(summary.profitTargetUsd, true)
                : fmtPct(summary.config.profitTargetPct, true)}
            </span>
          </div>

          <div className="flex items-center gap-4">
            <div className="relative w-[132px] h-[132px] shrink-0">
              <svg viewBox="0 0 140 140" className="w-full h-full -rotate-90">
                <circle
                  cx="70"
                  cy="70"
                  r={gaugeRadius}
                  fill="none"
                  stroke="#151924"
                  strokeWidth="12"
                />
                <circle
                  cx="70"
                  cy="70"
                  r={gaugeRadius}
                  fill="none"
                  stroke={isPositiveNet ? '#10B981' : '#F43F5E'}
                  strokeWidth="12"
                  strokeLinecap="round"
                  strokeDasharray={gaugeCircumference}
                  strokeDashoffset={gaugeOffset}
                  className="transition-all duration-500"
                />
              </svg>
              <div className="absolute inset-0 flex flex-col items-center justify-center text-center px-2">
                <span
                  className={`font-mono text-sm font-bold tabular-nums ${
                    isPositiveNet ? 'text-emerald-300' : 'text-rose-300'
                  }`}
                >
                  {unit === 'USD'
                    ? fmtUsd(netPnlUsd, true)
                    : fmtPct(summary.totalReturnPct, true)}
                </span>
                <span className="text-[10px] font-mono text-slate-400 tabular-nums mt-0.5">
                  {summary.targetCompletionPct >= 0
                    ? `${summary.targetCompletionPct.toFixed(1)}% meta`
                    : `${summary.targetCompletionPct.toFixed(1)}%`}
                </span>
              </div>
            </div>

            <div className="min-w-0 flex-1 space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-400">Realizado</span>
                <span
                  className={`font-mono font-semibold tabular-nums ${
                    summary.realizedPnlUsd >= 0 ? 'text-emerald-300' : 'text-rose-300'
                  }`}
                >
                  {unit === 'USD'
                    ? fmtUsd(summary.realizedPnlUsd, true)
                    : fmtPct(
                        summary.config.initialCapitalUsd > 0
                          ? (summary.realizedPnlUsd / summary.config.initialCapitalUsd) * 100
                          : 0,
                        true,
                      )}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-400">Flotante (UPL)</span>
                <span
                  className={`font-mono font-semibold tabular-nums ${
                    summary.uplUsd >= 0 ? 'text-emerald-300' : 'text-rose-300'
                  }`}
                >
                  {unit === 'USD'
                    ? fmtUsd(summary.uplUsd, true)
                    : fmtPct(summary.uplPct, true)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-400">Winrate</span>
                <span className="font-mono font-semibold text-slate-100 tabular-nums">
                  {summary.closedTradesCount > 0
                    ? `${summary.winratePct.toFixed(1)}% (${summary.winsCount}W/${summary.lossesCount}L)`
                    : '0 ops'}
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* 3. Dos tarjetas de riesgo: Max Daily Drawdown (apertura día) y Max Drawdown (HWM) */}
        <div className="xl:col-span-3 flex flex-col gap-3">
          {/* Card A: Max Daily Drawdown */}
          <div className="flex-1 rounded-lg border border-slate-800/80 bg-[#07080D] p-3.5 flex flex-col justify-between gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-slate-300">Max Daily Drawdown</span>
              <span className="text-[10px] font-mono text-slate-400 tabular-nums">
                Lím: {unit === 'USD' ? fmtUsd(summary.dailyDrawdownLimitUsd) : fmtPct(summary.config.dailyDrawdownLimitPct)}
              </span>
            </div>

            <div className="flex items-baseline justify-between gap-2">
              <span className={`font-mono text-lg font-bold tabular-nums ${drawdownTextClass(dailyRatio)}`}>
                {unit === 'USD'
                  ? fmtUsd(summary.maxDailyDrawdownUsd)
                  : fmtPct(summary.maxDailyDrawdownPct)}
              </span>
              <span className="text-[11px] font-mono text-slate-400 tabular-nums">
                Hoy:{' '}
                {unit === 'USD'
                  ? fmtUsd(summary.currentDailyDrawdownUsd)
                  : fmtPct(summary.currentDailyDrawdownPct)}
              </span>
            </div>

            <div className="space-y-1">
              <div className="h-1.5 w-full rounded-full bg-[#151924] overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${drawdownBarClass(dailyRatio)}`}
                  style={{ width: `${Math.min(100, Math.max(2, dailyRatio * 100))}%` }}
                />
              </div>
              <div className="flex items-center justify-between text-[10px] font-mono text-slate-500 tabular-nums">
                <span>vs apertura día ({fmtUsd(summary.startingDayEquityUsd)})</span>
                <span>{Math.min(999, Math.round(dailyRatio * 100))}%</span>
              </div>
            </div>
          </div>

          {/* Card B: Max Drawdown (HWM) */}
          <div className="flex-1 rounded-lg border border-slate-800/80 bg-[#07080D] p-3.5 flex flex-col justify-between gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-slate-300">Max Drawdown (HWM)</span>
              <span className="text-[10px] font-mono text-slate-400 tabular-nums">
                Lím: {unit === 'USD' ? fmtUsd(summary.maxDrawdownLimitUsd) : fmtPct(summary.config.maxDrawdownLimitPct)}
              </span>
            </div>

            <div className="flex items-baseline justify-between gap-2">
              <span className={`font-mono text-lg font-bold tabular-nums ${drawdownTextClass(maxDdRatio)}`}>
                {unit === 'USD'
                  ? fmtUsd(summary.maxTotalDrawdownUsd)
                  : fmtPct(summary.maxTotalDrawdownPct)}
              </span>
              <span className="text-[11px] font-mono text-slate-400 tabular-nums">
                Actual:{' '}
                {unit === 'USD'
                  ? fmtUsd(summary.currentTotalDrawdownUsd)
                  : fmtPct(summary.currentTotalDrawdownPct)}
              </span>
            </div>

            <div className="space-y-1">
              <div className="h-1.5 w-full rounded-full bg-[#151924] overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${drawdownBarClass(maxDdRatio)}`}
                  style={{ width: `${Math.min(100, Math.max(2, maxDdRatio * 100))}%` }}
                />
              </div>
              <div className="flex items-center justify-between text-[10px] font-mono text-slate-500 tabular-nums">
                <span>vs HWM ({fmtUsd(summary.highWaterMarkUsd)})</span>
                <span>{Math.min(999, Math.round(maxDdRatio * 100))}%</span>
              </div>
            </div>
          </div>
        </div>

        {/* 4. Gráfico de barras "Daily Change in Equity" */}
        <div className="xl:col-span-5 rounded-lg border border-slate-800/80 bg-[#07080D] p-4 flex flex-col justify-between gap-3 relative">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-medium text-slate-200 flex items-center gap-1.5">
                <Activity className="w-3.5 h-3.5 text-cyan-400" />
                Daily Change in Equity
              </h3>
              <p className="text-[10px] text-slate-500 mt-0.5">
                Clic en una barra para filtrar el historial de entradas de ese día.
              </p>
            </div>

            {selectedDateFilter && (
              <button
                type="button"
                onClick={() => onSelectDateFilter(null)}
                className="inline-flex items-center gap-1 rounded-md border border-cyan-500/45 bg-cyan-500/15 px-2 py-1 text-[10px] font-mono text-cyan-200 hover:bg-cyan-500/25 cursor-pointer"
              >
                <span>Día: {selectedDateFilter}</span>
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          {visibleBars.length === 0 ? (
            <div className="flex-1 min-h-[146px] flex flex-col items-center justify-center text-center px-4 border border-dashed border-slate-800 rounded-lg">
              <p className="text-xs text-slate-400">
                Sin operaciones cerradas registradas todavía.
              </p>
              <p className="text-[11px] text-slate-500 mt-1">
                Cuando el bot cierre confirmaciones en TP1, TP2 o SL aparecerá la serie diaria aquí.
              </p>
            </div>
          ) : (
            <div className="relative flex-1 min-h-[146px] flex flex-col justify-center">
              {/* Interactive hover tooltip */}
              {hoveredBar && (
                <div
                  className={`pointer-events-none absolute -top-1 z-20 rounded-lg border border-slate-700 bg-[#151924] px-3 py-2 text-[11px] shadow-lg ${
                    hoveredBar.index >= Math.floor(visibleBars.length / 2) ? 'left-0' : 'right-0'
                  }`}
                >
                  <p className="font-mono font-semibold text-slate-100">
                    {hoveredBar.bar.dateUtc} UTC
                  </p>
                  <div className="mt-1 space-y-0.5 font-mono tabular-nums">
                    <p className="text-slate-300">
                      Trades: <span className="text-slate-100">{hoveredBar.bar.trades}</span> (
                      {hoveredBar.bar.wins}W/{hoveredBar.bar.losses}L)
                    </p>
                    <p className="text-slate-300">
                      Winrate:{' '}
                      <span className="text-slate-100">
                        {hoveredBar.bar.winratePct.toFixed(1)}%
                      </span>
                    </p>
                    <p
                      className={
                        hoveredBar.bar.pnlUsd >= 0 ? 'text-emerald-300' : 'text-rose-300'
                      }
                    >
                      PnL:{' '}
                      {unit === 'USD'
                        ? fmtUsd(hoveredBar.bar.pnlUsd, true)
                        : fmtPct(hoveredBar.bar.pnlPct, true)}
                    </p>
                  </div>
                </div>
              )}

              {/* Split positive/negative bar area */}
              <div className="relative h-[126px] flex items-stretch gap-1.5 px-1">
                {/* Zero baseline */}
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute left-0 right-0 top-1/2 border-t border-dashed border-slate-700/90"
                />

                {visibleBars.map((bar, idx) => {
                  const val = unit === 'USD' ? bar.pnlUsd : bar.pnlPct;
                  const isPos = val >= 0;
                  const heightPct = Math.min(100, Math.max(8, (Math.abs(val) / maxAbsBarValue) * 100));
                  const isSelected = selectedDateFilter === bar.dateUtc;

                  return (
                    <button
                      key={bar.dateUtc}
                      type="button"
                      onClick={() => onSelectDateFilter(isSelected ? null : bar.dateUtc)}
                      onMouseEnter={() => setHoveredBar({ bar, index: idx })}
                      onMouseLeave={() => setHoveredBar(null)}
                      onFocus={() => setHoveredBar({ bar, index: idx })}
                      onBlur={() => setHoveredBar(null)}
                      aria-label={`${bar.dateUtc}: ${bar.trades} trades, winrate ${bar.winratePct}%, PnL ${fmtUsd(bar.pnlUsd, true)}`}
                      className={`group relative flex-1 min-w-[14px] max-w-[38px] h-full flex flex-col items-center rounded transition-colors cursor-pointer focus:outline-none ${
                        isSelected
                          ? 'bg-cyan-500/15 ring-1 ring-cyan-400/70'
                          : 'hover:bg-slate-800/40'
                      }`}
                    >
                      {/* Top half (positive bars) */}
                      <div className="w-full h-1/2 flex items-end justify-center px-0.5 pb-[1px]">
                        {isPos && (
                          <div
                            className={`w-full rounded-t-sm transition-all ${
                              isSelected
                                ? 'bg-emerald-400'
                                : 'bg-emerald-500/85 group-hover:bg-emerald-400'
                            }`}
                            style={{ height: `${heightPct}%` }}
                          />
                        )}
                      </div>

                      {/* Bottom half (negative bars) */}
                      <div className="w-full h-1/2 flex items-start justify-center px-0.5 pt-[1px]">
                        {!isPos && (
                          <div
                            className={`w-full rounded-b-sm transition-all ${
                              isSelected
                                ? 'bg-rose-400'
                                : 'bg-rose-500/85 group-hover:bg-rose-400'
                            }`}
                            style={{ height: `${heightPct}%` }}
                          />
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Date axis labels */}
              <div className="flex items-center justify-between text-[10px] font-mono text-slate-500 pt-1 px-1 tabular-nums">
                <span>{visibleBars[0]?.dateUtc.slice(5)}</span>
                {visibleBars.length > 2 && (
                  <span>
                    {visibleBars[Math.floor(visibleBars.length / 2)]?.dateUtc.slice(5)}
                  </span>
                )}
                <span>{visibleBars[visibleBars.length - 1]?.dateUtc.slice(5)}</span>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Coupled Operations Breakdown & Explicit Data Source Disclosure */}
      <div className="px-4 py-2.5 border-t border-slate-800/75 bg-[#07080D]/90 flex flex-wrap items-center justify-between gap-2.5 text-[11px]">
        <div className="flex flex-wrap items-center gap-1.5 font-mono tabular-nums">
          <span className="text-slate-400 font-sans mr-1">Desglose de operaciones:</span>
          <button
            type="button"
            onClick={() => onSelectQuickFilter?.('EJECUTADA')}
            className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/12 px-2 py-0.5 text-emerald-200 hover:bg-emerald-500/20 cursor-pointer"
          >
            <span>Ganadas TP: {summary.winsCount}</span>
            <span className="text-[10px] text-emerald-300/80">
              (TP1 {summary.tp1Count} · TP2 {summary.tp2Count})
            </span>
          </button>
          <button
            type="button"
            onClick={() => onSelectQuickFilter?.('SL_CLOSED')}
            className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/12 px-2 py-0.5 text-rose-200 hover:bg-rose-500/20 cursor-pointer"
          >
            Cerradas SL: {summary.lossesCount}
          </button>
          <button
            type="button"
            onClick={() => onSelectQuickFilter?.('CONFIRMADA')}
            className="inline-flex items-center gap-1 rounded border border-cyan-500/40 bg-cyan-500/12 px-2 py-0.5 text-cyan-200 hover:bg-cyan-500/20 cursor-pointer"
          >
            Abiertas: {summary.openPositionsCount}
          </button>
          <button
            type="button"
            onClick={() => onSelectQuickFilter?.('RETEST_ZONA')}
            className="inline-flex items-center gap-1 rounded border border-amber-500/35 bg-amber-500/10 px-2 py-0.5 text-amber-200 hover:bg-amber-500/20 cursor-pointer"
          >
            En observación: {summary.candidatesCount}
          </button>
        </div>

        <p className="text-[10px] text-slate-400 leading-snug">
          <strong className="text-slate-300 font-medium">Fuente:</strong> {summary.dataSourceLabel}
        </p>
      </div>

      {/* 5. Footer compacto: Balance, Equity, UPL (flotante) y Margin Level */}
      <footer className="grid grid-cols-2 sm:grid-cols-4 border-t border-slate-800/75 bg-[#07080D]/75 divide-y sm:divide-y-0 sm:divide-x divide-slate-800/75">
        <div className="px-4 py-2.5 flex items-center justify-between gap-2 text-xs">
          <span className="text-slate-400">Balance</span>
          <span className="font-mono font-semibold text-slate-100 tabular-nums">
            {fmtUsd(summary.balanceUsd)}
          </span>
        </div>

        <div className="px-4 py-2.5 flex items-center justify-between gap-2 text-xs">
          <span className="text-slate-400">Equity</span>
          <span className="font-mono font-semibold text-slate-100 tabular-nums">
            {fmtUsd(summary.equityUsd)}
          </span>
        </div>

        <div className="px-4 py-2.5 flex items-center justify-between gap-2 text-xs">
          <span className="text-slate-400">UPL (flotante)</span>
          <span
            className={`font-mono font-semibold tabular-nums ${
              summary.uplUsd > 0
                ? 'text-emerald-300'
                : summary.uplUsd < 0
                  ? 'text-rose-300'
                  : 'text-slate-300'
            }`}
          >
            {unit === 'USD'
              ? fmtUsd(summary.uplUsd, true)
              : fmtPct(summary.uplPct, true)}
          </span>
        </div>

        <div className="px-4 py-2.5 flex items-center justify-between gap-2 text-xs">
          <span className="text-slate-400">Margin Level</span>
          <span className="font-mono font-semibold text-slate-100 tabular-nums">
            {summary.marginLevelPct !== null
              ? `${summary.marginLevelPct.toLocaleString('en-US', {
                  minimumFractionDigits: 1,
                  maximumFractionDigits: 1,
                })}%`
              : 'Sin exposición'}
          </span>
        </div>
      </footer>
    </section>
  );
}

