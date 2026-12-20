import { useState } from 'react';
import { Check, Copy, FlaskConical, RotateCcw, ShieldAlert, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import type {
  Candle,
  OrderFlowAuditRecord,
  OrderFlowEvaluationContext,
  OrderFlowSoftFilterConfig,
  OrderFlowSoftFilterEvaluation,
} from '../types/market';
import {
  computeVolumeProfileLevels,
  DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG,
  evaluateOrderFlowConfirmation,
} from '../lib/orderFlowSoftFilter';
import { evaluateOrderFlowScenario } from '../lib/marketApi';

interface OrderFlowSoftFilterCardProps {
  evaluation: OrderFlowSoftFilterEvaluation | null | undefined;
  config: OrderFlowSoftFilterConfig;
  onChangeConfig: (next: OrderFlowSoftFilterConfig) => void;
  auditHistory: OrderFlowAuditRecord[];
  onRefreshAudit?: () => void;
  auditLoading?: boolean;
}

type ScenarioKey =
  | 'fallback_deriv_btc'
  | 'active_confirmed'
  | 'extreme_contradiction'
  | 'vwap_gamma_hooks'
  | 'funded_risk_breach';

function buildScenarioCandles(count = 36, startPrice = 84000, step = 15, zeroVolume = false): Candle[] {
  const baseTime = Math.floor(Date.now() / 1000) - count * 60;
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
      volume: zeroVolume ? 0 : 100 + (i % 7) * 18,
    });
    px = close;
  }
  return candles;
}

function fmtPx(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return value.toLocaleString('en-US', {
    minimumFractionDigits: value >= 100 ? 2 : 4,
    maximumFractionDigits: value >= 100 ? 2 : 4,
  });
}

const DECISION_STYLE: Record<
  OrderFlowSoftFilterEvaluation['decision'],
  { label: string; className: string }
> = {
  full: {
    label: 'FULL · 1.0x',
    className: 'border-emerald-500/45 bg-emerald-500/15 text-emerald-200',
  },
  reduced: {
    label: 'REDUCED',
    className: 'border-amber-500/45 bg-amber-500/15 text-amber-200',
  },
  skip: {
    label: 'SKIP · 0x',
    className: 'border-rose-500/45 bg-rose-500/15 text-rose-200',
  },
};

export function OrderFlowSoftFilterCard({
  evaluation,
  config,
  onChangeConfig,
  auditHistory,
  onRefreshAudit,
  auditLoading = false,
}: OrderFlowSoftFilterCardProps) {
  const [showConfig, setShowConfig] = useState(false);
  const [copiedJson, setCopiedJson] = useState(false);
  const [scenarioEval, setScenarioEval] = useState<OrderFlowSoftFilterEvaluation | null>(null);
  const [activeScenario, setActiveScenario] = useState<ScenarioKey | null>(null);
  const [scenarioLoading, setScenarioLoading] = useState(false);
  const [localSimAudits, setLocalSimAudits] = useState<OrderFlowAuditRecord[]>([]);

  const activeEvaluation = scenarioEval ?? evaluation;
  const mergedAudits = (() => {
    const combined = [...localSimAudits, ...auditHistory];
    const seen = new Set<string>();
    return combined.filter((row) => {
      const k = row.signal_id.startsWith('SIM-')
        ? `${row.signal_id}|${row.timestamp_utc}`
        : row.signal_id;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  })();

  const pillars = activeEvaluation
    ? [
        activeEvaluation.pillars.absorption,
        activeEvaluation.pillars.aggression,
        activeEvaluation.pillars.exhaustion,
        activeEvaluation.pillars.balance,
      ]
    : [];

  const handleCopyConfigJson = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(config, null, 2));
      setCopiedJson(true);
      setTimeout(() => setCopiedJson(false), 1800);
    } catch {
      // Ignore clipboard failures inside restricted iframes
    }
  };

  const handleRunScenario = async (scenario: ScenarioKey) => {
    setScenarioLoading(true);
    setActiveScenario(scenario);
    try {
      let context: OrderFlowEvaluationContext;
      let overrideConfig: OrderFlowSoftFilterConfig = config;

      if (scenario === 'fallback_deriv_btc') {
        const candles = buildScenarioCandles(36, 84000, 15, true);
        context = {
          signal_id: 'SIM-DERIV-BTC-FALLBACK',
          symbol: config.deriv_symbol || 'cryBTCUSD',
          timeframe: '1m',
          direction: 'long',
          smc_valid: true,
          technical_base: {
            ema15: 84320,
            ema50: 84180,
            rsi14: 49,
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
        };
      } else if (scenario === 'active_confirmed') {
        const candles = buildScenarioCandles(36, 84000, 12, false);
        const n = candles.length;
        for (let i = n - 10; i < n - 4; i += 1) candles[i].volume = 500;
        for (let i = n - 4; i < n; i += 1) {
          candles[i].volume = 120 - (i - (n - 4)) * 20;
          candles[i].low = 83950 - (i - (n - 4)) * 5;
        }
        const lastPx = candles[n - 1].close;
        const nowMs = candles[n - 1].time * 1000;
        context = {
          signal_id: 'SIM-ACTIVE-BTC-CONF',
          symbol: config.deriv_symbol || 'cryBTCUSD',
          timeframe: '1m',
          direction: 'long',
          smc_valid: true,
          candles,
          in_ob_or_liquidity_zone: true,
          feed_available: true,
          is_synthetic_or_simulated: false,
          footprint_bars: [
            { time: candles[n - 4].time, buyVolume: 80, sellVolume: 190 },
            { time: candles[n - 3].time, buyVolume: 95, sellVolume: 160 },
            { time: candles[n - 2].time, buyVolume: 170, sellVolume: 90 },
            { time: candles[n - 1].time, buyVolume: 260, sellVolume: 85 },
          ],
          tape_trades: [
            { timeMs: nowMs - 18000, price: lastPx - 15, qty: 1.0, side: 'sell' },
            { timeMs: nowMs - 12000, price: lastPx - 18, qty: 1.2, side: 'buy' },
            { timeMs: nowMs - 3000, price: lastPx - 10, qty: 4.5, side: 'buy' },
            { timeMs: nowMs - 2000, price: lastPx + 5, qty: 5.5, side: 'buy' },
            { timeMs: nowMs - 1000, price: lastPx + 25, qty: 6.0, side: 'buy' },
          ],
          depth_bids: [
            { price: lastPx - 1, qty: 25 },
            { price: lastPx - 2, qty: 20 },
            { price: lastPx - 3, qty: 18 },
          ],
          depth_asks: [
            { price: lastPx + 1, qty: 8 },
            { price: lastPx + 2, qty: 7 },
            { price: lastPx + 3, qty: 6 },
          ],
          now_ms: nowMs,
        };
      } else if (scenario === 'extreme_contradiction') {
        const candles = buildScenarioCandles(36, 84000, 15, false);
        const n = candles.length;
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
          candles[i].volume = 340;
        }
        const vp = computeVolumeProfileLevels(candles, config.balance.vp_lookback_sessions);
        if (vp.vah !== null) {
          candles[n - 1].open = Number((vp.vah * 1.0004).toFixed(2));
          candles[n - 1].high = Number((candles[n - 1].open + 5).toFixed(2));
          candles[n - 1].close = Number((vp.vah * 0.9992).toFixed(2));
          candles[n - 1].low = Number((candles[n - 1].close - 5).toFixed(2));
        }
        const nowMs = candles[n - 1].time * 1000;
        context = {
          signal_id: 'SIM-CONTRA-EXTREMA',
          symbol: config.deriv_symbol || 'cryBTCUSD',
          timeframe: '1m',
          direction: 'long',
          smc_valid: true,
          candles,
          in_ob_or_liquidity_zone: true,
          feed_available: true,
          is_synthetic_or_simulated: false,
          footprint_bars: [
            { time: candles[n - 4].time, buyVolume: 200, sellVolume: 80 },
            { time: candles[n - 3].time, buyVolume: 140, sellVolume: 190 },
            { time: candles[n - 2].time, buyVolume: 90, sellVolume: 280 },
            { time: candles[n - 1].time, buyVolume: 40, sellVolume: 350 },
          ],
          tape_trades: [
            { timeMs: nowMs - 15000, price: 84340, qty: 1, side: 'buy' },
            { timeMs: nowMs - 3000, price: 84340, qty: 5, side: 'sell' },
            { timeMs: nowMs - 2000, price: 84310, qty: 6, side: 'sell' },
            { timeMs: nowMs - 1000, price: 84260, qty: 8, side: 'sell' },
          ],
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
        };
      } else if (scenario === 'vwap_gamma_hooks') {
        const candles = buildScenarioCandles(28, 84000, 10, false);
        const lastClose = candles[candles.length - 1].close;
        overrideConfig = {
          ...config,
          optional_hooks: {
            vwap: { ...config.optional_hooks.vwap, enabled: true },
            gamma: { ...config.optional_hooks.gamma, enabled: true },
          },
        };
        context = {
          signal_id: 'SIM-VWAP-GAMMA-ON',
          symbol: config.deriv_symbol || 'cryBTCUSD',
          timeframe: '1m',
          direction: 'long',
          smc_valid: true,
          candles,
          vwap_context: { vwap: Number((lastClose - 18).toFixed(2)) },
          gamma_context: { regime: 'positive' },
          in_ob_or_liquidity_zone: true,
          feed_available: false,
        };
      } else {
        const candles = buildScenarioCandles(30, 84000, 12, true);
        context = {
          signal_id: 'SIM-RISK-LIMIT-5-10',
          symbol: config.deriv_symbol || 'cryBTCUSD',
          timeframe: '1m',
          direction: 'long',
          smc_valid: true,
          account_risk: {
            daily_loss_pct: config.account_risk.max_daily_loss_pct,
            total_drawdown_pct: 6.4,
          },
          candles,
          in_ob_or_liquidity_zone: true,
          feed_available: false,
        };
      }

      const remote = await evaluateOrderFlowScenario({ context, config: overrideConfig });
      const resolved =
        remote?.evaluation ?? evaluateOrderFlowConfirmation(context, overrideConfig);
      setScenarioEval(resolved);
      setLocalSimAudits((prev) => [resolved.audit, ...prev].slice(0, 12));
      if (remote) {
        onRefreshAudit?.();
      }
    } finally {
      setScenarioLoading(false);
    }
  };

  const decisionMeta = activeEvaluation
    ? DECISION_STYLE[activeEvaluation.decision]
    : DECISION_STYLE.full;

  return (
    <section
      aria-label="Order Flow Soft Filter y 4 Pilares"
      className="rounded-xl border border-slate-800/80 bg-[#0E1118] p-4 space-y-4"
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-slate-800/70">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-[var(--font-display)] text-sm font-semibold text-slate-100 flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4 text-cyan-400" />
              Order Flow Soft Filter · {config.asset} ({config.deriv_symbol})
            </h3>
            {activeEvaluation && (
              <span
                className={`rounded border px-2 py-0.5 font-mono text-[10px] font-semibold ${
                  activeEvaluation.fallback_used
                    ? 'border-amber-500/45 bg-amber-500/15 text-amber-200'
                    : 'border-emerald-500/45 bg-emerald-500/15 text-emerald-200'
                }`}
              >
                {activeEvaluation.mode}
              </span>
            )}
            {activeEvaluation && (
              <span
                className={`rounded border px-2 py-0.5 font-mono text-[10px] font-semibold ${decisionMeta.className}`}
              >
                {activeEvaluation.decision === 'reduced'
                  ? `REDUCED · ${activeEvaluation.size_multiplier}x`
                  : decisionMeta.label}
              </span>
            )}
            {activeEvaluation?.account_risk_status && activeEvaluation.account_risk_status !== 'ok' && (
              <span
                className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono text-[10px] font-semibold ${
                  activeEvaluation.account_risk_status === 'breached'
                    ? 'border-rose-500/50 bg-rose-500/15 text-rose-200'
                    : 'border-amber-500/50 bg-amber-500/15 text-amber-200'
                }`}
              >
                <ShieldAlert className="w-3 h-3" />
                {activeEvaluation.account_risk_status === 'breached'
                  ? 'LÍMITE FONDEADA'
                  : 'PRECAUCIÓN DD'}
              </span>
            )}
          </div>
          <p className="text-[11px] text-slate-400">
            Base intacta: SMC/ICT · EMAs {config.risk_base.ema_fast}/{config.risk_base.ema_slow} · RSI{' '}
            {config.risk_base.rsi_period} · ATR x{config.risk_base.atr_multiplier} + Breakeven ajustado · Cuenta fondeada max{' '}
            {config.account_risk.max_daily_loss_pct}% diaria / {config.account_risk.max_total_drawdown_pct}% DD.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="rounded-lg border border-slate-800 bg-[#07080D] px-3 py-1.5 text-right">
            <span className="block text-[10px] text-slate-500 uppercase tracking-wider">
              OrderFlow Score
            </span>
            <span
              className={`font-mono text-base font-bold tabular-nums ${
                !activeEvaluation
                  ? 'text-slate-400'
                  : activeEvaluation.orderflow_score >= config.scoring.full_size_min_score
                    ? 'text-emerald-400'
                    : activeEvaluation.orderflow_score >= config.scoring.reduced_size_min_score
                      ? 'text-amber-300'
                      : 'text-rose-400'
              }`}
            >
              {activeEvaluation ? `${activeEvaluation.orderflow_score}/100` : '—'}
            </span>
          </div>

          <button
            type="button"
            onClick={() => setShowConfig((prev) => !prev)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#151924] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <SlidersHorizontal className="w-3.5 h-3.5 text-cyan-400" />
            {showConfig ? 'Ocultar parámetros' : 'Parámetros & Hooks'}
          </button>
        </div>
      </div>

      {/* Reason & Volume Profile strip */}
      {activeEvaluation && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800/80 bg-[#07080D] px-3 py-2.5 text-xs">
          <p className="text-slate-200 leading-snug max-w-2xl">
            {activeScenario && (
              <span className="mr-2 rounded bg-cyan-500/15 px-1.5 py-0.5 font-mono text-[10px] text-cyan-300">
                SIMULACIÓN
              </span>
            )}
            {activeEvaluation.reason}
          </p>
          <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] tabular-nums text-slate-300">
            <span>
              VAH <strong className="text-rose-300">{fmtPx(activeEvaluation.volume_profile.vah)}</strong>
            </span>
            <span>
              POC <strong className="text-cyan-300">{fmtPx(activeEvaluation.volume_profile.poc)}</strong>
            </span>
            <span>
              VAL <strong className="text-emerald-300">{fmtPx(activeEvaluation.volume_profile.val)}</strong>
            </span>
          </div>
        </div>
      )}

      {/* Scenario Simulator */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800/70 bg-[#07080D]/75 px-3 py-2">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-300">
          <FlaskConical className="w-3.5 h-3.5 text-cyan-400" />
          Simulador BTC/Deriv:
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: 'fallback_deriv_btc', label: 'FALLBACK Deriv BTC' },
              { id: 'active_confirmed', label: 'ACTIVE_FLOW Confirmado' },
              { id: 'extreme_contradiction', label: 'Contradicción Extrema' },
              { id: 'vwap_gamma_hooks', label: 'Hooks VWAP + Gamma' },
              { id: 'funded_risk_breach', label: 'Riesgo Fondeada 5%/10%' },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              disabled={scenarioLoading}
              onClick={() => void handleRunScenario(item.id)}
              className={`rounded border px-2.5 py-1 text-[11px] font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                activeScenario === item.id
                  ? 'border-cyan-500/60 bg-cyan-500/15 text-cyan-200'
                  : 'border-slate-700/80 bg-[#0E1118] text-slate-300 hover:bg-slate-800'
              }`}
            >
              {item.label}
            </button>
          ))}
          {scenarioEval && (
            <button
              type="button"
              onClick={() => {
                setScenarioEval(null);
                setActiveScenario(null);
              }}
              className="rounded border border-slate-700 bg-slate-800/80 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-700 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Volver a vivo
            </button>
          )}
        </div>
      </div>

      {/* 4 Pillars Grid */}
      {pillars.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
          {pillars.map((pillar) => (
            <div
              key={pillar.name}
              className="rounded-lg border border-slate-800/80 bg-[#07080D] p-3 space-y-2"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-100">{pillar.label}</span>
                <span
                  className={`font-mono text-xs font-bold tabular-nums ${
                    pillar.contradicting
                      ? 'text-rose-400'
                      : pillar.score >= 62
                        ? 'text-emerald-400'
                        : 'text-amber-300'
                  }`}
                >
                  {pillar.score}/100
                </span>
              </div>

              <div className="h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                <div
                  className={`h-full transition-all ${
                    pillar.contradicting
                      ? 'bg-rose-500'
                      : pillar.score >= 62
                        ? 'bg-emerald-500'
                        : 'bg-amber-400'
                  }`}
                  style={{ width: `${pillar.score}%` }}
                />
              </div>

              <div className="flex items-center justify-between text-[10px] font-mono text-slate-500">
                <span>Peso {(pillar.weight * 100).toFixed(0)}%</span>
                <span>{pillar.available ? 'Activo' : 'Fallback'}</span>
              </div>
              <p className="text-[11px] text-slate-400 leading-snug">{pillar.detail}</p>
            </div>
          ))}
        </div>
      )}

      {/* Optional Hooks status strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
        <div className="flex flex-wrap items-center gap-3 font-mono">
          <span>
            Hook VWAP:{' '}
            <strong
              className={
                (activeEvaluation?.optional_hooks_applied.vwap_active ?? config.optional_hooks.vwap.enabled)
                  ? 'text-cyan-300'
                  : 'text-slate-500'
              }
            >
              {activeEvaluation?.optional_hooks_applied.vwap_active
                ? `ON (${activeEvaluation.optional_hooks_applied.vwap_adjustment >= 0 ? '+' : ''}${activeEvaluation.optional_hooks_applied.vwap_adjustment})`
                : config.optional_hooks.vwap.enabled
                  ? 'ON'
                  : 'OFF (default)'}
            </strong>
          </span>
          <span>
            Hook Gamma:{' '}
            <strong
              className={
                (activeEvaluation?.optional_hooks_applied.gamma_active ?? config.optional_hooks.gamma.enabled)
                  ? 'text-cyan-300'
                  : 'text-slate-500'
              }
            >
              {activeEvaluation?.optional_hooks_applied.gamma_active
                ? `ON (${activeEvaluation.optional_hooks_applied.gamma_adjustment >= 0 ? '+' : ''}${activeEvaluation.optional_hooks_applied.gamma_adjustment})`
                : config.optional_hooks.gamma.enabled
                  ? 'ON'
                  : 'OFF (default)'}
            </strong>
          </span>
          <span>
            Backoff WS:{' '}
            <strong className="text-slate-300">
              {config.resilience.max_retries} reintentos · {config.resilience.base_delay_ms}–
              {config.resilience.max_delay_ms}ms
            </strong>
          </span>
        </div>
      </div>

      {/* Collapsible Parameters Editor */}
      {showConfig && (
        <div className="rounded-lg border border-slate-700/80 bg-[#07080D] p-3.5 space-y-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-slate-200">
              Configuración Soft Filter (orderflow.config.json)
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleCopyConfigJson}
                className="inline-flex items-center gap-1 rounded border border-slate-700 bg-[#0E1118] px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-800 cursor-pointer"
              >
                {copiedJson ? (
                  <>
                    <Check className="w-3 h-3 text-emerald-400" />
                    Copiado
                  </>
                ) : (
                  <>
                    <Copy className="w-3 h-3" />
                    Copiar JSON
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => onChangeConfig(DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG)}
                className="inline-flex items-center gap-1 rounded border border-slate-700 bg-[#0E1118] px-2.5 py-1 text-[11px] text-slate-300 hover:bg-slate-800 cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                Defaults
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <label className="space-y-1">
              <span className="block text-[10px] text-slate-400">Lookback Delta Div</span>
              <input
                type="number"
                min={4}
                max={40}
                value={config.absorption.delta_div_lookback}
                onChange={(e) =>
                  onChangeConfig({
                    ...config,
                    absorption: {
                      ...config.absorption,
                      delta_div_lookback: Number(e.target.value) || 12,
                    },
                  })
                }
                className="w-full rounded border border-slate-700 bg-[#0E1118] px-2 py-1 font-mono text-xs text-slate-100"
              />
            </label>
            <label className="space-y-1">
              <span className="block text-[10px] text-slate-400">Min Imbalance Ratio</span>
              <input
                type="number"
                step="0.02"
                min={0.05}
                max={0.8}
                value={config.absorption.min_imbalance_ratio}
                onChange={(e) =>
                  onChangeConfig({
                    ...config,
                    absorption: {
                      ...config.absorption,
                      min_imbalance_ratio: Number(e.target.value) || 0.18,
                    },
                  })
                }
                className="w-full rounded border border-slate-700 bg-[#0E1118] px-2 py-1 font-mono text-xs text-slate-100"
              />
            </label>
            <label className="space-y-1">
              <span className="block text-[10px] text-slate-400">Ventana Tape (ms)</span>
              <input
                type="number"
                step={500}
                min={1000}
                max={60000}
                value={config.aggression.tape_velocity_window_ms}
                onChange={(e) =>
                  onChangeConfig({
                    ...config,
                    aggression: {
                      ...config.aggression,
                      tape_velocity_window_ms: Number(e.target.value) || 5000,
                    },
                  })
                }
                className="w-full rounded border border-slate-700 bg-[#0E1118] px-2 py-1 font-mono text-xs text-slate-100"
              />
            </label>
            <label className="space-y-1">
              <span className="block text-[10px] text-slate-400">Spike Multiplier</span>
              <input
                type="number"
                step="0.1"
                min={1.1}
                max={5}
                value={config.aggression.spike_multiplier}
                onChange={(e) =>
                  onChangeConfig({
                    ...config,
                    aggression: {
                      ...config.aggression,
                      spike_multiplier: Number(e.target.value) || 1.75,
                    },
                  })
                }
                className="w-full rounded border border-slate-700 bg-[#0E1118] px-2 py-1 font-mono text-xs text-slate-100"
              />
            </label>
            <label className="space-y-1">
              <span className="block text-[10px] text-slate-400">Exhaustion Bars</span>
              <input
                type="number"
                min={2}
                max={12}
                value={config.exhaustion.exhaustion_bars}
                onChange={(e) =>
                  onChangeConfig({
                    ...config,
                    exhaustion: {
                      ...config.exhaustion,
                      exhaustion_bars: Number(e.target.value) || 4,
                    },
                  })
                }
                className="w-full rounded border border-slate-700 bg-[#0E1118] px-2 py-1 font-mono text-xs text-slate-100"
              />
            </label>
            <label className="space-y-1">
              <span className="block text-[10px] text-slate-400">Vol Decay Threshold</span>
              <input
                type="number"
                step="0.05"
                min={0.2}
                max={0.95}
                value={config.exhaustion.vol_decay_threshold}
                onChange={(e) =>
                  onChangeConfig({
                    ...config,
                    exhaustion: {
                      ...config.exhaustion,
                      vol_decay_threshold: Number(e.target.value) || 0.62,
                    },
                  })
                }
                className="w-full rounded border border-slate-700 bg-[#0E1118] px-2 py-1 font-mono text-xs text-slate-100"
              />
            </label>
            <label className="space-y-1">
              <span className="block text-[10px] text-slate-400">VP Lookback Sesiones</span>
              <input
                type="number"
                min={1}
                max={5}
                value={config.balance.vp_lookback_sessions}
                onChange={(e) =>
                  onChangeConfig({
                    ...config,
                    balance: {
                      ...config.balance,
                      vp_lookback_sessions: Number(e.target.value) || 2,
                    },
                  })
                }
                className="w-full rounded border border-slate-700 bg-[#0E1118] px-2 py-1 font-mono text-xs text-slate-100"
              />
            </label>
            <label className="space-y-1">
              <span className="block text-[10px] text-slate-400">VA Tolerancia (%)</span>
              <input
                type="number"
                step="0.0005"
                min={0.0005}
                max={0.02}
                value={config.balance.va_rejection_tolerance}
                onChange={(e) =>
                  onChangeConfig({
                    ...config,
                    balance: {
                      ...config.balance,
                      va_rejection_tolerance: Number(e.target.value) || 0.0025,
                    },
                  })
                }
                className="w-full rounded border border-slate-700 bg-[#0E1118] px-2 py-1 font-mono text-xs text-slate-100"
              />
            </label>
            <label className="space-y-1">
              <span className="block text-[10px] text-slate-400">Pérdida Diaria Max (%)</span>
              <input
                type="number"
                step="0.5"
                min={1}
                max={25}
                value={config.account_risk.max_daily_loss_pct}
                onChange={(e) =>
                  onChangeConfig({
                    ...config,
                    account_risk: {
                      ...config.account_risk,
                      max_daily_loss_pct: Number(e.target.value) || 5,
                    },
                  })
                }
                className="w-full rounded border border-slate-700 bg-[#0E1118] px-2 py-1 font-mono text-xs text-slate-100"
              />
            </label>
            <label className="space-y-1">
              <span className="block text-[10px] text-slate-400">Drawdown Total Max (%)</span>
              <input
                type="number"
                step="0.5"
                min={2}
                max={50}
                value={config.account_risk.max_total_drawdown_pct}
                onChange={(e) =>
                  onChangeConfig({
                    ...config,
                    account_risk: {
                      ...config.account_risk,
                      max_total_drawdown_pct: Number(e.target.value) || 10,
                    },
                  })
                }
                className="w-full rounded border border-slate-700 bg-[#0E1118] px-2 py-1 font-mono text-xs text-slate-100"
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-4 pt-1 border-t border-slate-800/80">
            <label className="inline-flex items-center gap-2 cursor-pointer text-slate-200">
              <input
                type="checkbox"
                checked={config.optional_hooks.vwap.enabled}
                onChange={(e) =>
                  onChangeConfig({
                    ...config,
                    optional_hooks: {
                      ...config.optional_hooks,
                      vwap: { ...config.optional_hooks.vwap, enabled: e.target.checked },
                    },
                  })
                }
                className="accent-[#00F5D4] w-3.5 h-3.5"
              />
              <span>Activar hook VWAP (solo con feed compatible)</span>
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer text-slate-200">
              <input
                type="checkbox"
                checked={config.optional_hooks.gamma.enabled}
                onChange={(e) =>
                  onChangeConfig({
                    ...config,
                    optional_hooks: {
                      ...config.optional_hooks,
                      gamma: { ...config.optional_hooks.gamma, enabled: e.target.checked },
                    },
                  })
                }
                className="accent-[#00F5D4] w-3.5 h-3.5"
              />
              <span>Activar hook Gamma (positiva freno / negativa aceleración)</span>
            </label>
          </div>
        </div>
      )}

      {/* Compact Audit Trail Table */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Auditoría Order Flow (signal_id · smc_valid · orderflow_score · fallback_used · decision)
          </span>
          {onRefreshAudit && (
            <button
              type="button"
              onClick={onRefreshAudit}
              disabled={auditLoading}
              className="text-[11px] text-cyan-300 hover:text-cyan-200 disabled:opacity-50 cursor-pointer"
            >
              {auditLoading ? 'Sincronizando…' : 'Actualizar registro'}
            </button>
          )}
        </div>

        {mergedAudits.length === 0 ? (
          <p className="text-[11px] text-slate-500">
            Esperando primera evaluación del motor Order Flow para registrar auditoría.
          </p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-slate-800/80 bg-[#07080D]">
            <table className="w-full text-left border-collapse text-[11px]">
              <thead>
                <tr className="border-b border-slate-800/80 text-slate-400">
                  <th className="py-1.5 px-2.5 font-medium">signal_id</th>
                  <th className="py-1.5 px-2 font-medium">SMC</th>
                  <th className="py-1.5 px-2 font-medium">Score</th>
                  <th className="py-1.5 px-2 font-medium">Fallback</th>
                  <th className="py-1.5 px-2 font-medium">Decisión</th>
                  <th className="py-1.5 px-2.5 font-medium">Razón</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {mergedAudits.slice(0, 6).map((row, idx) => (
                  <tr
                    key={`${row.signal_id}-${row.timestamp_utc}-${row.orderflow_score}-${row.decision}-${idx}`}
                    className="text-slate-300"
                  >
                    <td className="py-1.5 px-2.5 font-mono text-[10px] text-slate-200 whitespace-nowrap">
                      {row.signal_id}
                    </td>
                    <td className="py-1.5 px-2 font-mono text-[10px]">
                      <span className={row.smc_valid ? 'text-emerald-300' : 'text-rose-300'}>
                        {row.smc_valid ? 'true' : 'false'}
                      </span>
                    </td>
                    <td className="py-1.5 px-2 font-mono font-semibold tabular-nums text-slate-100">
                      {row.orderflow_score}
                    </td>
                    <td className="py-1.5 px-2 font-mono text-[10px]">
                      <span className={row.fallback_used ? 'text-amber-300' : 'text-emerald-300'}>
                        {row.fallback_used ? 'true' : 'false'}
                      </span>
                    </td>
                    <td className="py-1.5 px-2 font-mono text-[10px] uppercase">
                      <span
                        className={
                          row.decision === 'full'
                            ? 'text-emerald-300'
                            : row.decision === 'reduced'
                              ? 'text-amber-300'
                              : 'text-rose-300'
                        }
                      >
                        {row.decision} ({row.size_multiplier}x)
                      </span>
                    </td>
                    <td className="py-1.5 px-2.5 text-slate-400 max-w-md truncate" title={row.reason}>
                      {row.reason}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
