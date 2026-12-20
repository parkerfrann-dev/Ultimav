import { useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import type {
  BacktestAiAdvice,
  BacktestMode,
  BacktestPresetParams,
  BacktestResult,
  BacktestSessionFilter,
  BacktestTrade,
  IctFilterFlags,
} from '../types/market';
import type { ActiveAdaptiveBacktestRule } from '../lib/backtest';
import {
  buildBacktestAiPayload,
  describePresetDiff,
  evaluatePresetOverfitting,
  requestBacktestAiAdvice,
} from '../lib/backtestAiAdvisor';
import { formatPrice } from '../lib/discordFormatter';
import { formatUtcTimestamp } from '../lib/sessions';
import { EquityChart } from './EquityChart';

interface BacktestPanelProps {
  datasetLabel: string;
  datasetSource: 'terminal' | 'deriv_exec' | 'deriv_m5';
  onChangeDataset: (src: 'terminal' | 'deriv_exec' | 'deriv_m5') => void;
  sourceName: string;
  isSimulated: boolean;
  backtest: BacktestResult;
  mode: BacktestMode;
  rr: number;
  entryMode: 'midpoint' | 'edge';
  trendOnly: boolean;
  sessionFilter: BacktestSessionFilter;
  blockOnMayorInducement: boolean;
  requirePullbackTiming: boolean;
  requireVolOrRsi: boolean;
  ictFilters: IctFilterFlags;
  onChangeMode: (mode: BacktestMode) => void;
  onChangeRr: (rr: number) => void;
  onChangeEntryMode: (mode: 'midpoint' | 'edge') => void;
  onChangeTrendOnly: (enabled: boolean) => void;
  onChangeSessionFilter: (filter: BacktestSessionFilter) => void;
  onChangeBlockMayor: (enabled: boolean) => void;
  onChangeRequireTiming: (enabled: boolean) => void;
  onChangeRequireVolRsi: (enabled: boolean) => void;
  onChangeIctFilters: (next: IctFilterFlags) => void;
  onApplyPreset: (params: BacktestPresetParams) => void;
  geminiConfigured: boolean;
  activeAdaptiveRule?: ActiveAdaptiveBacktestRule | null;
  onChangeAdaptiveMode?: (mode: 'BLOCK' | 'INVERT_DIRECTION') => void;
  onClearAdaptiveRule?: () => void;
}

const MODE_OPTIONS: Array<{ id: BacktestMode; label: string; hint: string }> = [
  { id: 'CANDLE_CLOSE', label: 'Cierre de Vela', hint: 'Barrido + rechazo + envolvente + 3.ª vela cierra imbalance' },
  { id: 'ZONE_CLOSE', label: 'Cierre de Zona', hint: 'Descarte de cierre de vela por liquidez previa o imbalance abierto' },
  { id: 'TRANSITION', label: 'Transición', hint: 'Compresión + CHoCH/BOS interno + retroceso al POI' },
  { id: 'FVG_LEGACY', label: 'FVG Legacy', hint: 'Comparativa heredada de mitigación FVG' },
];

const RR_OPTIONS = [2, 5, 10];

export function BacktestPanel({
  datasetLabel,
  datasetSource,
  onChangeDataset,
  sourceName,
  isSimulated,
  backtest,
  mode,
  rr,
  entryMode,
  trendOnly,
  sessionFilter,
  blockOnMayorInducement,
  requirePullbackTiming,
  requireVolOrRsi,
  ictFilters,
  onChangeMode,
  onChangeRr,
  onChangeEntryMode,
  onChangeTrendOnly,
  onChangeSessionFilter,
  onChangeBlockMayor,
  onChangeRequireTiming,
  onChangeRequireVolRsi,
  onChangeIctFilters,
  onApplyPreset,
  geminiConfigured,
  activeAdaptiveRule = null,
  onChangeAdaptiveMode,
  onClearAdaptiveRule,
}: BacktestPanelProps) {
  const [filter, setFilter] = useState<'all' | BacktestTrade['outcome']>('all');
  const [showTrace, setShowTrace] = useState(false);
  const [showAdvancedControls, setShowAdvancedControls] = useState(false);
  const [showLegacyRef, setShowLegacyRef] = useState(true);
  const [copiedTrace, setCopiedTrace] = useState(false);
  const [aiGoal, setAiGoal] = useState('');
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiAdvice, setAiAdvice] = useState<BacktestAiAdvice | null>(null);
  const [appliedPresetId, setAppliedPresetId] = useState<string | null>(null);

  const filteredTrades =
    filter === 'all'
      ? backtest.trades
      : backtest.trades.filter((t) => t.outcome === filter);

  const activeModeInfo = MODE_OPTIONS.find((m) => m.id === mode);
  const { overfitting, sessionBreakdown, lossBreakdown, trace, ictContext } = backtest;
  const visibleComparisons = showLegacyRef
    ? backtest.modeComparison
    : backtest.modeComparison.filter((m) => m.mode !== 'FVG_LEGACY');

  const handleCopyTraceJson = async () => {
    try {
      const payload = buildBacktestAiPayload(backtest);
      await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
      setCopiedTrace(true);
      setTimeout(() => setCopiedTrace(false), 1800);
    } catch {
      setCopiedTrace(false);
    }
  };

  const handleRunAiAdvisor = async () => {
    setAiLoading(true);
    setAiError(null);
    setAppliedPresetId(null);
    try {
      const payload = buildBacktestAiPayload(backtest);
      const advice = await requestBacktestAiAdvice(payload, aiGoal);
      setAiAdvice(advice);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'No se pudo consultar el Asistente IA.');
    } finally {
      setAiLoading(false);
    }
  };

  const fmtTraceLvl = (v: number | null | undefined) => {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—';
    return formatPrice(v, v >= 100 ? 2 : 3);
  };

  return (
    <div className="space-y-5">
      {/* Compact Title Row */}
      <section className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-[var(--font-display)] text-lg font-semibold text-slate-100">
            Backtest Kairos · {datasetLabel}
          </h1>
          <p className="text-[11px] text-slate-400">
            {activeModeInfo?.hint} · SL verificado antes que TP · {backtest.evaluatedClosedCandles} velas cerradas ({sourceName}).
          </p>
        </div>
        <span className="font-mono text-[11px] tabular-nums text-slate-500">
          Bloqueos — HTF:{backtest.blockedByHtf} · Tim:{backtest.blockedByTiming} · Ses:{backtest.blockedBySession} · V/R:{backtest.blockedByVolRsi} · ICT:{backtest.blockedByIct}
        </span>
      </section>

      {activeAdaptiveRule && (
        <section className="rounded-xl border border-cyan-500/40 bg-[#0E1118] px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-semibold text-cyan-300">Filtro Adaptativo Activo</span>
              <span className="text-slate-500">·</span>
              <span className="font-mono text-slate-200">{activeAdaptiveRule.rule.pattern_signature}</span>
              <span className="text-slate-500">·</span>
              <span className="font-mono text-[11px] text-slate-400">
                {activeAdaptiveRule.rule.context_conditions.session_utc} · ATR {activeAdaptiveRule.rule.context_conditions.atr_regime} · EMA {activeAdaptiveRule.rule.context_conditions.ema_alignment}
              </span>
            </div>
            <p className="text-[11px] text-slate-400 tabular-nums">
              Meta OOS para promoción: <strong className="text-slate-200">≥ 20 ops y Profit Factor ≥ 1.35</strong> · Actual en ventana:{' '}
              <strong className={backtest.wins + backtest.losses >= 20 && (backtest.profitFactor ?? 0) >= 1.35 ? 'text-emerald-300' : 'text-amber-300'}>
                {backtest.wins + backtest.losses} ops · PF {backtest.profitFactor !== null ? backtest.profitFactor.toFixed(2) : 'N/D'}
              </strong>
            </p>
          </div>
          <div className="flex items-center gap-2">
            {onChangeAdaptiveMode && (
              <div className="flex items-center gap-0.5 p-0.5 rounded-lg bg-[#07080D] border border-slate-800">
                {(['BLOCK', 'INVERT_DIRECTION'] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => onChangeAdaptiveMode(m)}
                    className={`px-2 py-1 text-[11px] font-mono rounded transition-colors cursor-pointer ${
                      activeAdaptiveRule.appliedMode === m
                        ? m === 'BLOCK'
                          ? 'bg-rose-500/20 text-rose-200'
                          : 'bg-cyan-500/20 text-cyan-200'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {m}
                  </button>
                ))}
              </div>
            )}
            {onClearAdaptiveRule && (
              <button
                type="button"
                onClick={onClearAdaptiveRule}
                className="px-2.5 py-1 text-[11px] rounded-lg border border-slate-700 bg-[#07080D] text-slate-300 hover:text-white cursor-pointer"
              >
                Quitar regla
              </button>
            )}
          </div>
        </section>
      )}

      {/* Sticky Compact Controls Bar + Collapsible Accordion */}
      <section
        aria-label="Controles compactos de backtest"
        className="sticky top-14 z-20 rounded-xl border border-slate-800/90 bg-[#07080D]/95 backdrop-blur-md shadow-lg shadow-black/25"
      >
        <div className="px-3 py-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {/* Dataset compact selector */}
            <div className="flex items-center gap-0.5 p-0.5 rounded-lg bg-[#0E1118] border border-slate-800">
              {(
                [
                  ['deriv_exec', 'Exec'],
                  ['deriv_m5', 'M5'],
                  ['terminal', 'BTC'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => onChangeDataset(key)}
                  className={`px-2 py-1 text-[11px] rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                    datasetSource === key
                      ? 'bg-slate-700 text-slate-100 font-medium'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {/* Mode compact selector */}
            <select
              aria-label="Modo de entrada backtest"
              value={mode}
              onChange={(e) => onChangeMode(e.target.value as BacktestMode)}
              className="rounded-lg border border-slate-800 bg-[#0E1118] px-2.5 py-1 text-[11px] font-medium text-slate-200 focus:outline-none focus:border-blue-500 cursor-pointer"
            >
              {MODE_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>

            {/* RR selector */}
            <div className="flex items-center gap-0.5 p-0.5 rounded-lg bg-[#0E1118] border border-slate-800">
              {RR_OPTIONS.map((opt) => (
                <button
                  key={opt}
                  type="button"
                  onClick={() => onChangeRr(opt)}
                  className={`px-2 py-1 text-[11px] font-mono tabular-nums rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                    rr === opt
                      ? 'bg-[#00F5D4] text-[#05070B] font-bold shadow-[0_0_12px_rgba(0,245,212,0.35)]'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  1:{opt}
                </button>
              ))}
            </div>

            {/* Session selector */}
            <div className="flex items-center gap-0.5 p-0.5 rounded-lg bg-[#0E1118] border border-slate-800">
              {(
                [
                  ['all', 'Todas'],
                  ['killzone', 'KZ'],
                  ['post_asia', 'Post-Asia'],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => onChangeSessionFilter(k)}
                  className={`px-2 py-1 text-[11px] rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                    sessionFilter === k ? 'bg-slate-700 text-slate-100 font-medium' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {/* Inline quick KPI readout while scrolling */}
            <div className="hidden lg:flex items-center gap-3 font-mono text-[11px] tabular-nums text-slate-300 border-r border-slate-800 pr-3">
              <span>WR <strong className="text-slate-100">{backtest.winRate.toFixed(1)}%</strong></span>
              <span className={backtest.expectancyR >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                {backtest.expectancyR >= 0 ? '+' : ''}{backtest.expectancyR.toFixed(2)}R
              </span>
              <span className={backtest.netR >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                Neto {backtest.netR >= 0 ? '+' : ''}{backtest.netR.toFixed(1)}R
              </span>
              <span className="text-rose-300">DD -{backtest.maxDrawdownR.toFixed(1)}R</span>
            </div>

            <button
              type="button"
              onClick={() => setShowAdvancedControls((v) => !v)}
              className={`inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded-lg border transition-colors whitespace-nowrap cursor-pointer ${
                showAdvancedControls
                  ? 'border-blue-500/50 bg-blue-500/15 text-blue-200'
                  : 'border-slate-700 bg-[#0E1118] text-slate-300 hover:text-white'
              }`}
            >
              Filtros avanzados
              {showAdvancedControls ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
          </div>
        </div>

        {/* Collapsible Accordion: Kairos & ICT A/B Filters */}
        {showAdvancedControls && (
          <div className="px-3 pb-3 pt-2.5 border-t border-slate-800/70 space-y-2.5 bg-[#0E1118]/70 rounded-b-xl">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => onChangeBlockMayor(!blockOnMayorInducement)}
                className={`px-2.5 py-1 text-[11px] rounded-md border transition-colors whitespace-nowrap cursor-pointer ${
                  blockOnMayorInducement
                    ? 'border-rose-500/40 bg-rose-500/10 text-rose-200'
                    : 'border-slate-800 bg-[#07080D] text-slate-500 hover:text-slate-300'
                }`}
              >
                Bloqueo Inducement Mayor: {blockOnMayorInducement ? 'SÍ' : 'NO'}
              </button>

              <button
                type="button"
                onClick={() => onChangeRequireTiming(!requirePullbackTiming)}
                className={`px-2.5 py-1 text-[11px] rounded-md border transition-colors whitespace-nowrap cursor-pointer ${
                  requirePullbackTiming
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                    : 'border-slate-800 bg-[#07080D] text-slate-500 hover:text-slate-300'
                }`}
              >
                Timing del Pullback: {requirePullbackTiming ? 'SÍ' : 'NO'}
              </button>

              <button
                type="button"
                onClick={() => onChangeRequireVolRsi(!requireVolOrRsi)}
                className={`px-2.5 py-1 text-[11px] rounded-md border transition-colors whitespace-nowrap cursor-pointer ${
                  requireVolOrRsi
                    ? 'border-blue-500/40 bg-blue-500/10 text-blue-200'
                    : 'border-slate-800 bg-[#07080D] text-slate-500 hover:text-slate-300'
                }`}
              >
                Filtro RVOL/RSI: {requireVolOrRsi ? 'SÍ' : 'NO'}
              </button>

              <button
                type="button"
                onClick={() => onChangeTrendOnly(!trendOnly)}
                className={`px-2.5 py-1 text-[11px] rounded-md border transition-colors whitespace-nowrap cursor-pointer ${
                  trendOnly
                    ? 'border-amber-500/40 bg-amber-500/10 text-amber-200'
                    : 'border-slate-800 bg-[#07080D] text-slate-500 hover:text-slate-300'
                }`}
              >
                Solo a favor BOS/CHoCH: {trendOnly ? 'SÍ' : 'NO'}
              </button>

              <div className="ml-auto flex items-center gap-1 p-0.5 rounded-md bg-[#07080D] border border-slate-800">
                <button
                  type="button"
                  onClick={() => onChangeEntryMode('midpoint')}
                  className={`px-2 py-0.5 text-[11px] rounded transition-colors cursor-pointer ${
                    entryMode === 'midpoint' ? 'bg-slate-700 text-slate-100' : 'text-slate-400'
                  }`}
                >
                  50% Imb
                </button>
                <button
                  type="button"
                  onClick={() => onChangeEntryMode('edge')}
                  className={`px-2 py-0.5 text-[11px] rounded transition-colors cursor-pointer ${
                    entryMode === 'edge' ? 'bg-slate-700 text-slate-100' : 'text-slate-400'
                  }`}
                >
                  Borde
                </button>
              </div>
            </div>

            <div className="pt-2 border-t border-slate-800/60 flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <div className="flex flex-wrap items-center gap-2 text-slate-300">
                <span className="text-slate-500 font-medium">ICT ref:</span>
                <span className="font-mono px-1.5 py-0.5 rounded bg-[#07080D] border border-slate-800">
                  {ictContext.pdZone === 'premium' ? 'Premium' : ictContext.pdZone === 'discount' ? 'Discount' : 'Equilibrio'} ({ictContext.pdPct}%)
                </span>
                <span className="font-mono px-1.5 py-0.5 rounded bg-[#07080D] border border-slate-800">
                  CISD: {ictContext.cisd ? (ictContext.cisd === 'bullish' ? 'Alcista' : 'Bajista') : '—'}
                </span>
                <span className="font-mono px-1.5 py-0.5 rounded bg-[#07080D] border border-slate-800">
                  IFVG: {ictContext.ifvg ? (ictContext.ifvg === 'bullish' ? 'Alcista' : 'Bajista') : '—'}
                </span>
                <span className="font-mono px-1.5 py-0.5 rounded bg-[#07080D] border border-slate-800">
                  LRLR: {ictContext.lrlr.targetPrice !== null ? `${ictContext.lrlr.direction === 'bullish' ? '↑' : '↓'} ${ictContext.lrlr.count} (${fmtTraceLvl(ictContext.lrlr.targetPrice)})` : '—'}
                </span>
                <span
                  className={`px-1.5 py-0.5 rounded border ${
                    ictContext.macro.inCautionWindow
                      ? 'border-amber-500/40 bg-amber-500/10 text-amber-200'
                      : 'border-slate-800 bg-[#07080D] text-slate-400'
                  }`}
                  title={ictContext.macro.detail}
                >
                  {ictContext.macro.inCautionWindow ? ictContext.macro.windowLabel : 'Macro NY: libre'}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    ['pd', 'P/D'],
                    ['cisd', 'CISD'],
                    ['ifvg', 'IFVG'],
                    ['avoidMacro', 'Evitar macro'],
                  ] as const
                ).map(([key, label]) => {
                  const active = ictFilters[key];
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => onChangeIctFilters({ ...ictFilters, [key]: !active })}
                      className={`px-2 py-0.5 text-[10px] rounded border transition-colors whitespace-nowrap cursor-pointer ${
                        active
                          ? 'border-cyan-500/45 bg-cyan-500/12 text-cyan-200'
                          : 'border-slate-800 bg-[#07080D] text-slate-500 hover:text-slate-300'
                      }`}
                    >
                      {label}: {active ? 'SÍ' : 'NO'}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Simulated / Overfitting compact notices */}
      {(isSimulated || overfitting.warnings.length > 0) && (
        <div className="rounded-lg border border-amber-500/35 bg-amber-500/8 px-3.5 py-2.5 text-[11px] text-amber-100 flex flex-wrap items-start gap-2">
          <ShieldAlert className="h-4 w-4 shrink-0 text-amber-300 mt-0.5" />
          <div className="space-y-0.5">
            {isSimulated && (
              <p className="font-medium text-amber-200">
                DATOS SIMULADOS ({sourceName}) — Resultados ilustrativos; validación en velas cerradas requerida.
              </p>
            )}
            {overfitting.warnings.length > 0 && (
              <p className="text-amber-200/90">
                Muestra: {overfitting.sampleLevel.toUpperCase()} ({overfitting.closedTrades} cerrados) · {overfitting.warnings.join(' · ')}
              </p>
            )}
          </div>
        </div>
      )}

      {/* Active Mode KPI Row */}
      <section className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 rounded-xl border border-slate-800/80 bg-[#0E1118] divide-y md:divide-y-0 md:divide-x divide-slate-800/70">
        <div className="p-4">
          <p className="text-xs text-slate-400">Señales (W/L/O)</p>
          <p className="mt-1 font-mono text-xl font-semibold tabular-nums text-slate-100">
            <span className="text-emerald-400">{backtest.wins}</span>/
            <span className="text-rose-400">{backtest.losses}</span>/
            <span className="text-amber-400">{backtest.open}</span>
          </p>
        </div>
        <div className="p-4">
          <p className="text-xs text-slate-400">Win Rate</p>
          <p className="mt-1 font-mono text-2xl font-semibold tabular-nums text-slate-100">
            {backtest.winRate.toFixed(1)}%
          </p>
        </div>
        <div className="p-4">
          <p className="text-xs text-slate-400">Expectancy (R)</p>
          <p
            className={`mt-1 font-mono text-2xl font-semibold tabular-nums ${
              backtest.expectancyR >= 0 ? 'text-emerald-400' : 'text-rose-400'
            }`}
          >
            {backtest.expectancyR >= 0 ? '+' : ''}
            {backtest.expectancyR.toFixed(2)}R
          </p>
        </div>
        <div className="p-4">
          <p className="text-xs text-slate-400">Neto en R</p>
          <p
            className={`mt-1 font-mono text-2xl font-semibold tabular-nums ${
              backtest.netR >= 0 ? 'text-emerald-400' : 'text-rose-400'
            }`}
          >
            {backtest.netR >= 0 ? '+' : ''}
            {backtest.netR.toFixed(2)}R
          </p>
        </div>
        <div className="p-4">
          <p className="text-xs text-slate-400">Max Drawdown</p>
          <p className="mt-1 font-mono text-2xl font-semibold tabular-nums text-rose-400">
            -{backtest.maxDrawdownR.toFixed(2)}R
          </p>
        </div>
        <div className="p-4">
          <p className="text-xs text-slate-400">Profit Factor</p>
          <p className="mt-1 font-mono text-2xl font-semibold tabular-nums text-slate-100">
            {backtest.profitFactor === null ? '∞' : backtest.profitFactor.toFixed(2)}
          </p>
        </div>
      </section>

      {/* Per-Mode Comparison Table */}
      <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-800/70 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
              Comparativa simultánea por gatillo (RR 1:{rr})
            </h2>
            <p className="text-[11px] text-slate-400">
              Mismo feed y ventana de velas cerradas · clic en una fila para inspeccionar sus trades
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowLegacyRef((v) => !v)}
            className={`px-2.5 py-1 text-[11px] rounded-md border transition-colors whitespace-nowrap cursor-pointer ${
              showLegacyRef
                ? 'border-slate-600 bg-slate-800 text-slate-200'
                : 'border-slate-800 bg-[#07080D] text-slate-400 hover:text-slate-200'
            }`}
          >
            Ref. FVG Legacy: {showLegacyRef ? 'Visible' : 'Oculta'}
          </button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/70 text-[11px] font-medium text-slate-400">
                <th className="py-2.5 px-4 whitespace-nowrap">Modo / Gatillo</th>
                <th className="py-2.5 px-4 text-right whitespace-nowrap">Trades</th>
                <th className="py-2.5 px-4 text-right whitespace-nowrap">W / L / O</th>
                <th className="py-2.5 px-4 text-right whitespace-nowrap">Win Rate</th>
                <th className="py-2.5 px-4 text-right whitespace-nowrap">Expectancy</th>
                <th className="py-2.5 px-4 text-right whitespace-nowrap">PF</th>
                <th className="py-2.5 px-4 text-right whitespace-nowrap">Max DD</th>
                <th className="py-2.5 px-4 text-right whitespace-nowrap">Neto R</th>
                <th className="py-2.5 px-4 whitespace-nowrap">Motivo principal pérdidas</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/50 text-xs font-mono tabular-nums">
              {visibleComparisons.map((m) => (
                <tr
                  key={m.mode}
                  onClick={() => onChangeMode(m.mode)}
                  className={`cursor-pointer transition-colors ${
                    m.mode === mode ? 'bg-blue-500/10' : 'hover:bg-slate-800/35'
                  }`}
                >
                  <td className="py-2.5 px-4 font-sans font-medium text-slate-100 whitespace-nowrap">
                    {m.label}
                    {m.mode === 'FVG_LEGACY' && (
                      <span className="ml-1.5 text-[10px] font-normal text-slate-500">(ref.)</span>
                    )}
                  </td>
                  <td className="py-2.5 px-4 text-right text-slate-200">{m.total}</td>
                  <td className="py-2.5 px-4 text-right text-slate-400">
                    {m.wins}/{m.losses}/{m.open}
                  </td>
                  <td className="py-2.5 px-4 text-right text-slate-200">{m.winRate.toFixed(1)}%</td>
                  <td
                    className={`py-2.5 px-4 text-right ${
                      m.expectancyR >= 0 ? 'text-emerald-400' : 'text-rose-400'
                    }`}
                  >
                    {m.expectancyR >= 0 ? '+' : ''}
                    {m.expectancyR.toFixed(2)}R
                  </td>
                  <td className="py-2.5 px-4 text-right text-slate-300">
                    {m.profitFactor === null ? '∞' : m.profitFactor.toFixed(2)}
                  </td>
                  <td className="py-2.5 px-4 text-right text-rose-400">
                    -{m.maxDrawdownR.toFixed(2)}R
                  </td>
                  <td
                    className={`py-2.5 px-4 text-right ${
                      m.netR >= 0 ? 'text-emerald-400' : 'text-rose-400'
                    }`}
                  >
                    {m.netR >= 0 ? '+' : ''}
                    {m.netR.toFixed(2)}R
                  </td>
                  <td className="py-2.5 px-4 font-sans text-slate-300 whitespace-nowrap">
                    {m.dominantLossReason ?? 'Sin pérdidas'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Session & Loss-Reason Breakdown */}
      <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-800/70 flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
            Desglose por sesión y motivo de pérdidas — {activeModeInfo?.label}
          </h2>
          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono tabular-nums text-slate-400">
            <span>Principal: <strong className="text-slate-200 font-sans">{backtest.dominantLossReason}</strong></span>
            <span>SL temp: {lossBreakdown['SL temprano']}</span>
            <span>Timing: {lossBreakdown['Falta de timing']}</span>
            <span>HTF: {lossBreakdown['Bloqueo HTF']}</span>
            <span>Whipsaw: {lossBreakdown.Whipsaw}</span>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/70 text-[11px] font-medium text-slate-400">
                <th className="py-2.5 px-4 whitespace-nowrap">Sesión UTC</th>
                <th className="py-2.5 px-4 text-right whitespace-nowrap">Trades</th>
                <th className="py-2.5 px-4 text-right whitespace-nowrap">W / L / O</th>
                <th className="py-2.5 px-4 text-right whitespace-nowrap">Win Rate</th>
                <th className="py-2.5 px-4 text-right whitespace-nowrap">Expectancy</th>
                <th className="py-2.5 px-4 text-right whitespace-nowrap">PF</th>
                <th className="py-2.5 px-4 text-right whitespace-nowrap">Max DD</th>
                <th className="py-2.5 px-4 whitespace-nowrap">Motivo principal pérdidas</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/50 text-xs font-mono tabular-nums">
              {sessionBreakdown.map((s) => (
                <tr key={s.bucket} className="hover:bg-slate-800/25">
                  <td className="py-2 px-4 font-sans text-slate-200 whitespace-nowrap">
                    {s.label} <span className="text-[11px] text-slate-500">({s.windowUtc})</span>
                  </td>
                  <td className="py-2 px-4 text-right text-slate-200">{s.total}</td>
                  <td className="py-2 px-4 text-right text-slate-400">
                    {s.wins}/{s.losses}/{s.open}
                  </td>
                  <td className="py-2 px-4 text-right text-slate-200">{s.winRate.toFixed(1)}%</td>
                  <td className={`py-2 px-4 text-right ${s.expectancyR >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                    {s.expectancyR >= 0 ? '+' : ''}
                    {s.expectancyR.toFixed(2)}R
                  </td>
                  <td className="py-2 px-4 text-right text-slate-300">
                    {s.profitFactor === null ? '∞' : s.profitFactor.toFixed(2)}
                  </td>
                  <td className="py-2 px-4 text-right text-rose-400">
                    -{s.maxDrawdownR.toFixed(2)}R
                  </td>
                  <td className="py-2 px-4 font-sans text-slate-300 whitespace-nowrap">
                    {s.dominantLossReason}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Parameter Traceability (Collapsible) */}
      <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] overflow-hidden">
        <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setShowTrace((v) => !v)}
            className="flex items-center gap-2 text-sm font-[var(--font-display)] font-semibold text-slate-100 cursor-pointer"
          >
            {showTrace ? <ChevronUp className="h-4 w-4 text-slate-400" /> : <ChevronDown className="h-4 w-4 text-slate-400" />}
            Trazabilidad completa de parámetros activos
          </button>
          <button
            type="button"
            onClick={() => void handleCopyTraceJson()}
            className="flex items-center gap-1.5 px-2.5 py-1 text-[11px] rounded-md border border-slate-700 bg-[#07080D] text-slate-300 hover:text-slate-100 cursor-pointer"
          >
            {copiedTrace ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
            {copiedTrace ? 'JSON copiado' : 'Copiar resumen JSON'}
          </button>
        </div>

        {showTrace && trace && (
          <div className="px-4 pb-4 pt-2 border-t border-slate-800/70 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
            <div className="rounded-lg bg-[#07080D] border border-slate-800/70 p-3 space-y-1">
              <p className="text-[11px] text-slate-500 font-medium">Feed &amp; Ejecución</p>
              <p className="text-slate-200">{trace.pair} · {trace.timeframeLabel}</p>
              <p className="text-slate-400">
                Fuente: {trace.feedSource} ({trace.isSimulated ? 'Simulado' : 'Real'}) · Velas cerradas: {trace.evaluatedClosedCandles}
              </p>
              <p className="text-slate-400">Cooldown: {trace.cooldownRule}</p>
            </div>
            <div className="rounded-lg bg-[#07080D] border border-slate-800/70 p-3 space-y-1">
              <p className="text-[11px] text-slate-500 font-medium">Modo, RR y Sesiones</p>
              <p className="text-slate-200">
                {trace.mode} · RR 1:{trace.rr} · Entrada: {trace.entryMode === 'midpoint' ? '50% Imb' : 'Borde'}
              </p>
              <p className="text-slate-400">Filtro sesión: {trace.sessionFilter} ({trace.activeSessionsCovered.join(', ')})</p>
              <p className="text-slate-400">Solo BOS/CHoCH: {trace.trendOnly ? 'SÍ' : 'NO'}</p>
            </div>
            <div className="rounded-lg bg-[#07080D] border border-slate-800/70 p-3 space-y-1">
              <p className="text-[11px] text-slate-500 font-medium">Pauta de Asia &amp; Niveles</p>
              <p className="text-slate-200">Pauta: {trace.asiaPattern}</p>
              <p className="font-mono text-[11px] text-slate-400">
                AH {fmtTraceLvl(trace.asiaLevels.ah)} · AL {fmtTraceLvl(trace.asiaLevels.al)}
              </p>
              <p className="font-mono text-[11px] text-slate-400">
                AML {fmtTraceLvl(trace.asiaLevels.aml)} · D.O {fmtTraceLvl(trace.asiaLevels.dailyOpen)}
              </p>
            </div>
            <div className="rounded-lg bg-[#07080D] border border-slate-800/70 p-3 space-y-1">
              <p className="text-[11px] text-slate-500 font-medium">Inducements &amp; HTF</p>
              <p className="text-slate-200">
                Dominante: {trace.inducement.dominantTier} · Bloqueo HTF: {trace.inducement.htfBlocked ? 'ACTIVO' : 'NO'}
              </p>
              <p className="text-slate-400">
                Mayor: {trace.inducement.countsByTier.mayor} · Medium: {trace.inducement.countsByTier.medium} · Minor: {trace.inducement.countsByTier.minor}
              </p>
              <p className="text-slate-400">Filtro Bloq. Mayor: {trace.inducement.blockOnMayorInducement ? 'SÍ' : 'NO'}</p>
            </div>
            <div className="rounded-lg bg-[#07080D] border border-slate-800/70 p-3 space-y-1">
              <p className="text-[11px] text-slate-500 font-medium">Timing &amp; Vector</p>
              <p className="text-slate-200">
                Timing filtro: {trace.pullbackTiming.filterRequired ? 'SÍ' : 'NO'} · Actual: {trace.pullbackTiming.currentlyOk === null ? 'N/D' : trace.pullbackTiming.currentlyOk ? 'OK' : 'NO'}
              </p>
              <p className="text-slate-400">
                Vector: {trace.vector.detected ? `${trace.vector.direction} (S2D${trace.vector.maxRvol ? `, ${trace.vector.maxRvol}x` : ''})` : 'Inactivo'}
              </p>
            </div>
            <div className="rounded-lg bg-[#07080D] border border-slate-800/70 p-3 space-y-1">
              <p className="text-[11px] text-slate-500 font-medium">Volumen Relativo &amp; RSI</p>
              <p className="text-slate-200">
                Filtro Vol/RSI: {trace.volumeRsi.filterRequired ? 'SÍ' : 'NO'} · RVOL: {trace.volumeRsi.currentRvol !== null ? `${trace.volumeRsi.currentRvol.toFixed(2)}x` : '—'}
              </p>
              <p className="text-slate-400">
                RSI: {trace.volumeRsi.currentRsi !== null ? trace.volumeRsi.currentRsi.toFixed(1) : '—'} · Picos: {trace.volumeRsi.recentSpikes ?? 0}
              </p>
              <p className="text-slate-400">Divergencia: {trace.volumeRsi.lastDivergence ?? 'Ninguna'}</p>
            </div>
            {trace.ictContext && (
              <div className="rounded-lg bg-[#07080D] border border-slate-800/70 p-3 space-y-1 md:col-span-2 lg:col-span-3">
                <p className="text-[11px] text-slate-500 font-medium">Contexto ICT Secundario (flags A/B apagados por defecto)</p>
                <p className="text-slate-200 font-mono text-[11px]">
                  Zona: {trace.ictContext.pdZone} ({trace.ictContext.pdPct}%) · CISD: {trace.ictContext.cisd ?? '—'} · IFVG: {trace.ictContext.ifvg ?? '—'} · LRLR: {trace.ictContext.lrlrDirection} ({trace.ictContext.lrlrCount} / {fmtTraceLvl(trace.ictContext.lrlrTargetPrice)})
                </p>
                <p className="text-slate-400 text-[11px]">
                  Macro NY: {trace.ictContext.macroCaution ? trace.ictContext.macroWindowLabel : 'Libre'} · Data H/L: {fmtTraceLvl(trace.ictContext.dataHigh)} / {fmtTraceLvl(trace.ictContext.dataLow)} · {trace.ictContext.smtNote}
                </p>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Exclusive Backtest AI Advisor */}
      <section className="rounded-xl border border-blue-500/25 bg-[#0E1118] p-4 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100 flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-blue-400" />
              Asistente IA exclusivo del backtest
            </h2>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Envía únicamente el resumen estadístico y la grilla de parámetros/resultados (nunca velas crudas ni secretos).
            </p>
          </div>
          <span className="text-[10px] font-medium px-2 py-0.5 rounded border border-slate-700 bg-[#07080D] text-slate-300">
            {geminiConfigured ? 'IA conectada (servidor)' : 'Sin GEMINI_API_KEY en Settings > Secrets'}
          </span>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#07080D] px-3 py-2 text-[11px] text-slate-300 flex items-start gap-2">
          <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0 mt-0.5" />
          <span>
            Aviso: la IA sugiere combinaciones sobre datos históricos/simulados. <strong>NO ejecuta órdenes ni modifica el webhook de Discord.</strong> Validá cada preset en velas cerradas antes de tomarlo como referencia.
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={aiGoal}
            onChange={(e) => setAiGoal(e.target.value)}
            placeholder="Objetivo opcional (ej.: reducir Max DD, mejorar muestra o recortar sesión)"
            className="flex-1 min-w-[220px] rounded-lg border border-slate-700 bg-[#07080D] px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
          />
          <button
            type="button"
            disabled={aiLoading || !geminiConfigured}
            onClick={() => void handleRunAiAdvisor()}
            className="btn-neon-primary px-3.5 py-1.5 rounded-lg disabled:opacity-50 disabled:cursor-not-allowed text-xs font-bold transition-all whitespace-nowrap cursor-pointer"
          >
            {aiLoading ? 'Auditando corrida...' : 'Analizar corrida con IA'}
          </button>
        </div>

        {aiError && (
          <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            {aiError}
          </div>
        )}

        {aiAdvice && (
          <div className="space-y-4 pt-2 border-t border-slate-800/70">
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-medium text-slate-200">Diagnóstico</p>
                <div className="flex items-center gap-1.5">
                  {aiAdvice.cached && (
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border border-cyan-500/40 bg-cyan-500/12 text-cyan-200">
                      caché hash
                    </span>
                  )}
                  {aiAdvice.fallback && (
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border border-amber-500/40 bg-amber-500/12 text-amber-200">
                      fallback-local
                    </span>
                  )}
                  <span className="text-[10px] font-mono text-slate-500">{aiAdvice.model}</span>
                </div>
              </div>
              <p className="text-xs text-slate-300 leading-relaxed">{aiAdvice.diagnosis}</p>
              {aiAdvice.keyFindings.length > 0 && (
                <ul className="list-disc list-inside text-[11px] text-slate-400 space-y-0.5">
                  {aiAdvice.keyFindings.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              )}
              <p className="text-[11px] text-amber-300">
                Riesgo principal: {aiAdvice.mainRisk}
              </p>
            </div>

            {aiAdvice.presets.length > 0 && (
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
                {aiAdvice.presets.map((preset) => {
                  const diffs = describePresetDiff(preset.params, backtest);
                  const guard = evaluatePresetOverfitting(preset, backtest);
                  const isApplied = appliedPresetId === preset.id;
                  return (
                    <div
                      key={preset.id}
                      className="rounded-lg border border-slate-800 bg-[#07080D] p-3.5 flex flex-col justify-between gap-3"
                    >
                      <div className="space-y-2">
                        <div className="flex items-start justify-between gap-2">
                          <h3 className="text-xs font-semibold text-slate-100">{preset.title}</h3>
                          <span className="font-mono text-[10px] text-blue-300 shrink-0">
                            1:{preset.params.rr}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-400 leading-relaxed">{preset.rationale}</p>

                        <div className="space-y-1">
                          {diffs.map((d) => (
                            <p key={d} className="text-[10px] font-mono text-slate-300">
                              • {d}
                            </p>
                          ))}
                        </div>

                        {preset.expectedEffect && (
                          <p className="text-[11px] text-emerald-300/90">
                            Efecto esperado: {preset.expectedEffect}
                          </p>
                        )}
                        {preset.riskNote && (
                          <p className="text-[11px] text-slate-400">
                            Riesgo: {preset.riskNote}
                          </p>
                        )}

                        {guard.tags.length > 0 && (
                          <div className="pt-1 flex flex-wrap gap-1">
                            {guard.tags.map((tag) => (
                              <span
                                key={tag}
                                className="px-1.5 py-0.5 rounded border border-amber-500/35 bg-amber-500/10 text-[10px] text-amber-200"
                              >
                                {tag}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={() => {
                          onApplyPreset(preset.params);
                          setAppliedPresetId(preset.id);
                        }}
                        className={`w-full py-1.5 px-3 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                          isApplied
                            ? 'bg-emerald-600/25 border border-emerald-500/40 text-emerald-200'
                            : 'bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100'
                        }`}
                      >
                        {isApplied ? 'Preset aplicado' : 'Aplicar preset al backtest'}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            <p className="text-[10px] text-slate-500">
              Generado por {aiAdvice.model} · {new Date(aiAdvice.generatedAt).toLocaleTimeString('es-AR')}
            </p>
          </div>
        )}
      </section>

      {/* Equity Curve */}
      <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-slate-800/70">
          <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
            Curva de equidad acumulada (R) — {activeModeInfo?.label}
          </h2>
          <span className="text-xs font-mono tabular-nums text-slate-400">
            {backtest.total} setups · Max DD -{backtest.maxDrawdownR.toFixed(2)}R
          </span>
        </div>
        {backtest.equityCurve.length > 1 ? (
          <EquityChart points={backtest.equityCurve} netR={backtest.netR} />
        ) : (
          <div className="py-12 text-center text-xs text-slate-400">
            Sin operaciones cerradas bajo estos filtros. Probá flexibilizar Timing/Vol-RSI, cambiar RR o comparar otro modo arriba.
          </div>
        )}
      </section>

      {/* Trade history table */}
      <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b border-slate-800/70">
          <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
            Últimos trades ({activeModeInfo?.label})
          </h2>
          <div className="flex items-center gap-1 p-1 rounded-lg bg-[#07080D] border border-slate-800">
            {(
              [
                ['all', 'Todos'],
                ['win', 'Wins'],
                ['loss', 'Losses'],
                ['open', 'Open'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setFilter(key)}
                className={`px-2.5 py-1 text-xs rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  filter === key
                    ? 'bg-slate-700 text-slate-100 font-medium'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/70 text-[11px] font-medium text-slate-400">
                <th className="py-2.5 px-4 whitespace-nowrap">Entrada UTC</th>
                <th className="py-2.5 px-4 whitespace-nowrap">Patrón</th>
                <th className="py-2.5 px-4 whitespace-nowrap">Dirección</th>
                <th className="py-2.5 px-4 text-right whitespace-nowrap">Entrada</th>
                <th className="py-2.5 px-4 text-right whitespace-nowrap">Stop Loss</th>
                <th className="py-2.5 px-4 text-right whitespace-nowrap">Take Profit</th>
                <th className="py-2.5 px-4 text-right whitespace-nowrap">Resultado</th>
                <th className="py-2.5 px-4 text-right whitespace-nowrap">Retorno</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/50 text-xs font-mono tabular-nums">
              {filteredTrades.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-10 text-center font-sans text-slate-400">
                    Sin operaciones para mostrar en esta categoría.
                  </td>
                </tr>
              ) : (
                filteredTrades.slice(0, 25).map((trade) => (
                  <tr
                    key={trade.id}
                    className="hover:bg-slate-800/35 transition-colors"
                    title={trade.filterNotes}
                  >
                    <td className="py-2.5 px-4 text-slate-300 whitespace-nowrap">
                      {formatUtcTimestamp(trade.entryTime)}
                    </td>
                    <td className="py-2.5 px-4 font-sans text-slate-200 whitespace-nowrap">
                      {trade.patternLabel}
                    </td>
                    <td className="py-2.5 px-4 font-sans font-medium whitespace-nowrap">
                      <span className={trade.direction === 'long' ? 'text-emerald-400' : 'text-rose-400'}>
                        {trade.direction === 'long' ? 'Long ↑' : 'Short ↓'}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 text-right text-slate-200 whitespace-nowrap">
                      {formatPrice(trade.entryPrice, trade.entryPrice >= 100 ? 2 : 3)}
                    </td>
                    <td className="py-2.5 px-4 text-right text-slate-400 whitespace-nowrap">
                      {formatPrice(trade.stopLoss, trade.stopLoss >= 100 ? 2 : 3)}
                    </td>
                    <td className="py-2.5 px-4 text-right text-slate-200 whitespace-nowrap">
                      {formatPrice(trade.takeProfit, trade.takeProfit >= 100 ? 2 : 3)}
                    </td>
                    <td className="py-2.5 px-4 text-right font-sans font-medium whitespace-nowrap">
                      {trade.outcome === 'win' ? (
                        <span className="text-emerald-400">Win</span>
                      ) : trade.outcome === 'loss' ? (
                        <span className="text-rose-400">Loss</span>
                      ) : (
                        <span className="text-amber-400">Open</span>
                      )}
                    </td>
                    <td
                      className={`py-2.5 px-4 text-right whitespace-nowrap ${
                        trade.rMultiple > 0
                          ? 'text-emerald-400'
                          : trade.rMultiple < 0
                            ? 'text-rose-400'
                            : 'text-slate-400'
                      }`}
                    >
                      {trade.rMultiple > 0 ? `+${trade.rMultiple}R` : trade.rMultiple < 0 ? `${trade.rMultiple}R` : '0.00R'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
