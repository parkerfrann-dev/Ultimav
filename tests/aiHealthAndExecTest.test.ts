import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateAiHealthStatus,
  formatLatencyMs,
  formatRelativeAge,
} from '../src/lib/aiHealth.ts';
import {
  runDerivExecutionTest,
  type DerivExecutionTestClient,
} from '../src/lib/derivExecutionTest.ts';
import type { AiUsageSnapshot } from '../src/types/market.ts';

function makeUsage(overrides: Partial<AiUsageSnapshot> = {}): AiUsageSnapshot {
  return {
    primaryProvider: 'Gemini (gemini-helium)',
    primaryConfigured: true,
    secondaryProvider: 'Cloud Claude (claude-3-5-sonnet-latest)',
    secondaryConfigured: true,
    activeProvider: 'gemini-primary',
    requestsToday: 4,
    requestsLimitDaily: 250,
    remainingPct: 98.4,
    secondaryRequestsToday: 0,
    cacheHitsToday: 1,
    lastFailoverReason: null,
    lastFailoverAtUtc: null,
    quotaExhaustedUntilUtc: null,
    quotaState: 'ok',
    updatedAtUtc: new Date().toISOString(),
    inFlightRequests: 0,
    lastResponseAtUtc: new Date(Date.now() - 2_000).toISOString(),
    lastLatencyMs: 420,
    lastError: null,
    lastErrorAtUtc: null,
    consecutiveFailures: 0,
    ...overrides,
  };
}

test('formatRelativeAge and formatLatencyMs format values cleanly in Spanish', () => {
  const baseMs = Date.parse('2026-12-20T12:00:10.000Z');
  assert.equal(formatRelativeAge('2026-12-20T12:00:08.000Z', baseMs), 'hace 2s');
  assert.equal(formatRelativeAge('2026-12-20T11:57:10.000Z', baseMs), 'hace 3m');
  assert.equal(formatRelativeAge(null, baseMs), 'sin señal');

  assert.equal(formatLatencyMs(345), '345 ms');
  assert.equal(formatLatencyMs(1420), '1.42s');
  assert.equal(formatLatencyMs(null), '—');
});

test('evaluateAiHealthStatus returns active, waiting, and error states with silent-block alerts', () => {
  const nowMs = Date.parse('2026-12-20T12:05:00.000Z');

  const activeRecent = evaluateAiHealthStatus({
    usage: makeUsage({ lastResponseAtUtc: new Date(nowMs - 2_000).toISOString(), lastLatencyMs: 310 }),
    nowMs,
  });
  assert.equal(activeRecent.state, 'active');
  assert.equal(activeRecent.label, 'IA Activa / Procesando');
  assert.equal(activeRecent.lastSignalText, 'hace 2s');
  assert.equal(activeRecent.latencyText, '310 ms');
  assert.equal(activeRecent.silentBlockWarning, false);

  const activeProcessing = evaluateAiHealthStatus({
    usage: makeUsage({ inFlightRequests: 1, lastResponseAtUtc: null }),
    nowMs,
  });
  assert.equal(activeProcessing.state, 'active');
  assert.equal(activeProcessing.isProcessing, true);

  const waitingStale = evaluateAiHealthStatus({
    usage: makeUsage({ lastResponseAtUtc: new Date(nowMs - 240_000).toISOString() }),
    nowMs,
  });
  assert.equal(waitingStale.state, 'waiting');
  assert.equal(waitingStale.label, 'IA en espera / Sin respuesta');

  const errorDown = evaluateAiHealthStatus({
    usage: makeUsage({
      activeProvider: 'technical-only',
      consecutiveFailures: 3,
      lastError: 'HTTP 503 overloaded',
    }),
    aiMasterEnabled: true,
    nowMs,
  });
  assert.equal(errorDown.state, 'error');
  assert.equal(errorDown.label, 'IA Desconectada / Error de API');
  assert.equal(errorDown.silentBlockWarning, true);
  assert.ok(errorDown.silentBlockMessage?.includes('bloquear señales'));

  const errorUnconfigured = evaluateAiHealthStatus({
    usage: makeUsage({ primaryConfigured: false, secondaryConfigured: false }),
    aiMasterEnabled: false,
    nowMs,
  });
  assert.equal(errorUnconfigured.state, 'error');
  assert.equal(errorUnconfigured.silentBlockWarning, false);
});

test('runDerivExecutionTest runs Demo open+close round-trip and formats latency', async () => {
  const calls: string[] = [];
  const client: DerivExecutionTestClient = {
    getState: () => ({
      connected: true,
      authorized: true,
      accountMode: 'demo',
      activeAccountId: 'VRTC12345',
      currency: 'USD',
    }),
    async connect() {
      calls.push('connect');
    },
    async request() {
      calls.push('request');
      return {};
    },
    async placeMultiplierOrder(order) {
      calls.push(`buy:${order.symbol}:${order.stakeUsd}`);
      return {
        contractId: 998877,
        buyPrice: order.stakeUsd,
        longcode: 'test',
        balanceAfter: 9999,
      };
    },
    async closePosition(contractId) {
      calls.push(`sell:${contractId}`);
      return { contractId, soldFor: 0.98 };
    },
  };

  const res = await runDerivExecutionTest({
    client,
    symbol: 'cryBTCUSD',
    minStakeUsd: 1,
    closeDelayMs: 0,
  });

  assert.equal(res.ok, true);
  assert.equal(res.mode, 'demo_roundtrip');
  assert.equal(res.contractId, 998877);
  assert.match(res.message, /^Éxito: Orden enviada y cerrada \(Latencia: \d+ ms\)$/);
  assert.deepEqual(calls, ['buy:cryBTCUSD:1', 'sell:998877']);
});

test('runDerivExecutionTest validates Real account non-destructively and reports exact Deriv errors', async () => {
  let buyCalled = false;
  const realClient: DerivExecutionTestClient = {
    getState: () => ({
      connected: true,
      authorized: true,
      accountMode: 'real',
      activeAccountId: 'CR556677',
      currency: 'USD',
    }),
    async connect() {},
    async request() {
      return { proposal: { id: 'prop-test-123456', ask_price: 1 } };
    },
    async placeMultiplierOrder() {
      buyCalled = true;
      throw new Error('Should not open real position');
    },
    async closePosition() {
      throw new Error('Should not close real position');
    },
  };

  const realRes = await runDerivExecutionTest({
    client: realClient,
    symbol: 'R_100',
    minStakeUsd: 1,
    closeDelayMs: 0,
  });
  assert.equal(realRes.ok, true);
  assert.equal(realRes.mode, 'real_safe_validation');
  assert.equal(buyCalled, false);
  assert.match(realRes.message, /Latencia: \d+ ms/);

  const failingClient: DerivExecutionTestClient = {
    getState: () => ({
      connected: true,
      authorized: true,
      accountMode: 'demo',
      activeAccountId: 'VRTC12345',
      currency: 'USD',
    }),
    async connect() {},
    async request() {
      return {};
    },
    async placeMultiplierOrder() {
      const err = new Error('Market is presently closed.') as Error & { code?: string };
      err.code = 'MarketIsClosed';
      throw err;
    },
    async closePosition() {
      return { contractId: 0, soldFor: 0 };
    },
  };

  const failRes = await runDerivExecutionTest({
    client: failingClient,
    symbol: 'cryBTCUSD',
    minStakeUsd: 1,
    closeDelayMs: 0,
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.errorCode, 'MarketIsClosed');
  assert.match(failRes.message, /\[MarketIsClosed\] Market is presently closed\./);
});
