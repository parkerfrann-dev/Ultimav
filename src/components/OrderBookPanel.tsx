import { RefreshCw, Pause, Play, ShieldAlert, ArrowUpRight, ArrowDownRight } from 'lucide-react';
import type {
  OrderBookGrouping,
  OrderBookMarket,
  OrderBookSnapshot,
  OrderBookWall,
} from '../types/market';

interface OrderBookPanelProps {
  market: OrderBookMarket;
  onChangeMarket: (market: OrderBookMarket) => void;
  group: OrderBookGrouping;
  onChangeGroup: (group: OrderBookGrouping) => void;
  pollMs: number; // 0 = paused, else 2000 | 3000 | 5000
  onChangePollMs: (ms: number) => void;
  includeInAi: boolean;
  onToggleIncludeInAi: (enabled: boolean) => void;
  snapshot: OrderBookSnapshot | null;
  error: string | null;
  loading: boolean;
  onRefresh: () => void;
}

const GROUP_OPTIONS: OrderBookGrouping[] = [10, 50, 100, 250];
const POLL_OPTIONS: Array<{ ms: number; label: string }> = [
  { ms: 2000, label: '2s' },
  { ms: 3000, label: '3s' },
  { ms: 5000, label: '5s' },
  { ms: 0, label: 'Pausa' },
];

function fmtUsd(value: number, decimals = 2): string {
  if (!Number.isFinite(value)) return '—';
  return value.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function fmtCompactUsd(value: number): string {
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(0)}K`;
  return `${sign}$${abs.toFixed(0)}`;
}

function WallBadge({ status }: { status: OrderBookWall['status'] }) {
  const style =
    status === 'persistente'
      ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
      : status === 'retirada'
        ? 'border-amber-500/40 bg-amber-500/15 text-amber-300'
        : status === 'tocada'
          ? 'border-blue-500/40 bg-blue-500/15 text-blue-300'
          : 'border-slate-700 bg-slate-800/80 text-slate-300';
  const label =
    status === 'persistente'
      ? 'Persistente'
      : status === 'retirada'
        ? 'Retirada'
        : status === 'tocada'
          ? 'Tocada'
          : 'Nueva';
  return <span className={`px-1.5 py-0.5 rounded border text-[10px] font-medium ${style}`}>{label}</span>;
}

export function OrderBookPanel({
  market,
  onChangeMarket,
  group,
  onChangeGroup,
  pollMs,
  onChangePollMs,
  includeInAi,
  onToggleIncludeInAi,
  snapshot,
  error,
  loading,
  onRefresh,
}: OrderBookPanelProps) {
  const effectiveStatus = error && !snapshot ? 'offline' : snapshot?.status ?? 'offline';
  const statusBadge =
    effectiveStatus === 'live'
      ? { label: 'EN VIVO', cls: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300' }
      : effectiveStatus === 'degraded'
        ? { label: 'DEGRADADO', cls: 'border-amber-500/40 bg-amber-500/15 text-amber-300' }
        : { label: 'SIN CONEXIÓN', cls: 'border-rose-500/40 bg-rose-500/15 text-rose-300' };

  const effectiveFeedMode =
    error && !snapshot
      ? 'OFFLINE'
      : snapshot?.feedMode ?? (market === 'futures' ? 'FUTURES_LIVE' : 'SPOT_ONLY');

  const feedModeBadge =
    effectiveFeedMode === 'FUTURES_LIVE'
      ? { label: 'FUTURES_LIVE', cls: 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300' }
      : effectiveFeedMode === 'SPOT_ONLY'
        ? { label: 'SPOT_ONLY', cls: 'border-cyan-500/40 bg-cyan-500/12 text-cyan-200' }
        : effectiveFeedMode === 'SIMULATED'
          ? { label: 'SIMULATED', cls: 'border-amber-500/45 bg-amber-500/15 text-amber-200' }
          : { label: 'OFFLINE', cls: 'border-rose-500/40 bg-rose-500/15 text-rose-300' };

  const asksOrdered = snapshot ? [...snapshot.asks].reverse() : [];
  const bidsOrdered = snapshot ? snapshot.bids : [];

  return (
    <div className="space-y-4">
      {/* Header & Controls */}
      <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="font-[var(--font-display)] text-lg font-semibold text-slate-100">
              Libro BTC · Microestructura
            </h1>
            <span className={`text-[10px] font-mono px-2 py-0.5 rounded border ${statusBadge.cls}`}>
              {statusBadge.label}
            </span>
            <span className={`text-[10px] font-mono px-2 py-0.5 rounded border ${feedModeBadge.cls}`}>
              {feedModeBadge.label}
            </span>
            {pollMs === 0 && (
              <span className="text-[10px] font-mono px-2 py-0.5 rounded border border-amber-500/45 bg-amber-500/15 text-amber-200">
                PAUSADO · Sin polling
              </span>
            )}
            {snapshot && (
              <span
                className={`text-[10px] font-mono px-2 py-0.5 rounded border ${
                  snapshot.triggerSource === 'movement'
                    ? 'border-cyan-500/45 bg-cyan-500/15 text-cyan-200'
                    : 'border-slate-700 bg-slate-900 text-slate-300'
                }`}
                title={snapshot.triggerReason ?? undefined}
              >
                {snapshot.triggerSource === 'movement'
                  ? 'DISPARO DE MOVIMIENTO'
                  : 'CONSULTA MANUAL'}
              </span>
            )}
            {snapshot?.cached && (
              <span className="text-[10px] font-mono px-2 py-0.5 rounded border border-slate-700 bg-[#07080D] text-slate-400">
                caché {Math.round(snapshot.ageMs / 100) / 10}s
              </span>
            )}
          </div>
          <p className="text-xs text-slate-400">
            {market === 'futures' ? 'Futuros USDⓈ-M (BTCUSDT perp)' : 'Spot (BTCUSDT) · SPOT_ONLY'} ·{' '}
            {pollMs === 0 ? 'Suscripciones y polling detenidos.' : 'Sin datos simulados.'}
            {snapshot && (
              <span className="ml-2 font-mono text-[11px] text-slate-500">
                Act. {new Date(snapshot.fetchedAt).toLocaleTimeString('es-ES', { timeZone: 'UTC' })} UTC
              </span>
            )}
            {snapshot?.triggerSource === 'movement' && snapshot.triggerReason && (
              <span className="ml-2 text-[11px] text-cyan-300">
                · {snapshot.triggerReason}
              </span>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Futures / Spot switch */}
          <div
            className="inline-flex rounded-lg border border-slate-800 bg-[#07080D] p-0.5"
            role="radiogroup"
            aria-label="Fuente del libro BTC"
          >
            <button
              type="button"
              role="radio"
              aria-checked={market === 'futures'}
              onClick={() => onChangeMarket('futures')}
              className={`px-2.5 py-1 text-xs rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                market === 'futures'
                  ? 'bg-[#00F5D4] text-[#05070B] font-bold shadow-[0_0_12px_rgba(0,245,212,0.35)]'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Futuros USDⓈ-M
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={market === 'spot'}
              onClick={() => onChangeMarket('spot')}
              className={`px-2.5 py-1 text-xs rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                market === 'spot'
                  ? 'bg-[#00F5D4] text-[#05070B] font-bold shadow-[0_0_12px_rgba(0,245,212,0.35)]'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Spot
            </button>
          </div>

          {/* Grouping selector */}
          <div className="inline-flex rounded-lg border border-slate-800 bg-[#07080D] p-0.5" aria-label="Agrupación de precios">
            {GROUP_OPTIONS.map((g) => (
              <button
                key={g}
                type="button"
                onClick={() => onChangeGroup(g)}
                className={`px-2 py-1 text-[11px] font-mono rounded-md transition-colors cursor-pointer ${
                  group === g
                    ? 'bg-slate-700 text-slate-100 font-semibold'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                ${g}
              </button>
            ))}
          </div>

          {/* Poll / cache interval */}
          <div className="inline-flex rounded-lg border border-slate-800 bg-[#07080D] p-0.5" aria-label="Intervalo de actualización">
            {POLL_OPTIONS.map((opt) => (
              <button
                key={opt.ms}
                type="button"
                onClick={() => onChangePollMs(opt.ms)}
                className={`px-2 py-1 text-[11px] font-mono rounded-md inline-flex items-center gap-1 transition-colors cursor-pointer ${
                  pollMs === opt.ms
                    ? opt.ms === 0
                      ? 'bg-amber-500/20 text-amber-300 font-semibold'
                      : 'bg-emerald-500/20 text-emerald-300 font-semibold'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {opt.ms === 0 ? <Pause className="w-3 h-3" /> : pollMs === opt.ms ? <Play className="w-2.5 h-2.5" /> : null}
                {opt.label}
              </button>
            ))}
          </div>

          {/* Toggle optional AI watcher context */}
          <button
            type="button"
            role="switch"
            aria-checked={includeInAi}
            onClick={() => onToggleIncludeInAi(!includeInAi)}
            className={`px-2.5 py-1.5 text-[11px] rounded-lg border transition-colors cursor-pointer whitespace-nowrap ${
              includeInAi
                ? 'border-blue-500/50 bg-blue-500/15 text-blue-200'
                : 'border-slate-700 bg-[#07080D] text-slate-400'
            }`}
          >
            Vigía IA: {includeInAi ? 'ON' : 'OFF'}
          </button>

          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-lg border border-slate-700 bg-[#151924] hover:bg-slate-800 text-slate-200 transition-colors disabled:opacity-60 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Actualizar
          </button>
        </div>
      </section>

      {/* Notices / Offline error */}
      {(error || snapshot?.notice) && (
        <div
          className={`rounded-lg border px-4 py-2.5 text-xs flex items-start gap-2 ${
            error && !snapshot
              ? 'border-rose-500/35 bg-rose-500/10 text-rose-200'
              : 'border-amber-500/30 bg-amber-500/10 text-amber-200'
          }`}
        >
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error ?? snapshot?.notice}</span>
        </div>
      )}

      {/* KPI Strip */}
      {snapshot && (
        <section className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
          <div className="rounded-xl border border-slate-800/80 bg-[#0E1118] p-3.5">
            <p className="text-[11px] text-slate-400">Mid Price</p>
            <p className="mt-1 font-mono text-base font-semibold text-slate-100 tabular-nums">
              ${fmtUsd(snapshot.midPrice)}
            </p>
            <p className="text-[10px] font-mono text-slate-500 mt-0.5">
              {fmtUsd(snapshot.bestBid)} / {fmtUsd(snapshot.bestAsk)}
            </p>
          </div>

          <div className="rounded-xl border border-slate-800/80 bg-[#0E1118] p-3.5">
            <p className="text-[11px] text-slate-400">Spread</p>
            <p className="mt-1 font-mono text-base font-semibold text-slate-100 tabular-nums">
              ${fmtUsd(snapshot.spreadUsd)}
            </p>
            <p className="text-[10px] font-mono text-slate-500 mt-0.5">
              {snapshot.spreadBps.toFixed(2)} bps
            </p>
          </div>

          <div className="rounded-xl border border-slate-800/80 bg-[#0E1118] p-3.5">
            <p className="text-[11px] text-slate-400">Imbalance ±0.5%</p>
            <p
              className={`mt-1 font-mono text-base font-semibold tabular-nums ${
                snapshot.imbalance.pct05.imbalancePct > 5
                  ? 'text-emerald-400'
                  : snapshot.imbalance.pct05.imbalancePct < -5
                    ? 'text-rose-400'
                    : 'text-slate-200'
              }`}
            >
              {snapshot.imbalance.pct05.imbalancePct > 0 ? '+' : ''}
              {snapshot.imbalance.pct05.imbalancePct.toFixed(1)}%
            </p>
            <p className="text-[10px] font-mono text-slate-500 mt-0.5">
              B {fmtCompactUsd(snapshot.imbalance.pct05.bidNotional)} · A {fmtCompactUsd(snapshot.imbalance.pct05.askNotional)}
            </p>
          </div>

          <div className="rounded-xl border border-slate-800/80 bg-[#0E1118] p-3.5">
            <p className="text-[11px] text-slate-400">Imbalance ±1.0%</p>
            <p
              className={`mt-1 font-mono text-base font-semibold tabular-nums ${
                snapshot.imbalance.pct10.imbalancePct > 5
                  ? 'text-emerald-400'
                  : snapshot.imbalance.pct10.imbalancePct < -5
                    ? 'text-rose-400'
                    : 'text-slate-200'
              }`}
            >
              {snapshot.imbalance.pct10.imbalancePct > 0 ? '+' : ''}
              {snapshot.imbalance.pct10.imbalancePct.toFixed(1)}%
            </p>
            <p className="text-[10px] font-mono text-slate-500 mt-0.5">
              B {fmtCompactUsd(snapshot.imbalance.pct10.bidNotional)} · A {fmtCompactUsd(snapshot.imbalance.pct10.askNotional)}
            </p>
          </div>

          <div className="rounded-xl border border-slate-800/80 bg-[#0E1118] p-3.5">
            <p className="text-[11px] text-slate-400">Delta 1m</p>
            <p
              className={`mt-1 font-mono text-base font-semibold tabular-nums ${
                !snapshot.delta.m1.available
                  ? 'text-slate-500'
                  : snapshot.delta.m1.netNotional >= 0
                    ? 'text-emerald-400'
                    : 'text-rose-400'
              }`}
            >
              {snapshot.delta.m1.available
                ? `${snapshot.delta.m1.netNotional >= 0 ? '+' : ''}${fmtCompactUsd(snapshot.delta.m1.netNotional)}`
                : 'N/D'}
            </p>
            <p className="text-[10px] font-mono text-slate-500 mt-0.5">
              {snapshot.delta.m1.available
                ? `${snapshot.delta.m1.buyPct.toFixed(0)}% compra · cob. ${snapshot.delta.m1.coverageSec}s`
                : 'Sin aggTrades'}
            </p>
          </div>

          <div className="rounded-xl border border-slate-800/80 bg-[#0E1118] p-3.5">
            <p className="text-[11px] text-slate-400">Delta 5m</p>
            <p
              className={`mt-1 font-mono text-base font-semibold tabular-nums ${
                !snapshot.delta.m5.available
                  ? 'text-slate-500'
                  : snapshot.delta.m5.netNotional >= 0
                    ? 'text-emerald-400'
                    : 'text-rose-400'
              }`}
            >
              {snapshot.delta.m5.available
                ? `${snapshot.delta.m5.netNotional >= 0 ? '+' : ''}${fmtCompactUsd(snapshot.delta.m5.netNotional)}`
                : 'N/D'}
            </p>
            <p className="text-[10px] font-mono text-slate-500 mt-0.5">
              {snapshot.delta.m5.available
                ? `${snapshot.delta.m5.buyPct.toFixed(0)}% compra · cob. ${snapshot.delta.m5.coverageSec}s`
                : 'Sin aggTrades'}
            </p>
          </div>
        </section>
      )}

      {/* Bounded OBI (Top 30 levels) visual bar */}
      {snapshot?.obi && (
        <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] px-4 py-3 flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-0.5 min-w-[200px]">
            <p className="text-[11px] text-slate-400">
              OBI acotado (top {snapshot.obi.depthUsed} niveles) · <span className="font-mono text-slate-500">(bid−ask)/(bid+ask)</span>
            </p>
            <p className="text-xs font-mono text-slate-300">
              Bids <span className="text-emerald-400">{snapshot.obi.bidVol.toFixed(2)} BTC</span>
              <span className="mx-1.5 text-slate-600">|</span>
              Asks <span className="text-rose-400">{snapshot.obi.askVol.toFixed(2)} BTC</span>
            </p>
          </div>
          <div className="flex-1 min-w-[220px] max-w-md space-y-1">
            <div className="relative h-2.5 rounded-full bg-slate-800 overflow-hidden">
              <div className="absolute inset-y-0 left-1/2 w-px bg-slate-500/70 z-10" />
              {snapshot.obi.value >= 0 ? (
                <div
                  className="absolute inset-y-0 left-1/2 bg-emerald-500 transition-all"
                  style={{ width: `${Math.min(50, Math.abs(snapshot.obi.value) * 50)}%` }}
                />
              ) : (
                <div
                  className="absolute inset-y-0 right-1/2 bg-rose-500 transition-all"
                  style={{ width: `${Math.min(50, Math.abs(snapshot.obi.value) * 50)}%` }}
                />
              )}
            </div>
            <div className="flex items-center justify-between text-[10px] font-mono text-slate-500">
              <span>-1.0 Venta</span>
              <span
                className={
                  snapshot.obi.pressure === 'compra'
                    ? 'text-emerald-400 font-semibold'
                    : snapshot.obi.pressure === 'venta'
                      ? 'text-rose-400 font-semibold'
                      : 'text-slate-300 font-semibold'
                }
              >
                OBI {snapshot.obi.value > 0 ? '+' : ''}
                {snapshot.obi.value.toFixed(3)} ({snapshot.obi.pct > 0 ? '+' : ''}
                {snapshot.obi.pct.toFixed(1)}%) · {snapshot.obi.pressure.toUpperCase()}
              </span>
              <span>+1.0 Compra</span>
            </div>
          </div>
        </section>
      )}

      {/* Main Content */}
      {!snapshot ? (
        <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] p-12 text-center space-y-2">
          <p className="text-sm text-slate-200 font-medium">
            {loading ? 'Cargando libro de órdenes real de BTCUSDT…' : 'Sin datos disponibles del libro BTC.'}
          </p>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            {error
              ? 'Verificá conectividad con Binance o alterná entre Futuros USDⓈ-M y Spot. No se muestran cifras simuladas.'
              : 'Consultando profundidad y trades recientes para Futuros USDⓈ-M.'}
          </p>
        </section>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Depth Ladder */}
          <section className="lg:col-span-7 rounded-xl border border-slate-800/80 bg-[#0E1118] overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-800/70 flex items-center justify-between">
              <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
                Escalera de Bids / Asks (agrupación ${group})
              </h2>
              <span className="text-[11px] text-slate-500">Top 18 niveles por lado</span>
            </div>

            <div className="grid grid-cols-4 px-4 py-2 text-[10px] uppercase tracking-wider text-slate-500 border-b border-slate-800/60 bg-[#07080D]">
              <span>Precio</span>
              <span className="text-right">BTC</span>
              <span className="text-right">Nocional</span>
              <span className="text-right">Acumulado</span>
            </div>

            {/* Asks */}
            <div className="divide-y divide-slate-800/30">
              {asksOrdered.map((lvl) => (
                <div
                  key={`ask-${lvl.price}`}
                  className="relative grid grid-cols-4 items-center px-4 py-1 text-[11px] font-mono tabular-nums"
                >
                  <div
                    className="absolute inset-y-0 right-0 bg-rose-500/12 pointer-events-none"
                    style={{ width: `${Math.min(100, lvl.depthPct)}%` }}
                  />
                  <span className="relative text-rose-400 flex items-center gap-1.5">
                    ${fmtUsd(lvl.price, 0)}
                    {lvl.isWall && (
                      <span className="text-[9px] px-1 rounded bg-rose-500/25 text-rose-200 border border-rose-500/40">
                        M
                      </span>
                    )}
                  </span>
                  <span className="relative text-right text-slate-300">{lvl.qty.toFixed(3)}</span>
                  <span className="relative text-right text-slate-300">{fmtCompactUsd(lvl.notional)}</span>
                  <span className="relative text-right text-slate-500">{fmtCompactUsd(lvl.cumulativeNotional)}</span>
                </div>
              ))}
            </div>

            {/* Mid spread divider */}
            <div className="px-4 py-2 border-y border-slate-700/70 bg-[#07080D] flex items-center justify-between text-xs font-mono tabular-nums">
              <span className="text-slate-100 font-semibold">Mid ${fmtUsd(snapshot.midPrice)}</span>
              <span className="text-slate-400">
                Spread ${fmtUsd(snapshot.spreadUsd)} ({snapshot.spreadBps.toFixed(2)} bps)
              </span>
            </div>

            {/* Bids */}
            <div className="divide-y divide-slate-800/30">
              {bidsOrdered.map((lvl) => (
                <div
                  key={`bid-${lvl.price}`}
                  className="relative grid grid-cols-4 items-center px-4 py-1 text-[11px] font-mono tabular-nums"
                >
                  <div
                    className="absolute inset-y-0 right-0 bg-emerald-500/12 pointer-events-none"
                    style={{ width: `${Math.min(100, lvl.depthPct)}%` }}
                  />
                  <span className="relative text-emerald-400 flex items-center gap-1.5">
                    ${fmtUsd(lvl.price, 0)}
                    {lvl.isWall && (
                      <span className="text-[9px] px-1 rounded bg-emerald-500/25 text-emerald-200 border border-emerald-500/40">
                        M
                      </span>
                    )}
                  </span>
                  <span className="relative text-right text-slate-300">{lvl.qty.toFixed(3)}</span>
                  <span className="relative text-right text-slate-300">{fmtCompactUsd(lvl.notional)}</span>
                  <span className="relative text-right text-slate-500">{fmtCompactUsd(lvl.cumulativeNotional)}</span>
                </div>
              ))}
            </div>
          </section>

          {/* Right column: Walls + Delta + Compact AI context */}
          <div className="lg:col-span-5 space-y-4">
            {/* Walls */}
            <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-800/70 flex items-center justify-between">
                <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
                  Murallas detectadas (bloques $50)
                </h2>
                <span className="text-[11px] text-slate-500">±2.5% del mid</span>
              </div>

              <div className="p-4 space-y-3">
                {/* Nearest Summary */}
                <div className="grid grid-cols-2 gap-2.5 text-xs">
                  <div className="rounded-lg border border-rose-500/25 bg-rose-500/5 p-2.5">
                    <div className="flex items-center gap-1 text-[10px] text-rose-300">
                      <ArrowUpRight className="w-3 h-3" />
                      Más cercana arriba
                    </div>
                    {snapshot.walls.nearestAbove ? (
                      <>
                        <p className="mt-1 font-mono font-semibold text-slate-100">
                          ${fmtUsd(snapshot.walls.nearestAbove.price, 0)}
                        </p>
                        <p className="text-[10px] font-mono text-slate-400">
                          {fmtCompactUsd(snapshot.walls.nearestAbove.notional)} · {snapshot.walls.nearestAbove.status}
                        </p>
                      </>
                    ) : (
                      <p className="mt-1 text-[11px] text-slate-500">Sin muralla ask</p>
                    )}
                  </div>

                  <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/5 p-2.5">
                    <div className="flex items-center gap-1 text-[10px] text-emerald-300">
                      <ArrowDownRight className="w-3 h-3" />
                      Más cercana abajo
                    </div>
                    {snapshot.walls.nearestBelow ? (
                      <>
                        <p className="mt-1 font-mono font-semibold text-slate-100">
                          ${fmtUsd(snapshot.walls.nearestBelow.price, 0)}
                        </p>
                        <p className="text-[10px] font-mono text-slate-400">
                          {fmtCompactUsd(snapshot.walls.nearestBelow.notional)} · {snapshot.walls.nearestBelow.status}
                        </p>
                      </>
                    ) : (
                      <p className="mt-1 text-[11px] text-slate-500">Sin muralla bid</p>
                    )}
                  </div>
                </div>

                {/* Active walls list */}
                <div className="space-y-1.5">
                  <p className="text-[10px] uppercase tracking-wider text-slate-500">
                    Activas ({snapshot.walls.active.length})
                  </p>
                  {snapshot.walls.active.length === 0 ? (
                    <p className="text-xs text-slate-500">
                      Sin murallas relevantes en esta lectura.
                    </p>
                  ) : (
                    <div className="max-h-[190px] overflow-y-auto divide-y divide-slate-800/50 rounded-lg border border-slate-800/70 bg-[#07080D]">
                      {snapshot.walls.active.map((w) => (
                        <div key={w.id} className="px-3 py-2 flex items-center justify-between gap-2 text-[11px]">
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className={`font-mono font-semibold ${
                                w.side === 'ask' ? 'text-rose-400' : 'text-emerald-400'
                              }`}
                            >
                              {w.side === 'ask' ? 'ASK' : 'BID'} ${fmtUsd(w.price, 0)}
                            </span>
                            <span className="font-mono text-[10px] text-slate-500">
                              {w.distancePct > 0 ? '+' : ''}
                              {w.distancePct}%
                            </span>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className="font-mono text-slate-200">{fmtCompactUsd(w.notional)}</span>
                            <span className="font-mono text-[10px] text-slate-500">{w.ageSec}s</span>
                            <WallBadge status={w.status} />
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Vanished / Spoof / Touched walls */}
                <div className="space-y-1.5">
                  <p className="text-[10px] uppercase tracking-wider text-slate-500">
                    Desaparecidas / Tocadas ({snapshot.walls.vanished.length})
                  </p>
                  {snapshot.walls.vanished.length === 0 ? (
                    <p className="text-xs text-slate-500">
                      Aún no se registran murallas retiradas o tocadas.
                    </p>
                  ) : (
                    <div className="max-h-[140px] overflow-y-auto divide-y divide-slate-800/50 rounded-lg border border-slate-800/70 bg-[#07080D]">
                      {snapshot.walls.vanished.map((w) => (
                        <div key={w.id} className="px-3 py-1.5 flex items-center justify-between gap-2 text-[11px]">
                          <span className={`font-mono ${w.side === 'ask' ? 'text-rose-300' : 'text-emerald-300'}`}>
                            {w.side === 'ask' ? 'ASK' : 'BID'} ${fmtUsd(w.price, 0)}
                          </span>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className="font-mono text-slate-400">pico {fmtCompactUsd(w.peakNotional)}</span>
                            <WallBadge status={w.status} />
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </section>

            {/* Buyer/Seller Delta */}
            <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-800/70">
                <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
                  Delta agresor (1m / 5m)
                </h2>
              </div>

              <div className="p-4 space-y-3.5">
                {[
                  { label: 'Último 1 min', d: snapshot.delta.m1 },
                  { label: 'Últimos 5 min', d: snapshot.delta.m5 },
                ].map(({ label, d }) => (
                  <div key={label} className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-300 font-medium">{label}</span>
                      <span className="font-mono text-[11px] text-slate-500">
                        {d.available ? `${d.tradeCount} trades · cob. real ${d.coverageSec}s` : 'Sin datos de trades'}
                      </span>
                    </div>
                    <div className="h-2.5 rounded-full overflow-hidden bg-slate-800 flex">
                      <div
                        className="bg-emerald-500 transition-all"
                        style={{ width: `${d.available ? d.buyPct : 50}%` }}
                      />
                      <div
                        className="bg-rose-500 transition-all"
                        style={{ width: `${d.available ? d.sellPct : 50}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[11px] font-mono tabular-nums">
                      <span className="text-emerald-400">
                        Compra {d.available ? `${d.buyPct.toFixed(1)}% (${fmtCompactUsd(d.buyNotional)})` : '—'}
                      </span>
                      <span className={d.netNotional >= 0 ? 'text-emerald-300' : 'text-rose-300'}>
                        Δ {d.available ? `${d.netNotional >= 0 ? '+' : ''}${fmtCompactUsd(d.netNotional)}` : '—'}
                      </span>
                      <span className="text-rose-400">
                        Venta {d.available ? `${d.sellPct.toFixed(1)}% (${fmtCompactUsd(d.sellNotional)})` : '—'}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </section>

            {/* Watcher Compact Context Status */}
            <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] p-4 space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-slate-200">
                  Contexto opcional para Vigía BTC → IA → Discord
                </h3>
                <span
                  className={`text-[10px] font-mono px-1.5 py-0.5 rounded border ${
                    includeInAi
                      ? 'border-blue-500/40 bg-blue-500/15 text-blue-300'
                      : 'border-slate-700 bg-slate-900 text-slate-500'
                  }`}
                >
                  {includeInAi ? 'INCLUIDO' : 'OMITIDO'}
                </span>
              </div>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                Adjunta fuente ({snapshot.market === 'futures' ? 'Futuros USDⓈ-M' : 'Spot'}), spread (${fmtUsd(snapshot.spreadUsd)}), imbalance (±0.5% {snapshot.imbalance.pct05.imbalancePct}% / ±1% {snapshot.imbalance.pct10.imbalancePct}%), muralla más cercana arriba/abajo y delta al análisis IA previo a Discord. Si el libro falla, las alertas nunca se bloquean.
              </p>
            </section>
          </div>
        </div>
      )}
    </div>
  );
}
