import type { AiUsageSnapshot } from '../types/market';

export type AiHealthState = 'active' | 'waiting' | 'error';

export interface AiHealthEvaluation {
  state: AiHealthState;
  label: string;
  shortLabel: string;
  detail: string;
  lastSignalText: string;
  latencyText: string;
  silentBlockWarning: boolean;
  silentBlockMessage: string | null;
  isProcessing: boolean;
}

export interface AiHealthThresholds {
  /** Time without a successful response before switching to "waiting" (ms). */
  staleAfterMs?: number;
  /** Time without a successful response after failures before flagging "error" (ms). */
  criticalFailures?: number;
}

export const DEFAULT_AI_HEALTH_THRESHOLDS = {
  staleAfterMs: 180_000, // 3 min sin respuesta cuando está en uso
  criticalFailures: 2,
} as const;

/**
 * Formats an ISO UTC timestamp as a concise Spanish relative duration (e.g. "hace 2s").
 */
export function formatRelativeAge(isoUtc: string | null | undefined, nowMs = Date.now()): string {
  if (!isoUtc) return 'sin señal';
  const ts = Date.parse(isoUtc);
  if (!Number.isFinite(ts)) return 'sin señal';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return `hace ${diffSec}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `hace ${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `hace ${diffHr}h`;
  const diffDays = Math.floor(diffHr / 24);
  return `hace ${diffDays}d`;
}

export function formatLatencyMs(latencyMs: number | null | undefined): string {
  if (typeof latencyMs !== 'number' || !Number.isFinite(latencyMs) || latencyMs < 0) {
    return '—';
  }
  if (latencyMs >= 1000) {
    return `${(latencyMs / 1000).toFixed(2)}s`;
  }
  return `${Math.round(latencyMs)} ms`;
}

/**
 * Evaluates the live AI Health Monitor state from server telemetry and local UI flags.
 * Prevents the bot from silently sitting in "block signal" mode when AI is stalled or failing.
 */
export function evaluateAiHealthStatus(params: {
  usage: AiUsageSnapshot | null | undefined;
  aiMasterEnabled?: boolean;
  localPingError?: string | null;
  nowMs?: number;
  thresholds?: AiHealthThresholds;
}): AiHealthEvaluation {
  const {
    usage,
    aiMasterEnabled = true,
    localPingError = null,
    nowMs = Date.now(),
    thresholds,
  } = params;

  const staleAfterMs = thresholds?.staleAfterMs ?? DEFAULT_AI_HEALTH_THRESHOLDS.staleAfterMs;
  const criticalFailures = thresholds?.criticalFailures ?? DEFAULT_AI_HEALTH_THRESHOLDS.criticalFailures;

  const inFlight = Math.max(0, usage?.inFlightRequests ?? 0);
  const consecutiveFailures = Math.max(0, usage?.consecutiveFailures ?? 0);
  const lastResponseAtUtc = usage?.lastResponseAtUtc ?? null;
  const lastError = localPingError || usage?.lastError || null;
  const lastLatencyMs = usage?.lastLatencyMs ?? null;
  const lastSignalText = formatRelativeAge(lastResponseAtUtc, nowMs);
  const latencyText = formatLatencyMs(lastLatencyMs);

  const lastResponseMs = lastResponseAtUtc ? Date.parse(lastResponseAtUtc) : NaN;
  const ageMs = Number.isFinite(lastResponseMs) ? Math.max(0, nowMs - lastResponseMs) : null;

  // Hard error / disconnected states
  const unconfigured =
    usage !== null &&
    usage !== undefined &&
    !usage.primaryConfigured &&
    !usage.secondaryConfigured;

  if (
    localPingError ||
    unconfigured ||
    usage?.activeProvider === 'technical-only' ||
    consecutiveFailures >= criticalFailures
  ) {
    const reason = localPingError
      ? localPingError
      : unconfigured
        ? 'No hay clave de IA configurada en el servidor.'
        : lastError || 'La IA falló al responder las últimas solicitudes.';
    return {
      state: 'error',
      label: 'IA Desconectada / Error de API',
      shortLabel: 'IA Error',
      detail: reason,
      lastSignalText,
      latencyText,
      silentBlockWarning: aiMasterEnabled,
      silentBlockMessage: aiMasterEnabled
        ? 'Alerta: la IA no responde. Revisá el failover o cambiá a modo solo técnica para evitar bloquear señales silenciosamente.'
        : null,
      isProcessing: false,
    };
  }

  // Actively processing a live request
  if (inFlight > 0) {
    return {
      state: 'active',
      label: 'IA Activa / Procesando',
      shortLabel: 'Procesando',
      detail: `${inFlight} solicitud(es) en curso vía ${
        usage?.activeProvider === 'cloud-secondary' ? 'Cloud / Claude' : 'Gemini'
      }.`,
      lastSignalText: lastResponseAtUtc ? lastSignalText : 'procesando…',
      latencyText,
      silentBlockWarning: false,
      silentBlockMessage: null,
      isProcessing: true,
    };
  }

  // Quota exhausted or single recent failure -> waiting / degraded
  if (usage?.quotaState === 'exhausted') {
    return {
      state: 'error',
      label: 'IA Desconectada / Error de API',
      shortLabel: 'Cuota agotada',
      detail: usage.lastFailoverReason || 'Cuota diaria de IA alcanzada o en enfriamiento.',
      lastSignalText,
      latencyText,
      silentBlockWarning: aiMasterEnabled,
      silentBlockMessage: aiMasterEnabled
        ? 'Alerta: cuota de IA en pausa. Usá el failover secundario o modo técnico para no bloquear entradas.'
        : null,
      isProcessing: false,
    };
  }

  if (!usage || ageMs === null || ageMs > staleAfterMs || consecutiveFailures > 0) {
    const detail =
      consecutiveFailures > 0 && lastError
        ? `Reintentando tras fallo: ${lastError}`
        : !usage
          ? 'Esperando primera lectura del estado de IA.'
          : ageMs === null
            ? 'Sin respuestas registradas todavía en esta sesión.'
            : `Sin nuevas respuestas desde ${lastSignalText}.`;
    return {
      state: 'waiting',
      label: 'IA en espera / Sin respuesta',
      shortLabel: 'En espera',
      detail,
      lastSignalText,
      latencyText,
      silentBlockWarning: aiMasterEnabled && (consecutiveFailures > 0 || (ageMs !== null && ageMs > staleAfterMs * 2)),
      silentBlockMessage:
        aiMasterEnabled && (consecutiveFailures > 0 || (ageMs !== null && ageMs > staleAfterMs * 2))
          ? 'Aviso: demora prolongada en respuesta de IA. Confirmá con «Ping IA» para evitar bloqueos silenciosos.'
          : null,
      isProcessing: false,
    };
  }

  // Healthy & recent response
  return {
    state: 'active',
    label: 'IA Activa / Procesando',
    shortLabel: 'IA Activa',
    detail: `Respondiendo vía ${
      usage.activeProvider === 'cloud-secondary'
        ? usage.secondaryProvider || 'Cloud / Claude'
        : usage.primaryProvider || 'Gemini'
    }.`,
    lastSignalText,
    latencyText,
    silentBlockWarning: false,
    silentBlockMessage: null,
    isProcessing: false,
  };
}
