import type {
  Candle,
  KairosDailyLevels,
  QuantitativeOverlay,
  SmcAnalysis,
} from '../types/market';

export interface ChartSnapshotResult {
  png: string | null;
  bytes?: number;
  origin?: 'canvas' | 'offscreen';
  warnings?: string[];
  error?: string;
}

const MAX_PNG_DATA_URL_LEN = 3_900_000; // ~2.9 MB binary after base64 decoding

function estimatePngBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(',');
  const b64Len = comma >= 0 ? dataUrl.length - comma - 1 : dataUrl.length;
  return Math.max(0, Math.floor((b64Len * 3) / 4));
}

function renderCompositeToCanvas(params: {
  title: string;
  subtitle: string;
  valid: Array<{ canvas: HTMLCanvasElement; label?: string }>;
  maxWidth: number;
}): { dataUrl: string | null; drawnCount: number; warnings: string[] } {
  const { title, subtitle, valid, maxWidth } = params;
  const warnings: string[] = [];
  const headerH = 44;
  const gapH = 18;
  const padX = 16;
  const padBottom = 16;
  const rawMaxW = valid.reduce((m, v) => Math.max(m, v.canvas.width), 1);
  const scale = Math.min(1, maxWidth / rawMaxW);
  const targetW = Math.max(240, Math.round(rawMaxW * scale));

  const scaledItems = valid.map((item) => {
    const w = Math.max(1, Math.round(item.canvas.width * scale));
    const h = Math.max(1, Math.round(item.canvas.height * scale));
    return { ...item, w, h };
  });

  const totalH =
    headerH +
    scaledItems.reduce((sum, item, idx) => sum + item.h + (idx > 0 && item.label ? gapH : 4), 0) +
    padBottom;

  const out = document.createElement('canvas');
  out.width = targetW + padX * 2;
  out.height = totalH;
  const ctx = out.getContext('2d');
  if (!ctx) {
    return { dataUrl: null, drawnCount: 0, warnings: ['No se pudo inicializar el contexto 2D para exportar PNG.'] };
  }

  // Background & outer hairline frame
  ctx.fillStyle = '#07080D';
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.strokeStyle = '#1E293B';
  ctx.lineWidth = 1;
  ctx.strokeRect(0.5, 0.5, out.width - 1, out.height - 1);

  // Header
  ctx.fillStyle = '#0E1118';
  ctx.fillRect(1, 1, out.width - 2, headerH - 1);
  ctx.fillStyle = '#F1F5F9';
  ctx.font = 'bold 14px system-ui, -apple-system, sans-serif';
  ctx.fillText(title, padX, 20);
  ctx.fillStyle = '#94A3B8';
  ctx.font = '11px ui-monospace, SFMono-Regular, monospace';
  ctx.fillText(subtitle, padX, 36);

  let y = headerH + 6;
  let drawnCount = 0;
  scaledItems.forEach((item, idx) => {
    if (idx > 0 && item.label) {
      ctx.fillStyle = '#64748B';
      ctx.font = '10px ui-monospace, SFMono-Regular, monospace';
      ctx.fillText(item.label, padX, y + 11);
      y += gapH;
    } else if (idx > 0) {
      y += 4;
    }
    try {
      ctx.drawImage(item.canvas, padX, y, item.w, item.h);
      ctx.strokeStyle = 'rgba(30, 41, 59, 0.8)';
      ctx.strokeRect(padX + 0.5, y + 0.5, item.w - 1, item.h - 1);
      drawnCount += 1;
    } catch (drawErr) {
      const lbl = item.label || `panel-${idx + 1}`;
      warnings.push(
        `Panel omitido (${lbl}): ${drawErr instanceof Error ? drawErr.message : 'error de drawImage'}`,
      );
    }
    y += item.h;
  });

  if (drawnCount === 0) {
    return { dataUrl: null, drawnCount: 0, warnings };
  }

  const dataUrl = out.toDataURL('image/png');
  return { dataUrl, drawnCount, warnings };
}

/**
 * Composites one or more Lightweight Charts canvases (price, volume, RSI)
 * into a single dark institutional PNG data URL with a crisp header bar.
 */
export function captureCompositeChartPng(params: {
  title: string;
  subtitle: string;
  canvases: Array<{ canvas: HTMLCanvasElement; label?: string }>;
}): ChartSnapshotResult {
  const { title, subtitle, canvases } = params;
  try {
    const valid = canvases.filter(
      (item) => item.canvas && item.canvas.width >= 20 && item.canvas.height >= 20,
    );
    if (valid.length === 0) {
      return { png: null, error: 'El gráfico aún no tiene lienzos disponibles para capturar.' };
    }

    let attempt = renderCompositeToCanvas({ title, subtitle, valid, maxWidth: 1180 });
    const warnings = [...attempt.warnings];

    if (!attempt.dataUrl || !attempt.dataUrl.startsWith('data:image/png;base64,')) {
      return {
        png: null,
        warnings: warnings.length > 0 ? warnings : undefined,
        error: warnings[0] || 'El navegador no generó un PNG válido.',
      };
    }

    // Automatic downscale retry if HiDPI canvas produces a PNG exceeding Discord/server budget
    if (attempt.dataUrl.length > MAX_PNG_DATA_URL_LEN) {
      const scaledMaxW = Math.max(640, Math.round(1180 * 0.7));
      warnings.push('PNG grande detectado: reescalado automático al 70%.');
      attempt = renderCompositeToCanvas({ title, subtitle, valid, maxWidth: scaledMaxW });
      if (!attempt.dataUrl || !attempt.dataUrl.startsWith('data:image/png;base64,')) {
        return {
          png: null,
          warnings,
          error: 'No se pudo reescalar la captura PNG para cumplir el límite de tamaño.',
        };
      }
    }

    if (attempt.dataUrl.length > MAX_PNG_DATA_URL_LEN) {
      return {
        png: null,
        warnings,
        error: 'La captura PNG excede el tamaño máximo permitido (~2.9 MB).',
      };
    }

    return {
      png: attempt.dataUrl,
      bytes: estimatePngBytes(attempt.dataUrl),
      origin: 'canvas',
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  } catch (err) {
    return {
      png: null,
      error: err instanceof Error ? err.message : 'Fallo al capturar imagen del gráfico.',
    };
  }
}

/**
 * Offscreen fallback chart renderer used when MtfChartCard is not mounted
 * (for example, auto-alerts firing while viewing Terminal/AI/Backtest tabs).
 */
export function renderChartSnapshotPng(params: {
  title: string;
  subtitle: string;
  candles: Candle[];
  smc: SmcAnalysis;
  quant: QuantitativeOverlay;
  kairosLevels: KairosDailyLevels | null;
}): ChartSnapshotResult {
  const { title, subtitle, candles, smc, quant, kairosLevels } = params;
  try {
    const visible = candles
      .slice(-90)
      .filter(
        (c) =>
          Number.isFinite(c.open) &&
          Number.isFinite(c.high) &&
          Number.isFinite(c.low) &&
          Number.isFinite(c.close),
      );
    if (visible.length < 5) {
      return { png: null, error: 'No hay suficientes velas válidas para generar captura del gráfico.' };
    }

    const W = 960;
    const H = 560;
    const padL = 18;
    const padR = 82;
    const headerH = 52;
    const priceTop = headerH + 10;
    const priceH = 290;
    const volTop = priceTop + priceH + 22;
    const volH = 74;
    const rsiTop = volTop + volH + 22;
    const rsiH = 76;
    const plotW = W - padL - padR;

    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return { png: null, error: 'No se pudo inicializar el canvas de respaldo.' };
    }

    // Background
    ctx.fillStyle = '#07080D';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#0E1118';
    ctx.fillRect(padL, priceTop, plotW, priceH);
    ctx.fillRect(padL, volTop, plotW, volH);
    ctx.fillRect(padL, rsiTop, plotW, rsiH);

    // Header
    ctx.fillStyle = '#F1F5F9';
    ctx.font = 'bold 15px system-ui, -apple-system, sans-serif';
    ctx.fillText(title, padL, 24);
    ctx.fillStyle = '#94A3B8';
    ctx.font = '11px ui-monospace, SFMono-Regular, monospace';
    ctx.fillText(subtitle, padL, 41);

    // Price range via reduce to avoid stack overflow or NaN propagation
    let minP = visible.reduce((m, c) => Math.min(m, c.low), visible[0].low);
    let maxP = visible.reduce((m, c) => Math.max(m, c.high), visible[0].high);
    if (!Number.isFinite(minP) || !Number.isFinite(maxP)) {
      return { png: null, error: 'Rango de precios inválido en velas para el snapshot.' };
    }
    const span = Math.max(maxP - minP, Math.abs(maxP) * 0.002, 0.0001);
    minP -= span * 0.1;
    maxP += span * 0.1;
    const pSpan = maxP - minP;
    const yForPrice = (p: number) => priceTop + ((maxP - p) / pSpan) * priceH;
    const stepX = plotW / visible.length;
    const bodyW = Math.max(2, Math.floor(stepX * 0.62));
    const fmtP = (p: number) =>
      p >= 100
        ? p.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
        : p.toFixed(3);

    // Grid lines
    ctx.strokeStyle = 'rgba(148,163,184,0.08)';
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i += 1) {
      const yy = priceTop + (priceH / 4) * i;
      ctx.beginPath();
      ctx.moveTo(padL, yy);
      ctx.lineTo(padL + plotW, yy);
      ctx.stroke();
      const val = maxP - (pSpan / 4) * i;
      ctx.fillStyle = '#64748B';
      ctx.font = '10px ui-monospace, SFMono-Regular, monospace';
      ctx.fillText(fmtP(val), padL + plotW + 6, yy + 3);
    }

    // Horizontal levels: EQH/EQL + Kairos
    const drawLevel = (price: number | null, color: string, label: string, dash: number[]) => {
      if (price === null || !Number.isFinite(price)) return;
      if (price < minP || price > maxP) return;
      const yy = yForPrice(price);
      ctx.save();
      ctx.strokeStyle = color;
      ctx.setLineDash(dash);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, yy);
      ctx.lineTo(padL + plotW, yy);
      ctx.stroke();
      ctx.restore();
      ctx.fillStyle = color;
      ctx.font = 'bold 10px ui-monospace, SFMono-Regular, monospace';
      ctx.fillText(`${label} ${fmtP(price)}`, padL + 6, Math.max(priceTop + 11, yy - 3));
    };

    for (const lvl of smc.liquidity.slice(0, 3)) {
      drawLevel(lvl.price, lvl.swept ? 'rgba(245,158,11,0.45)' : '#F59E0B', lvl.type, [4, 4]);
    }
    if (kairosLevels) {
      drawLevel(kairosLevels.dailyOpen, '#00E5FF', 'D.O', []);
      drawLevel(kairosLevels.asiaHigh, '#00F5D4', 'AH', [5, 3]);
      drawLevel(kairosLevels.asiaLow, '#FF2E88', 'AL', [5, 3]);
      drawLevel(kairosLevels.asiaMidline, 'rgba(148,163,184,0.85)', 'AML', [2, 3]);
    }

    // Candles
    visible.forEach((c, i) => {
      const cx = padL + i * stepX + stepX / 2;
      const up = c.close >= c.open;
      const color = up ? '#00F5D4' : '#FF2E88';
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(cx, yForPrice(c.high));
      ctx.lineTo(cx, yForPrice(c.low));
      ctx.stroke();

      const topY = yForPrice(Math.max(c.open, c.close));
      const botY = yForPrice(Math.min(c.open, c.close));
      ctx.fillStyle = color;
      ctx.fillRect(cx - bodyW / 2, topY, bodyW, Math.max(1.5, botY - topY));
    });

    // Volume section
    ctx.fillStyle = '#94A3B8';
    ctx.font = '10px ui-monospace, SFMono-Regular, monospace';
    const rvolSafe = Number.isFinite(quant.currentRvol) ? quant.currentRvol : 1;
    const rsiSafe = Number.isFinite(quant.currentRsi) ? quant.currentRsi : 50;
    ctx.fillText(
      `Volumen / RVOL ${rvolSafe.toFixed(2)}x · Compra ${quant.avgBuyRatioPct}% / Venta ${quant.avgSellRatioPct}%`,
      padL,
      volTop - 6,
    );
    const volVisible = quant.volumeSeries.slice(-visible.length);
    const maxV = volVisible.reduce((m, v) => (Number.isFinite(v.volume) ? Math.max(m, v.volume) : m), 1);
    volVisible.forEach((v, i) => {
      const volVal = Number.isFinite(v.volume) && v.volume > 0 ? v.volume : 0;
      const cx = padL + i * stepX + stepX / 2;
      const h = (volVal / maxV) * (volH - 6);
      ctx.fillStyle = v.isSpike
        ? v.deltaSign === 'buy'
          ? 'rgba(0,245,212,0.92)'
          : 'rgba(255,46,136,0.92)'
        : v.deltaSign === 'buy'
          ? 'rgba(0,245,212,0.34)'
          : 'rgba(255,46,136,0.34)';
      ctx.fillRect(cx - bodyW / 2, volTop + volH - h, bodyW, Math.max(1, h));
    });

    // RSI(14) section
    ctx.fillStyle = '#94A3B8';
    ctx.font = '10px ui-monospace, SFMono-Regular, monospace';
    ctx.fillText(`RSI(14) Wilder: ${rsiSafe.toFixed(1)}`, padL, rsiTop - 6);
    const yForRsi = (r: number) => rsiTop + ((100 - Math.max(0, Math.min(100, r))) / 100) * rsiH;
    [70, 30].forEach((lvl) => {
      const yy = yForRsi(lvl);
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = lvl === 70 ? 'rgba(255,46,136,0.5)' : 'rgba(0,245,212,0.5)';
      ctx.beginPath();
      ctx.moveTo(padL, yy);
      ctx.lineTo(padL + plotW, yy);
      ctx.stroke();
      ctx.restore();
      ctx.fillStyle = '#64748B';
      ctx.fillText(String(lvl), padL + plotW + 6, yy + 3);
    });

    const rsiMap = new Map(
      quant.rsiSeries.filter((r) => Number.isFinite(r.value)).map((r) => [r.time, r.value]),
    );
    ctx.strokeStyle = '#00E5FF';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    let started = false;
    visible.forEach((c, i) => {
      const val = rsiMap.get(c.time);
      if (val === undefined) return;
      const cx = padL + i * stepX + stepX / 2;
      const yy = yForRsi(val);
      if (!started) {
        ctx.moveTo(cx, yy);
        started = true;
      } else {
        ctx.lineTo(cx, yy);
      }
    });
    ctx.stroke();

    // Borders
    ctx.strokeStyle = '#1E293B';
    ctx.lineWidth = 1;
    ctx.strokeRect(padL + 0.5, priceTop + 0.5, plotW - 1, priceH - 1);
    ctx.strokeRect(padL + 0.5, volTop + 0.5, plotW - 1, volH - 1);
    ctx.strokeRect(padL + 0.5, rsiTop + 0.5, plotW - 1, rsiH - 1);

    const dataUrl = canvas.toDataURL('image/png');
    if (!dataUrl.startsWith('data:image/png;base64,')) {
      return { png: null, error: 'El navegador no generó un PNG de respaldo válido.' };
    }
    if (dataUrl.length > MAX_PNG_DATA_URL_LEN) {
      return { png: null, error: 'La captura PNG de respaldo excede el tamaño máximo.' };
    }
    return { png: dataUrl, bytes: estimatePngBytes(dataUrl), origin: 'offscreen' };
  } catch (err) {
    return {
      png: null,
      error: err instanceof Error ? err.message : 'Fallo al renderizar la captura PNG.',
    };
  }
}
