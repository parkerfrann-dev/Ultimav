import { useCallback, useEffect, useMemo, useState } from 'react';
import { Activity, AlertTriangle, CheckCircle2, Loader2, Radio, WifiOff } from 'lucide-react';
import type { AiUsageSnapshot } from '../types/market';
import { evaluateAiHealthStatus } from '../lib/aiHealth';
import { fetchAiUsage, testApiConnection } from '../lib/marketApi';
import { emitRuntimeLog } from '../lib/runtimeLogBus';

export interface AiHealthMonitorProps {
  /** Live usage snapshot from parent state (optional; component also polls /api/ai/usage). */
  aiUsage?: AiUsageSnapshot | null;
  /** Whether AI confirmation gating is currently active in the bot. */
  aiMasterEnabled?: boolean;
  /** Polling interval in ms (defaults to 10s). Set 0 to disable polling. */
  pollIntervalMs?: number;
  /** Callback when a fresh usage snapshot is fetched from server. */
  onUsageUpdate?: (next: AiUsageSnapshot) => void;
  /** Callback to switch to API config or technical-only fallback when warning fires. */
  onOpenAiConfig?: () => void;
}

const STATE_STYLES = {
  active: {
    container: 'border-[#00F5D4]/45 bg-[#00F5D4]/10 text-[#00F5D4]',
    dot: 'bg-[#00F5D4] shadow-[0_0_8px_rgba(0,245,212,0.75)]',
    ring: 'bg-[#00F5D4]/40',
    icon: CheckCircle2,
  },
  waiting: {
    container: 'border-amber-400/50 bg-amber-500/10 text-amber-200',
    dot: 'bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.7)]',
    ring: 'bg-amber-400/35',
    icon: Radio,
  },
  error: {
    container: 'border-[#FF2E88]/65 bg-[#FF2E88]/15 text-[#FF9BC4]',
    dot: 'bg-[#FF2E88] shadow-[0_0_10px_rgba(255,46,136,0.8)]',
    ring: 'bg-[#FF2E88]/40',
    icon: WifiOff,
  },
} as const;

/**
 * Real-time AI Health Monitor (Neo-Vibe):
 * - Displays Green ("IA Activa / Procesando"), Yellow ("IA en espera / Sin respuesta"),
 *   or Red ("IA Desconectada / Error de API").
 * - Shows relative age of last received signal and exact latency.
 * - Surfaces a visible alert banner whenever AI stalls/errors so signals are not silently blocked.
 */
export function AiHealthMonitor({
  aiUsage = null,
  aiMasterEnabled = true,
  pollIntervalMs = 10_000,
  onUsageUpdate,
  onOpenAiConfig,
}: AiHealthMonitorProps) {
  const [polledUsage, setPolledUsage] = useState<AiUsageSnapshot | null>(aiUsage);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [pinging, setPinging] = useState(false);
  const [localPingError, setLocalPingError] = useState<string | null>(null);
  const [localLatencyMs, setLocalLatencyMs] = useState<number | null>(null);

  useEffect(() => {
    if (aiUsage) setPolledUsage(aiUsage);
  }, [aiUsage]);

  // Tick every second so "hace Xs" updates live without network traffic
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, []);

  const refreshUsage = useCallback(async () => {
    const next = await fetchAiUsage();
    if (next) {
      setPolledUsage(next);
      onUsageUpdate?.(next);
    }
  }, [onUsageUpdate]);

  useEffect(() => {
    if (pollIntervalMs <= 0) return;
    void refreshUsage();
    const id = window.setInterval(() => {
      void refreshUsage();
    }, pollIntervalMs);
    return () => window.clearInterval(id);
  }, [pollIntervalMs, refreshUsage]);

  const handleManualPing = async () => {
    if (pinging) return;
    setPinging(true);
    setLocalPingError(null);
    try {
      const result = await testApiConnection({ service: 'ai' });
      setLocalLatencyMs(typeof result.latencyMs === 'number' ? result.latencyMs : null);
      if (result.status === 'ok') {
        setLocalPingError(null);
        emitRuntimeLog({
          source: 'system',
          level: 'ok',
          message: `Ping IA exitoso (${result.latencyMs ?? 0} ms)`,
          detail: result.detail,
        });
      } else {
        setLocalPingError(result.detail || 'Error al responder ping de IA.');
        emitRuntimeLog({
          source: 'system',
          level: 'error',
          message: 'Ping IA falló',
          detail: result.detail,
        });
      }
      await refreshUsage();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Fallo de red al consultar IA.';
      setLocalPingError(msg);
      emitRuntimeLog({
        source: 'system',
        level: 'error',
        message: 'Ping IA error de red',
        detail: msg,
      });
    } finally {
      setPinging(false);
    }
  };

  const mergedUsage = useMemo<AiUsageSnapshot | null>(() => {
    const base = polledUsage ?? aiUsage;
    if (!base) return null;
    if (localLatencyMs !== null && !base.lastLatencyMs) {
      return { ...base, lastLatencyMs: localLatencyMs };
    }
    return base;
  }, [polledUsage, aiUsage, localLatencyMs]);

  const evaluation = useMemo(
    () =>
      evaluateAiHealthStatus({
        usage: mergedUsage,
        aiMasterEnabled,
        localPingError,
        nowMs,
      }),
    [mergedUsage, aiMasterEnabled, localPingError, nowMs],
  );

  const style = STATE_STYLES[evaluation.state];
  const StatusIcon = style.icon;

  return (
    <div className="space-y-2" aria-live="polite">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800/90 bg-[#07080D] px-3 py-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          <span
            className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono font-semibold whitespace-nowrap ${style.container}`}
            title={evaluation.detail}
          >
            <span className="relative flex h-2 w-2 shrink-0">
              {(evaluation.state === 'active' || evaluation.state === 'error') && (
                <span
                  className={`absolute inline-flex h-full w-full rounded-full opacity-75 animate-ping ${style.ring}`}
                />
              )}
              <span className={`relative inline-flex h-2 w-2 rounded-full ${style.dot}`} />
            </span>
            <StatusIcon className="w-3 h-3 shrink-0" />
            <span>{evaluation.label}</span>
          </span>

          <span className="font-mono text-slate-400 tabular-nums whitespace-nowrap">
            Última señal:{' '}
            <strong className="text-slate-200 font-semibold">{evaluation.lastSignalText}</strong>
          </span>
          <span className="font-mono text-slate-400 tabular-nums whitespace-nowrap">
            Latencia:{' '}
            <strong
              className={
                evaluation.state === 'error'
                  ? 'text-[#FF2E88] font-semibold'
                  : 'text-[#00F5D4] font-semibold'
              }
            >
              {evaluation.latencyText}
            </strong>
          </span>
        </div>

        <button
          type="button"
          onClick={() => void handleManualPing()}
          disabled={pinging}
          className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-[#151924] hover:border-[#00F5D4]/60 hover:text-[#00F5D4] disabled:opacity-50 px-2.5 py-1 text-[11px] font-medium text-slate-200 transition-colors cursor-pointer whitespace-nowrap"
          title="Ejecutar verificación inmediata contra el servidor de IA"
        >
          {pinging ? (
            <Loader2 className="w-3 h-3 animate-spin" />
          ) : (
            <Activity className="w-3 h-3" />
          )}
          {pinging ? 'Verificando…' : 'Ping IA'}
        </button>
      </div>

      {evaluation.silentBlockWarning && evaluation.silentBlockMessage && (
        <div
          role="alert"
          className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-[11px] ${
            evaluation.state === 'error'
              ? 'border-[#FF2E88]/60 bg-[#FF2E88]/12 text-[#FFB4D3]'
              : 'border-amber-400/50 bg-amber-500/10 text-amber-200'
          }`}
        >
          <span className="flex items-start gap-1.5 leading-snug">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span>
              <strong>{evaluation.silentBlockMessage}</strong>{' '}
              <span className="opacity-80">{evaluation.detail}</span>
            </span>
          </span>
          {onOpenAiConfig && (
            <button
              type="button"
              onClick={onOpenAiConfig}
              className="underline font-semibold hover:text-white whitespace-nowrap cursor-pointer"
            >
              Revisar IA / Failover
            </button>
          )}
        </div>
      )}
    </div>
  );
}
