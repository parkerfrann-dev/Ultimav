import type { DerivAccountMode, DerivOrderRequest, DerivSymbol } from '../types/market';
import { buildMultiplierProposalPayload } from './derivTrading.ts';
import { emitRuntimeLog } from './runtimeLogBus.ts';

export interface DerivExecutionTestClient {
  getState: () => {
    connected: boolean;
    authorized: boolean;
    accountMode: DerivAccountMode;
    activeAccountId: string | null;
    currency: string;
  };
  connect: () => Promise<void>;
  request: (payload: Record<string, unknown>, timeoutMs?: number) => Promise<Record<string, unknown>>;
  placeMultiplierOrder: (order: DerivOrderRequest) => Promise<{
    contractId: number;
    buyPrice: number;
    longcode: string;
    balanceAfter: number | null;
  }>;
  closePosition: (contractId: number) => Promise<{ soldFor: number; contractId: number }>;
}

export interface DerivExecutionTestResult {
  ok: boolean;
  mode: 'demo_roundtrip' | 'real_safe_validation';
  message: string;
  latencyMs: number;
  contractId: number | null;
  soldFor: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  timestampUtc: string;
}

export interface RunDerivExecutionTestOptions {
  client: DerivExecutionTestClient;
  symbol: DerivSymbol;
  /** Minimum stake used on Demo round-trip test (USD). */
  minStakeUsd?: number;
  /** Optional small pause before closing the Demo contract (ms). Defaults to 350ms. */
  closeDelayMs?: number;
  /** Multiplier for the test proposal (defaults to 100). */
  multiplier?: number;
  /** Optional step progress callback for immediate UI feedback. */
  onStep?: (stepText: string) => void;
}

function extractDerivError(err: unknown): { code: string | null; message: string } {
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    const code = typeof rec.code === 'string' && rec.code.trim() ? rec.code.trim() : null;
    const rawMsg =
      err instanceof Error
        ? err.message
        : typeof rec.message === 'string'
          ? rec.message
          : String(err);
    const codeMatch = !code ? rawMsg.match(/\[([A-Za-z0-9_]+)\]/) : null;
    return {
      code: code ?? codeMatch?.[1] ?? null,
      message: rawMsg.trim() || 'Error desconocido de Deriv',
    };
  }
  return {
    code: null,
    message: typeof err === 'string' && err.trim() ? err.trim() : 'Error desconocido de Deriv',
  };
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * Executes a real end-to-end bot -> Deriv execution test:
 * - On DEMO accounts: opens a minimal multiplier order ($1 stake default), waits briefly,
 *   and closes it immediately, returning exact round-trip latency.
 * - On REAL accounts: performs a non-destructive `proposal` + `balance` validation ping
 *   so real capital is never risked by a diagnostic button.
 */
export async function runDerivExecutionTest(
  options: RunDerivExecutionTestOptions,
): Promise<DerivExecutionTestResult> {
  const {
    client,
    symbol,
    minStakeUsd = 1,
    closeDelayMs = 350,
    multiplier = 100,
    onStep,
  } = options;

  const startedAt = nowMs();
  const stateBefore = client.getState();
  const isReal = stateBefore.accountMode === 'real';
  const mode: DerivExecutionTestResult['mode'] = isReal
    ? 'real_safe_validation'
    : 'demo_roundtrip';

  try {
    onStep?.('Verificando sesión OTP con Deriv…');
    if (!stateBefore.connected || !stateBefore.authorized) {
      await client.connect();
    }

    const st = client.getState();
    if (!st.authorized) {
      throw new Error(
        'La cuenta Deriv no está autenticada vía OTP. Configurá Account ID y API Token (Read + Trade).',
      );
    }

    const currency = st.currency || 'USD';

    if (isReal) {
      onStep?.('Validando propuesta de ejecución sin arriesgar capital real…');
      const proposalPayload = buildMultiplierProposalPayload({
        symbol,
        direction: 'long',
        stakeUsd: Math.max(1, minStakeUsd),
        multiplier,
        stopLossUsd: null,
        takeProfitUsd: null,
        currency,
      });
      const propRes = await client.request(proposalPayload, 10_000);
      const proposal =
        propRes.proposal && typeof propRes.proposal === 'object'
          ? (propRes.proposal as Record<string, unknown>)
          : null;
      const proposalId = typeof proposal?.id === 'string' ? proposal.id : null;
      if (!proposalId) {
        throw new Error('Deriv no devolvió un ID de propuesta válido en la validación.');
      }

      const latencyMs = Math.max(1, Math.round(nowMs() - startedAt));
      const message = `Éxito: Validación de orden real OK (sin abrir posición) · Latencia: ${latencyMs} ms`;
      emitRuntimeLog({
        source: 'order',
        level: 'ok',
        message: `Test Ejecución Bot -> Deriv (${symbol} · REAL seguro)`,
        detail: `${message} · Proposal ${proposalId.slice(0, 10)}…`,
      });
      return {
        ok: true,
        mode,
        message,
        latencyMs,
        contractId: null,
        soldFor: null,
        errorCode: null,
        errorMessage: null,
        timestampUtc: new Date().toISOString(),
      };
    }

    // DEMO account: open minimal order and close immediately
    onStep?.(`Enviando orden de prueba DEMO ($${minStakeUsd.toFixed(2)} ${currency}) en ${symbol}…`);
    const orderResult = await client.placeMultiplierOrder({
      symbol,
      direction: 'long',
      stakeUsd: Math.max(0.5, Number(minStakeUsd.toFixed(2))),
      multiplier,
      stopLossUsd: null,
      takeProfitUsd: null,
      currency,
    });

    if (closeDelayMs > 0) {
      onStep?.(`Orden #${orderResult.contractId} abierta. Cerrando en ${closeDelayMs} ms…`);
      await new Promise((resolve) => setTimeout(resolve, closeDelayMs));
    } else {
      onStep?.(`Orden #${orderResult.contractId} abierta. Cerrando inmediatamente…`);
    }

    const closeResult = await client.closePosition(orderResult.contractId);
    const latencyMs = Math.max(1, Math.round(nowMs() - startedAt));
    const message = `Éxito: Orden enviada y cerrada (Latencia: ${latencyMs} ms)`;

    emitRuntimeLog({
      source: 'order',
      level: 'ok',
      message: `Test Ejecución Bot -> Deriv completado (#${orderResult.contractId})`,
      detail: `${message} · ${symbol} · Buy $${orderResult.buyPrice.toFixed(2)} · Sell $${closeResult.soldFor.toFixed(2)}`,
    });

    return {
      ok: true,
      mode,
      message,
      latencyMs,
      contractId: orderResult.contractId,
      soldFor: closeResult.soldFor,
      errorCode: null,
      errorMessage: null,
      timestampUtc: new Date().toISOString(),
    };
  } catch (err) {
    const latencyMs = Math.max(1, Math.round(nowMs() - startedAt));
    const extracted = extractDerivError(err);
    const formattedErr = extracted.code
      ? `[${extracted.code}] ${extracted.message}`
      : extracted.message;

    emitRuntimeLog({
      source: 'order',
      level: 'error',
      message: `Fallo en Test Ejecución Bot -> Deriv (${symbol})`,
      detail: `${formattedErr} (${latencyMs} ms)`,
    });

    return {
      ok: false,
      mode,
      message: `Error: ${formattedErr}`,
      latencyMs,
      contractId: null,
      soldFor: null,
      errorCode: extracted.code,
      errorMessage: extracted.message,
      timestampUtc: new Date().toISOString(),
    };
  }
}
