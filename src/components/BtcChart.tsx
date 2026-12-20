import { useEffect, useRef, useState } from 'react';
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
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
  ChartOverlays,
  KairosDailyLevels,
  SmcAnalysis,
  Timeframe,
} from '../types/market';
import { formatPrice } from '../lib/discordFormatter';

interface BtcChartProps {
  candles: Candle[];
  smc: SmcAnalysis;
  overlays: ChartOverlays;
  kairosLevels?: KairosDailyLevels | null;
  timeframe: Timeframe;
  sourceLabel: string;
  isSimulated: boolean;
}

interface CrosshairInfo {
  open: number;
  high: number;
  low: number;
  close: number;
  time: string;
}

function formatShortTime(unixSec: number, tf: Timeframe): string {
  const d = new Date(unixSec * 1000);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  if (tf === '1d') return `${dd}/${mo}/${d.getUTCFullYear()}`;
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${dd}/${mo} ${hh}:${mm} UTC`;
}

export function BtcChart({
  candles,
  smc,
  overlays,
  kairosLevels,
  timeframe,
  sourceLabel,
  isSimulated,
}: BtcChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const markersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const [hoverInfo, setHoverInfo] = useState<CrosshairInfo | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const chart = createChart(el, {
      layout: {
        background: { type: ColorType.Solid, color: '#0E1118' },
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
          color: 'rgba(0, 245, 212, 0.4)',
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: '#151924',
        },
        horzLine: {
          color: 'rgba(255, 46, 136, 0.4)',
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: '#151924',
        },
      },
      rightPriceScale: {
        borderColor: 'rgba(148, 163, 184, 0.14)',
        scaleMargins: { top: 0.12, bottom: 0.12 },
      },
      timeScale: {
        borderColor: 'rgba(148, 163, 184, 0.14)',
        timeVisible: timeframe !== '1d',
        secondsVisible: false,
      },
      width: el.clientWidth || 640,
      height: 410,
    });

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: '#00F5D4',
      downColor: '#FF2E88',
      borderUpColor: '#00F5D4',
      borderDownColor: '#FF2E88',
      wickUpColor: '#00E5FF',
      wickDownColor: '#FF007F',
      priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
    });

    const markersPlugin = createSeriesMarkers<Time>(candleSeries, []);

    chartRef.current = chart;
    seriesRef.current = candleSeries;
    markersRef.current = markersPlugin;

    chart.subscribeCrosshairMove((param) => {
      if (!param.time || !param.seriesData) {
        setHoverInfo(null);
        return;
      }
      const data = param.seriesData.get(candleSeries) as
        | { open?: number; high?: number; low?: number; close?: number }
        | undefined;
      if (
        data &&
        typeof data.open === 'number' &&
        typeof data.high === 'number' &&
        typeof data.low === 'number' &&
        typeof data.close === 'number'
      ) {
        const t = typeof param.time === 'number' ? param.time : 0;
        setHoverInfo({
          open: data.open,
          high: data.high,
          low: data.low,
          close: data.close,
          time: t > 0 ? formatShortTime(t, timeframe) : '',
        });
      }
    });

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const width = Math.floor(entry.contentRect.width);
        if (width > 0) {
          chart.applyOptions({ width });
        }
      }
    });
    observer.observe(el);

    return () => {
      observer.disconnect();
      priceLinesRef.current = [];
      markersRef.current = null;
      seriesRef.current = null;
      chartRef.current = null;
      chart.remove();
    };
  }, [timeframe]);

  // Update candle series data
  useEffect(() => {
    const series = seriesRef.current;
    const chart = chartRef.current;
    if (!series || !chart || candles.length === 0) return;

    const formatted = candles.map((c) => ({
      time: c.time as UTCTimestamp,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
    }));
    series.setData(formatted);
    chart.timeScale().fitContent();
  }, [candles]);

  // Update EQH/EQL price lines and FVG/OB/Structure markers
  useEffect(() => {
    const series = seriesRef.current;
    const markersApi = markersRef.current;
    if (!series || !markersApi) return;

    // Remove previous price lines
    for (const line of priceLinesRef.current) {
      try {
        series.removePriceLine(line);
      } catch {
        // Ignore if already detached
      }
    }
    priceLinesRef.current = [];

    if (overlays.eqhl) {
      const levelsToDraw = smc.liquidity.slice(0, 6);
      for (const lvl of levelsToDraw) {
        const isEqh = lvl.type === 'EQH';
        const line = series.createPriceLine({
          price: lvl.price,
          color: lvl.swept ? 'rgba(245, 158, 11, 0.35)' : '#F59E0B',
          lineWidth: 1,
          lineStyle: lvl.swept ? LineStyle.Dotted : LineStyle.Dashed,
          axisLabelVisible: true,
          title: `${lvl.type}${lvl.swept ? ' (barr.)' : ` x${lvl.touches}`}`,
        });
        priceLinesRef.current.push(line);
        // Subtle extra marker on first unswept EQH/EQL touch handled via axis label
        void isEqh;
      }
    }

    if (overlays.kairos && kairosLevels) {
      const kLines: Array<{ price: number | null; color: string; style: LineStyle; title: string }> = [
        { price: kairosLevels.dailyOpen, color: '#00E5FF', style: LineStyle.Solid, title: 'D.O' },
        { price: kairosLevels.asiaHigh, color: '#00F5D4', style: LineStyle.Dashed, title: kairosLevels.asiaHighSwept ? 'AH (barr.)' : 'AH' },
        { price: kairosLevels.asiaLow, color: '#00F5D4', style: LineStyle.Dashed, title: kairosLevels.asiaLowSwept ? 'AL (barr.)' : 'AL' },
        { price: kairosLevels.asiaMidline, color: 'rgba(148, 163, 184, 0.75)', style: LineStyle.Dotted, title: 'AML' },
        { price: kairosLevels.pdh, color: 'rgba(255, 46, 136, 0.8)', style: LineStyle.Dotted, title: 'PDH' },
        { price: kairosLevels.pdl, color: 'rgba(255, 46, 136, 0.8)', style: LineStyle.Dotted, title: 'PDL' },
      ];
      for (const kl of kLines) {
        if (kl.price === null || !Number.isFinite(kl.price)) continue;
        priceLinesRef.current.push(
          series.createPriceLine({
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

    const markers: SeriesMarker<Time>[] = [];

    if (overlays.fvg) {
      const recentFvgs = smc.fvgs.slice(-14);
      for (const fvg of recentFvgs) {
        const isBull = fvg.direction === 'bullish';
        const activeTag = fvg.mitigation === 'mitigated' ? '' : '·';
        markers.push({
          time: fvg.time as UTCTimestamp,
          position: isBull ? 'belowBar' : 'aboveBar',
          shape: isBull ? 'arrowUp' : 'arrowDown',
          color: fvg.mitigation === 'mitigated' ? 'rgba(148,163,184,0.45)' : isBull ? '#10B981' : '#F43F5E',
          text: `${isBull ? 'FVG+' : 'FVG-'}${activeTag}`,
          size: 0.8,
        });
      }
    }

    if (overlays.ob) {
      const recentObs = smc.orderBlocks.slice(-8);
      for (const ob of recentObs) {
        const isBull = ob.direction === 'bullish';
        markers.push({
          time: ob.time as UTCTimestamp,
          position: isBull ? 'belowBar' : 'aboveBar',
          shape: 'square',
          color: ob.mitigated ? 'rgba(0, 229, 255, 0.35)' : '#00E5FF',
          text: isBull ? 'OB+' : 'OB-',
          size: 0.75,
        });
      }
    }

    if (overlays.structure) {
      const recentStruct = smc.structure.slice(-8);
      for (const ev of recentStruct) {
        const isBull = ev.direction === 'bullish';
        markers.push({
          time: ev.time as UTCTimestamp,
          position: isBull ? 'aboveBar' : 'belowBar',
          shape: 'circle',
          color: ev.kind === 'CHoCH' ? '#F59E0B' : isBull ? '#10B981' : '#F43F5E',
          text: ev.kind,
          size: 0.65,
        });
      }
    }

    // Lightweight Charts requires markers sorted strictly ascending by time
    markers.sort((a, b) => Number(a.time) - Number(b.time));
    markersApi.setMarkers(markers);
  }, [smc, overlays, kairosLevels]);

  const latest = candles[candles.length - 1];
  const display = hoverInfo ?? (latest
    ? {
        open: latest.open,
        high: latest.high,
        low: latest.low,
        close: latest.close,
        time: formatShortTime(latest.time, timeframe),
      }
    : null);

  return (
    <section className="rounded-xl border border-slate-800/80 bg-[#0E1118] overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b border-slate-800/70">
        <div className="flex items-center gap-3 min-w-0">
          <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100 whitespace-nowrap">
            BTCUSDT · {timeframe}
          </h2>
          <span
            className={`text-xs whitespace-nowrap ${
              isSimulated ? 'text-amber-400' : 'text-slate-400'
            }`}
          >
            {sourceLabel}
          </span>
        </div>

        {display && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] tabular-nums text-slate-400">
            <span>{display.time}</span>
            <span>
              A <span className="text-slate-200">{formatPrice(display.open)}</span>
            </span>
            <span>
              M <span className="text-emerald-400">{formatPrice(display.high)}</span>
            </span>
            <span>
              m <span className="text-rose-400">{formatPrice(display.low)}</span>
            </span>
            <span>
              C{' '}
              <span className={display.close >= display.open ? 'text-emerald-400' : 'text-rose-400'}>
                {formatPrice(display.close)}
              </span>
            </span>
          </div>
        )}
      </div>

      <div ref={containerRef} className="w-full h-[410px]" aria-label="Gráfico principal BTCUSDT SMC" />

      <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 px-4 py-2.5 border-t border-slate-800/70 text-[11px] text-slate-400">
        <span className="flex items-center gap-1.5 whitespace-nowrap">
          <span className="inline-block w-3 h-0 border-t border-dashed border-amber-400" />
          EQH / EQL (Liquidez)
        </span>
        <span className="flex items-center gap-1.5 whitespace-nowrap">
          <span className="inline-block w-2 h-2 rounded-xs bg-emerald-400" />
          FVG+ / BOS alcista
        </span>
        <span className="flex items-center gap-1.5 whitespace-nowrap">
          <span className="inline-block w-2 h-2 rounded-xs bg-rose-400" />
          FVG- / BOS bajista
        </span>
        <span className="flex items-center gap-1.5 whitespace-nowrap">
          <span className="inline-block w-2 h-2 bg-blue-500" />
          Order Block (OB)
        </span>
        <span className="flex items-center gap-1.5 whitespace-nowrap">
          <span className="inline-block w-2 h-2 rounded-full bg-amber-400" />
          CHoCH (Cambio de carácter)
        </span>
        <span className="flex items-center gap-1.5 whitespace-nowrap">
          <span className="inline-block w-3 h-0 border-t border-dashed border-teal-400" />
          AH / AL / AML
        </span>
        <span className="flex items-center gap-1.5 whitespace-nowrap">
          <span className="inline-block w-3 h-0 border-t border-blue-400" />
          D.O
        </span>
        <span className="flex items-center gap-1.5 whitespace-nowrap">
          <span className="inline-block w-3 h-0 border-t border-dotted border-violet-400" />
          PDH / PDL
        </span>
      </div>
    </section>
  );
}
