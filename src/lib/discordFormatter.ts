import type {
  BacktestResult,
  Candle,
  CapitalRiskSummary,
  CapitalRiskUnit,
  DerivSymbol,
  DxyMacroFilter,
  EntryConfirmationRecord,
  IctContextSnapshot,
  KairosAnalysis,
  MtfVerdict,
  OrderBookCompactSummary,
  QuantitativeOverlay,
  SessionInfo,
  SmcAnalysis,
  Timeframe,
  ZoneConfirmation,
} from '../types/market';
export { formatKairosDiscordAlert } from './kairosAlerts.ts';

function formatEmbedLevel(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return value.toLocaleString('en-US', {
    minimumFractionDigits: value >= 100 ? 2 : 4,
    maximumFractionDigits: value >= 100 ? 2 : 4,
  });
}

function formatCvdDivLabel(div: EntryConfirmationRecord['cvdDivergence']): string {
  if (div === 'bullish_absorption') return 'absorción alcista';
  if (div === 'bearish_absorption') return 'absorción bajista';
  return 'neutral';
}

export interface MeridianSignalEmbed {
  title: string;
  color: number;
  description: string;
  fields: Array<{ name: string; value: string; inline: boolean }>;
  footerText: string;
  text: string;
  modeGuard: string;
}

/**
 * Exact Meridian SMC Discord embed format for alerts, /ultima-entrada, and manual triggers.
 * Always keeps numeric levels visible even when Gemini adds a short reading below.
 */
export function buildMeridianSignalEmbed(
  signal: EntryConfirmationRecord,
  options?: { isBacktest?: boolean; aiNote?: string | null },
): MeridianSignalEmbed {
  const tfUpper = signal.tf.toUpperCase();
  const title = `[MERIDIAN SMC] ${signal.symbol.toUpperCase()} ${tfUpper} — ${signal.side} (${signal.state})`;

  const color =
    signal.state === 'INVALIDADA'
      ? 0x64748b // gris
      : signal.state === 'CANDIDATA_A_VERIFICAR' || signal.state === 'RETEST_ZONA'
        ? 0xf59e0b // ámbar
        : signal.side === 'LONG'
          ? 0x10b981 // verde alcista confirmada/ejecutada
          : 0xf43f5e; // rojo bajista confirmada/ejecutada

  const modeGuard = options?.isBacktest
    ? 'BACKTEST — AUTO_SEND_BLOCKED'
    : signal.isSimulated || signal.feedMode === 'SIMULATED'
      ? 'SIMULATED — AUTO_SEND_BLOCKED'
      : signal.feedMode;

  const entryValue =
    signal.entryPrice !== null && Number.isFinite(signal.entryPrice)
      ? `$${formatEmbedLevel(signal.entryPrice)}`
      : `Rango: ${formatEmbedLevel(signal.zoneLow)} - ${formatEmbedLevel(signal.zoneHigh)}`;

  const cvdSign = signal.cvdDelta > 0 ? '+' : '';
  const obiText =
    signal.obi !== null && Number.isFinite(signal.obi)
      ? `${signal.obi > 0 ? '+' : ''}${signal.obi.toFixed(3)}`
      : 'N/D';

  const fields: Array<{ name: string; value: string; inline: boolean }> = [
    { name: 'Entrada', value: entryValue, inline: true },
    {
      name: 'Zona de retesteo',
      value: `${signal.retestZone} (${signal.retestCondition})`.slice(0, 480),
      inline: true,
    },
    {
      name: 'Invalidación (SL)',
      value: `$${formatEmbedLevel(signal.invalidationPrice)}`,
      inline: true,
    },
    {
      name: 'Objetivos (TP)',
      value: `TP1: $${formatEmbedLevel(signal.tp1)} | TP2: $${formatEmbedLevel(signal.tp2)}`,
      inline: true,
    },
    {
      name: 'Flujo (CVD / OBI)',
      value: `CVD: ${cvdSign}${signal.cvdDelta.toFixed(2)} (${formatCvdDivLabel(signal.cvdDivergence)}) | OBI: ${obiText}`,
      inline: true,
    },
    {
      name: 'Contexto HTF/SMC',
      value: `${signal.htfBias.toUpperCase()} · ${signal.smcPhase}`.slice(0, 480),
      inline: true,
    },
    {
      name: 'Modo / Guardia',
      value: modeGuard,
      inline: false,
    },
  ];

  const shortTimestamp = signal.timestampUtc
    ? signal.timestampUtc.replace('T', ' ').slice(0, 19) + ' UTC'
    : new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
  const footerText = `ID: ${signal.id} · ${shortTimestamp} · IA: ${signal.aiStatus}`;

  const aiReading = (options?.aiNote ?? signal.aiNote ?? '').trim();
  const baseLine = `Motivo técnico: ${signal.reason}`;
  const description = aiReading
    ? `${baseLine}\n\nLectura IA: ${aiReading.slice(0, 600)}`
    : baseLine;

  const text = [
    `**${title}**`,
    ...fields.map((f) => `${f.name}: ${f.value}`),
    description,
    footerText,
  ].join('\n');

  return {
    title,
    color,
    description,
    fields,
    footerText,
    text,
    modeGuard,
  };
}

export function formatPrice(value: number, decimals = 2): string {
  if (!Number.isFinite(value)) return '—';
  return value.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

export function buildAiAnalysisContext(params: {
  timeframe: Timeframe;
  btcCandles: Candle[];
  btcSource: string;
  dxySource: string;
  session: SessionInfo;
  smc: SmcAnalysis;
  dxyFilter: DxyMacroFilter;
  backtest: BacktestResult;
}): Record<string, unknown> {
  const { timeframe, btcCandles, btcSource, dxySource, session, smc, dxyFilter, backtest } = params;
  const lastCandle = btcCandles[btcCandles.length - 1];
  const recentHigh = btcCandles.length > 0 ? Math.max(...btcCandles.slice(-40).map((c) => c.high)) : 0;
  const recentLow = btcCandles.length > 0 ? Math.min(...btcCandles.slice(-40).map((c) => c.low)) : 0;

  return {
    par: 'BTCUSDT',
    timeframe,
    fuenteDatos: { btc: btcSource, dxy: dxySource },
    precioActual: lastCandle?.close ?? 0,
    rangoReciente40Velas: {
      maximo: Number(recentHigh.toFixed(2)),
      minimo: Number(recentLow.toFixed(2)),
    },
    atr14: smc.atr,
    sesionUtc: {
      nombre: session.name,
      ventana: session.windowUtc,
      enKillzone: session.isKillzone,
      etiquetaKillzone: session.killzoneLabel,
      horaUtc: session.utcTimeString,
    },
    estructuraSMC: {
      sesgo: smc.bias,
      ultimoEvento: smc.lastStructure
        ? {
            tipo: smc.lastStructure.kind,
            direccion: smc.lastStructure.direction,
            nivel: smc.lastStructure.price,
          }
        : null,
      ultimosEventos: smc.structure.slice(-4).map((e) => ({
        tipo: e.kind,
        direccion: e.direction,
        nivel: e.price,
      })),
    },
    liquidez: {
      eqh: smc.liquidity
        .filter((l) => l.type === 'EQH')
        .slice(0, 3)
        .map((l) => ({ precio: l.price, toques: l.touches, barrida: l.swept })),
      eql: smc.liquidity
        .filter((l) => l.type === 'EQL')
        .slice(0, 3)
        .map((l) => ({ precio: l.price, toques: l.touches, barrida: l.swept })),
    },
    fvgsActivos: smc.fvgs
      .filter((f) => f.mitigation !== 'mitigated')
      .slice(-5)
      .map((f) => ({
        direccion: f.direction,
        techo: f.top,
        equilibrio50: f.midpoint,
        piso: f.bottom,
        tamañoPct: f.sizePct,
        estado: f.mitigation,
      })),
    orderBlocksVigentes: smc.orderBlocks
      .filter((ob) => !ob.mitigated)
      .slice(-4)
      .map((ob) => ({
        direccion: ob.direction,
        techo: ob.top,
        piso: ob.bottom,
        impulsoPct: ob.impulsePct,
      })),
    filtroMacroDXY: {
      precioDxy: dxyFilter.dxyPrice,
      cambioDxyPct: dxyFilter.dxyChangePct,
      cambioBtcPct: dxyFilter.btcChangePct,
      correlacionPearson: dxyFilter.correlation,
      estado: dxyFilter.label,
      resumen: dxyFilter.summary,
    },
    backtestFvg: {
      modo: backtest.mode,
      rrObjetivo: `1:${backtest.rr}`,
      modoEntrada: backtest.entryMode === 'midpoint' ? '50% CE' : 'Borde proximal',
      soloTendencia: backtest.trendOnly,
      filtroSesion: backtest.sessionFilter,
      wins: backtest.wins,
      losses: backtest.losses,
      open: backtest.open,
      winRatePct: backtest.winRate,
      netoR: backtest.netR,
      expectancyR: backtest.expectancyR,
      maxDrawdownR: backtest.maxDrawdownR,
      profitFactor: backtest.profitFactor,
    },
  };
}

export function buildMtfAiContext(params: {
  symbol: DerivSymbol;
  execInterval?: '1m' | '3m';
  m5Source: string;
  m1Source: string;
  m5Candles: Candle[];
  m1Candles: Candle[];
  m5Smc: SmcAnalysis;
  m1Smc: SmcAnalysis;
  m5Quant: QuantitativeOverlay;
  m1Quant: QuantitativeOverlay;
  zones: ZoneConfirmation[];
  verdict: MtfVerdict;
  kairos?: KairosAnalysis;
  session: SessionInfo;
}): Record<string, unknown> {
  const {
    symbol,
    execInterval = '1m',
    m5Source,
    m1Source,
    m5Candles,
    m1Candles,
    m5Smc,
    m1Smc,
    m5Quant,
    m1Quant,
    zones,
    verdict,
    kairos,
    session,
  } = params;

  const lastM1Price = m1Candles[m1Candles.length - 1]?.close ?? 0;
  const lastM5Price = m5Candles[m5Candles.length - 1]?.close ?? 0;

  return {
    activo: symbol,
    motorEjecucion: `${execInterval.toUpperCase()} (respaldo M5)`,
    fuentes: { m5: m5Source, ejecucion: m1Source },
    sesionUtc: {
      nombre: session.name,
      ventana: session.windowUtc,
      enKillzone: session.isKillzone,
      etiquetaKillzone: session.killzoneLabel,
      horaUtc: session.utcTimeString,
    },
    precioActualEjecucion: lastM1Price,
    precioActualM5: lastM5Price,
    veredictoMultitemporal: verdict,
    kairos: kairos
      ? {
          semaforoEstado: kairos.alertState,
          accionCorta: kairos.actionShort,
          nivelesCicloDiario: kairos.levels,
          pautaAsia: kairos.asiaPattern,
          escenario: kairos.scenario,
          notaEscenario: kairos.scenarioNote,
          inducementDominante: kairos.dominantInducementTier,
          inducementsActivos: kairos.inducements.slice(0, 6),
          bloqueoHtf: kairos.htfBlocked,
          razonBloqueoHtf: kairos.htfBlockReason,
          timingPullbackOk: kairos.pullbackTimingOk,
          notaTiming: kairos.pullbackTimingNote,
          vector: kairos.vector,
          gatilloAlCierre: kairos.trigger,
        }
      : null,
    estructuraM5Principal: {
      sesgo: m5Smc.bias,
      atr14: m5Smc.atr,
      ultimoEvento: m5Smc.lastStructure,
      orderBlocksVigentes: m5Smc.orderBlocks
        .filter((o) => !o.mitigated)
        .slice(-3)
        .map((o) => ({ direccion: o.direction, piso: o.bottom, techo: o.top, impulsoPct: o.impulsePct })),
      liquidez: m5Smc.liquidity.slice(0, 4).map((l) => ({ tipo: l.type, precio: l.price, barrida: l.swept })),
      rsi14: m5Quant.currentRsi,
      rvolActual: m5Quant.currentRvol,
      picosVolumenRecientes: m5Quant.recentSpikes,
      luchaCompradorVendedorPct: { compra: m5Quant.avgBuyRatioPct, venta: m5Quant.avgSellRatioPct },
      ultimaDivergenciaRsi: m5Quant.lastDivergence,
    },
    ejecucionM1Deriv: {
      sesgo: m1Smc.bias,
      atr14: m1Smc.atr,
      ultimoEvento: m1Smc.lastStructure,
      orderBlocksVigentes: m1Smc.orderBlocks
        .filter((o) => !o.mitigated)
        .slice(-3)
        .map((o) => ({ direccion: o.direction, piso: o.bottom, techo: o.top, impulsoPct: o.impulsePct })),
      liquidez: m1Smc.liquidity.slice(0, 4).map((l) => ({ tipo: l.type, precio: l.price, barrida: l.swept })),
      rsi14: m1Quant.currentRsi,
      rvolActual: m1Quant.currentRvol,
      picosVolumenRecientes: m1Quant.recentSpikes,
      luchaCompradorVendedorPct: { compra: m1Quant.avgBuyRatioPct, venta: m1Quant.avgSellRatioPct },
      ultimaDivergenciaRsi: m1Quant.lastDivergence,
    },
    validacionZonas: zones.map((z) => ({
      tf: z.timeframe,
      tipo: z.zoneType,
      rango: z.priceRangeLabel,
      rvol: z.rvol,
      luchaCompraVentaPct: `${z.buyPct}/${z.sellPct}`,
      divergenciaRsi: z.divergenceLabel,
      estado: z.verdict,
      diagnostico: z.reason,
    })),
  };
}

export function buildDiscordSummary(params: {
  timeframe: Timeframe;
  btcPrice: number;
  session: SessionInfo;
  smc: SmcAnalysis;
  dxyFilter: DxyMacroFilter;
  backtest: BacktestResult;
  aiReport?: string;
  sourceLabel?: string;
}): {
  text: string;
  fields: Array<{ name: string; value: string; inline?: boolean }>;
  color: number;
} {
  const { timeframe, btcPrice, session, smc, dxyFilter, backtest, aiReport, sourceLabel } = params;

  const eqh = smc.liquidity.find((l) => l.type === 'EQH' && !l.swept);
  const eql = smc.liquidity.find((l) => l.type === 'EQL' && !l.swept);
  const activeFvgs = smc.fvgs.filter((f) => f.mitigation !== 'mitigated').slice(-2);

  const fields: Array<{ name: string; value: string; inline?: boolean }> = [
    { name: 'BTCUSDT', value: `$${formatPrice(btcPrice)} (${timeframe})`, inline: true },
    {
      name: 'Sesión UTC',
      value: `${session.shortName}${session.isKillzone ? ` · ${session.killzoneLabel ?? 'Killzone'}` : ''}`,
      inline: true,
    },
    {
      name: 'Estructura SMC',
      value: `${smc.bias.toUpperCase()}${smc.lastStructure ? ` (${smc.lastStructure.kind} ${smc.lastStructure.direction === 'bullish' ? '↑' : '↓'})` : ''}`,
      inline: true,
    },
    {
      name: 'DXY (DX-Y.NYB)',
      value: `${dxyFilter.dxyPrice.toFixed(2)} (${dxyFilter.dxyChangePct >= 0 ? '+' : ''}${dxyFilter.dxyChangePct}%) · r=${dxyFilter.correlation}`,
      inline: true,
    },
    {
      name: 'Filtro Macro',
      value: dxyFilter.label,
      inline: true,
    },
    {
      name: `Backtest FVG (1:${backtest.rr})`,
      value: `${backtest.wins}W / ${backtest.losses}L / ${backtest.open}O · ${backtest.winRate}% (${backtest.netR >= 0 ? '+' : ''}${backtest.netR}R)`,
      inline: true,
    },
    {
      name: 'Liquidez Clave',
      value: `EQH: ${eqh ? `$${formatPrice(eqh.price)}` : 'N/A'} | EQL: ${eql ? `$${formatPrice(eql.price)}` : 'N/A'}`,
      inline: false,
    },
  ];

  if (activeFvgs.length > 0) {
    fields.push({
      name: 'FVG Activos',
      value: activeFvgs
        .map(
          (f) =>
            `${f.direction === 'bullish' ? 'Alcista' : 'Bajista'}: $${formatPrice(f.bottom)} – $${formatPrice(f.top)} (CE $${formatPrice(f.midpoint)})`,
        )
        .join('\n'),
      inline: false,
    });
  }

  const headerLines = [
    `**Meridian SMC — BTCUSDT (${timeframe}) · ${session.utcTimeString}**`,
    `Precio: $${formatPrice(btcPrice)} | Sesgo: ${smc.bias.toUpperCase()} | Sesión: ${session.shortName}${session.isKillzone ? ` (${session.killzoneLabel ?? 'Killzone'})` : ''}`,
    `DXY: ${dxyFilter.dxyPrice.toFixed(2)} (${dxyFilter.label}, corr ${dxyFilter.correlation})`,
    `Liquidez -> EQH: ${eqh ? `$${formatPrice(eqh.price)}` : 'N/A'} · EQL: ${eql ? `$${formatPrice(eql.price)}` : 'N/A'}`,
    `Backtest FVG 1:${backtest.rr} -> ${backtest.wins}W / ${backtest.losses}L / ${backtest.open}O | WR ${backtest.winRate}% | Neto ${backtest.netR >= 0 ? '+' : ''}${backtest.netR}R`,
  ];

  if (sourceLabel) {
    headerLines.push(`Fuente: ${sourceLabel}`);
  }

  const text = aiReport
    ? `${headerLines.join('\n')}\n\n${aiReport}`
    : `${headerLines.join('\n')}\n\n${dxyFilter.summary}`;

  const color =
    smc.bias === 'alcista' ? 0x10b981 : smc.bias === 'bajista' ? 0xf43f5e : 0xf59e0b;

  return { text, fields, color };
}

/**
 * Compact JSON payload for the dedicated automatic watcher AI reviewer.
 * Contains strictly summarized Kairos, RSI/volume, and ICT context labels — no raw ticks or secrets.
 */
export function buildWatcherAiPayload(params: {
  pair: string;
  execInterval: '1m' | '3m';
  sourceLabel: string;
  session: SessionInfo;
  kairos: KairosAnalysis;
  execQuant: QuantitativeOverlay;
  m5Bias: 'alcista' | 'bajista' | 'rango';
  ictContext: IctContextSnapshot;
  lastPrice: number;
  orderBook?: OrderBookCompactSummary | null;
}): Record<string, unknown> {
  const {
    pair,
    execInterval,
    sourceLabel,
    session,
    kairos,
    execQuant,
    m5Bias,
    ictContext,
    lastPrice,
    orderBook,
  } = params;
  const topInd = kairos.inducements[0] ?? null;

  return {
    par: pair,
    temporalidad: `${execInterval.toUpperCase()} (respaldo M5)`,
    fuente: sourceLabel,
    precioCierre: Number(lastPrice.toFixed(2)),
    velaCerradaUtc: kairos.lastClosedCandleTime
      ? new Date(kairos.lastClosedCandleTime * 1000).toISOString()
      : null,
    sesion: {
      nombre: session.shortName,
      enKillzone: session.isKillzone,
      ventanaUtc: session.windowUtc,
      etiqueta: session.killzoneLabel,
    },
    estadoKairos: kairos.alertState,
    respaldoM5: m5Bias,
    pautaAsia: kairos.asiaPattern,
    escenario: kairos.scenario,
    niveles: {
      ah: kairos.levels.asiaHigh,
      al: kairos.levels.asiaLow,
      aml: kairos.levels.asiaMidline,
      dailyOpen: kairos.levels.dailyOpen,
      pdh: kairos.levels.pdh,
      pdl: kairos.levels.pdl,
    },
    inducement: {
      jerarquiaDominante: kairos.dominantInducementTier,
      formacion: topInd?.formation ?? null,
      etiqueta: topInd?.label ?? null,
      direccion: topInd?.direction ?? null,
      bloqueoHtf: kairos.htfBlocked,
      motivoBloqueoHtf: kairos.htfBlockReason,
    },
    timingPullback: {
      ok: kairos.pullbackTimingOk,
      nota: kairos.pullbackTimingNote,
    },
    vector: {
      detectado: kairos.vector.detected,
      direccion: kairos.vector.direction,
      priorizarS2d: Boolean(kairos.vector.prioritizeS2d),
      maxRvol: kairos.vector.maxRvol,
    },
    gatillo: {
      tipo: kairos.trigger.kind,
      direccion: kairos.trigger.direction,
      confirmado: kairos.trigger.confirmed,
      poi: kairos.trigger.poiLabel,
      detalle: kairos.trigger.detail,
    },
    rsi: {
      valor: Number(execQuant.currentRsi.toFixed(1)),
      divergencia: execQuant.lastDivergence
        ? {
            tipo: execQuant.lastDivergence.kind,
            rsi: execQuant.lastDivergence.rsi,
          }
        : null,
    },
    volumenRelativo: {
      rvolActual: Number(execQuant.currentRvol.toFixed(2)),
      picosRecientes: execQuant.recentSpikes,
      compraPct: execQuant.avgBuyRatioPct,
      ventaPct: execQuant.avgSellRatioPct,
    },
    ictContext: {
      pdZone: ictContext.pdZone,
      pdPct: ictContext.pdPct,
      cisd: ictContext.cisd,
      ifvg: ictContext.ifvg,
      lrlr: ictContext.lrlr,
      macro: ictContext.macro,
      dataHigh: ictContext.dataHigh,
      dataLow: ictContext.dataLow,
      smtNote: ictContext.smtNote,
    },
    libroOrdenesBtc: orderBook
      ? {
          fuente: orderBook.market === 'futures' ? 'Futuros USDⓈ-M' : 'Spot',
          estado: orderBook.status,
          spreadUsd: orderBook.spreadUsd,
          spreadBps: orderBook.spreadBps,
          imbalance05Pct: orderBook.imbalance05Pct,
          imbalance10Pct: orderBook.imbalance10Pct,
          murallaArriba: orderBook.nearestWallAbove,
          murallaAbajo: orderBook.nearestWallBelow,
          delta1mNetoKUsd: orderBook.delta1mNetNotionalK,
          delta5mNetoKUsd: orderBook.delta5mNetNotionalK,
          delta1mCompraPct: orderBook.delta1mBuyPct,
          delta5mCompraPct: orderBook.delta5mBuyPct,
        }
      : null,
    accionTecnica: kairos.actionShort,
  };
}

export interface LocalMtfReportSection {
  id: string;
  title: string;
  lines: string[];
}

export interface LocalMtfReport {
  title: string;
  headline: string;
  biasSummary: string;
  report: string;
  sections: LocalMtfReportSection[];
  fields: Array<{ name: string; value: string; inline?: boolean }>;
  color: number;
  generatedAt: string;
}

function fmtOptLevel(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return value >= 100 ? formatPrice(value, 2) : formatPrice(value, 3);
}

/**
 * Deterministic internal M5/M1 engine report (zero AI dependency).
 * Calculates structure, active zones, validations, SMC/ICT context, biases, and action plan
 * while preserving the complete Discord webhook embed field format.
 */
export function buildLocalMtfReport(params: {
  symbol: DerivSymbol;
  execInterval: '1m' | '3m';
  m5Source: string;
  m1Source: string;
  m5Candles: Candle[];
  m1Candles: Candle[];
  m5Smc: SmcAnalysis;
  m1Smc: SmcAnalysis;
  m5Quant: QuantitativeOverlay;
  m1Quant: QuantitativeOverlay;
  zones: ZoneConfirmation[];
  verdict: MtfVerdict;
  kairos: KairosAnalysis;
  ictContext?: IctContextSnapshot | null;
  session: SessionInfo;
}): LocalMtfReport {
  const {
    symbol,
    execInterval,
    m5Source,
    m1Source,
    m5Candles,
    m1Candles,
    m5Smc,
    m1Smc,
    m5Quant,
    m1Quant,
    zones,
    verdict,
    kairos,
    ictContext,
    session,
  } = params;

  const execLabel = execInterval.toUpperCase();
  const lastExecPrice = m1Candles[m1Candles.length - 1]?.close ?? null;
  const lastM5Price = m5Candles[m5Candles.length - 1]?.close ?? null;

  const confirmedZones = zones.filter((z) => z.verdict === 'Confirmada');
  const watchZones = zones.filter((z) => z.verdict === 'En observación');
  const filteredZones = zones.filter((z) => z.verdict === 'Filtrada');

  const m5Obs = m5Smc.orderBlocks.filter((o) => !o.mitigated).slice(-2);
  const execObs = m1Smc.orderBlocks.filter((o) => !o.mitigated).slice(-2);
  const m5Fvgs = m5Smc.fvgs.filter((f) => f.mitigation !== 'mitigated').slice(-2);
  const execFvgs = m1Smc.fvgs.filter((f) => f.mitigation !== 'mitigated').slice(-2);
  const m5Eqh = m5Smc.liquidity.find((l) => l.type === 'EQH' && !l.swept);
  const m5Eql = m5Smc.liquidity.find((l) => l.type === 'EQL' && !l.swept);

  const alignedBiases =
    m5Smc.bias === m1Smc.bias && m5Smc.bias !== 'rango'
      ? `Alineados (${m5Smc.bias.toUpperCase()})`
      : `Divergentes (M5 ${m5Smc.bias.toUpperCase()} vs ${execLabel} ${m1Smc.bias.toUpperCase()})`;

  const cycleLines = [
    `Sesión: ${session.name} (${session.windowUtc}) · Killzone: ${session.isKillzone ? session.killzoneLabel ?? 'Activa' : 'No'} · Hora UTC: ${session.utcTimeString}`,
    `Pauta Asia: ${kairos.asiaPattern}${kairos.levels.asiaIsPreviousSession ? ' (sesión previa)' : ' (hoy)'} · Escenario: ${kairos.scenario}`,
    `Niveles: D.O ${fmtOptLevel(kairos.levels.dailyOpen)} · AH ${fmtOptLevel(kairos.levels.asiaHigh)}${kairos.levels.asiaHighSwept ? ' (barr.)' : ''} · AML ${fmtOptLevel(kairos.levels.asiaMidline)} · AL ${fmtOptLevel(kairos.levels.asiaLow)}${kairos.levels.asiaLowSwept ? ' (barr.)' : ''}`,
    `Referencias HTF: PDH ${fmtOptLevel(kairos.levels.pdh)} / PDL ${fmtOptLevel(kairos.levels.pdl)} · WH ${fmtOptLevel(kairos.levels.wh)} / WL ${fmtOptLevel(kairos.levels.wl)}`,
    `Nota de escenario: ${kairos.scenarioNote}`,
  ];

  const structureLines = [
    `Sesgos: ${alignedBiases} · Precio ${execLabel}: ${fmtOptLevel(lastExecPrice)} (M5: ${fmtOptLevel(lastM5Price)})`,
    `M5 (${m5Source}, ${m5Candles.length} velas): ${m5Smc.lastStructure ? `${m5Smc.lastStructure.kind} ${m5Smc.lastStructure.direction === 'bullish' ? 'Alcista ↑' : 'Bajista ↓'} @ ${fmtOptLevel(m5Smc.lastStructure.price)}` : 'Sin ruptura reciente'} · ATR14 ${fmtOptLevel(m5Smc.atr)} · EQH ${fmtOptLevel(m5Eqh?.price)} / EQL ${fmtOptLevel(m5Eql?.price)}`,
    `${execLabel} (${m1Source}, ${m1Candles.length} velas): ${m1Smc.lastStructure ? `${m1Smc.lastStructure.kind} ${m1Smc.lastStructure.direction === 'bullish' ? 'Alcista ↑' : 'Bajista ↓'} @ ${fmtOptLevel(m1Smc.lastStructure.price)}` : 'Sin ruptura reciente'} · ATR14 ${fmtOptLevel(m1Smc.atr)}`,
    `OB vigentes M5: ${m5Obs.length > 0 ? m5Obs.map((o) => `${o.direction === 'bullish' ? 'Demanda' : 'Oferta'} ${fmtOptLevel(o.bottom)}–${fmtOptLevel(o.top)}`).join(' | ') : 'Ninguno'}`,
    `OB vigentes ${execLabel}: ${execObs.length > 0 ? execObs.map((o) => `${o.direction === 'bullish' ? 'Demanda' : 'Oferta'} ${fmtOptLevel(o.bottom)}–${fmtOptLevel(o.top)}`).join(' | ') : 'Ninguno'}`,
    `FVG activos: M5 ${m5Fvgs.length} · ${execLabel} ${execFvgs.length}${execFvgs[0] ? ` (último ${execFvgs[0].direction === 'bullish' ? '+' : '-'} CE ${fmtOptLevel(execFvgs[0].midpoint)})` : ''}`,
  ];

  const zoneLines =
    zones.length === 0
      ? ['Sin Order Blocks ni pools EQH/EQL activos para validar en este corte.']
      : [
          `Resumen: ${confirmedZones.length} confirmada(s) · ${watchZones.length} en observación · ${filteredZones.length} filtrada(s) de ${zones.length} zonas evaluadas.`,
          ...zones.slice(0, 6).map(
            (z) =>
              `[${z.verdict}] ${z.timeframe} ${z.zoneType} (${z.priceRangeLabel}) · RVOL ${z.rvol.toFixed(2)}x · C/V ${z.buyPct}/${z.sellPct}% · ${z.divergenceLabel} — ${z.reason}`,
          ),
        ];

  const filtersLines = [
    `Inducement dominante: ${kairos.dominantInducementTier}${kairos.inducements[0]?.formation ? ` (${kairos.inducements[0].formation})` : ''} · Bloqueo HTF: ${kairos.htfBlocked ? `SÍ — ${kairos.htfBlockReason ?? 'en contra'}` : 'NO'}`,
    `Timing Pullback: ${kairos.pullbackTimingOk ? 'OK' : 'NO'} (${kairos.pullbackTimingNote})`,
    `Vector: ${kairos.vector.detected ? `Detectado (${kairos.vector.direction}, ${kairos.vector.consecutiveBars}v, RVOL máx ${kairos.vector.maxRvol.toFixed(2)}x${kairos.vector.prioritizeS2d ? ', priorizar S2D' : ''})` : 'No activo'}`,
    `Flujo cuantitativo M5: RSI ${m5Quant.currentRsi.toFixed(1)} · RVOL ${m5Quant.currentRvol.toFixed(2)}x · C/V ${m5Quant.avgBuyRatioPct}/${m5Quant.avgSellRatioPct}%${m5Quant.lastDivergence ? ` · DIV ${m5Quant.lastDivergence.kind === 'bullish' ? 'Alcista' : 'Bajista'}` : ''}`,
    `Flujo cuantitativo ${execLabel}: RSI ${m1Quant.currentRsi.toFixed(1)} · RVOL ${m1Quant.currentRvol.toFixed(2)}x · C/V ${m1Quant.avgBuyRatioPct}/${m1Quant.avgSellRatioPct}%${m1Quant.lastDivergence ? ` · DIV ${m1Quant.lastDivergence.kind === 'bullish' ? 'Alcista' : 'Bajista'}` : ''}`,
  ];

  const ictLines: string[] = [];
  if (ictContext) {
    ictLines.push(
      `Premium/Discount: ${ictContext.pdZone.toUpperCase()} (${Math.round(ictContext.pdPct)}%) · Equilibrio ${fmtOptLevel(ictContext.equilibrium)}`,
      `CISD: ${ictContext.cisd ? (ictContext.cisd === 'bullish' ? 'Alcista' : 'Bajista') : 'Sin señal'} · IFVG: ${ictContext.ifvg ? (ictContext.ifvg === 'bullish' ? 'Alcista' : 'Bajista') : 'Sin señal'} · LRLR: ${ictContext.lrlr.direction !== 'none' ? `${ictContext.lrlr.direction} (${ictContext.lrlr.count} swings → ${fmtOptLevel(ictContext.lrlr.targetPrice)})` : 'Sin secuencia'}`,
      `Ventana Macro: ${ictContext.macro.inCautionWindow ? `PRECAUCIÓN (${ictContext.macro.windowLabel ?? 'activa'})` : 'Despejada'} — ${ictContext.macro.detail}`,
      `SMT / Referencia: ${ictContext.smtNote}`,
    );
  } else {
    ictLines.push('Contexto ICT secundario aún no calculado para este corte.');
  }

  const invalidationHint =
    kairos.trigger.direction === 'long'
      ? `Invalidación bajo ${fmtOptLevel(kairos.levels.asiaLow ?? m5Eql?.price ?? m1Smc.lastStructure?.price)} o pérdida de demanda en ${execLabel}.`
      : kairos.trigger.direction === 'short'
        ? `Invalidación sobre ${fmtOptLevel(kairos.levels.asiaHigh ?? m5Eqh?.price ?? m1Smc.lastStructure?.price)} o quiebre de oferta en ${execLabel}.`
        : 'Sin dirección confirmada: esperar barrido de liquidez y cierre de vela con RVOL ≥ 1.5x.';

  const summaryLines = [
    `Semáforo Kairos: ${kairos.alertState} · Veredicto MTF: ${verdict.headline}`,
    `Gatillo: ${kairos.trigger.confirmed ? `${kairos.trigger.kind} (${kairos.trigger.direction.toUpperCase()}) en ${kairos.trigger.poiLabel}` : 'Esperando confirmación al cierre de vela'}`,
    `Plan de acción: ${kairos.actionShort} ${verdict.summary}`,
    `Regla de invalidación: ${invalidationHint}`,
  ];

  const sections: LocalMtfReportSection[] = [
    { id: 'cycle', title: '1. Ciclo Diario y Sesión UTC', lines: cycleLines },
    { id: 'structure', title: '2. Estructura, Liquidez y Sesgos M5 / ' + execLabel, lines: structureLines },
    { id: 'zones', title: '3. Validación de Zonas SMC', lines: zoneLines },
    { id: 'filters', title: '4. Filtros Anti-Trampa y Flujo Cuantitativo', lines: filtersLines },
    { id: 'ict', title: '5. Contexto ICT Secundario', lines: ictLines },
    { id: 'plan', title: '6. Resumen Operativo e Invalidación', lines: summaryLines },
  ];

  const report = [
    `# Análisis Interno M5 / ${execLabel} — ${symbol} [${kairos.alertState}]`,
    `Generado por el motor local Meridian SMC (sin depender de IA) · Fuentes: M5 ${m5Source} / ${execLabel} ${m1Source}`,
    '',
    ...sections.flatMap((sec) => [`## ${sec.title}`, ...sec.lines.map((l) => `- ${l}`), '']),
  ]
    .join('\n')
    .trim();

  const color =
    kairos.alertState === 'READY'
      ? 0x10b981
      : kairos.alertState === 'BLOCKED'
        ? 0xf43f5e
        : kairos.alertState === 'CAUTION'
          ? 0xf59e0b
          : 0x3b82f6;

  const fields: Array<{ name: string; value: string; inline?: boolean }> = [
    {
      name: 'Sesión / Pauta Asia',
      value: `${session.shortName}${session.isKillzone ? ' (KZ)' : ''} · ${kairos.asiaPattern}`,
      inline: true,
    },
    {
      name: 'Sesgos M5 / ' + execLabel,
      value: `${m5Smc.bias.toUpperCase()} / ${m1Smc.bias.toUpperCase()}`,
      inline: true,
    },
    {
      name: 'Semáforo / Veredicto',
      value: `${kairos.alertState} · ${verdict.headline}`,
      inline: true,
    },
    {
      name: 'Niveles (D.O / AH / AML / AL)',
      value: `D.O ${fmtOptLevel(kairos.levels.dailyOpen)} · AH ${fmtOptLevel(kairos.levels.asiaHigh)} · AML ${fmtOptLevel(kairos.levels.asiaMidline)} · AL ${fmtOptLevel(kairos.levels.asiaLow)}`,
      inline: false,
    },
    {
      name: 'Escenario & Anti-Trampa',
      value: `${kairos.scenario} · Ind: ${kairos.dominantInducementTier} · HTF: ${kairos.htfBlocked ? 'BLOQ' : 'OK'} · Timing: ${kairos.pullbackTimingOk ? 'OK' : 'NO'}`,
      inline: false,
    },
    {
      name: `Zonas (${confirmedZones.length} conf. / ${watchZones.length} obs. / ${filteredZones.length} filt.)`,
      value:
        zones.length > 0
          ? zones
              .slice(0, 3)
              .map((z) => `${z.timeframe} ${z.zoneType} ${z.priceRangeLabel} [${z.verdict}] · ${z.rvol.toFixed(2)}x`)
              .join('\n')
              .slice(0, 1000)
          : 'Sin zonas activas evaluadas.',
      inline: false,
    },
    {
      name: `RSI / RVOL (${execLabel})`,
      value: `RSI ${m1Quant.currentRsi.toFixed(1)} · RVOL ${m1Quant.currentRvol.toFixed(2)}x · C/V ${m1Quant.avgBuyRatioPct}/${m1Quant.avgSellRatioPct}%`,
      inline: true,
    },
    {
      name: 'Gatillo / Acción',
      value: `${kairos.trigger.confirmed ? `${kairos.trigger.kind} (${kairos.trigger.direction})` : 'Sin gatillo'} · ${kairos.actionShort}`.slice(0, 1000),
      inline: true,
    },
  ];

  if (ictContext) {
    fields.push({
      name: 'Contexto ICT',
      value: `P/D: ${ictContext.pdZone.toUpperCase()} (${Math.round(ictContext.pdPct)}%) · CISD: ${ictContext.cisd ?? '—'} · IFVG: ${ictContext.ifvg ?? '—'} · Macro: ${ictContext.macro.inCautionWindow ? 'Precaución' : 'OK'}`,
      inline: false,
    });
  }

  return {
    title: `[${kairos.alertState}] ${symbol} · ${execLabel} / M5 — Análisis Interno`,
    headline: verdict.headline,
    biasSummary: alignedBiases,
    report,
    sections,
    fields,
    color,
    generatedAt: new Date().toISOString(),
  };
}

export function buildCapitalRiskDiscordEmbed(params: {
  summary: CapitalRiskSummary;
  symbol: DerivSymbol;
  execInterval: '1m' | '3m';
  isSimulated: boolean;
  watcherLabel: string;
  unit?: CapitalRiskUnit;
}): MeridianSignalEmbed {
  const { summary, symbol, execInterval, isSimulated, watcherLabel, unit = 'USD' } = params;
  const netUsd = summary.equityUsd - summary.config.initialCapitalUsd;
  const fmtMoney = (n: number, signed = false) => {
    const abs = Math.abs(n).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    if (n < 0) return `-$${abs}`;
    if (signed && n > 0) return `+$${abs}`;
    return `$${abs}`;
  };
  const fmtPercent = (n: number, signed = false) => {
    const abs = Math.abs(n).toFixed(2);
    if (n < 0) return `-${abs}%`;
    if (signed && n > 0) return `+${abs}%`;
    return `${abs}%`;
  };

  const simTag = isSimulated ? ' · [SIMULATED]' : '';
  const title = `Capitalización & Riesgo · ${symbol} (${execInterval.toUpperCase()})${simTag}`;
  const color = netUsd > 0 ? 0x10b981 : netUsd < 0 ? 0xf43f5e : 0x3b82f6;

  const lastBar = summary.dailySeries[summary.dailySeries.length - 1];
  const dailySummaryLine = lastBar
    ? `Último día (${lastBar.dateUtc}): ${lastBar.trades} ops (${lastBar.wins}W/${lastBar.losses}L) · WR ${lastBar.winratePct.toFixed(1)}% · ${unit === 'USD' ? fmtMoney(lastBar.pnlUsd, true) : fmtPercent(lastBar.pnlPct, true)}`
    : 'Sin operaciones cerradas registradas en la serie diaria.';

  const description = [
    `**Equity:** ${fmtMoney(summary.equityUsd)} (${fmtPercent(summary.totalReturnPct, true)} / ${fmtMoney(netUsd, true)})`,
    `**Objetivo (Profit Target):** ${fmtMoney(summary.profitTargetUsd, true)} (+${summary.config.profitTargetPct.toFixed(1)}%) — Progreso **${summary.targetCompletionPct.toFixed(1)}%**`,
    `**Flujo operativo:** ${watcherLabel}`,
    dailySummaryLine,
  ].join('\n');

  const fields: Array<{ name: string; value: string; inline: boolean }> = [
    {
      name: 'Balance / UPL Flotante',
      value: `${fmtMoney(summary.balanceUsd)} · UPL ${fmtMoney(summary.uplUsd, true)} (${fmtPercent(summary.uplPct, true)})`,
      inline: true,
    },
    {
      name: 'Margin Level / Abiertas',
      value: `${summary.marginLevelPct !== null ? `${summary.marginLevelPct.toFixed(1)}%` : 'Sin exposición'} · ${summary.openPositionsCount} abierta(s)`,
      inline: true,
    },
    {
      name: 'Max Daily DD (vs Apertura Día)',
      value: `${fmtMoney(summary.maxDailyDrawdownUsd)} (${fmtPercent(summary.maxDailyDrawdownPct)}) / Lím. ${fmtPercent(summary.config.dailyDrawdownLimitPct)} · Inicio día: ${fmtMoney(summary.startingDayEquityUsd)}`,
      inline: false,
    },
    {
      name: 'Max Drawdown (vs HWM)',
      value: `${fmtMoney(summary.maxTotalDrawdownUsd)} (${fmtPercent(summary.maxTotalDrawdownPct)}) / Lím. ${fmtPercent(summary.config.maxDrawdownLimitPct)} · HWM: ${fmtMoney(summary.highWaterMarkUsd)}`,
      inline: false,
    },
    {
      name: 'Desglose de Operaciones',
      value: `Ganadas TP: ${summary.winsCount} (TP1 ${summary.tp1Count} / TP2 ${summary.tp2Count}) · Cerradas SL: ${summary.lossesCount} · Abiertas: ${summary.openPositionsCount} · Observación: ${summary.candidatesCount} · WR: ${summary.closedTradesCount > 0 ? `${summary.winratePct.toFixed(1)}%` : '0%'}`,
      inline: false,
    },
    {
      name: 'Fuente del Cálculo',
      value: summary.dataSourceLabel.slice(0, 240),
      inline: false,
    },
  ];

  return {
    title,
    color,
    description,
    fields,
    footerText: `Meridian SMC · Capital & Riesgo (${unit})${isSimulated ? ' · Feed Simulado' : ''} · Reporte estructurado vía webhook`,
    text: `${title}\n${description}`,
    modeGuard: isSimulated ? 'SIMULATED' : 'LIVE',
  };
}

