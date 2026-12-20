import type {
  KairosAlertState,
  KairosAnalysis,
  QuantitativeOverlay,
  SessionInfo,
  WatcherAiVerdict,
} from '../types/market';

export interface AlertDedupState {
  lastSentByKey: Record<
    string,
    { state: KairosAlertState; candleTime: number; sentAtMs: number; poiId: string }
  >;
}

const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes cooldown per candle/direction/POI
const MAX_FETCH_AGE_MS = 10 * 60 * 1000; // 10 minutes max age for fetchedAt
const VALID_TRIGGER_KINDS = new Set(['Cierre de Vela', 'Cierre de Zona', 'Transición']);

export function isBtcWatcherPair(pair: string): boolean {
  const clean = pair.trim().toUpperCase();
  return clean === 'CRYBTCUSD' || clean.includes('BTC');
}

export function isWatcherFeedFresh(
  fetchedAt?: string,
  closedCandleTime?: number | null,
  execInterval: '1m' | '3m' = '1m',
  nowMs: number = Date.now(),
): { ok: boolean; reason: string } {
  if (!fetchedAt) {
    return { ok: false, reason: 'Feed sin marca de actualización (fetchedAt ausente).' };
  }
  const fetchedMs = Date.parse(fetchedAt);
  if (!Number.isFinite(fetchedMs)) {
    return { ok: false, reason: 'Marca de tiempo del feed inválida.' };
  }
  const fetchAgeMs = nowMs - fetchedMs;
  if (fetchAgeMs > MAX_FETCH_AGE_MS) {
    const mins = Math.round(fetchAgeMs / 60_000);
    return { ok: false, reason: `Feed desactualizado (última lectura hace ${mins} min).` };
  }
  if (!closedCandleTime || !Number.isFinite(closedCandleTime)) {
    return { ok: false, reason: 'Sin vela cerrada válida para evaluar.' };
  }
  const maxCandleAgeSec = execInterval === '3m' ? 30 * 60 : 15 * 60;
  const candleAgeSec = Math.floor(nowMs / 1000) - closedCandleTime;
  if (candleAgeSec > maxCandleAgeSec) {
    const mins = Math.round(candleAgeSec / 60);
    return {
      ok: false,
      reason: `Última vela cerrada demasiado antigua (${mins} min) para ${execInterval.toUpperCase()}.`,
    };
  }
  return { ok: true, reason: 'Feed fresco y vela cerrada vigente.' };
}

export function isValidWatcherConfirmation(
  kairos: KairosAnalysis,
): { ok: boolean; reason: string } {
  if (kairos.htfBlocked) {
    return {
      ok: false,
      reason: kairos.htfBlockReason ?? 'Bloqueo HTF activo por inducement mayor en contra.',
    };
  }
  if (kairos.alertState !== 'READY') {
    return {
      ok: false,
      reason: `Semáforo en ${kairos.alertState}; el vigía solo escala a IA confirmaciones READY.`,
    };
  }
  if (!kairos.trigger.confirmed || !VALID_TRIGGER_KINDS.has(kairos.trigger.kind)) {
    return {
      ok: false,
      reason: 'Sin gatillo confirmado válido (Cierre de Vela / Cierre de Zona / Transición).',
    };
  }
  return { ok: true, reason: `Confirmación válida: ${kairos.trigger.kind} (${kairos.trigger.direction}).` };
}

function fmtLvl(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  const dec = v >= 100 ? 2 : 3;
  return v.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
}

function rsiStatusLabel(quant: QuantitativeOverlay): string {
  if (quant.lastDivergence) {
    return `${quant.currentRsi.toFixed(1)} (DIV ${quant.lastDivergence.kind === 'bullish' ? 'Alcista' : 'Bajista'})`;
  }
  if (quant.currentRsi >= 70) return `${quant.currentRsi.toFixed(1)} (Sobrecompra)`;
  if (quant.currentRsi <= 30) return `${quant.currentRsi.toFixed(1)} (Sobreventa)`;
  return `${quant.currentRsi.toFixed(1)} (Neutral)`;
}

export interface FormattedKairosAlert {
  title: string;
  text: string;
  color: number;
  poiKey: string;
  fields: Array<{ name: string; value: string; inline?: boolean }>;
}

export type WatcherAiReviewSnippet =
  | { verdict: WatcherAiVerdict; summaryText: string }
  | { noAiNotice: string };

/**
 * Compact Kairos Discord alert format strictly following the specification:
 * [ESTADO] PAR · M1/M3 (respaldo M5)
 * Sesión: <sesion> · Pauta Asia: <pauta> (AH / AL / AML / D.O)
 * Escenario: <escenario> · Inducement: <jerarquia> · Bloqueo HTF: <si/no> · Timing: <ok/no>
 * Gatillo: <Cierre de Vela | Cierre de Zona | Transición>
 * Filtro: RSI <estado> + VolRel <valor/pico>
 * Acción: <accion corta>
 */
export function formatKairosDiscordAlert(params: {
  pair: string;
  execInterval: '1m' | '3m';
  session: SessionInfo;
  kairos: KairosAnalysis;
  execQuant: QuantitativeOverlay;
  sourceLabel?: string;
  isTest?: boolean;
  aiReview?: WatcherAiReviewSnippet;
}): FormattedKairosAlert {
  const { pair, execInterval, session, kairos, execQuant, sourceLabel, isTest, aiReview } = params;
  const tfShort = execInterval === '1m' ? 'M1' : 'M3';
  const tfLabel = `${tfShort} (respaldo M5)`;
  const { levels } = kairos;

  const triggerText = kairos.trigger.confirmed
    ? `${kairos.trigger.kind} (${kairos.trigger.direction === 'long' ? 'Long' : 'Short'})`
    : 'Ninguno (esperando cierre)';

  const peakLabel =
    execQuant.currentRvol >= 1.5
      ? 'pico'
      : execQuant.recentSpikes > 0
        ? 'picos recientes'
        : 'normal';

  const levelsLine = `AH ${fmtLvl(levels.asiaHigh)} / AL ${fmtLvl(levels.asiaLow)} / AML ${fmtLvl(levels.asiaMidline)} / D.O ${fmtLvl(levels.dailyOpen)}`;
  const rsiText = rsiStatusLabel(execQuant);
  const volText = `${execQuant.currentRvol.toFixed(2)}x (${peakLabel})`;

  const topInd = kairos.inducements[0];
  const indLabel = topInd?.formation
    ? `${kairos.dominantInducementTier} (${topInd.formation})`
    : kairos.dominantInducementTier;
  const vectorTag = kairos.vector.prioritizeS2d ? ' · Vector S2D' : '';

  const lines = [
    `[${kairos.alertState}] ${pair} · ${tfLabel}`,
    `Sesión: ${session.shortName}${session.isKillzone ? ' (KZ)' : ''} · Pauta Asia: ${kairos.asiaPattern} (${levelsLine})`,
    `Escenario: ${kairos.scenario}${vectorTag} · Inducement: ${indLabel} · Bloqueo HTF: ${kairos.htfBlocked ? 'si' : 'no'} · Timing: ${kairos.pullbackTimingOk ? 'ok' : 'no'}`,
    `Gatillo: ${triggerText}`,
    `Filtro: RSI ${rsiText} + VolRel ${volText}`,
    `Acción: ${kairos.actionShort}`,
  ];

  if (sourceLabel) {
    lines.push(`Fuente: ${sourceLabel}`);
  }

  if (aiReview) {
    if ('noAiNotice' in aiReview) {
      lines.push(`IA: ${aiReview.noAiNotice}`);
    } else {
      lines.push(`Dictamen IA: ${aiReview.verdict}`);
      if (aiReview.summaryText.trim()) {
        lines.push(aiReview.summaryText.trim());
      }
    }
  }

  const color =
    kairos.alertState === 'READY'
      ? 0x10b981
      : kairos.alertState === 'BLOCKED'
        ? 0xf43f5e
        : kairos.alertState === 'CAUTION'
          ? 0xf59e0b
          : 0x3b82f6;

  const titlePrefix = isTest ? '[PRUEBA] ' : '';
  const title = `${titlePrefix}[${kairos.alertState}] ${pair} · ${tfShort} (respaldo M5)`;

  const fields: Array<{ name: string; value: string; inline?: boolean }> = [
    {
      name: 'Sesión / Pauta Asia',
      value: `${session.shortName}${session.isKillzone ? ' (KZ)' : ''} · ${kairos.asiaPattern}`,
      inline: true,
    },
    {
      name: 'Niveles (AH / AL / AML / D.O)',
      value: levelsLine,
      inline: false,
    },
    {
      name: 'Escenario',
      value: kairos.scenario,
      inline: true,
    },
    {
      name: 'Inducement · HTF · Timing',
      value: `${kairos.dominantInducementTier} · Bloqueo: ${kairos.htfBlocked ? 'si' : 'no'} · Timing: ${kairos.pullbackTimingOk ? 'ok' : 'no'}`,
      inline: true,
    },
    {
      name: 'Gatillo',
      value: triggerText,
      inline: true,
    },
    {
      name: 'RSI / VolRel',
      value: `RSI ${rsiText} · VolRel ${volText}`,
      inline: true,
    },
  ];

  if (aiReview) {
    if ('noAiNotice' in aiReview) {
      fields.push({
        name: 'Resumen IA',
        value: aiReview.noAiNotice.slice(0, 1000),
        inline: false,
      });
    } else {
      fields.push({
        name: `Dictamen IA: ${aiReview.verdict}`,
        value: (aiReview.summaryText.trim() || 'Sin resumen adicional.').slice(0, 1000),
        inline: false,
      });
    }
  }

  const directionKey = kairos.trigger.direction !== 'none' ? kairos.trigger.direction : 'none';
  const poiKey = `${pair}|${execInterval}|${directionKey}|${kairos.trigger.poiId}|${session.id}`;
  return { title, text: lines.join('\n'), color, poiKey, fields };
}

/**
 * Evaluates whether an automatic closed-candle alert should fire or be suppressed
 * by anti-duplicate + cooldown rules.
 * Only re-emits for the same POI/session when state changes or after cooldown on a new closed candle.
 */
export function shouldEmitKairosAlert(
  dedup: AlertDedupState,
  poiKey: string,
  state: KairosAlertState,
  closedCandleTime: number | null,
  nowMs: number = Date.now(),
): { emit: boolean; reason: string } {
  if (!closedCandleTime) {
    return { emit: false, reason: 'Sin vela cerrada disponible.' };
  }

  const prev = dedup.lastSentByKey[poiKey];
  if (!prev) {
    return { emit: true, reason: `Nueva alerta ${state} al cierre de vela.` };
  }

  // Never emit twice on the exact same closed candle unless state changed
  if (prev.candleTime === closedCandleTime && prev.state === state) {
    return { emit: false, reason: 'Suprimida: misma vela cerrada y mismo estado.' };
  }

  // Re-emit immediately if state transitioned (e.g. WATCH -> READY or READY -> BLOCKED)
  if (prev.state !== state) {
    return { emit: true, reason: `Cambio de estado ${prev.state} → ${state}.` };
  }

  // Same state and same POI: enforce cooldown
  if (nowMs - prev.sentAtMs < DEFAULT_COOLDOWN_MS) {
    const remainingSec = Math.ceil((DEFAULT_COOLDOWN_MS - (nowMs - prev.sentAtMs)) / 1000);
    return { emit: false, reason: `Suprimida por cooldown (${remainingSec}s restantes).` };
  }

  return { emit: true, reason: 'Cooldown expirado en nueva vela cerrada.' };
}

export function markKairosAlertSent(
  dedup: AlertDedupState,
  poiKey: string,
  state: KairosAlertState,
  closedCandleTime: number,
  poiId: string,
  nowMs: number = Date.now(),
): void {
  dedup.lastSentByKey[poiKey] = {
    state,
    candleTime: closedCandleTime,
    sentAtMs: nowMs,
    poiId,
  };
}
