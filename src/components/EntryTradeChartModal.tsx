import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type ISeriesApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { AlertTriangle, CheckCircle2, Clock, Layers, Send, TrendingDown, TrendingUp, X } from 'lucide-react';
import type { Candle, EntryConfirmationRecord } from '../types/market';

interface EntryTradeChartModalProps {
  trade: EntryConfirmationRecord;
  fallbackCandles?: Candle[];
  onClose: () => void;
  onSendEmbed?: (signal: EntryConfirmationRecord) => void;
  sending?: boolean;
}

function fmtPx(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return value.toLocaleString('en-US', {
    minimumFractionDigits: value >= 100 ? 2 : 4,
    maximumFractionDigits: value >= 100 ? 2 : 4,
  });
}

function fmtUtc(unixSec: number | null | undefined): string {
  if (!unixSec || !Number.isFinite(unixSec)) return '—';
  const d = new Date(unixSec * 1000);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${dd}/${mo} ${hh}:${mm} UTC`;
}

export function EntryTradeChartModal({
  trade,
  fallbackCandles = [],
  onClose,
  onSendEmbed,
  sending = false,
}: EntryTradeChartModalProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const [hover, setHover] = useState<{ o: number; h: number; l: number; c: number; t: string } | null>(null);

  const candles = useMemo(() => {
    const raw =
      trade.preTradeSnapshot?.contextCandles && trade.preTradeSnapshot.contextCandles.length >= 5
        ? trade.preTradeSnapshot.contextCandles
        : fallbackCandles;
    // Deduplicate & sort strictly ascending by unix seconds for lightweight-charts
    const map = new Map<number, Candle>();
    for (const c of raw) {
      if (Number.isFinite(c.time) && Number.isFinite(c.close)) {
        map.set(Math.floor(c.time), c);
      }
    }
    return Array.from(map.values()).sort((a, b) => a.time - b.time);
  }, [trade.preTradeSnapshot?.contextCandles, fallbackCandles]);

  const entryDisplay = trade.entryPrice ?? (trade.zoneLow + trade.zoneHigh) / 2;
  const isSlClosed = trade.closedReason === 'SL';
  const isTpClosed = trade.closedReason === 'TP1' || trade.closedReason === 'TP2';
  const snap = trade.preTradeSnapshot ?? null;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || candles.length === 0) return;

    const chart = createChart(el, {
      layout: {
        background: { type: ColorType.Solid, color: '#07080D' },
        textColor: '#94A3B8',
        fontFamily: 'JetBrains Mono, ui-monospace, monospace',
        fontSize: 11,
        attributionLogo: false,
      },
      grid: {
        vertLines: { color: 'rgba(0, 245, 212, 0.05)' },
        horzLines: { color: 'rgba(148, 163, 184, 0.06)' },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          color: 'rgba(0, 245, 212, 0.42)',
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: '#151924',
        },
        horzLine: {
          color: 'rgba(255, 46, 136, 0.42)',
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: '#151924',
        },
      },
      rightPriceScale: {
        borderColor: 'rgba(148, 163, 184, 0.14)',
        scaleMargins: { top: 0.14, bottom: 0.14 },
      },
      timeScale: {
        borderColor: 'rgba(148, 163, 184, 0.14)',
        timeVisible: true,
        secondsVisible: false,
      },
      width: el.clientWidth || 640,
      height: 360,
    });

    const series = chart.addSeries(CandlestickSeries, {
      upColor: '#00F5D4',
      downColor: '#FF2E88',
      borderUpColor: '#00F5D4',
      borderDownColor: '#FF2E88',
      wickUpColor: '#00E5FF',
      wickDownColor: '#FF007F',
    });

    series.setData(
      candles.map((c) => ({
        time: c.time as UTCTimestamp,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
      })),
    );

    // Price lines: Entry, Zone Low/High, SL/Invalidation, TP1, TP2
    series.createPriceLine({
      price: entryDisplay,
      color: '#00E5FF',
      lineWidth: 2,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: true,
      title: trade.entryPrice !== null ? 'ENTRADA' : 'ZONA MID',
    });

    series.createPriceLine({
      price: trade.invalidationPrice,
      color: '#FF2E88',
      lineWidth: 2,
      lineStyle: LineStyle.Solid,
      axisLabelVisible: true,
      title: isSlClosed ? 'SL TOCADO' : 'SL / INV',
    });

    series.createPriceLine({
      price: trade.tp1,
      color: '#10B981',
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: true,
      title: 'TP1',
    });

    series.createPriceLine({
      price: trade.tp2,
      color: '#34D399',
      lineWidth: 1,
      lineStyle: LineStyle.Dotted,
      axisLabelVisible: true,
      title: 'TP2',
    });

    series.createPriceLine({
      price: trade.zoneHigh,
      color: 'rgba(245, 158, 11, 0.55)',
      lineWidth: 1,
      lineStyle: LineStyle.Dotted,
      axisLabelVisible: false,
      title: 'Zona sup.',
    });

    series.createPriceLine({
      price: trade.zoneLow,
      color: 'rgba(245, 158, 11, 0.55)',
      lineWidth: 1,
      lineStyle: LineStyle.Dotted,
      axisLabelVisible: false,
      title: 'Zona inf.',
    });

    // Nearest candle resolver for exact marker placement
    const findNearestTime = (targetSec: number): UTCTimestamp => {
      let best = candles[0].time;
      let minDiff = Math.abs(best - targetSec);
      for (const c of candles) {
        const diff = Math.abs(c.time - targetSec);
        if (diff < minDiff) {
          minDiff = diff;
          best = c.time;
        }
      }
      return best as UTCTimestamp;
    };

    const markers: SeriesMarker<Time>[] = [
      {
        time: findNearestTime(trade.candleTime),
        position: trade.side === 'LONG' ? 'belowBar' : 'aboveBar',
        color: '#00E5FF',
        shape: trade.side === 'LONG' ? 'arrowUp' : 'arrowDown',
        text: `${trade.side} @ $${fmtPx(entryDisplay)}`,
      },
    ];

    if (trade.exitTime && trade.exitPrice !== null && trade.exitPrice !== undefined) {
      markers.push({
        time: findNearestTime(trade.exitTime),
        position: trade.side === 'LONG' ? (isSlClosed ? 'belowBar' : 'aboveBar') : isSlClosed ? 'aboveBar' : 'belowBar',
        color: isSlClosed ? '#F43F5E' : '#10B981',
        shape: isSlClosed ? 'square' : 'circle',
        text: isSlClosed
          ? `SL @ $${fmtPx(trade.exitPrice)}`
          : `${trade.closedReason ?? 'SALIDA'} @ $${fmtPx(trade.exitPrice)}`,
      });
    }

    markers.sort((a, b) => Number(a.time) - Number(b.time));
    createSeriesMarkers(series, markers);

    chart.timeScale().fitContent();

    chart.subscribeCrosshairMove((param) => {
      if (!param.time || !param.seriesData) {
        setHover(null);
        return;
      }
      const d = param.seriesData.get(series) as { open?: number; high?: number; low?: number; close?: number } | undefined;
      if (d && typeof d.close === 'number') {
        setHover({
          o: d.open ?? d.close,
          h: d.high ?? d.close,
          l: d.low ?? d.close,
          c: d.close,
          t: fmtUtc(Number(param.time)),
        });
      } else {
        setHover(null);
      }
    });

    const observer = new ResizeObserver(() => {
      if (!containerRef.current || !chartRef.current) return;
      chartRef.current.applyOptions({ width: containerRef.current.clientWidth });
    });
    observer.observe(el);

    chartRef.current = chart;
    seriesRef.current = series;

    return () => {
      observer.disconnect();
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
    };
  }, [candles, entryDisplay, isSlClosed, trade.candleTime, trade.closedReason, trade.entryPrice, trade.exitPrice, trade.exitTime, trade.invalidationPrice, trade.side, trade.tp1, trade.tp2, trade.zoneHigh, trade.zoneLow]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-label={`Detalle de operación ${trade.id}`}
      onClick={onClose}
    >
      <div
        className="w-full max-w-6xl max-h-[92vh] overflow-y-auto rounded-2xl border border-slate-700/80 bg-[#0E1118] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 bg-[#0E1118]/95 backdrop-blur px-5 py-3.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <span
              className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs font-mono font-semibold ${
                trade.side === 'LONG'
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  : 'border-rose-500/40 bg-rose-500/15 text-rose-300'
              }`}
            >
              {trade.side === 'LONG' ? <TrendingUp className="w-3.5 h-3.5" /> : <TrendingDown className="w-3.5 h-3.5" />}
              {trade.side}
            </span>
            <span
              className={`rounded border px-2 py-0.5 text-xs font-mono font-semibold ${
                isSlClosed
                  ? 'border-rose-500/50 bg-rose-500/20 text-rose-200'
                  : isTpClosed
                    ? 'border-emerald-500/50 bg-emerald-500/20 text-emerald-200'
                    : trade.state === 'CONFIRMADA'
                      ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                      : trade.state === 'EJECUTADA'
                        ? 'border-blue-500/40 bg-blue-500/15 text-blue-300'
                        : 'border-amber-500/40 bg-amber-500/15 text-amber-300'
              }`}
            >
              {isSlClosed
                ? 'CERRADA EN SL'
                : isTpClosed
                  ? `CERRADA EN ${trade.closedReason}`
                  : trade.state}
            </span>
            <h2 className="font-[var(--font-display)] text-sm sm:text-base font-semibold text-slate-100">
              {trade.symbol} · {trade.tf.toUpperCase()}
            </h2>
            <span className="text-xs font-mono text-slate-500">ID: {trade.id}</span>
          </div>

          <div className="flex items-center gap-2">
            {onSendEmbed && (
              <button
                type="button"
                onClick={() => onSendEmbed(trade)}
                disabled={sending}
                className="inline-flex items-center gap-1.5 rounded-lg border border-blue-500/40 bg-blue-500/15 px-3 py-1.5 text-xs font-medium text-blue-200 hover:bg-blue-500/25 disabled:opacity-60 cursor-pointer"
              >
                <Send className="w-3.5 h-3.5" />
                {sending ? 'Enviando…' : 'Enviar a Discord'}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-700 bg-[#151924] p-1.5 text-slate-300 hover:bg-slate-800 hover:text-white cursor-pointer"
              aria-label="Cerrar detalle"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 p-4 sm:p-5">
          {/* Interactive Chart Column */}
          <div className="xl:col-span-8 space-y-3">
            {/* Level strip */}
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs font-mono">
              <div className="rounded-lg border border-blue-500/30 bg-blue-500/10 p-2">
                <span className="block font-sans text-[10px] text-blue-300">Entrada</span>
                <span className="font-semibold text-slate-100">${fmtPx(entryDisplay)}</span>
              </div>
              <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 p-2">
                <span className="block font-sans text-[10px] text-rose-300">Stop Loss / Inv.</span>
                <span className="font-semibold text-rose-200">${fmtPx(trade.invalidationPrice)}</span>
              </div>
              <div className="rounded-lg border border-slate-700 bg-[#07080D] p-2">
                <span className="block font-sans text-[10px] text-slate-400">Salida registrada</span>
                <span className={`font-semibold ${isSlClosed ? 'text-rose-300' : isTpClosed ? 'text-emerald-300' : 'text-slate-300'}`}>
                  {trade.exitPrice ? `$${fmtPx(trade.exitPrice)} (${trade.closedReason ?? '—'})` : 'Abierta / Activa'}
                </span>
              </div>
              <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-2">
                <span className="block font-sans text-[10px] text-emerald-300">TP1</span>
                <span className="font-semibold text-emerald-200">${fmtPx(trade.tp1)}</span>
              </div>
              <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-2">
                <span className="block font-sans text-[10px] text-emerald-400">TP2</span>
                <span className="font-semibold text-emerald-300">${fmtPx(trade.tp2)}</span>
              </div>
            </div>

            {/* Chart container */}
            <div className="rounded-xl border border-slate-800 bg-[#07080D] overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 px-3 py-2 text-[11px] font-mono text-slate-400">
                <div className="flex items-center gap-3">
                  <span className="text-blue-400">● Entrada</span>
                  <span className="text-rose-400">■ SL</span>
                  <span className="text-emerald-400">● Salida / TP</span>
                  <span className="text-amber-400">⋯ Zona {trade.retestZone}</span>
                </div>
                {hover ? (
                  <span className="text-slate-200 tabular-nums">
                    {hover.t} · O {fmtPx(hover.o)} · H {fmtPx(hover.h)} · L {fmtPx(hover.l)} · C {fmtPx(hover.c)}
                  </span>
                ) : (
                  <span className="text-slate-500">Pasá el cursor o hacé zoom en el gráfico</span>
                )}
              </div>

              {candles.length >= 2 ? (
                <div ref={containerRef} className="w-full h-[360px]" />
              ) : (
                <div className="h-[300px] flex items-center justify-center text-xs text-slate-500 px-6 text-center">
                  No hay suficientes velas históricas guardadas para renderizar el gráfico de esta operación.
                </div>
              )}
            </div>

            {/* Timeline footer */}
            <div className="flex flex-wrap items-center gap-4 text-[11px] text-slate-400">
              <span className="inline-flex items-center gap-1.5 font-mono">
                <Clock className="w-3.5 h-3.5 text-slate-500" />
                Entrada: {fmtUtc(trade.candleTime)}
              </span>
              {trade.exitTime && (
                <span className="inline-flex items-center gap-1.5 font-mono">
                  <Clock className="w-3.5 h-3.5 text-slate-500" />
                  Salida: {fmtUtc(trade.exitTime)}
                </span>
              )}
              <span>
                <strong className="text-slate-300">Motivo inicial:</strong> {trade.reason}
              </span>
            </div>
          </div>

          {/* Pre-Trade Snapshot Column */}
          <div className="xl:col-span-4 space-y-3">
            {/* Highlighted SL Diagnosis when stopped out */}
            {isSlClosed && (
              <div className="rounded-xl border border-rose-500/45 bg-rose-500/10 p-3.5 space-y-1.5">
                <div className="flex items-center gap-2 text-xs font-semibold text-rose-200">
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                  Revisión de fallo (Stop Loss)
                </div>
                <p className="text-xs text-rose-100/90 leading-relaxed">
                  {trade.failureDiagnosis || 'El precio invalidó el nivel de SL tras la entrada.'}
                </p>
              </div>
            )}

            {isTpClosed && (
              <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3.5 flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                <div className="text-xs text-emerald-100">
                  Objetivo <strong>{trade.closedReason}</strong> alcanzado en ${fmtPx(trade.exitPrice)}.
                </div>
              </div>
            )}

            <div className="rounded-xl border border-slate-800 bg-[#07080D] p-3.5 space-y-3">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-100">
                <Layers className="w-4 h-4 text-blue-400" />
                Snapshot previo a la entrada
              </div>

              {snap ? (
                <div className="space-y-3 text-xs">
                  {/* Structure */}
                  <div className="space-y-1 border-b border-slate-800/70 pb-2.5">
                    <p className="text-[10px] uppercase tracking-wider text-slate-500">Estructura</p>
                    <p className="font-mono text-slate-200">
                      HTF {snap.biasHtf.toUpperCase()} / LTF {snap.biasLtf.toUpperCase()}
                    </p>
                    <p className="text-[11px] text-slate-300">
                      {snap.lastStructure
                        ? `${snap.lastStructure.kind} ${snap.lastStructure.direction === 'bullish' ? 'Alcista ↑' : 'Bajista ↓'} @ $${fmtPx(snap.lastStructure.price)}`
                        : 'Sin ruptura reciente registrada.'}
                    </p>
                    <p className="text-[10px] font-mono text-slate-400">
                      P/D: {snap.pdZone.toUpperCase()} ({snap.pdPct}%) · CISD: {snap.cisd ?? '—'} · IFVG: {snap.ifvg ?? '—'}
                    </p>
                  </div>

                  {/* Liquidity pools */}
                  <div className="space-y-1.5 border-b border-slate-800/70 pb-2.5">
                    <p className="text-[10px] uppercase tracking-wider text-slate-500">
                      Liquidez ({snap.liquidityPools.length})
                    </p>
                    {snap.liquidityPools.length === 0 ? (
                      <p className="text-[11px] text-slate-500">Sin pools EQH/EQL cercanos en el snapshot.</p>
                    ) : (
                      <div className="space-y-1">
                        {snap.liquidityPools.map((pool, i) => (
                          <div key={`${pool.type}-${pool.price}-${i}`} className="flex items-center justify-between font-mono text-[11px]">
                            <span className="text-slate-300">
                              {pool.type} @ ${fmtPx(pool.price)}
                            </span>
                            <span className={pool.swept ? 'text-amber-300' : 'text-cyan-300'}>
                              {pool.swept ? 'Barrida' : 'Activa'}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Active FVGs */}
                  <div className="space-y-1.5 border-b border-slate-800/70 pb-2.5">
                    <p className="text-[10px] uppercase tracking-wider text-slate-500">
                      FVG vigentes ({snap.activeFvgs.length})
                    </p>
                    {snap.activeFvgs.length === 0 ? (
                      <p className="text-[11px] text-slate-500">Sin FVG pendientes al momento de la entrada.</p>
                    ) : (
                      <div className="space-y-1">
                        {snap.activeFvgs.map((f, i) => (
                          <div key={`fvg-${i}`} className="flex items-center justify-between font-mono text-[11px] gap-2">
                            <span className={f.direction === 'bullish' ? 'text-emerald-300' : 'text-rose-300'}>
                              {f.direction === 'bullish' ? 'FVG +' : 'FVG −'}
                            </span>
                            <span className="text-slate-200 truncate">
                              ${fmtPx(f.bottom)}–${fmtPx(f.top)}
                            </span>
                            <span className="text-[10px] text-slate-500">CE {fmtPx(f.midpoint)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Active Order Blocks */}
                  <div className="space-y-1.5 border-b border-slate-800/70 pb-2.5">
                    <p className="text-[10px] uppercase tracking-wider text-slate-500">
                      Order Blocks vigentes ({snap.activeOrderBlocks.length})
                    </p>
                    {snap.activeOrderBlocks.length === 0 ? (
                      <p className="text-[11px] text-slate-500">Sin OB vigentes en el corte.</p>
                    ) : (
                      <div className="space-y-1">
                        {snap.activeOrderBlocks.map((ob, i) => (
                          <div key={`ob-${i}`} className="flex items-center justify-between font-mono text-[11px] gap-2">
                            <span className={ob.direction === 'bullish' ? 'text-emerald-300' : 'text-rose-300'}>
                              {ob.direction === 'bullish' ? 'Demanda' : 'Oferta'}
                            </span>
                            <span className="text-slate-200 truncate">
                              ${fmtPx(ob.bottom)}–${fmtPx(ob.top)}
                            </span>
                            <span className="text-[10px] text-slate-400">{ob.impulsePct}%</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Order flow */}
                  <div className="space-y-1">
                    <p className="text-[10px] uppercase tracking-wider text-slate-500">Flujo CVD / OBI</p>
                    <p className="font-mono text-[11px] text-slate-200">
                      CVD {snap.cvdDelta > 0 ? '+' : ''}
                      {snap.cvdDelta.toFixed(2)} ({snap.cvdDivergence}) · OBI{' '}
                      {snap.obi !== null ? snap.obi.toFixed(3) : 'N/D'}
                    </p>
                    <p className="text-[10px] font-mono text-slate-500">
                      Capturado: {snap.capturedAtUtc.replace('T', ' ').slice(0, 19)} UTC
                    </p>
                  </div>
                </div>
              ) : (
                <p className="text-xs text-slate-500">
                  Esta operación no tenía snapshot previo guardado. Las nuevas señales lo capturan automáticamente.
                </p>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
