import { useEffect, useRef } from 'react';
import {
  AreaSeries,
  ColorType,
  LineStyle,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type UTCTimestamp,
} from 'lightweight-charts';

interface EquityChartProps {
  points: Array<{ time: number; equity: number }>;
  netR: number;
}

export function EquityChart({ points, netR }: EquityChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<'Area'> | null>(null);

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
        vertLines: { color: 'rgba(0, 245, 212, 0.045)' },
        horzLines: { color: 'rgba(148, 163, 184, 0.06)' },
      },
      rightPriceScale: {
        borderColor: 'rgba(148, 163, 184, 0.14)',
      },
      timeScale: {
        borderColor: 'rgba(148, 163, 184, 0.14)',
        timeVisible: true,
      },
      width: el.clientWidth || 640,
      height: 240,
    });

    const isPositive = netR >= 0;
    const series = chart.addSeries(AreaSeries, {
      lineColor: isPositive ? '#00F5D4' : '#FF2E88',
      topColor: isPositive ? 'rgba(0, 245, 212, 0.28)' : 'rgba(255, 46, 136, 0.28)',
      bottomColor: 'rgba(7, 8, 13, 0.0)',
      lineWidth: 2,
      priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
    });

    series.createPriceLine({
      price: 0,
      color: 'rgba(148, 163, 184, 0.35)',
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: false,
      title: '0R',
    });

    chartRef.current = chart;
    seriesRef.current = series;

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const width = Math.floor(entry.contentRect.width);
        if (width > 0) chart.applyOptions({ width });
      }
    });
    observer.observe(el);

    return () => {
      observer.disconnect();
      chartRef.current = null;
      seriesRef.current = null;
      chart.remove();
    };
  }, [netR]);

  useEffect(() => {
    const series = seriesRef.current;
    const chart = chartRef.current;
    if (!series || !chart) return;

    // Deduplicate timestamps ensuring strictly increasing values
    const clean = new Map<number, number>();
    for (const p of points) {
      clean.set(p.time, p.equity);
    }
    const data = Array.from(clean.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([time, value]) => ({ time: time as UTCTimestamp, value }));

    if (data.length > 0) {
      series.setData(data);
      chart.timeScale().fitContent();
    }
  }, [points]);

  return (
    <div ref={containerRef} className="w-full h-[240px]" aria-label="Curva de equidad del backtest en R" />
  );
}
