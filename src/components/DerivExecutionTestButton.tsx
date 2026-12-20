import { useState } from 'react';
import { CheckCircle2, Loader2, PlugZap, XCircle } from 'lucide-react';
import type { DerivAccountMode, DerivSymbol } from '../types/market';
import {
  runDerivExecutionTest,
  type DerivExecutionTestClient,
  type DerivExecutionTestResult,
} from '../lib/derivExecutionTest';

export interface DerivExecutionTestButtonProps {
  client: DerivExecutionTestClient | null;
  symbol: DerivSymbol;
  accountMode: DerivAccountMode;
  multiplier?: number;
  disabled?: boolean;
  /** Minimum stake for Demo round-trip execution test (defaults to $1 USD). */
  minStakeUsd?: number;
  /** Delay before closing the Demo test contract in ms (defaults to 350ms). */
  closeDelayMs?: number;
}

/**
 * Manual "Test Conexión Bot -> Deriv" button with immediate inline feedback log.
 * - DEMO mode: sends minimum-stake multiplier order and closes immediately, reporting exact latency.
 * - REAL mode: runs non-destructive proposal validation ping so no real money is risked.
 */
export function DerivExecutionTestButton({
  client,
  symbol,
  accountMode,
  multiplier = 100,
  disabled = false,
  minStakeUsd = 1,
  closeDelayMs = 350,
}: DerivExecutionTestButtonProps) {
  const [running, setRunning] = useState(false);
  const [stepText, setStepText] = useState<string | null>(null);
  const [result, setResult] = useState<DerivExecutionTestResult | null>(null);

  const handleRunTest = async () => {
    if (running || disabled) return;
    if (!client) {
      setResult({
        ok: false,
        mode: accountMode === 'real' ? 'real_safe_validation' : 'demo_roundtrip',
        message: 'Error: Cliente WebSocket de Deriv no inicializado en el navegador.',
        latencyMs: 0,
        contractId: null,
        soldFor: null,
        errorCode: 'ClientUnavailable',
        errorMessage: 'Cliente WebSocket de Deriv no inicializado en el navegador.',
        timestampUtc: new Date().toISOString(),
      });
      return;
    }
    setRunning(true);
    setResult(null);
    setStepText('Iniciando prueba de ejecución…');

    try {
      const res = await runDerivExecutionTest({
        client,
        symbol,
        minStakeUsd,
        closeDelayMs,
        multiplier,
        onStep: (step) => setStepText(step),
      });
      setResult(res);
    } finally {
      setRunning(false);
      setStepText(null);
    }
  };

  return (
    <div className="space-y-2">
      <button
        type="button"
        disabled={running || disabled || !client}
        onClick={() => void handleRunTest()}
        title={
          accountMode === 'real'
            ? 'Cuenta REAL activa: valida propuesta de ejecución en Deriv sin abrir orden real.'
            : `Cuenta DEMO activa: abre una orden mínima ($${minStakeUsd} USD) en ${symbol} y la cierra inmediatamente para medir latencia.`
        }
        className="w-full inline-flex items-center justify-center gap-2 rounded-lg border border-[#00F5D4]/60 bg-[#00F5D4]/12 hover:bg-[#00F5D4]/22 disabled:opacity-45 disabled:cursor-not-allowed px-3 py-2 text-xs font-semibold text-[#00F5D4] transition-colors cursor-pointer"
      >
        {running ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
        ) : (
          <PlugZap className="w-3.5 h-3.5 shrink-0" />
        )}
        <span>
          {running
            ? stepText || 'Probando conexión…'
            : 'Test Conexión Bot -> Deriv'}
        </span>
      </button>

      {result && (
        <div
          role="status"
          aria-live="polite"
          className={`flex items-start justify-between gap-2 rounded-lg border px-3 py-2 text-[11px] font-mono break-words ${
            result.ok
              ? 'border-[#00F5D4]/45 bg-[#00F5D4]/10 text-[#A7F3E7]'
              : 'border-[#FF2E88]/60 bg-[#FF2E88]/12 text-[#FFB4D3]'
          }`}
        >
          <span className="flex items-start gap-1.5 leading-snug">
            {result.ok ? (
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#00F5D4]" />
            ) : (
              <XCircle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#FF2E88]" />
            )}
            <span>
              {result.message}
              {result.contractId !== null ? ` · #${result.contractId}` : ''}
            </span>
          </span>
          <span className="shrink-0 opacity-75 tabular-nums">
            {result.mode === 'demo_roundtrip' ? 'DEMO' : 'REAL seguro'}
          </span>
        </div>
      )}
    </div>
  );
}
