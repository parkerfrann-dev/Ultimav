import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildMultiplierProposalPayload,
  evaluateTradeRiskGuard,
  getActiveAccountId,
  resolveValidMultiplier,
  sanitizeDerivAccountProfile,
  summarizeOpenPositions,
} from '../src/lib/derivTrading.ts';
import {
  DerivWsClient,
  diagnoseDerivTokenIssue,
  fetchDerivOptionsAccounts,
  normalizeDerivBearerToken,
  requestDerivOtpWsUrl,
  type DerivTradingSnapshot,
} from '../src/lib/derivWsClient.ts';

class TradingMockWebSocket {
  public static CONNECTING = 0;
  public static OPEN = 1;
  public static CLOSING = 2;
  public static CLOSED = 3;

  public static instances: TradingMockWebSocket[] = [];
  public readonly url: string;
  public readyState = TradingMockWebSocket.CONNECTING;
  public sent: Array<Record<string, unknown>> = [];
  private currentBalance = 10000.5;
  private contracts: Array<Record<string, unknown>> = [];
  private listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    TradingMockWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = TradingMockWebSocket.OPEN;
      this.emit('open', {});
    });
  }

  public addEventListener(type: string, cb: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }

  public send(raw: string): void {
    const msg = JSON.parse(raw) as Record<string, unknown>;
    this.sent.push(msg);
    const reqId = typeof msg.req_id === 'number' ? msg.req_id : undefined;

    if (msg.balance === 1) {
      const bal = this.currentBalance;
      queueMicrotask(() => {
        this.emitMessage({
          req_id: reqId,
          msg_type: 'balance',
          balance: { balance: bal, currency: 'USD', loginid: 'VRTC123456' },
        });
      });
    } else if (msg.portfolio === 1) {
      const snapshot = [...this.contracts];
      queueMicrotask(() => {
        this.emitMessage({
          req_id: reqId,
          msg_type: 'portfolio',
          portfolio: { contracts: snapshot },
        });
      });
    } else if (msg.proposal === 1) {
      queueMicrotask(() => {
        this.emitMessage({
          req_id: reqId,
          msg_type: 'proposal',
          proposal: { id: 'prop-abc-123', ask_price: Number(msg.amount) },
        });
      });
    } else if (msg.buy === 'prop-abc-123') {
      const purchaseTime = Math.floor(Date.now() / 1000);
      this.currentBalance = 9975.5;
      this.contracts.push({
        contract_id: 777001,
        underlying_symbol: 'cryBTCUSD',
        contract_type: 'MULTUP',
        buy_price: 25,
        currency: 'USD',
        longcode: 'Long BTC multiplier',
        purchase_time: purchaseTime,
      });
      queueMicrotask(() => {
        this.emitMessage({
          req_id: reqId,
          msg_type: 'buy',
          buy: {
            contract_id: 777001,
            buy_price: 25,
            balance_after: 9975.5,
            longcode: 'Long BTC multiplier',
            purchase_time: purchaseTime,
          },
        });
      });
    } else if (msg.sell === 777001) {
      this.currentBalance = 10006.75;
      this.contracts = [];
      queueMicrotask(() => {
        this.emitMessage({
          req_id: reqId,
          msg_type: 'sell',
          sell: { contract_id: 777001, sold_for: 31.25, balance_after: 10006.75 },
        });
      });
    }
  }

  public close(): void {
    this.readyState = TradingMockWebSocket.CLOSED;
    this.emit('close', {});
  }

  public emitMessage(payload: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(payload) });
  }

  private emit(type: string, ev: unknown): void {
    for (const cb of this.listeners.get(type) ?? []) cb(ev);
  }
}

test('getActiveAccountId selects Demo VRTC or Real CR matching accountMode', () => {
  const profile = sanitizeDerivAccountProfile({
    accountMode: 'demo',
    demoAccountId: ' VRTC111222 ',
    realAccountId: ' CR999888 ',
    appId: '35hS71sB2oWE3pgLMxXBP',
    apiToken: 'tok-xyz',
  });
  assert.equal(getActiveAccountId(profile), 'VRTC111222');
  assert.equal(getActiveAccountId({ ...profile, accountMode: 'real' }), 'CR999888');
});

test('evaluateTradeRiskGuard blocks when max open positions or max stake is exceeded', () => {
  const blockedOpen = evaluateTradeRiskGuard({
    connected: true,
    authorized: true,
    hasToken: true,
    accountMode: 'demo',
    activeAccountId: 'VRTC111222',
    stakeUsd: 10,
    stopLossUsd: 5,
    takeProfitUsd: 15,
    openPositionsCount: 1,
    maxOpenPositions: 1,
    maxStakeUsd: 100,
  });
  assert.equal(blockedOpen.allowed, false);
  assert.ok(blockedOpen.reasons.some((r) => r.includes('abierta')));

  const blockedStake = evaluateTradeRiskGuard({
    connected: true,
    authorized: true,
    hasToken: true,
    accountMode: 'real',
    activeAccountId: 'CR999888',
    stakeUsd: 150,
    stopLossUsd: 50,
    takeProfitUsd: 200,
    openPositionsCount: 0,
    maxOpenPositions: 1,
    maxStakeUsd: 100,
  });
  assert.equal(blockedStake.allowed, false);
  assert.ok(blockedStake.reasons.some((r) => r.includes('límite máximo')));

  const allowed = evaluateTradeRiskGuard({
    connected: true,
    authorized: true,
    hasToken: true,
    accountMode: 'demo',
    activeAccountId: 'VRTC111222',
    stakeUsd: 25,
    stopLossUsd: 10,
    takeProfitUsd: 40,
    openPositionsCount: 0,
    maxOpenPositions: 1,
    maxStakeUsd: 100,
  });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.reasons.length, 0);
});

test('buildMultiplierProposalPayload sends underlying_symbol and valid api.derivws.com multiplier', () => {
  const longPayload = buildMultiplierProposalPayload({
    symbol: 'cryBTCUSD',
    direction: 'long',
    stakeUsd: 20,
    stopLossUsd: 10,
    takeProfitUsd: 35,
    multiplier: 50, // cryBTCUSD accepts [100,200,300,500,800] -> coerces to 100
  });
  assert.equal(longPayload.contract_type, 'MULTUP');
  assert.equal(longPayload.underlying_symbol, 'cryBTCUSD');
  assert.equal('symbol' in longPayload, false);
  assert.equal(longPayload.amount, 20);
  assert.equal(longPayload.multiplier, 100);
  assert.deepEqual(longPayload.limit_order, { stop_loss: 10, take_profit: 35 });

  const shortPayload = buildMultiplierProposalPayload({
    symbol: 'R_100',
    direction: 'short',
    stakeUsd: 15,
    stopLossUsd: null,
    takeProfitUsd: 30,
    multiplier: 40,
  });
  assert.equal(shortPayload.contract_type, 'MULTDOWN');
  assert.equal(shortPayload.underlying_symbol, 'R_100');
  assert.equal(shortPayload.multiplier, 40);
  assert.deepEqual(shortPayload.limit_order, { take_profit: 30 });
  assert.equal(resolveValidMultiplier('cryBTCUSD', 200), 200);
});

test('fetchDerivOptionsAccounts calls only GET /trading/v1/options/accounts with Authorization and Deriv-App-ID', async () => {
  const calls: Array<{ url: string; method: string; auth: string | null; appId: string | null }> = [];
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const hdrs = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url,
      method: init?.method ?? 'GET',
      auth: hdrs.Authorization ?? null,
      appId: hdrs['Deriv-App-ID'] ?? null,
    });
    if (url === 'https://api.derivws.com/trading/v1/options/accounts') {
      return new Response(
        JSON.stringify({
          data: [
            {
              account_id: 'DOT90004580',
              balance: 10000,
              currency: 'USD',
              group: 'row',
              status: 'active',
              account_type: 'demo',
            },
            {
              account_id: 'ROT55500112',
              balance: 250.5,
              currency: 'USD',
              group: 'row',
              status: 'active',
              account_type: 'real',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('Unexpected endpoint', { status: 500 });
  }) as typeof fetch;

  const accounts = await fetchDerivOptionsAccounts({
    token: 'pat-secret-xyz',
    patAppId: '35hS71sB2oWE3pgLMxXBP',
    fetchImpl: mockFetch,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url, 'https://api.derivws.com/trading/v1/options/accounts');
  assert.equal(calls[0].auth, 'Bearer pat-secret-xyz');
  assert.equal(calls[0].appId, '35hS71sB2oWE3pgLMxXBP');
  assert.equal(accounts.length, 2);
  assert.equal(accounts[0].accountId, 'DOT90004580');
  assert.equal(accounts[0].accountType, 'demo');
  assert.equal(accounts[0].balance, 10000);
  assert.equal(accounts[1].accountId, 'ROT55500112');
  assert.equal(accounts[1].accountType, 'real');
  assert.equal(accounts[1].balance, 250.5);
});

test('requestDerivOtpWsUrl routes otp-only response to ws/demo or ws/real and surfaces plain-text / errors[] failures', async () => {
  const otpOnlyDemo = (async (_input: string | URL | Request, init?: RequestInit) => {
    const authHeader = ((init?.headers ?? {}) as Record<string, string>).Authorization;
    assert.equal(authHeader, 'Bearer pat-tok');
    return new Response(JSON.stringify({ data: { otp: 'one-time-999' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  const demoUrl = await requestDerivOtpWsUrl({
    accountId: 'DOT90004580',
    accountMode: 'demo',
    token: 'Bearer pat-tok',
    patAppId: '35hS71sB2oWE3pgLMxXBP',
    fetchImpl: otpOnlyDemo,
  });
  assert.equal(demoUrl, 'wss://api.derivws.com/trading/v1/options/ws/demo?otp=one-time-999');

  const realUrl = await requestDerivOtpWsUrl({
    accountId: 'ROT55500112',
    accountMode: 'real',
    token: 'pat-tok',
    patAppId: '35hS71sB2oWE3pgLMxXBP',
    fetchImpl: otpOnlyDemo,
  });
  assert.equal(realUrl, 'wss://api.derivws.com/trading/v1/options/ws/real?otp=one-time-999');

  const errorsArrayFetch = (async () =>
    new Response(
      JSON.stringify({
        errors: [{ status: 401, code: 'Unauthorized', message: 'Deriv-App-ID header is required for PAT tokens' }],
      }),
      { status: 401, headers: { 'Content-Type': 'application/json' } },
    )) as typeof fetch;

  await assert.rejects(
    () =>
      requestDerivOtpWsUrl({
        accountId: 'DOT90004580',
        token: 'pat-tok',
        fetchImpl: errorsArrayFetch,
      }),
    /Deriv-App-ID header is required for PAT tokens/,
  );

  const plainTextFetch = (async () =>
    new Response('Missing authorization header', {
      status: 401,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    })) as typeof fetch;

  await assert.rejects(
    () =>
      requestDerivOtpWsUrl({
        accountId: 'DOT90004580',
        token: 'pat-tok',
        fetchImpl: plainTextFetch,
      }),
    /Missing authorization header/,
  );
});

test('DerivWsClient authenticated Demo OTP streams balance, opens multiplier order, updates PnL, and closes all', async () => {
  TradingMockWebSocket.instances = [];
  const snapshots: DerivTradingSnapshot[] = [];

  const mockFetch = (async () =>
    new Response(
      JSON.stringify({
        data: { url: 'wss://api.derivws.com/trading/v1/options/ws/demo?otp=demo-otp-1' },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as typeof fetch;

  const client = new DerivWsClient({
    getAuthConfig: () => ({
      mode: 'pat_otp',
      accountMode: 'demo',
      accountId: '', // Verify automatic Account ID discovery on connect!
      token: 'token-read-trade',
      patAppId: '35hS71sB2oWE3pgLMxXBP',
    }),
    fetchImpl: (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://api.derivws.com/trading/v1/options/accounts') {
        return new Response(
          JSON.stringify({
            data: [
              {
                account_id: 'VRTC123456',
                balance: 10000.5,
                currency: 'USD',
                status: 'active',
                account_type: 'demo',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://api.derivws.com/trading/v1/options/legacy/accounts') {
        return new Response('Not found', { status: 404 });
      }
      return mockFetch(input);
    }) as typeof fetch,
    WebSocketImpl: TradingMockWebSocket as unknown as typeof WebSocket,
    autoReconnect: false,
    onTradingUpdate: (s) => snapshots.push(s),
  });

  try {
    await client.connect();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(client.getState().activeAccountId, 'VRTC123456');
    assert.equal(client.getState().balance, 10000.5);
    assert.equal(client.getState().loginid, 'VRTC123456');

    const buy = await client.placeMultiplierOrder({
      symbol: 'cryBTCUSD',
      direction: 'long',
      stakeUsd: 25,
      stopLossUsd: 10,
      takeProfitUsd: 40,
      multiplier: 100,
    });
    assert.equal(buy.contractId, 777001);
    assert.equal(client.getOpenPositions().length, 1);

    // Live floating PnL update via proposal_open_contract (uses underlying_symbol in v1)
    TradingMockWebSocket.instances[0].emitMessage({
      msg_type: 'proposal_open_contract',
      proposal_open_contract: {
        contract_id: 777001,
        underlying_symbol: 'cryBTCUSD',
        contract_type: 'MULTUP',
        buy_price: 25,
        bid_price: 31.25,
        profit: 6.25,
        profit_percentage: 25,
        currency: 'USD',
        entry_spot: 95000,
        current_spot: 95200,
        multiplier: 50,
        is_sold: 0,
        is_valid_to_sell: 1,
      },
    });
    assert.equal(client.getOpenPositions()[0].profit, 6.25);

    const closed = await client.closeAllPositions();
    assert.deepEqual(closed.closed, [777001]);
    assert.equal(closed.failed.length, 0);
    assert.equal(client.getOpenPositions().length, 0);
    assert.equal(client.getState().balance, 10006.75);
    assert.ok(snapshots.length > 0);
  } finally {
    client.disconnect();
  }
});

test('summarizeOpenPositions aggregates floating PnL and stake accurately', () => {
  const summary = summarizeOpenPositions([
    {
      contractId: 1,
      symbol: 'cryBTCUSD',
      contractType: 'MULTUP',
      direction: 'long',
      longcode: '',
      buyPrice: 20,
      bidPrice: 26,
      profit: 6,
      profitPct: 30,
      currency: 'USD',
      entrySpot: 95000,
      currentSpot: 95300,
      multiplier: 50,
      stopLoss: 10,
      takeProfit: 40,
      purchaseTime: 1,
      isValidToSell: true,
    },
    {
      contractId: 2,
      symbol: 'cryBTCUSD',
      contractType: 'MULTDOWN',
      direction: 'short',
      longcode: '',
      buyPrice: 15,
      bidPrice: 13.5,
      profit: -1.5,
      profitPct: -10,
      currency: 'USD',
      entrySpot: 95000,
      currentSpot: 95100,
      multiplier: 50,
      stopLoss: 7.5,
      takeProfit: 30,
      purchaseTime: 2,
      isValidToSell: true,
    },
  ]);
  assert.equal(summary.count, 2);
  assert.equal(summary.totalStake, 35);
  assert.equal(summary.totalFloatingPnl, 4.5);
});

test('Token cleaning strips quotes, CR/LF, zero-width chars, duplicate Bearer prefixes and preserves long tokens', () => {
  const dirtyPat = '\uFEFF "Bearer Bearer pat_abc123XYZ789\r\n" ;';
  assert.equal(normalizeDerivBearerToken(dirtyPat), 'pat_abc123XYZ789');

  const longOauth = `ory_at_${'x'.repeat(380)}`;
  const profile = sanitizeDerivAccountProfile({
    accountMode: 'demo',
    demoAccountId: ' "DOT90004580\r\n" ',
    realAccountId: '',
    appId: ' 35hS71sB2oWE3pgLMxXBP\n',
    apiToken: `  '${longOauth}'  `,
  });
  assert.equal(profile.demoAccountId, 'DOT90004580');
  assert.equal(profile.appId, '35hS71sB2oWE3pgLMxXBP');
  assert.equal(profile.apiToken.length, longOauth.length);
  assert.equal(profile.apiToken, longOauth);
});

test('diagnoseDerivTokenIssue reports exact rule without exposing token and stops reconnect loop on 401', async () => {
  const legacySecret = 'legacyV3Tok99999';
  const diag = diagnoseDerivTokenIssue(`"${legacySecret}\r\n"`);
  assert.ok(diag.summary?.includes('pat_'));
  assert.ok(!diag.summary?.includes(legacySecret));

  const upperDiag = diagnoseDerivTokenIssue('PAT_ABCDEF123456');
  assert.ok(upperDiag.summary?.includes('minúsculas'));
  assert.ok(!upperDiag.summary?.includes('PAT_ABCDEF123456'));

  assert.equal(diagnoseDerivTokenIssue('pat_valid_format_12345').summary, null);
  assert.equal(diagnoseDerivTokenIssue('ory_at_valid_format_12345').summary, null);

  let fetchCalls = 0;
  const rejectFetch = (async () => {
    fetchCalls += 1;
    return new Response('Invalid token format\n', {
      status: 401,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }) as typeof fetch;

  await assert.rejects(
    () =>
      fetchDerivOptionsAccounts({
        token: `  "${legacySecret}\n" `,
        patAppId: '35hS71sB2oWE3pgLMxXBP',
        fetchImpl: rejectFetch,
      }),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.match(msg, /Invalid token format/);
      assert.match(msg, /pat_/);
      assert.ok(!msg.includes(legacySecret));
      return true;
    },
  );

  // Permanent 401 auth errors must NOT schedule infinite 3s reconnects
  fetchCalls = 0;
  const client = new DerivWsClient({
    getAuthConfig: () => ({
      mode: 'pat_otp',
      accountMode: 'demo',
      accountId: '',
      token: legacySecret,
      patAppId: '35hS71sB2oWE3pgLMxXBP',
    }),
    fetchImpl: rejectFetch,
    WebSocketImpl: TradingMockWebSocket as unknown as typeof WebSocket,
    autoReconnect: true,
    reconnectDelayMs: 30,
  });

  await assert.rejects(() => client.connect(), /Invalid token format/);
  assert.equal(client.getState().reconnecting, false);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(fetchCalls, 1);
  client.disconnect();
});

test('buildDerivRestHeaders requires Deriv-App-ID for PAT and keeps it optional for OAuth tokens', async () => {
  const { buildDerivRestHeaders, normalizeDerivAppId } = await import('../src/lib/derivWsClient.ts');

  assert.equal(normalizeDerivAppId(' "35hS71sB2oWE3pgLMxXBP\r\n" ;'), '35hS71sB2oWE3pgLMxXBP');

  const patHeaders = buildDerivRestHeaders(' "Bearer pat_demo_token_123\n" ', ' "35hS71sB2oWE3pgLMxXBP" ');
  assert.equal(patHeaders.authKind, 'pat');
  assert.equal(patHeaders.hasAppIdHeader, true);
  assert.equal(patHeaders.headers.Authorization, 'Bearer pat_demo_token_123');
  assert.equal(patHeaders.headers['Deriv-App-ID'], '35hS71sB2oWE3pgLMxXBP');

  const oauthNoApp = buildDerivRestHeaders('ory_at_oauth_token_123456', '');
  assert.equal(oauthNoApp.authKind, 'oauth');
  assert.equal(oauthNoApp.hasAppIdHeader, false);
  assert.equal(oauthNoApp.headers.Authorization, 'Bearer ory_at_oauth_token_123456');
  assert.equal('Deriv-App-ID' in oauthNoApp.headers, false);

  const forbiddenFetch = (async () =>
    new Response('Insufficient scope', {
      status: 403,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    })) as typeof fetch;

  await assert.rejects(
    () =>
      fetchDerivOptionsAccounts({
        token: 'pat_scope_missing_12345',
        patAppId: '35hS71sB2oWE3pgLMxXBP',
        fetchImpl: forbiddenFetch,
      }),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.match(msg, /HTTP 403/);
      assert.match(msg, /Insufficient scope/);
      assert.match(msg, /trade/);
      assert.ok(!msg.includes('pat_scope_missing_12345'));
      return true;
    },
  );
});

test('computeAutoTpSlUsd converts risk % and signal R:R or profitTargetPct into USD with safety caps', async () => {
  const { computeAutoTpSlUsd } = await import('../src/lib/derivTrading.ts');

  // Signal-based R:R (entry 100, SL 95 -> dist 5, TP 115 -> dist 15 => R:R 3)
  const fromSignal = computeAutoTpSlUsd({
    capitalUsd: 1000,
    riskPerTradePct: 2,
    profitTargetPct: 10,
    entryPrice: 100,
    stopLossPrice: 95,
    takeProfitPrice: 115,
    maxStakeUsd: 100,
    availableBalanceUsd: 1000,
  });
  assert.equal(fromSignal.source, 'signal_rr');
  assert.equal(fromSignal.riskUsd, 20);
  assert.equal(fromSignal.stakeUsd, 20);
  assert.equal(fromSignal.stopLossUsd, 20);
  assert.equal(fromSignal.rewardRiskRatio, 3);
  assert.equal(fromSignal.takeProfitUsd, 60);
  assert.equal(fromSignal.cappedByMaxStake, false);
  assert.equal(fromSignal.cappedByBalance, false);

  // Fallback to profitTargetPct / riskPerTradePct + maxStakeUsd cap guaranteeing stopLossUsd <= stakeUsd
  const fromTargetCapped = computeAutoTpSlUsd({
    capitalUsd: 10000,
    riskPerTradePct: 3, // $300 risk
    profitTargetPct: 9, // R:R 3
    maxStakeUsd: 100,
    availableBalanceUsd: 500,
  });
  assert.equal(fromTargetCapped.source, 'profit_target');
  assert.equal(fromTargetCapped.riskUsd, 300);
  assert.equal(fromTargetCapped.stakeUsd, 100);
  assert.equal(fromTargetCapped.stopLossUsd, 100);
  assert.equal(fromTargetCapped.takeProfitUsd, 300);
  assert.equal(fromTargetCapped.cappedByMaxStake, true);

  // Available balance smaller than stake
  const fromBalanceCap = computeAutoTpSlUsd({
    capitalUsd: 1000,
    riskPerTradePct: 5, // $50
    profitTargetPct: 10, // R:R 2
    maxStakeUsd: 200,
    availableBalanceUsd: 30,
  });
  assert.equal(fromBalanceCap.stakeUsd, 30);
  assert.equal(fromBalanceCap.stopLossUsd, 30);
  assert.equal(fromBalanceCap.takeProfitUsd, 60);
  assert.equal(fromBalanceCap.cappedByBalance, true);
});

test('redactSensitiveLogText and runtimeLogBus mask secrets and cap buffer length', async () => {
  const {
    clearRuntimeLogs,
    emitRuntimeLog,
    getRuntimeLogs,
    redactSensitiveLogText,
  } = await import('../src/lib/runtimeLogBus.ts');

  const dirty =
    'Authorization: Bearer pat_secret123456 ory_at_oauth987654 wss://api.derivws.com/ws/demo?otp=supersecretotp&foo=1';
  const clean = redactSensitiveLogText(dirty);
  assert.ok(!clean.includes('pat_secret123456'));
  assert.ok(!clean.includes('ory_at_oauth987654'));
  assert.ok(!clean.includes('supersecretotp'));
  assert.ok(clean.includes('Bearer [REDACTED]'));
  assert.ok(clean.includes('otp=[REDACTED]'));

  clearRuntimeLogs();
  const entry = emitRuntimeLog({
    source: 'http',
    level: 'error',
    message: 'Error with pat_shouldhide9999',
    detail: 'otp=abc12345',
    statusCode: 401,
  });
  assert.ok(!entry.message.includes('pat_shouldhide9999'));
  assert.ok(!entry.detail?.includes('abc12345'));
  assert.equal(getRuntimeLogs(10).length, 1);
  clearRuntimeLogs();
});

test('sanitizeCapitalRiskConfig permits decimals and values from 0.05 to 100+ freely', async () => {
  const { sanitizeCapitalRiskConfig } = await import('../src/lib/capitalRiskEngine.ts');

  const cfg = sanitizeCapitalRiskConfig({
    initialCapitalUsd: 2500.5,
    profitTargetPct: 0.5,
    dailyDrawdownLimitPct: 12.5,
    maxDrawdownLimitPct: 50,
    riskPerTradePct: 15.25,
    leverage: 200,
  });
  assert.equal(cfg.initialCapitalUsd, 2500.5);
  assert.equal(cfg.profitTargetPct, 0.5);
  assert.equal(cfg.dailyDrawdownLimitPct, 12.5);
  assert.equal(cfg.maxDrawdownLimitPct, 50);
  assert.equal(cfg.riskPerTradePct, 15.25);
  assert.equal(cfg.leverage, 200);

  const highTarget = sanitizeCapitalRiskConfig({ profitTargetPct: 250, riskPerTradePct: 0.25 });
  assert.equal(highTarget.profitTargetPct, 250);
  assert.equal(highTarget.riskPerTradePct, 0.25);
});


