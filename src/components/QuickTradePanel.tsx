import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Calculator,
  Loader2,
  Lock,
  RefreshCw,
  ShieldAlert,
  XCircle,
  Zap,
} from 'lucide-react';
import type {
  CapitalRiskConfig,
  DerivAccountMode,
  DerivAccountProfile,
  DerivOpenPosition,
  DerivRiskGuardConfig,
  DerivSymbol,
  EntryConfirmationRecord,
} from '../types/market';
import {
  computeAutoTpSlUsd,
  evaluateTradeRiskGuard,
  formatDerivMoney,
  getActiveAccountId,
  getValidMultipliersForSymbol,
  resolveValidMultiplier,
  summarizeOpenPositions,
} from '../lib/derivTrading';
import { DEFAULT_CAPITAL_RISK_CONFIG } from '../lib/capitalRiskEngine';
import { getBrowserDerivWsClient } from '../lib/marketApi';
import { emitRuntimeLog } from '../lib/runtimeLogBus';
import type { AiUsageSnapshot } from '../types/market';
import { AiHealthMonitor } from './AiHealthMonitor';
import { DerivExecutionTestButton } from './DerivExecutionTestButton';

const AUTO_TPSL_STORAGE_KEY = 'meridian_auto_tpsl_usd_v1';
const AUTO_EXEC_STORAGE_KEY = 'meridian_auto_exec_trigger_v1';

interface QuickTradePanelProps {
  symbol: DerivSymbol;
  accountProfile: DerivAccountProfile;
  connected: boolean;
  authorized: boolean;
  balance: number | null;
  currency: string;
  loginid: string | null;
  openPositions: DerivOpenPosition[];
  riskConfig: DerivRiskGuardConfig;
  onChangeRiskConfig: (next: DerivRiskGuardConfig) => void;
  onGoToApis?: () => void;
  capitalRiskConfig?: CapitalRiskConfig;
  latestSignal?: EntryConfirmationRecord | null;
  aiUsage?: AiUsageSnapshot | null;
  aiMasterEnabled?: boolean;
  onAiUsageUpdate?: (next: AiUsageSnapshot) => void;
}

interface PendingOrderConfirmation {
  direction: 'long' | 'short';
  stakeUsd: number;
  stopLossUsd: number | null;
  takeProfitUsd: number | null;
  multiplier: number;
  source?: 'manual' | 'trigger';
  signalId?: string;
}

function parseDecimalInput(raw: string): number {
  const normalized = raw.trim().replace(',', '.');
  if (!normalized) return NaN;
  const num = Number(normalized);
  return Number.isFinite(num) ? num : NaN;
}

function parseOptionalPositive(raw: string): number | null {
  const clean = raw.trim().replace(',', '.');
  if (!clean) return null;
  const num = Number(clean);
  if (!Number.isFinite(num)) return NaN;
  return num;
}

function loadBoolPref(key: string, fallback: boolean): boolean {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
  } catch {
    // ignore storage errors
  }
  return fallback;
}

function saveBoolPref(key: string, value: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, value ? 'true' : 'false');
  } catch {
    // ignore storage errors
  }
}

export function QuickTradePanel({
  symbol,
  accountProfile,
  connected,
  authorized,
  balance,
  currency,
  loginid,
  openPositions,
  riskConfig,
  onChangeRiskConfig,
  onGoToApis,
  capitalRiskConfig = DEFAULT_CAPITAL_RISK_CONFIG,
  latestSignal = null,
  aiUsage = null,
  aiMasterEnabled = true,
  onAiUsageUpdate,
}: QuickTradePanelProps) {
  const [stakeInput, setStakeInput] = useState('10');
  const [slInput, setSlInput] = useState('5');
  const [tpInput, setTpInput] = useState('15');
  const [maxOpenDraft, setMaxOpenDraft] = useState(() => String(riskConfig.maxOpenPositions));
  const [maxStakeDraft, setMaxStakeDraft] = useState(() => String(riskConfig.maxStakeUsd));
  const focusedRiskFieldRef = useRef<'maxOpen' | 'maxStake' | null>(null);
  const [autoTpSlEnabled, setAutoTpSlEnabled] = useState(() =>
    loadBoolPref(AUTO_TPSL_STORAGE_KEY, true),
  );
  const [autoExecTrigger, setAutoExecTrigger] = useState(() =>
    loadBoolPref(AUTO_EXEC_STORAGE_KEY, false),
  );
  const processedSignalIdsRef = useRef<Set<string>>(
    new Set(latestSignal?.id ? [latestSignal.id] : []),
  );
  const [submitting, setSubmitting] = useState<'long' | 'short' | null>(null);
  const [closingId, setClosingId] = useState<number | null>(null);
  const [closingAll, setClosingAll] = useState(false);
  const [refreshingPos, setRefreshingPos] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'error'; text: string } | null>(null);
  const [confirmModal, setConfirmModal] = useState<PendingOrderConfirmation | null>(null);

  useEffect(() => {
    if (focusedRiskFieldRef.current !== 'maxOpen') {
      setMaxOpenDraft(String(riskConfig.maxOpenPositions));
    }
    if (focusedRiskFieldRef.current !== 'maxStake') {
      setMaxStakeDraft(String(riskConfig.maxStakeUsd));
    }
  }, [riskConfig.maxOpenPositions, riskConfig.maxStakeUsd]);

  const accountMode: DerivAccountMode = accountProfile.accountMode;
  const isReal = accountMode === 'real';
  const activeAccountId = getActiveAccountId(accountProfile);
  const symbolMultipliers = useMemo(() => getValidMultipliersForSymbol(symbol), [symbol]);
  const effectiveMultiplier = useMemo(
    () => resolveValidMultiplier(symbol, riskConfig.multiplier),
    [symbol, riskConfig.multiplier],
  );

  const effectiveCapitalUsd =
    balance !== null && Number.isFinite(balance) && balance > 0
      ? balance
      : capitalRiskConfig.initialCapitalUsd;

  const autoCalc = useMemo(() => {
    const signalMatches =
      latestSignal &&
      (!latestSignal.symbol || latestSignal.symbol === symbol) &&
      typeof latestSignal.entryPrice === 'number' &&
      Number.isFinite(latestSignal.entryPrice)
        ? latestSignal
        : null;
    return computeAutoTpSlUsd({
      capitalUsd: effectiveCapitalUsd,
      riskPerTradePct: capitalRiskConfig.riskPerTradePct,
      profitTargetPct: capitalRiskConfig.profitTargetPct,
      entryPrice: signalMatches?.entryPrice ?? null,
      stopLossPrice: signalMatches?.invalidationPrice ?? null,
      takeProfitPrice: signalMatches?.tp1 ?? signalMatches?.tp2 ?? null,
      maxStakeUsd: riskConfig.maxStakeUsd,
      availableBalanceUsd: balance,
    });
  }, [
    effectiveCapitalUsd,
    capitalRiskConfig.riskPerTradePct,
    capitalRiskConfig.profitTargetPct,
    latestSignal,
    symbol,
    riskConfig.maxStakeUsd,
    balance,
  ]);

  useEffect(() => {
    if (!autoTpSlEnabled) return;
    setStakeInput(autoCalc.stakeUsd.toFixed(2));
    setSlInput(autoCalc.stopLossUsd.toFixed(2));
    setTpInput(autoCalc.takeProfitUsd.toFixed(2));
  }, [autoTpSlEnabled, autoCalc.stakeUsd, autoCalc.stopLossUsd, autoCalc.takeProfitUsd]);

  const toggleAutoTpSl = () => {
    setAutoTpSlEnabled((prev) => {
      const next = !prev;
      saveBoolPref(AUTO_TPSL_STORAGE_KEY, next);
      return next;
    });
  };

  const toggleAutoExecTrigger = () => {
    setAutoExecTrigger((prev) => {
      const next = !prev;
      saveBoolPref(AUTO_EXEC_STORAGE_KEY, next);
      emitRuntimeLog({
        source: 'alert',
        level: next ? 'warn' : 'info',
        message: next
          ? 'Ejecución automática al trigger ACTIVADA'
          : 'Ejecución automática al trigger DESACTIVADA',
        detail: isReal
          ? 'En Modo Real siempre se pedirá confirmación manual antes de enviar la orden.'
          : 'En Modo Demo enviará la orden con TP/SL calculados en USD.',
      });
      return next;
    });
  };

  const stakeUsd = autoTpSlEnabled ? autoCalc.stakeUsd : parseDecimalInput(stakeInput);
  const stopLossUsd = autoTpSlEnabled ? autoCalc.stopLossUsd : parseOptionalPositive(slInput);
  const takeProfitUsd = autoTpSlEnabled ? autoCalc.takeProfitUsd : parseOptionalPositive(tpInput);

  const guard = useMemo(
    () =>
      evaluateTradeRiskGuard({
        connected,
        authorized,
        hasToken: Boolean(accountProfile.apiToken.trim()),
        accountMode,
        activeAccountId,
        stakeUsd,
        stopLossUsd,
        takeProfitUsd,
        openPositionsCount: openPositions.length,
        maxOpenPositions: riskConfig.maxOpenPositions,
        maxStakeUsd: riskConfig.maxStakeUsd,
      }),
    [
      connected,
      authorized,
      accountProfile.apiToken,
      accountMode,
      activeAccountId,
      stakeUsd,
      stopLossUsd,
      takeProfitUsd,
      openPositions.length,
      riskConfig.maxOpenPositions,
      riskConfig.maxStakeUsd,
    ],
  );

  const posSummary = useMemo(() => summarizeOpenPositions(openPositions), [openPositions]);

  const executeOrder = useCallback(
    async (order: PendingOrderConfirmation) => {
      const client = getBrowserDerivWsClient();
      if (!client) {
        const msg = 'Cliente WebSocket de Deriv no disponible.';
        setFeedback({ type: 'error', text: msg });
        emitRuntimeLog({ source: 'order', level: 'error', message: msg });
        return;
      }
      setSubmitting(order.direction);
      setFeedback(null);
      emitRuntimeLog({
        source: order.source === 'trigger' ? 'alert' : 'order',
        level: 'info',
        message: `Enviando orden ${order.direction === 'long' ? 'LONG (MULTUP)' : 'SHORT (MULTDOWN)'} · ${symbol}`,
        detail: `Origen=${order.source ?? 'manual'} · Stake $${order.stakeUsd.toFixed(2)} · SL ${order.stopLossUsd !== null ? `$${order.stopLossUsd.toFixed(2)}` : '—'} · TP ${order.takeProfitUsd !== null ? `$${order.takeProfitUsd.toFixed(2)}` : '—'} · x${order.multiplier}`,
      });
      try {
        const res = await client.placeMultiplierOrder({
          symbol,
          direction: order.direction,
          stakeUsd: order.stakeUsd,
          stopLossUsd: order.stopLossUsd,
          takeProfitUsd: order.takeProfitUsd,
          multiplier: order.multiplier,
          currency,
        });
        setFeedback({
          type: 'ok',
          text: `${order.source === 'trigger' ? '[AUTO TRIGGER] ' : ''}Orden ${order.direction === 'long' ? 'LONG (MULTUP)' : 'SHORT (MULTDOWN)'} ejecutada · ID #${res.contractId} · Stake ${formatDerivMoney(res.buyPrice, currency)} · SL ${order.stopLossUsd !== null ? `$${order.stopLossUsd.toFixed(2)}` : '—'} / TP ${order.takeProfitUsd !== null ? `$${order.takeProfitUsd.toFixed(2)}` : '—'}.`,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Error al ejecutar la orden en Deriv.';
        emitRuntimeLog({
          source: 'order',
          level: 'error',
          message: `Error ejecutando orden ${order.direction.toUpperCase()} (${symbol}): ${msg}`,
        });
        setFeedback({
          type: 'error',
          text: msg,
        });
      } finally {
        setSubmitting(null);
        setConfirmModal(null);
      }
    },
    [currency, symbol],
  );

  // Automatic execution on newly confirmed SMC trigger signals
  useEffect(() => {
    if (!latestSignal || !latestSignal.id) return;
    if (latestSignal.state !== 'CONFIRMADA') return;
    if (processedSignalIdsRef.current.has(latestSignal.id)) return;
    if (latestSignal.symbol && latestSignal.symbol !== symbol) return;

    processedSignalIdsRef.current.add(latestSignal.id);
    const direction: 'long' | 'short' = latestSignal.side === 'SHORT' ? 'short' : 'long';

    const triggerCalc = computeAutoTpSlUsd({
      capitalUsd: effectiveCapitalUsd,
      riskPerTradePct: capitalRiskConfig.riskPerTradePct,
      profitTargetPct: capitalRiskConfig.profitTargetPct,
      entryPrice: latestSignal.entryPrice,
      stopLossPrice: latestSignal.invalidationPrice,
      takeProfitPrice: latestSignal.tp1 ?? latestSignal.tp2,
      maxStakeUsd: riskConfig.maxStakeUsd,
      availableBalanceUsd: balance,
    });

    emitRuntimeLog({
      source: 'alert',
      level: 'info',
      message: `Trigger CONFIRMADO ${latestSignal.side} detectado (${symbol})`,
      detail: `Auto USD calculado: Stake $${triggerCalc.stakeUsd.toFixed(2)} · SL $${triggerCalc.stopLossUsd.toFixed(2)} · TP $${triggerCalc.takeProfitUsd.toFixed(2)} (R:R ${triggerCalc.rewardRiskRatio} · ${triggerCalc.source})`,
    });

    if (!autoExecTrigger) return;

    const triggerGuard = evaluateTradeRiskGuard({
      connected,
      authorized,
      hasToken: Boolean(accountProfile.apiToken.trim()),
      accountMode,
      activeAccountId,
      stakeUsd: triggerCalc.stakeUsd,
      stopLossUsd: triggerCalc.stopLossUsd,
      takeProfitUsd: triggerCalc.takeProfitUsd,
      openPositionsCount: openPositions.length,
      maxOpenPositions: riskConfig.maxOpenPositions,
      maxStakeUsd: riskConfig.maxStakeUsd,
    });

    if (!triggerGuard.allowed) {
      emitRuntimeLog({
        source: 'alert',
        level: 'warn',
        message: `Auto-ejecución bloqueada por control de riesgo (${symbol})`,
        detail: triggerGuard.reasons.join(' | '),
      });
      setFeedback({
        type: 'error',
        text: `Trigger ${latestSignal.side} bloqueado: ${triggerGuard.reasons[0]}`,
      });
      return;
    }

    const order: PendingOrderConfirmation = {
      direction,
      stakeUsd: triggerCalc.stakeUsd,
      stopLossUsd: triggerCalc.stopLossUsd,
      takeProfitUsd: triggerCalc.takeProfitUsd,
      multiplier: effectiveMultiplier,
      source: 'trigger',
      signalId: latestSignal.id,
    };

    if (isReal) {
      setConfirmModal(order);
      emitRuntimeLog({
        source: 'alert',
        level: 'warn',
        message: `Confirmación manual requerida para trigger ${latestSignal.side} en MODO REAL`,
        detail: `Stake $${order.stakeUsd.toFixed(2)} · SL $${order.stopLossUsd?.toFixed(2)} · TP $${order.takeProfitUsd?.toFixed(2)}`,
      });
      return;
    }

    void executeOrder(order);
  }, [
    latestSignal,
    symbol,
    effectiveCapitalUsd,
    capitalRiskConfig.riskPerTradePct,
    capitalRiskConfig.profitTargetPct,
    riskConfig.maxStakeUsd,
    riskConfig.maxOpenPositions,
    balance,
    autoExecTrigger,
    connected,
    authorized,
    accountProfile.apiToken,
    accountMode,
    activeAccountId,
    openPositions.length,
    effectiveMultiplier,
    isReal,
    executeOrder,
  ]);

  const handleOrderClick = (direction: 'long' | 'short') => {
    if (!guard.allowed) return;
    const order: PendingOrderConfirmation = {
      direction,
      stakeUsd: Number(stakeUsd.toFixed(2)),
      stopLossUsd:
        stopLossUsd !== null && Number.isFinite(stopLossUsd)
          ? Number(stopLossUsd.toFixed(2))
          : null,
      takeProfitUsd:
        takeProfitUsd !== null && Number.isFinite(takeProfitUsd)
          ? Number(takeProfitUsd.toFixed(2))
          : null,
      multiplier: effectiveMultiplier,
      source: 'manual',
    };
    if (isReal) {
      setConfirmModal(order);
      return;
    }
    void executeOrder(order);
  };

  const handleClosePosition = async (contractId: number) => {
    const client = getBrowserDerivWsClient();
    if (!client) return;
    setClosingId(contractId);
    setFeedback(null);
    try {
      const res = await client.closePosition(contractId);
      setFeedback({
        type: 'ok',
        text: `Posición #${contractId} cerrada a mercado (${formatDerivMoney(res.soldFor, currency)}).`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : `No se pudo cerrar la posición #${contractId}.`,
      });
    } finally {
      setClosingId(null);
    }
  };

  const handleCloseAll = async () => {
    const client = getBrowserDerivWsClient();
    if (!client || openPositions.length === 0) return;
    setClosingAll(true);
    setFeedback(null);
    try {
      const res = await client.closeAllPositions();
      if (res.failed.length > 0) {
        setFeedback({
          type: 'error',
          text: `Cerradas: ${res.closed.length} · Con error: ${res.failed.length} (${res.failed[0].error})`,
        });
      } else {
        setFeedback({
          type: 'ok',
          text: `Se liquidaron ${res.closed.length} posición(es) abierta(s) al instante.`,
        });
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Error al intentar cerrar todas las posiciones.',
      });
    } finally {
      setClosingAll(false);
    }
  };

  const handleRefreshPortfolio = async () => {
    const client = getBrowserDerivWsClient();
    if (!client || !authorized) return;
    setRefreshingPos(true);
    try {
      await Promise.allSettled([client.fetchBalance(), client.fetchPortfolio()]);
    } finally {
      setRefreshingPos(false);
    }
  };

  return (
    <section
      aria-label="Ejecución rápida Deriv y posiciones abiertas"
      className={`rounded-xl border bg-[#0E1118] overflow-hidden ${
        isReal ? 'border-[#FF2E88]/55 shadow-[0_0_24px_rgba(255,46,136,0.08)]' : 'border-[#00F5D4]/40 shadow-[0_0_24px_rgba(0,245,212,0.06)]'
      }`}
    >
      {/* Header strip */}
      <div className="px-4 py-3 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <span
            className={`rounded-md border px-2 py-0.5 text-[11px] font-mono font-bold tracking-wide ${
              isReal
                ? 'border-[#FF2E88]/70 bg-[#FF2E88]/20 text-[#FF87B7]'
                : 'border-[#00F5D4]/70 bg-[#00F5D4]/15 text-[#00F5D4]'
            }`}
          >
            {isReal ? 'MODO REAL' : 'MODO DEMO'}
          </span>
          <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
            Ejecución rápida · {symbol}
          </h2>
          <span className="text-[11px] font-mono text-slate-400">
            {authorized
              ? `${loginid || activeAccountId} · ${formatDerivMoney(balance, currency)}`
              : 'Cuenta no autenticada'}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono">
          <span
            className={`rounded border px-2 py-0.5 tabular-nums ${
              openPositions.length >= riskConfig.maxOpenPositions
                ? 'border-amber-500/50 bg-amber-500/15 text-amber-200'
                : 'border-slate-700 bg-[#07080D] text-slate-300'
            }`}
          >
            Abiertas: {openPositions.length} / {riskConfig.maxOpenPositions}
          </span>
          {onGoToApis && !authorized && (
            <button
              type="button"
              onClick={onGoToApis}
              className="rounded border border-blue-500/45 bg-blue-500/15 px-2.5 py-0.5 text-[11px] font-sans font-medium text-blue-200 hover:bg-blue-500/25 cursor-pointer"
            >
              Configurar APIs
            </button>
          )}
        </div>
      </div>

      {/* Real-time AI Health Monitor */}
      <div className="px-4 pt-3">
        <AiHealthMonitor
          aiUsage={aiUsage}
          aiMasterEnabled={aiMasterEnabled}
          onUsageUpdate={onAiUsageUpdate}
          onOpenAiConfig={onGoToApis}
        />
      </div>

      <div className="p-4 grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
        {/* Left: AI Health & Bot Execution Test */}
        <div className="xl:col-span-5 space-y-3">
          <div className="rounded-xl border border-slate-800/80 bg-[#07080D] p-4 space-y-3">
            <h3 className="font-[var(--font-display)] text-xs font-semibold text-slate-200 uppercase tracking-wider">
              Diagnóstico y Operación Autónoma
            </h3>
            <p className="text-[11px] text-slate-400">
              El motor SMC gestiona las entradas, Stop Loss y Take Profit en tiempo real. Utilizá los controles de prueba o monitoreá las posiciones en vivo.
            </p>

            <DerivExecutionTestButton
              client={getBrowserDerivWsClient()}
              symbol={symbol}
              accountMode={accountProfile.accountMode}
              multiplier={effectiveMultiplier}
              minStakeUsd={1}
            />
          </div>

          {feedback && (
            <div
              className={`rounded-lg border px-3 py-2 text-[11px] break-words ${
                feedback.type === 'ok'
                  ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
                  : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
              }`}
            >
              {feedback.text}
            </div>
          )}
        </div>

        {/* Right: Real-time Open Positions */}
        <div className="xl:col-span-7 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2.5 text-xs">
              <h3 className="font-semibold text-slate-100">
                Posiciones abiertas ({posSummary.count})
              </h3>
              <span
                className={`font-mono font-semibold tabular-nums ${
                  posSummary.totalFloatingPnl > 0
                    ? 'text-[#00F5D4]'
                    : posSummary.totalFloatingPnl < 0
                      ? 'text-[#FF2E88]'
                      : 'text-slate-400'
                }`}
              >
                Flotante: {formatDerivMoney(posSummary.totalFloatingPnl, currency, true)}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={!authorized || refreshingPos}
                onClick={() => void handleRefreshPortfolio()}
                className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-[#151924] hover:bg-slate-800 disabled:opacity-45 px-2.5 py-1 text-[11px] text-slate-200 cursor-pointer"
              >
                <RefreshCw className={`w-3 h-3 ${refreshingPos ? 'animate-spin' : ''}`} />
                Sincronizar
              </button>
              <button
                type="button"
                disabled={openPositions.length === 0 || closingAll}
                onClick={() => void handleCloseAll()}
                className="btn-neon-bear inline-flex items-center gap-1.5 rounded-md disabled:opacity-40 disabled:cursor-not-allowed px-3 py-1 text-[11px] font-bold transition-all cursor-pointer"
              >
                {closingAll ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <XCircle className="w-3.5 h-3.5" />
                )}
                Cerrar Todo
              </button>
            </div>
          </div>

          <div className="rounded-lg border border-slate-800/80 bg-[#07080D] overflow-x-auto max-h-[240px] overflow-y-auto">
            {openPositions.length === 0 ? (
              <div className="px-4 py-6 text-center text-xs text-slate-500">
                {authorized
                  ? 'No hay posiciones abiertas en esta cuenta.'
                  : 'Conectá tu cuenta Demo o Real en la pestaña APIs para ver posiciones en vivo.'}
              </div>
            ) : (
              <table className="w-full text-left text-[11px]">
                <thead className="sticky top-0 bg-[#151924] text-[10px] uppercase tracking-wider text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2 px-2.5">Contrato</th>
                    <th className="py-2 px-2.5">Lado</th>
                    <th className="py-2 px-2.5">Stake</th>
                    <th className="py-2 px-2.5">Entrada / Spot</th>
                    <th className="py-2 px-2.5">SL / TP</th>
                    <th className="py-2 px-2.5 text-right">PnL Flotante</th>
                    <th className="py-2 px-2.5 text-right">Acción</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 font-mono tabular-nums">
                  {openPositions.map((pos) => (
                    <tr key={pos.contractId} className="hover:bg-slate-800/40">
                      <td className="py-2 px-2.5 text-slate-200 whitespace-nowrap">
                        <div className="font-semibold">{pos.symbol || '—'}</div>
                        <div className="text-[10px] text-slate-500">
                          #{pos.contractId}
                          {pos.multiplier ? ` · x${pos.multiplier}` : ''}
                        </div>
                      </td>
                      <td className="py-2 px-2.5 whitespace-nowrap">
                        <span
                          className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${
                            pos.direction === 'long'
                              ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-300'
                              : pos.direction === 'short'
                                ? 'border-rose-500/45 bg-rose-500/15 text-rose-300'
                                : 'border-slate-700 bg-slate-800 text-slate-300'
                          }`}
                        >
                          {pos.direction === 'long'
                            ? 'LONG'
                            : pos.direction === 'short'
                              ? 'SHORT'
                              : pos.contractType || 'OPEN'}
                        </span>
                      </td>
                      <td className="py-2 px-2.5 text-slate-200 whitespace-nowrap">
                        {formatDerivMoney(pos.buyPrice, pos.currency)}
                      </td>
                      <td className="py-2 px-2.5 text-slate-300 whitespace-nowrap">
                        <div>{pos.entrySpot !== null ? pos.entrySpot.toFixed(2) : '—'}</div>
                        <div className="text-[10px] text-slate-500">
                          {pos.currentSpot !== null ? pos.currentSpot.toFixed(2) : '—'}
                        </div>
                      </td>
                      <td className="py-2 px-2.5 whitespace-nowrap">
                        <span className="text-[#FF2E88]">
                          {pos.stopLoss !== null ? `$${pos.stopLoss.toFixed(2)}` : '—'}
                        </span>
                        <span className="text-slate-600"> / </span>
                        <span className="text-[#00F5D4]">
                          {pos.takeProfit !== null ? `$${pos.takeProfit.toFixed(2)}` : '—'}
                        </span>
                      </td>
                      <td
                        className={`py-2 px-2.5 text-right font-semibold whitespace-nowrap ${
                          pos.profit > 0
                            ? 'text-[#00F5D4]'
                            : pos.profit < 0
                              ? 'text-[#FF2E88]'
                              : 'text-slate-300'
                        }`}
                      >
                        <div>{formatDerivMoney(pos.profit, pos.currency, true)}</div>
                        <div className="text-[10px] opacity-80">
                          {pos.profitPct > 0 ? '+' : ''}
                          {pos.profitPct.toFixed(2)}%
                        </div>
                      </td>
                      <td className="py-2 px-2.5 text-right whitespace-nowrap">
                        <button
                          type="button"
                          disabled={closingId === pos.contractId || closingAll || !pos.isValidToSell}
                          onClick={() => void handleClosePosition(pos.contractId)}
                          className="rounded border border-rose-500/45 bg-rose-500/15 hover:bg-rose-500/25 disabled:opacity-40 px-2 py-1 text-[10px] font-sans font-medium text-rose-200 cursor-pointer"
                        >
                          {closingId === pos.contractId ? '…' : 'Cerrar'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>

      {/* Real Mode Confirmation Modal */}
      {confirmModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Confirmar orden en Modo Real"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-md rounded-xl border border-rose-500/60 bg-[#0E1118] p-5 shadow-2xl space-y-4">
            <div className="flex items-start gap-3">
              <div className="rounded-lg bg-rose-500/20 p-2 text-rose-400 shrink-0">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div>
                <h3 className="font-[var(--font-display)] text-base font-bold text-rose-100">
                  Confirmar orden en MODO REAL
                </h3>
                <p className="text-xs text-slate-300 mt-1">
                  Estás por enviar dinero real desde la cuenta{' '}
                  <span className="font-mono font-semibold text-rose-300">
                    {loginid || activeAccountId}
                  </span>
                  . Verificá los parámetros antes de confirmar.
                </p>
              </div>
            </div>

            <div className="rounded-lg border border-slate-800 bg-[#07080D] p-3 grid grid-cols-2 gap-2 text-xs font-mono">
              <div>
                <span className="block font-sans text-[10px] text-slate-500">Dirección</span>
                <span
                  className={
                    confirmModal.direction === 'long'
                      ? 'text-emerald-400 font-semibold'
                      : 'text-rose-400 font-semibold'
                  }
                >
                  {confirmModal.direction === 'long' ? 'LONG (MULTUP)' : 'SHORT (MULTDOWN)'}
                </span>
              </div>
              <div>
                <span className="block font-sans text-[10px] text-slate-500">Activo</span>
                <span className="text-slate-100">{symbol}</span>
              </div>
              <div>
                <span className="block font-sans text-[10px] text-slate-500">Stake / Multiplicador</span>
                <span className="text-slate-100">
                  {formatDerivMoney(confirmModal.stakeUsd, currency)} · x{confirmModal.multiplier}
                </span>
              </div>
              <div>
                <span className="block font-sans text-[10px] text-slate-500">SL / TP</span>
                <span className="text-slate-200">
                  {confirmModal.stopLossUsd !== null ? `$${confirmModal.stopLossUsd.toFixed(2)}` : '—'} /{' '}
                  {confirmModal.takeProfitUsd !== null ? `$${confirmModal.takeProfitUsd.toFixed(2)}` : '—'}
                </span>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2.5">
              <button
                type="button"
                disabled={submitting !== null}
                onClick={() => setConfirmModal(null)}
                className="rounded-lg border border-slate-700 bg-[#151924] hover:bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-200 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={submitting !== null}
                onClick={() => void executeOrder(confirmModal)}
                className="btn-neon-bear inline-flex items-center gap-1.5 rounded-lg disabled:opacity-60 px-4 py-2 text-xs font-bold cursor-pointer"
              >
                {submitting !== null && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Confirmar orden REAL
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
