import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import type {
  Candle,
  KairosDailyLevels,
  QuantitativeOverlay,
  SmcAnalysis,
} from '../types/market';
import { captureCompositeChartPng, type ChartSnapshotResult } from '../lib/chartSnapshot';

export interface MtfChartCardHandle {
  capturePng: () => ChartSnapshotResult;
}

interface MtfChartCardProps {
  title: string;
  roleLabel: string;
  sourceLabel: string;
  isFallback: boolean;
  volumeIsProxy?: boolean;
  candles: Candle[];
  smc: SmcAnalysis;
  quant: QuantitativeOverlay;
  kairosLevels?: KairosDailyLevels | null;
}

export const MtfChartCard = forwardRef<MtfChartCardHandle, MtfChartCardProps>(function MtfChartCard(
  {
    title,
    roleLabel,
    sourceLabel,
    isFallback,
    volumeIsProxy,
    candles,
    smc,
    quant,
    kairosLevels,
  },
  ref,
) {
  const priceElRef = useRef<HTMLDivElement | null>(null);
  const rsiElRef = useRef<HTMLDivElement | null>(null);
  const volElRef = useRef<HTMLDivElement | null>(null);

  const priceChartRef = useRef<IChartApi | null>(null);
  const rsiChartRef = useRef<IChartApi | null>(null);
  const volChartRef = useRef<IChartApi | null>(null);

  const candleSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const markersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const rsiSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const rsiMarkersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const volSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null);

  useImperativeHandle(
    ref,
    () => ({
      capturePng: () => {
        try {
          const priceChart = priceChartRef.current;
          const volChart = volChartRef.current;
          const rsiChart = rsiChartRef.current;
          const priceEl = priceElRef.current;
          if (!priceChart || !priceEl || priceEl.clientWidth <= 0 || candles.length === 0) {
            return { png: null, error: 'El gráfico principal aún no está listo para capturar.' };
          }
          const subWarnings: string[] = [];
          const canvases: Array<{ canvas: HTMLCanvasElement; label?: string }> = [];

          try {
            canvases.push({ canvas: priceChart.takeScreenshot(true, false) });
          } catch (priceErr) {
            return {
              png: null,
              error: `Error al capturar velas: ${priceErr instanceof Error ? priceErr.message : 'fallo interno'}`,
            };
          }

          if (volChart && volElRef.current && volElRef.current.clientWidth > 0) {
            try {
              canvases.push({
                canvas: volChart.takeScreenshot(true, false),
                label: `Volumen / RVOL ${quant.currentRvol.toFixed(2)}x · Compra ${quant.avgBuyRatioPct}% / Venta ${quant.avgSellRatioPct}%`,
              });
            } catch (volErr) {
              subWarnings.push(
                `Volumen omitido: ${volErr instanceof Error ? volErr.message : 'fallo al capturar'}`,
              );
            }
          }

          if (rsiChart && rsiElRef.current && rsiElRef.current.clientWidth > 0) {
            try {
              canvases.push({
                canvas: rsiChart.takeScreenshot(true, false),
                label: `RSI(14) Wilder: ${quant.currentRsi.toFixed(1)}${quant.lastDivergence ? ` · DIV ${quant.lastDivergence.kind === 'bullish' ? 'Alcista' : 'Bajista'}` : ''}`,
              });
            } catch (rsiErr) {
              subWarnings.push(
                `RSI omitido: ${rsiErr instanceof Error ? rsiErr.message : 'fallo al capturar'}`,
              );
            }
          }

          const result = captureCompositeChartPng({
            title: `${title} — ${roleLabel}`,
            subtitle: `${sourceLabel} · Sesgo: ${smc.bias.toUpperCase()} · RSI ${quant.currentRsi.toFixed(1)} · RVOL ${quant.currentRvol.toFixed(2)}x`,
            canvases,
          });
          const mergedWarnings = [...subWarnings, ...(result.warnings ?? [])];
          return {
            ...result,
            warnings: mergedWarnings.length > 0 ? mergedWarnings : undefined,
          };
        } catch (err) {
          return {
            png: null,
            error: err instanceof Error ? err.message : 'Fallo al capturar PNG del gráfico.',
          };
        }
      },
    }),
    [
      title,
      roleLabel,
      sourceLabel,
      candles.length,
      smc.bias,
      quant.currentRsi,
      quant.currentRvol,
      quant.avgBuyRatioPct,
      quant.avgSellRatioPct,
      quant.lastDivergence,
    ],
  );

  useEffect(() => {
    const priceEl = priceElRef.current;
    const rsiEl = rsiElRef.current;
    const volEl = volElRef.current;
    if (!priceEl || !rsiEl || !volEl) return;

    const baseLayout = {
      background: { type: ColorType.Solid, color: '#0E1118' },
      textColor: '#94A3B8',
      fontFamily: 'JetBrains Mono, ui-monospace, monospace',
      fontSize: 10,
      attributionLogo: false,
    };

    const priceChart = createChart(priceEl, {
      layout: baseLayout,
      grid: {
        vertLines: { color: 'rgba(0, 245, 212, 0.045)' },
        horzLines: { color: 'rgba(148, 163, 184, 0.06)' },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: 'rgba(0,245,212,0.38)', style: LineStyle.Dashed, labelBackgroundColor: '#151924' },
        horzLine: { color: 'rgba(255,46,136,0.38)', style: LineStyle.Dashed, labelBackgroundColor: '#151924' },
      },
      rightPriceScale: { borderColor: 'rgba(148, 163, 184, 0.14)', scaleMargins: { top: 0.14, bottom: 0.14 } },
      timeScale: { borderColor: 'rgba(148, 163, 184, 0.14)', timeVisible: true, secondsVisible: false },
      width: priceEl.clientWidth || 500,
      height: 280,
    });

    const candleSeries = priceChart.addSeries(CandlestickSeries, {
      upColor: '#00F5D4',
      downColor: '#FF2E88',
      borderUpColor: '#00F5D4',
      borderDownColor: '#FF2E88',
      wickUpColor: '#00E5FF',
      wickDownColor: '#FF007F',
    });
    const markersPlugin = createSeriesMarkers<Time>(candleSeries, []);

    const volChart = createChart(volEl, {
      layout: baseLayout,
      grid: {
        vertLines: { color: 'rgba(148, 163, 184, 0.04)' },
        horzLines: { color: 'rgba(148, 163, 184, 0.05)' },
      },
      rightPriceScale: { borderColor: 'rgba(148, 163, 184, 0.12)', scaleMargins: { top: 0.15, bottom: 0 } },
      timeScale: { borderColor: 'rgba(148, 163, 184, 0.12)', visible: false },
      width: volEl.clientWidth || 500,
      height: 92,
    });
    const volSeries = volChart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
    });

    const rsiChart = createChart(rsiEl, {
      layout: baseLayout,
      grid: {
        vertLines: { color: 'rgba(148, 163, 184, 0.04)' },
        horzLines: { color: 'rgba(148, 163, 184, 0.05)' },
      },
      rightPriceScale: { borderColor: 'rgba(148, 163, 184, 0.12)', scaleMargins: { top: 0.12, bottom: 0.12 } },
      timeScale: { borderColor: 'rgba(148, 163, 184, 0.12)', timeVisible: true, secondsVisible: false },
      width: rsiEl.clientWidth || 500,
      height: 112,
    });
    const rsiSeries = rsiChart.addSeries(LineSeries, {
      color: '#00E5FF',
      lineWidth: 2,
      priceFormat: { type: 'price', precision: 1, minMove: 0.1 },
    });
    rsiSeries.createPriceLine({
      price: 70,
      color: 'rgba(255, 46, 136, 0.55)',
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: true,
      title: '70',
    });
    rsiSeries.createPriceLine({
      price: 30,
      color: 'rgba(0, 245, 212, 0.55)',
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: true,
      title: '30',
    });
    const rsiMarkers = createSeriesMarkers<Time>(rsiSeries, []);

    priceChartRef.current = priceChart;
    volChartRef.current = volChart;
    rsiChartRef.current = rsiChart;
    candleSeriesRef.current = candleSeries;
    markersRef.current = markersPlugin;
    volSeriesRef.current = volSeries;
    rsiSeriesRef.current = rsiSeries;
    rsiMarkersRef.current = rsiMarkers;

    // Synchronize visible logical range from price chart to Volume and RSI
    let syncing = false;
    priceChart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
      if (syncing || !range) return;
      syncing = true;
      volChart.timeScale().setVisibleLogicalRange(range);
      rsiChart.timeScale().setVisibleLogicalRange(range);
      syncing = false;
    });

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.floor(entry.contentRect.width);
        if (w > 0) {
          priceChart.applyOptions({ width: w });
          volChart.applyOptions({ width: w });
          rsiChart.applyOptions({ width: w });
        }
      }
    });
    observer.observe(priceEl);

    return () => {
      observer.disconnect();
      priceLinesRef.current = [];
      markersRef.current = null;
      rsiMarkersRef.current = null;
      priceChart.remove();
      volChart.remove();
      rsiChart.remove();
      priceChartRef.current = null;
      volChartRef.current = null;
      rsiChartRef.current = null;
    };
  }, []);

  useEffect(() => {
    const candleSeries = candleSeriesRef.current;
    const markersApi = markersRef.current;
    const volSeries = volSeriesRef.current;
    const rsiSeries = rsiSeriesRef.current;
    const rsiMarkersApi = rsiMarkersRef.current;
    const priceChart = priceChartRef.current;
    if (!candleSeries || !markersApi || !volSeries || !rsiSeries || !rsiMarkersApi || !priceChart) {
      return;
    }

    if (candles.length === 0) return;

    const precision = candles[0].close >= 1000 ? 2 : candles[0].close >= 100 ? 2 : 3;
    candleSeries.applyOptions({
      priceFormat: { type: 'price', precision, minMove: Math.pow(10, -precision) },
    });

    candleSeries.setData(
      candles.map((c) => ({
        time: c.time as UTCTimestamp,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
      })),
    );

    // Price lines for EQH / EQL
    for (const line of priceLinesRef.current) {
      try {
        candleSeries.removePriceLine(line);
      } catch {
        // ignore
      }
    }
    priceLinesRef.current = [];
    for (const lvl of smc.liquidity.slice(0, 4)) {
      const line = candleSeries.createPriceLine({
        price: lvl.price,
        color: lvl.swept ? 'rgba(245, 158, 11, 0.35)' : '#F59E0B',
        lineWidth: 1,
        lineStyle: lvl.swept ? LineStyle.Dotted : LineStyle.Dashed,
        axisLabelVisible: true,
        title: lvl.type,
      });
      priceLinesRef.current.push(line);
    }

    if (kairosLevels) {
      const kLines: Array<{ price: number | null; color: string; style: LineStyle; title: string }> = [
        { price: kairosLevels.dailyOpen, color: '#60A5FA', style: LineStyle.Solid, title: 'D.O' },
        { price: kairosLevels.asiaHigh, color: '#2DD4BF', style: LineStyle.Dashed, title: 'AH' },
        { price: kairosLevels.asiaLow, color: '#2DD4BF', style: LineStyle.Dashed, title: 'AL' },
        { price: kairosLevels.asiaMidline, color: 'rgba(148,163,184,0.7)', style: LineStyle.Dotted, title: 'AML' },
      ];
      for (const kl of kLines) {
        if (kl.price === null || !Number.isFinite(kl.price)) continue;
        priceLinesRef.current.push(
          candleSeries.createPriceLine({
            price: kl.price,
            color: kl.color,
            lineWidth: 1,
            lineStyle: kl.style,
            axisLabelVisible: true,
            title: kl.title,
          }),
        );
      }
    }

    // Structure + OB markers
    const markers: SeriesMarker<Time>[] = [];
    for (const ob of smc.orderBlocks.slice(-6)) {
      markers.push({
        time: ob.time as UTCTimestamp,
        position: ob.direction === 'bullish' ? 'belowBar' : 'aboveBar',
        shape: 'square',
        color: ob.mitigated ? 'rgba(0,229,255,0.35)' : '#00E5FF',
        text: ob.direction === 'bullish' ? 'OB+' : 'OB-',
        size: 0.7,
      });
    }
    for (const ev of smc.structure.slice(-6)) {
      markers.push({
        time: ev.time as UTCTimestamp,
        position: ev.direction === 'bullish' ? 'aboveBar' : 'belowBar',
        shape: 'circle',
        color: ev.kind === 'CHoCH' ? '#F59E0B' : ev.direction === 'bullish' ? '#00F5D4' : '#FF2E88',
        text: ev.kind,
        size: 0.6,
      });
    }
    markers.sort((a, b) => Number(a.time) - Number(b.time));
    markersApi.setMarkers(markers);

    // Volume histogram highlighting spikes >= 1.5x RVOL
    volSeries.setData(
      quant.volumeSeries.map((v) => ({
        time: v.time as UTCTimestamp,
        value: v.volume,
        color: v.isSpike
          ? v.deltaSign === 'buy'
            ? 'rgba(0, 245, 212, 0.92)'
            : 'rgba(255, 46, 136, 0.92)'
          : v.deltaSign === 'buy'
            ? 'rgba(0, 245, 212, 0.34)'
            : 'rgba(255, 46, 136, 0.34)',
      })),
    );

    // RSI line + divergence markers
    rsiSeries.setData(
      quant.rsiSeries.map((p) => ({
        time: p.time as UTCTimestamp,
        value: p.value,
      })),
    );
    const rsiMarkers: SeriesMarker<Time>[] = quant.divergences.slice(-6).map((d) => ({
      time: d.time as UTCTimestamp,
      position: d.kind === 'bullish' ? 'belowBar' : 'aboveBar',
      shape: d.kind === 'bullish' ? 'arrowUp' : 'arrowDown',
      color: d.kind === 'bullish' ? '#00F5D4' : '#FF2E88',
      text: d.kind === 'bullish' ? 'DIV+' : 'DIV-',
      size: 0.75,
    }));
    rsiMarkers.sort((a, b) => Number(a.time) - Number(b.time));
    rsiMarkersApi.setMarkers(rsiMarkers);

    // Zoom into latest 100 candles for crisp M5/M1 execution clarity
    const total = candles.length;
    if (total > 100) {
      const range = { from: total - 100, to: total + 4 };
      priceChart.timeScale().setVisibleLogicalRange(range);
    } else {
      priceChart.timeScale().fitContent();
    }
  }, [candles, smc, quant, kairosLevels]);

  const biasClass =
    smc.bias === 'alcista'
      ? 'text-emerald-400'
      : smc.bias === 'bajista'
        ? 'text-rose-400'
        : 'text-amber-400';

  return (
    <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-slate-800/70">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 min-w-0">
          <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100 whitespace-nowrap">
            {title}
          </h2>
          <span className="text-[11px] text-slate-400 whitespace-nowrap">
            {roleLabel}
          </span>
          <span className={`text-[11px] whitespace-nowrap ${isFallback ? 'text-amber-400' : 'text-slate-500'}`}>
            · {sourceLabel}
          </span>
        </div>

        <div className="flex items-center gap-3 text-[11px] font-mono tabular-nums">
          <span className={`font-sans font-medium capitalize ${biasClass}`}>
            {smc.bias}
          </span>
          <span className="text-slate-400">
            RSI <span className="text-blue-400">{quant.currentRsi.toFixed(1)}</span>
          </span>
          <span className="text-slate-400">
            RVOL{' '}
            <span className={quant.currentRvol >= 1.5 ? 'text-amber-400 font-semibold' : 'text-slate-200'}>
              {quant.currentRvol.toFixed(2)}x
            </span>
          </span>
        </div>
      </div>

      <div ref={priceElRef} className="w-full h-[280px]" aria-label={`Gráfico de velas ${title}`} />

      <div className="px-4 py-1.5 border-t border-slate-800/60 flex items-center justify-between text-[10px] text-slate-500">
        <span>{volumeIsProxy ? 'Actividad relativa (proxy de rango Deriv)' : 'Volumen de negociación (picos RVOL ≥ 1.5x destacados)'}</span>
        <span className="font-mono tabular-nums">
          Compra {quant.avgBuyRatioPct}% · Venta {quant.avgSellRatioPct}%
        </span>
      </div>
      <div ref={volElRef} className="w-full h-[92px]" aria-label={`Histograma de volumen ${title}`} />

      <div className="px-4 py-1.5 border-t border-slate-800/60 flex items-center justify-between text-[10px] text-slate-500">
        <span>RSI(14) Wilder · Divergencias regulares (DIV+ / DIV-)</span>
        <span className="font-mono tabular-nums">
          {quant.lastDivergence
            ? `Última: ${quant.lastDivergence.kind === 'bullish' ? 'Alcista' : 'Bajista'} (${quant.lastDivergence.rsi.toFixed(1)})`
            : 'Sin divergencia reciente'}
        </span>
      </div>
      <div ref={rsiElRef} className="w-full h-[112px]" aria-label={`Indicador RSI ${title}`} />
    </section>
  );
});
