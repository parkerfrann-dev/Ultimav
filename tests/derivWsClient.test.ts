import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_RECONNECT_DELAY_MS,
  DERIV_PAT_APP_ID,
  DERIV_WS_PUBLIC_BASE_URL,
  DERIV_WS_PUBLIC_URL,
  DerivWsClient,
  buildDerivPublicWsUrl,
  isValidDerivAppId,
  normalizeDerivPlatformWsUrl,
  requestDerivOtpWsUrl,
  type DerivWsClientStatus,
} from '../src/lib/derivWsClient.ts';
import { fetchSingleDerivOrFallback } from '../src/lib/marketApi.ts';

class MockWebSocket {
  public static CONNECTING = 0;
  public static OPEN = 1;
  public static CLOSING = 2;
  public static CLOSED = 3;

  public static instances: MockWebSocket[] = [];
  public static onCreate?: (ws: MockWebSocket) => void;

  public readonly url: string;
  public readyState = MockWebSocket.CONNECTING;
  public sentPayloads: Array<Record<string, unknown>> = [];
  private listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
    MockWebSocket.onCreate?.(this);
  }

  public addEventListener(type: string, cb: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
  }

  public send(raw: string): void {
    this.sentPayloads.push(JSON.parse(raw) as Record<string, unknown>);
  }

  public close(): void {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    this.emit('close', {});
  }

  public simulateOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.emit('open', {});
  }

  public simulateMessage(payload: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(payload) });
  }

  public simulateDrop(): void {
    this.readyState = MockWebSocket.CLOSED;
    this.emit('error', {});
    this.emit('close', {});
  }

  private emit(type: string, ev: unknown): void {
    for (const cb of this.listeners.get(type) ?? []) {
      cb(ev);
    }
  }
}

const EXPECTED_PUBLIC_URL = `${DERIV_WS_PUBLIC_BASE_URL}?app_id=${DERIV_PAT_APP_ID}`;

test('New official api.derivws.com defaults, alphanumeric App ID validation, and legacy host rejection', () => {
  assert.equal(
    DERIV_WS_PUBLIC_BASE_URL,
    'wss://api.derivws.com/trading/v1/options/ws/public',
  );
  assert.equal(DERIV_WS_PUBLIC_URL, EXPECTED_PUBLIC_URL);
  assert.equal(DEFAULT_HEARTBEAT_INTERVAL_MS, 30_000);
  assert.equal(DEFAULT_RECONNECT_DELAY_MS, 3_000);

  // Accepts long alphanumeric App IDs without restricting to digits only
  assert.equal(isValidDerivAppId('35hS71sB2oWE3pgLMxXBP'), true);
  assert.equal(isValidDerivAppId('1089'), true);
  assert.equal(isValidDerivAppId('bad app!'), false);

  assert.equal(
    buildDerivPublicWsUrl('35hS71sB2oWE3pgLMxXBP'),
    'wss://api.derivws.com/trading/v1/options/ws/public?app_id=35hS71sB2oWE3pgLMxXBP',
  );

  // Upgrades legacy ws.derivws.com or malformed strings while preserving alphanumeric App ID
  assert.equal(
    normalizeDerivPlatformWsUrl(`wss://ws.derivws.com/websockets/v3?app_id=${DERIV_PAT_APP_ID}`),
    EXPECTED_PUBLIC_URL,
  );
  assert.equal(
    normalizeDerivPlatformWsUrl('wss://https://derivws.com', DERIV_PAT_APP_ID),
    EXPECTED_PUBLIC_URL,
  );
});

test('Public connection without API Token connects directly to api.derivws.com without calling authorize', async () => {
  MockWebSocket.instances = [];
  MockWebSocket.onCreate = (ws) => {
    queueMicrotask(() => ws.simulateOpen());
  };

  const client = new DerivWsClient({
    WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    autoReconnect: true,
    heartbeatIntervalMs: 30_000,
    requestTimeoutMs: 2_000,
  });

  const originalSend = MockWebSocket.prototype.send;
  MockWebSocket.prototype.send = function (this: MockWebSocket, raw: string) {
    originalSend.call(this, raw);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.ticks_history === 'string' && typeof parsed.req_id === 'number') {
      queueMicrotask(() => {
        this.simulateMessage({
          req_id: parsed.req_id,
          msg_type: 'candles',
          candles: [
            { epoch: 1740000000, open: 84000, high: 84100, low: 83950, close: 84080 },
            { epoch: 1740000060, open: 84080, high: 84150, low: 84040, close: 84120 },
          ],
        });
      });
    }
  };

  try {
    const res = await client.fetchCandles('cryBTCUSD', 60, 2);
    assert.equal(MockWebSocket.instances.length, 1);
    assert.equal(MockWebSocket.instances[0].url, EXPECTED_PUBLIC_URL);
    assert.ok(!MockWebSocket.instances[0].url.includes('ws.derivws.com'));
    assert.equal(
      MockWebSocket.instances[0].sentPayloads.some((p) => 'authorize' in p),
      false,
    );
    assert.equal(res.authorized, false);
    assert.equal(res.candles.length, 2);
    assert.equal(res.candles[1].close, 84120);
    assert.equal(client.getState().endpoint, EXPECTED_PUBLIC_URL);
  } finally {
    MockWebSocket.prototype.send = originalSend;
    client.disconnect();
    MockWebSocket.onCreate = undefined;
  }
});

test('DerivWsClient captures exact JSON data.error message and auto-reconnects on unexpected drop', async () => {
  MockWebSocket.instances = [];
  const states: DerivWsClientStatus[] = [];

  const originalSend = MockWebSocket.prototype.send;
  MockWebSocket.prototype.send = function (this: MockWebSocket, raw: string) {
    originalSend.call(this, raw);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.ticks_history === 'BAD_SYM' && typeof parsed.req_id === 'number') {
      queueMicrotask(() => {
        this.simulateMessage({
          req_id: parsed.req_id,
          msg_type: 'ticks_history',
          error: {
            code: 'InvalidSymbol',
            message: 'Invalid symbol "BAD_SYM".',
          },
        });
      });
    }
  };

  MockWebSocket.onCreate = (ws) => {
    queueMicrotask(() => ws.simulateOpen());
  };

  const client = new DerivWsClient({
    WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    autoReconnect: true,
    reconnectDelayMs: 50,
    heartbeatIntervalMs: 30_000,
    requestTimeoutMs: 2_000,
    onStateChange: (s) => states.push(s),
  });

  try {
    await client.connect();
    assert.equal(client.getState().connected, true);
    assert.equal(client.getState().authorized, false);

    // Request error rejects with exact error.message and exposes it in state.lastError
    await assert.rejects(
      () => client.request({ ticks_history: 'BAD_SYM' }),
      /Invalid symbol "BAD_SYM"\./,
    );
    assert.equal(client.getState().lastError, 'Invalid symbol "BAD_SYM".');

    // Simulate unexpected drop on socket #1
    MockWebSocket.instances[0].simulateDrop();
    assert.equal(client.getState().connected, false);
    assert.equal(client.getState().reconnecting, true);

    await new Promise((r) => setTimeout(r, 120));

    assert.equal(MockWebSocket.instances.length, 2);
    assert.equal(MockWebSocket.instances[1].url, EXPECTED_PUBLIC_URL);
    assert.equal(client.getState().connected, true);
    assert.equal(client.getState().reconnecting, false);
    assert.ok(states.some((s) => s.reconnecting));

    client.disconnect();
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(MockWebSocket.instances.length, 2);
  } finally {
    MockWebSocket.prototype.send = originalSend;
    client.disconnect();
    MockWebSocket.onCreate = undefined;
  }
});

test('PAT OTP flow uses api.derivws.com OTP endpoint with Deriv-App-ID 35hS71sB2oWE3pgLMxXBP when token is provided', async () => {
  MockWebSocket.instances = [];
  MockWebSocket.onCreate = (ws) => {
    queueMicrotask(() => ws.simulateOpen());
  };

  let capturedUrl = '';
  let capturedMethod = '';
  let capturedHeaders: Record<string, string> = {};

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    capturedUrl = typeof input === 'string' ? input : input.toString();
    capturedMethod = init?.method ?? 'GET';
    capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
    return new Response(
      JSON.stringify({
        url: 'wss://api.derivws.com/trading/v1/options/ws/demo?otp=otp-secret-xyz',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  const otpWsUrl = await requestDerivOtpWsUrl({
    accountId: 'VRTC998877',
    token: 'pat-token-123',
    patAppId: DERIV_PAT_APP_ID,
    fetchImpl: mockFetch,
  });

  assert.equal(
    capturedUrl,
    'https://api.derivws.com/trading/v1/options/accounts/VRTC998877/otp',
  );
  assert.equal(capturedMethod, 'POST');
  assert.equal(capturedHeaders.Authorization, 'Bearer pat-token-123');
  assert.equal(capturedHeaders['Deriv-App-ID'], '35hS71sB2oWE3pgLMxXBP');
  assert.equal(otpWsUrl, 'wss://api.derivws.com/trading/v1/options/ws/demo?otp=otp-secret-xyz');

  const client = new DerivWsClient({
    authMode: 'pat_otp',
    getAuthConfig: () => ({
      mode: 'pat_otp',
      accountId: 'VRTC998877',
      token: 'pat-token-123',
      patAppId: DERIV_PAT_APP_ID,
    }),
    fetchImpl: mockFetch,
    WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    autoReconnect: false,
  });

  try {
    await client.connect();
    assert.equal(MockWebSocket.instances.length, 1);
    assert.equal(
      MockWebSocket.instances[0].url,
      'wss://api.derivws.com/trading/v1/options/ws/demo?otp=otp-secret-xyz',
    );
    assert.equal(
      MockWebSocket.instances[0].sentPayloads.some((p) => 'authorize' in p),
      false,
    );
    assert.equal(client.getState().connected, true);
    assert.equal(client.getState().authorized, true);
  } finally {
    client.disconnect();
    MockWebSocket.onCreate = undefined;
  }

  // Exact single-use wss:// URL from OTP response must be preserved verbatim (no rewriting to ws/public)
  const customOtpUrl = await requestDerivOtpWsUrl({
    accountId: 'DOT90004580',
    token: 'pat-token-123',
    patAppId: DERIV_PAT_APP_ID,
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          data: { url: 'wss://ws-eu.derivws.com/custom/otp-channel?otp=single-use-777' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch,
  });
  assert.equal(customOtpUrl, 'wss://ws-eu.derivws.com/custom/otp-channel?otp=single-use-777');
});

test('cryBTCUSD auto-activates Binance backup when browser Deriv WS fails or disconnects', async () => {
  const originalFetch = globalThis.fetch;
  const baseCandles = Array.from({ length: 24 }, (_, idx) => ({
    time: 1740000000 + idx * 60,
    open: 94000 + idx * 10,
    high: 94040 + idx * 10,
    low: 93980 + idx * 10,
    close: 94020 + idx * 10,
    volume: 12.5 + idx,
  }));

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('/api/market/btc')) {
      return new Response(
        JSON.stringify({
          symbol: 'BTCUSDT',
          interval: '1m',
          source: 'binance',
          candles: baseCandles,
          fetchedAt: new Date().toISOString(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('Not mocked', { status: 404 });
  }) as typeof fetch;

  const failingClient = {
    async fetchCandles() {
      throw new Error(`Error de red en WebSocket (${EXPECTED_PUBLIC_URL})`);
    },
  };

  try {
    const result = await fetchSingleDerivOrFallback('cryBTCUSD', '1m', 24, false, failingClient);
    assert.equal(result.usedBinanceBackup, true);
    assert.equal(result.feed.source, 'binance');
    assert.equal(result.feed.symbol, 'BTCUSDT');
    assert.equal(result.feed.candles.length, 24);
    assert.ok(result.derivError?.includes(EXPECTED_PUBLIC_URL));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('DerivWsClient always requests a brand-new single-use OTP token before auto-reconnecting', async () => {
  MockWebSocket.instances = [];
  MockWebSocket.onCreate = (ws) => {
    queueMicrotask(() => ws.simulateOpen());
  };

  let otpCallCount = 0;
  const mockFetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input.toString();
    assert.equal(url, 'https://api.derivws.com/trading/v1/options/accounts/VRTC778899/otp');
    otpCallCount += 1;
    return new Response(
      JSON.stringify({
        url: `wss://api.derivws.com/trading/v1/options/ws/demo?otp=otp-fresh-${otpCallCount}`,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  const client = new DerivWsClient({
    authMode: 'pat_otp',
    getAuthConfig: () => ({
      mode: 'pat_otp',
      accountId: 'VRTC778899',
      token: 'pat-token-reconnect',
      patAppId: DERIV_PAT_APP_ID,
    }),
    fetchImpl: mockFetch,
    WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    autoReconnect: true,
    reconnectDelayMs: 40,
    heartbeatIntervalMs: 30_000,
    requestTimeoutMs: 2_000,
  });

  try {
    await client.connect();
    assert.equal(otpCallCount, 1);
    assert.equal(MockWebSocket.instances.length, 1);
    assert.equal(
      MockWebSocket.instances[0].url,
      'wss://api.derivws.com/trading/v1/options/ws/demo?otp=otp-fresh-1',
    );
    assert.equal(client.getState().authorized, true);

    // Simulate unexpected drop — reconnect must fetch otp-fresh-2 and NOT reuse otp-fresh-1
    MockWebSocket.instances[0].simulateDrop();
    assert.equal(client.getState().authorized, false);
    assert.equal(client.getState().reconnecting, true);

    await new Promise((r) => setTimeout(r, 140));

    assert.equal(otpCallCount, 2);
    assert.equal(MockWebSocket.instances.length, 2);
    assert.equal(
      MockWebSocket.instances[1].url,
      'wss://api.derivws.com/trading/v1/options/ws/demo?otp=otp-fresh-2',
    );
    assert.notEqual(MockWebSocket.instances[0].url, MockWebSocket.instances[1].url);
    assert.equal(client.getState().connected, true);
    assert.equal(client.getState().authorized, true);
    assert.equal(
      MockWebSocket.instances[1].sentPayloads.some((p) => 'authorize' in p),
      false,
    );
  } finally {
    client.disconnect();
    MockWebSocket.onCreate = undefined;
  }
});

