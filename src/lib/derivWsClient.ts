import type {
  Candle,
  DerivAccountMode,
  DerivDiscoveredAccount,
  DerivOpenPosition,
  DerivOrderRequest,
  OrderFlowSoftFilterConfig,
} from '../types/market';
import {
  buildMultiplierProposalPayload,
  classifyDerivAccountMode,
} from './derivTrading.ts';
import { executeWithExponentialBackoff } from './orderFlowSoftFilter.ts';
import { emitRuntimeLog } from './runtimeLogBus.ts';

export const DERIV_NEW_WS_ORIGIN = 'wss://api.derivws.com';
export const DERIV_WS_PUBLIC_BASE_URL = `${DERIV_NEW_WS_ORIGIN}/trading/v1/options/ws/public`;
export const DERIV_WS_DEMO_BASE_URL = `${DERIV_NEW_WS_ORIGIN}/trading/v1/options/ws/demo`;
export const DERIV_WS_REAL_BASE_URL = `${DERIV_NEW_WS_ORIGIN}/trading/v1/options/ws/real`;
export const DERIV_PAT_APP_ID = '35hS71sB2oWE3pgLMxXBP';
export const DERIV_DEFAULT_APP_ID = DERIV_PAT_APP_ID;
export const DERIV_WS_PUBLIC_URL = `${DERIV_WS_PUBLIC_BASE_URL}?app_id=${DERIV_DEFAULT_APP_ID}`;
export const DERIV_REST_ORIGIN = 'https://api.derivws.com';
export const DERIV_OTP_ENDPOINT_BASE = `${DERIV_REST_ORIGIN}/trading/v1/options/accounts`;
export const DERIV_LEGACY_ACCOUNTS_ENDPOINT = `${DERIV_REST_ORIGIN}/trading/v1/options/legacy/accounts`;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
export const DEFAULT_RECONNECT_DELAY_MS = 3_000;
export const DERIV_APP_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

export type DerivAuthMode = 'public' | 'pat_otp';

export interface DerivAuthRuntimeConfig {
  mode: DerivAuthMode;
  accountMode?: DerivAccountMode;
  token?: string;
  accountId?: string;
  patAppId?: string;
}

export interface DerivTradingSnapshot {
  accountMode: DerivAccountMode;
  activeAccountId: string | null;
  authorized: boolean;
  balance: number | null;
  currency: string;
  loginid: string | null;
  openPositions: DerivOpenPosition[];
  updatedAtUtc: string | null;
}

export interface DerivWsClientStatus {
  authMode: DerivAuthMode;
  accountMode: DerivAccountMode;
  activeAccountId: string | null;
  appId: string;
  endpoint: string;
  connected: boolean;
  connecting: boolean;
  reconnecting: boolean;
  authorized: boolean;
  balance: number | null;
  currency: string;
  loginid: string | null;
  reconnectAttempts: number;
  lastConnectedAtUtc: string | null;
  lastErrorAtUtc: string | null;
  lastError: string | null;
}

export interface DerivWsClientOptions {
  url?: string;
  appId?: string;
  authMode?: DerivAuthMode;
  getAuthConfig?: () => DerivAuthRuntimeConfig;
  getToken?: () => string | undefined;
  resilience?: Partial<OrderFlowSoftFilterConfig['resilience']>;
  heartbeatIntervalMs?: number;
  reconnectDelayMs?: number;
  requestTimeoutMs?: number;
  autoReconnect?: boolean;
  onStateChange?: (state: DerivWsClientStatus) => void;
  onTradingUpdate?: (snapshot: DerivTradingSnapshot) => void;
  onAccountsDiscovered?: (
    accounts: DerivDiscoveredAccount[],
    selected: DerivDiscoveredAccount | null,
  ) => void;
  WebSocketImpl?: typeof WebSocket;
  fetchImpl?: typeof fetch;
}

interface PendingRequest {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_WS_RESILIENCE: OrderFlowSoftFilterConfig['resilience'] = {
  max_retries: 5,
  base_delay_ms: DEFAULT_RECONNECT_DELAY_MS,
  max_delay_ms: 15_000,
  jitter_ratio: 0.2,
};

function sanitizeResilience(
  raw?: Partial<OrderFlowSoftFilterConfig['resilience']>,
): OrderFlowSoftFilterConfig['resilience'] {
  return {
    max_retries:
      typeof raw?.max_retries === 'number' && Number.isFinite(raw.max_retries)
        ? Math.max(1, Math.min(12, Math.round(raw.max_retries)))
        : DEFAULT_WS_RESILIENCE.max_retries,
    base_delay_ms:
      typeof raw?.base_delay_ms === 'number' && Number.isFinite(raw.base_delay_ms)
        ? Math.max(20, Math.min(30_000, raw.base_delay_ms))
        : DEFAULT_WS_RESILIENCE.base_delay_ms,
    max_delay_ms:
      typeof raw?.max_delay_ms === 'number' && Number.isFinite(raw.max_delay_ms)
        ? Math.max(100, Math.min(60_000, raw.max_delay_ms))
        : DEFAULT_WS_RESILIENCE.max_delay_ms,
    jitter_ratio:
      typeof raw?.jitter_ratio === 'number' && Number.isFinite(raw.jitter_ratio)
        ? Math.max(0, Math.min(0.5, raw.jitter_ratio))
        : DEFAULT_WS_RESILIENCE.jitter_ratio,
  };
}

function maybeUnref(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void {
  const withUnref = timer as unknown as { unref?: () => void };
  if (typeof withUnref.unref === 'function') {
    withUnref.unref();
  }
}

export function normalizeDerivAppId(rawAppId?: string | null): string {
  let clean = (rawAppId ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\r\n]+/g, '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
  for (let i = 0; i < 4; i++) {
    const prev = clean;
    clean = clean
      .replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '')
      .replace(/[,;]+$/g, '')
      .trim();
    if (clean === prev) break;
  }
  return clean;
}

export function isValidDerivAppId(rawAppId: string | null | undefined): boolean {
  const clean = normalizeDerivAppId(rawAppId);
  return DERIV_APP_ID_REGEX.test(clean);
}

export function sanitizeDerivAppId(rawAppId?: string | null): string {
  const clean = normalizeDerivAppId(rawAppId);
  if (!clean) {
    return DERIV_DEFAULT_APP_ID;
  }
  if (!isValidDerivAppId(clean)) {
    throw new Error(
      `App ID de Deriv inválido ("${clean}"). Debe ser alfanumérico (letras, números, _ o -).`,
    );
  }
  return clean;
}

export const DERIV_MAX_TOKEN_LENGTH = 4096;

export interface DerivTokenDiagnostic {
  length: number;
  isEmpty: boolean;
  issues: string[];
  summary: string | null;
}

/**
 * Cleans whitespace, CR/LF line breaks, zero-width/control chars, wrapping quotes,
 * stray trailing punctuation (`,` / `;`), and repeated `Bearer ` prefixes from a token
 * before storing or sending it to `api.derivws.com`.
 */
export function normalizeDerivBearerToken(rawToken?: string | null): string {
  let clean = (rawToken ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\r\n]+/g, '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();

  // Repeatedly peel wrapping quotes / backticks / `Bearer ` prefixes (e.g. `"Bearer pat_..."`)
  for (let i = 0; i < 4; i++) {
    const prev = clean;
    clean = clean
      .replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '')
      .replace(/^Bearer\s+/i, '')
      .replace(/[,;]+$/g, '')
      .trim();
    if (clean === prev) break;
  }

  return clean.slice(0, DERIV_MAX_TOKEN_LENGTH);
}

/**
 * Non-blocking diagnostic for Deriv `api.derivws.com` bearer tokens.
 * Never returns or exposes the token value itself—only metadata and exact rule descriptions.
 */
export function diagnoseDerivTokenIssue(rawToken?: string | null): DerivTokenDiagnostic {
  const token = normalizeDerivBearerToken(rawToken);
  const issues: string[] = [];

  if (!token) {
    return {
      length: 0,
      isEmpty: true,
      issues: ['El token está vacío tras limpiar espacios, saltos de línea y comillas.'],
      summary: 'El token está vacío tras limpiar espacios, saltos de línea y comillas.',
    };
  }

  if (/\s/.test(token)) {
    issues.push('contiene espacios o tabulaciones internas');
  }
  if (/[^\x21-\x7E]/.test(token)) {
    issues.push('contiene caracteres no ASCII o invisibles');
  }
  if (token.length < 10) {
    issues.push(`longitud muy corta (${token.length} caracteres)`);
  }
  if (/^PAT_/.test(token)) {
    issues.push('el prefijo "PAT_" debe ir en minúsculas ("pat_")');
  } else if (!token.startsWith('pat_') && !token.startsWith('ory_at_')) {
    issues.push(
      'no empieza con "pat_" (PAT de la nueva plataforma) ni "ory_at_" (OAuth2); api.derivws.com rechaza tokens legacy de v3 con "Invalid token format"',
    );
  }

  const summary =
    issues.length > 0
      ? `Diagnóstico de token (len=${token.length}): ${issues.join('; ')}.`
      : null;

  return {
    length: token.length,
    isEmpty: false,
    issues,
    summary,
  };
}

export function isDerivOAuthToken(rawToken?: string | null): boolean {
  return normalizeDerivBearerToken(rawToken).startsWith('ory_at_');
}

/**
 * Builds official api.derivws.com REST headers per developers.deriv.com/llms.txt:
 * - Always sends `Authorization: Bearer <token>`
 * - Sends `Deriv-App-ID` (required for PAT auth; optional/omitted for OAuth `ory_at_` tokens)
 */
export function buildDerivRestHeaders(
  rawToken: string,
  rawPatAppId?: string | null,
): {
  headers: Record<string, string>;
  authKind: 'oauth' | 'pat';
  hasAppIdHeader: boolean;
} {
  const token = normalizeDerivBearerToken(rawToken);
  const authKind: 'oauth' | 'pat' = token.startsWith('ory_at_') ? 'oauth' : 'pat';
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  const cleanExplicitAppId = normalizeDerivAppId(rawPatAppId);
  if (authKind === 'pat') {
    headers['Deriv-App-ID'] = sanitizeDerivAppId(cleanExplicitAppId);
  } else if (cleanExplicitAppId && isValidDerivAppId(cleanExplicitAppId)) {
    headers['Deriv-App-ID'] = cleanExplicitAppId;
  }
  return {
    headers,
    authKind,
    hasAppIdHeader: Boolean(headers['Deriv-App-ID']),
  };
}

function isPermanentDerivAuthError(message: string): boolean {
  return /invalid token format|invalid or expired token|missing authorization header|unauthorized|deriv-app-id header is required|http 401\b|http 403\b/i.test(
    message,
  );
}

function classifyDerivHttpStatus(status: number, errorText: string | null): string | null {
  const lower = (errorText ?? '').toLowerCase();
  if (status === 401) {
    if (lower.includes('invalid token format')) return 'formato de token rechazado';
    if (lower.includes('expired')) return 'token inválido o vencido';
    return 'no autorizado (verificá el token y Deriv-App-ID)';
  }
  if (status === 403) return 'sin permisos (el token necesita el scope "trade")';
  if (status === 404) return 'ruta o Account ID no encontrado en api.derivws.com';
  return null;
}

function formatDerivAuthRestError(params: {
  prefix: string;
  method: 'GET' | 'POST';
  url: string;
  status: number;
  errorText: string | null;
  token: string;
  authKind: 'oauth' | 'pat';
  hasAppIdHeader: boolean;
}): string {
  let routePath = params.url;
  try {
    routePath = new URL(params.url).pathname;
  } catch {
    // keep raw string
  }
  const realMessage = params.errorText || `HTTP ${params.status}`;
  const statusTag = `HTTP ${params.status}`;
  const base = params.errorText
    ? `${params.prefix} (${statusTag}): ${params.errorText}`
    : `${params.prefix} (${statusTag})`;
  const category = classifyDerivHttpStatus(params.status, params.errorText);
  const diag =
    params.status === 401 ||
    /invalid token format|invalid or expired token|missing authorization header/i.test(realMessage)
      ? diagnoseDerivTokenIssue(params.token)
      : null;

  const metaParts = [
    `${params.method} ${routePath}`,
    statusTag,
    `auth=${params.authKind.toUpperCase()}`,
    `appIdHeader=${params.hasAppIdHeader ? 'yes' : 'no'}`,
    `tokenLen=${normalizeDerivBearerToken(params.token).length}`,
  ];
  if (category) {
    metaParts.push(category);
  }
  if (diag?.summary) {
    metaParts.push(diag.summary);
  }

  console.warn(`[DerivAuth] ${base} | ${metaParts.join(' · ')}`);
  emitRuntimeLog({
    source: 'http',
    level: 'error',
    message: base,
    detail: metaParts.join(' · '),
    statusCode: params.status,
    route: `${params.method} ${routePath}`,
  });

  const userExtras: string[] = [];
  if (category) userExtras.push(category);
  if (diag?.summary) userExtras.push(diag.summary);
  return userExtras.length > 0 ? `${base} — ${userExtras.join('. ')}` : base;
}

export function maskDerivOtpUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.searchParams.has('otp')) {
      parsed.searchParams.set('otp', '••••');
    }
    return parsed.toString();
  } catch {
    return rawUrl.replace(/([?&]otp=)[^&]+/i, '$1••••');
  }
}

export function buildDerivPublicWsUrl(appId: string = DERIV_DEFAULT_APP_ID): string {
  const cleanAppId = sanitizeDerivAppId(appId);
  return `${DERIV_WS_PUBLIC_BASE_URL}?app_id=${encodeURIComponent(cleanAppId)}`;
}

export function normalizeDerivPlatformWsUrl(
  rawUrl?: string | null,
  fallbackAppId: string = DERIV_DEFAULT_APP_ID,
): string {
  const cleanAppId = sanitizeDerivAppId(fallbackAppId);
  if (!rawUrl || !rawUrl.trim()) {
    return buildDerivPublicWsUrl(cleanAppId);
  }
  try {
    const parsed = new URL(rawUrl.trim());
    const legacyOrMalformedHost =
      parsed.hostname === 'ws.derivws.com' ||
      parsed.hostname === 'derivws.com' ||
      parsed.hostname === 'https';

    if (legacyOrMalformedHost || !parsed.pathname.includes('/trading/v1/options/ws/')) {
      const paramAppId = parsed.searchParams.get('app_id');
      const effectiveAppId = paramAppId && isValidDerivAppId(paramAppId) ? paramAppId.trim() : cleanAppId;
      return buildDerivPublicWsUrl(effectiveAppId);
    }

    parsed.protocol = 'wss:';
    parsed.hostname = 'api.derivws.com';
    // Never inject app_id onto OTP-authenticated /ws/demo or /ws/real URLs
    const isOtpSocket =
      parsed.pathname.includes('/ws/demo') || parsed.pathname.includes('/ws/real');
    if (!isOtpSocket && !parsed.searchParams.get('otp') && !parsed.searchParams.get('app_id')) {
      parsed.searchParams.set('app_id', cleanAppId);
    }
    return parsed.toString();
  } catch {
    return buildDerivPublicWsUrl(cleanAppId);
  }
}

export function extractDerivErrorMessage(errorField: unknown): string | null {
  if (!errorField) return null;
  if (typeof errorField === 'string' && errorField.trim()) {
    return errorField.trim();
  }
  if (typeof errorField === 'object') {
    const obj = errorField as {
      message?: unknown;
      code?: unknown;
      detail?: { message?: unknown } | string;
    };
    if (obj.detail && typeof obj.detail === 'object' && typeof obj.detail.message === 'string' && obj.detail.message.trim()) {
      return obj.detail.message.trim();
    }
    if (typeof obj.detail === 'string' && obj.detail.trim()) {
      return obj.detail.trim();
    }
    if (typeof obj.message === 'string' && obj.message.trim()) {
      return obj.message.trim();
    }
    if (typeof obj.code === 'string' && obj.code.trim()) {
      return obj.code.trim();
    }
    try {
      return JSON.stringify(errorField);
    } catch {
      return 'Error reportado por Deriv WS';
    }
  }
  return String(errorField);
}

async function readDerivRestResponse(res: Response): Promise<{
  body: Record<string, unknown> | null;
  errorText: string | null;
}> {
  const rawText = await res.text().catch(() => '');
  let body: Record<string, unknown> | null = null;
  if (rawText.trim()) {
    try {
      const parsed = JSON.parse(rawText) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = null;
    }
  }
  if (res.ok) {
    return { body, errorText: null };
  }
  const apiErr =
    (Array.isArray(body?.errors) ? extractDerivErrorMessage(body.errors[0]) : null) ||
    extractDerivErrorMessage(body?.error) ||
    (typeof body?.message === 'string' && body.message.trim() ? body.message.trim() : null) ||
    (rawText.trim() ? rawText.trim().slice(0, 320) : null);
  return {
    body,
    errorText: apiErr || `HTTP ${res.status}`,
  };
}

function classifyContractDirection(contractType: string): DerivOpenPosition['direction'] {
  const upper = contractType.toUpperCase();
  if (upper.includes('UP') || upper.includes('CALL') || upper === 'BUY') return 'long';
  if (upper.includes('DOWN') || upper.includes('PUT') || upper === 'SELL') return 'short';
  return 'other';
}

function parseFiniteNum(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function extractLimitOrderVal(raw: unknown): number | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { order_amount?: unknown; value?: unknown };
  return parseFiniteNum(obj.order_amount ?? obj.value);
}

function parseDiscoveredAccountEntry(
  raw: unknown,
  source: DerivDiscoveredAccount['source'],
  fallbackLoginId?: string,
): DerivDiscoveredAccount | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const accountId = String(
    obj.account_id ?? obj.accountId ?? obj.loginid ?? fallbackLoginId ?? '',
  ).trim();
  if (!accountId) return null;
  const rawType = typeof obj.account_type === 'string'
    ? obj.account_type
    : typeof obj.type === 'string'
      ? obj.type
      : null;
  const isVirtual =
    obj.is_virtual === 1 || obj.is_virtual === true ? 'demo' : rawType;
  const currency =
    typeof obj.currency === 'string' && obj.currency.trim()
      ? obj.currency.trim().toUpperCase()
      : 'USD';
  const status =
    typeof obj.status === 'string' && obj.status.trim() ? obj.status.trim() : 'active';
  const group =
    typeof obj.group === 'string' && obj.group.trim() ? obj.group.trim() : null;
  return {
    accountId,
    accountType: classifyDerivAccountMode(accountId, isVirtual),
    currency,
    balance: parseFiniteNum(obj.balance),
    status,
    group,
    source,
  };
}

function extractAccountsFromPayload(
  body: Record<string, unknown> | null,
  source: DerivDiscoveredAccount['source'],
): DerivDiscoveredAccount[] {
  if (!body) return [];
  const dataField = body.data ?? body.accounts ?? body;
  const out: DerivDiscoveredAccount[] = [];
  const seen = new Set<string>();

  const pushUnique = (acc: DerivDiscoveredAccount | null) => {
    if (!acc || seen.has(acc.accountId)) return;
    seen.add(acc.accountId);
    out.push(acc);
  };

  if (Array.isArray(dataField)) {
    for (const item of dataField) {
      pushUnique(parseDiscoveredAccountEntry(item, source));
    }
    return out;
  }

  if (dataField && typeof dataField === 'object') {
    const obj = dataField as Record<string, unknown>;
    if (Array.isArray(obj.accounts)) {
      for (const item of obj.accounts) {
        pushUnique(parseDiscoveredAccountEntry(item, source));
      }
      return out;
    }
    // Legacy endpoint groups accounts by loginid key (e.g. { CR90000123: {...} })
    for (const [key, val] of Object.entries(obj)) {
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        const parsed = parseDiscoveredAccountEntry(val, source, key);
        if (parsed) pushUnique(parsed);
      }
    }
  }
  return out;
}

/**
 * Fetches trading accounts for the authenticated PAT/Bearer token per the official
 * Deriv Options API v1 documentation:
 *   GET https://api.derivws.com/trading/v1/options/accounts
 *   Headers: Authorization: Bearer <token>, Deriv-App-ID: <appId>
 */
export async function fetchDerivOptionsAccounts(params: {
  token: string;
  patAppId?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<DerivDiscoveredAccount[]> {
  const token = normalizeDerivBearerToken(params.token);
  const doFetch = params.fetchImpl ?? fetch;

  if (!token) {
    throw new Error('Falta el API Token de Deriv para consultar tus cuentas en api.derivws.com.');
  }

  const { headers, authKind, hasAppIdHeader } = buildDerivRestHeaders(token, params.patAppId);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1_000, params.timeoutMs ?? 8_000));
  maybeUnref(timer);

  const startedAt = Date.now();
  try {
    const res = await doFetch(DERIV_OTP_ENDPOINT_BASE, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    const durationMs = Date.now() - startedAt;
    const parsed = await readDerivRestResponse(res);
    if (!res.ok) {
      throw new Error(
        formatDerivAuthRestError({
          prefix: 'Error obteniendo cuentas de Deriv',
          method: 'GET',
          url: DERIV_OTP_ENDPOINT_BASE,
          status: res.status,
          errorText: parsed.errorText,
          token,
          authKind,
          hasAppIdHeader,
        }),
      );
    }

    const accounts = extractAccountsFromPayload(parsed.body, 'options_v1');
    emitRuntimeLog({
      source: 'http',
      level: 'ok',
      message: `Cuentas Deriv obtenidas (${accounts.length})`,
      detail: `auth=${authKind.toUpperCase()} · appIdHeader=${hasAppIdHeader ? 'yes' : 'no'}`,
      statusCode: res.status,
      durationMs,
      route: 'GET /trading/v1/options/accounts',
    });
    return accounts;
  } catch (err) {
    if (!(err instanceof Error && /HTTP \d+/.test(err.message))) {
      emitRuntimeLog({
        source: 'http',
        level: 'error',
        message: 'Fallo de red consultando cuentas Deriv',
        detail: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - startedAt,
        route: 'GET /trading/v1/options/accounts',
      });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function selectAccountForMode(
  accounts: DerivDiscoveredAccount[],
  accountMode: DerivAccountMode,
  preferredAccountId?: string | null,
): DerivDiscoveredAccount | null {
  const cleanPref = (preferredAccountId ?? '').trim();
  if (cleanPref) {
    const exact = accounts.find((a) => a.accountId === cleanPref);
    if (exact) return exact;
  }
  const byMode = accounts.filter((a) => a.accountType === accountMode);
  if (byMode.length === 0) return null;
  // Prefer active Options v1 USD account first (required by /accounts/{accountId}/otp)
  const sorted = [...byMode].sort((a, b) => {
    const score = (acc: DerivDiscoveredAccount) =>
      (acc.source === 'options_v1' ? 10 : 0) +
      (acc.status.toLowerCase() === 'active' ? 4 : 0) +
      (acc.currency === 'USD' ? 2 : 0);
    return score(b) - score(a);
  });
  return sorted[0] ?? null;
}

export async function requestDerivOtpWsUrl(params: {
  accountId: string;
  accountMode?: DerivAccountMode;
  token: string;
  patAppId?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<string> {
  const accountId = normalizeDerivAppId(params.accountId);
  const token = normalizeDerivBearerToken(params.token);
  const doFetch = params.fetchImpl ?? fetch;

  if (!accountId) {
    throw new Error(
      'Falta el Account ID de Deriv (DOT.../ROT... o VRTC.../CR...) para autenticar con token en api.derivws.com.',
    );
  }
  if (!token) {
    throw new Error('Falta el API Token de Deriv para solicitar la URL WebSocket OTP.');
  }

  const { headers, authKind, hasAppIdHeader } = buildDerivRestHeaders(token, params.patAppId);
  const endpoint = `${DERIV_OTP_ENDPOINT_BASE}/${encodeURIComponent(accountId)}/otp`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1_000, params.timeoutMs ?? 8_000));
  maybeUnref(timer);

  const startedAt = Date.now();
  try {
    const res = await doFetch(endpoint, {
      method: 'POST',
      headers,
      signal: controller.signal,
    });
    const durationMs = Date.now() - startedAt;

    const { body, errorText } = await readDerivRestResponse(res);
    if (!res.ok) {
      throw new Error(
        formatDerivAuthRestError({
          prefix: 'Error OTP de Deriv',
          method: 'POST',
          url: endpoint,
          status: res.status,
          errorText,
          token,
          authKind,
          hasAppIdHeader,
        }),
      );
    }

    const nestedData =
      body?.data && typeof body.data === 'object' && !Array.isArray(body.data)
        ? (body.data as Record<string, unknown>)
        : null;

    const rawWsUrl =
      (typeof nestedData?.url === 'string' && nestedData.url.trim()) ||
      (typeof body?.url === 'string' && body.url.trim()) ||
      (typeof nestedData?.ws_url === 'string' && nestedData.ws_url.trim()) ||
      (typeof body?.ws_url === 'string' && body.ws_url.trim()) ||
      (typeof nestedData?.wsUrl === 'string' && nestedData.wsUrl.trim()) ||
      (typeof body?.wsUrl === 'string' && body.wsUrl.trim()) ||
      (typeof body?.websocket_url === 'string' && body.websocket_url.trim()) ||
      '';

    if (rawWsUrl.startsWith('wss://') || rawWsUrl.startsWith('ws://')) {
      try {
        const parsedOtpUrl = new URL(rawWsUrl);
        if (parsedOtpUrl.protocol === 'ws:') {
          parsedOtpUrl.protocol = 'wss:';
        }
        if (parsedOtpUrl.protocol === 'wss:') {
          const finalUrl = parsedOtpUrl.toString();
          emitRuntimeLog({
            source: 'http',
            level: 'ok',
            message: `URL WebSocket OTP emitida (${accountId})`,
            detail: maskDerivOtpUrl(finalUrl),
            statusCode: res.status,
            durationMs,
            route: `POST /trading/v1/options/accounts/${accountId}/otp`,
          });
          return finalUrl;
        }
      } catch {
        // Fall through to error below
      }
      throw new Error(`La API OTP de Deriv devolvió una URL WebSocket inválida: ${maskDerivOtpUrl(rawWsUrl)}`);
    }

    const otpCode =
      (typeof nestedData?.otp === 'string' && nestedData.otp.trim()) ||
      (typeof body?.otp === 'string' && body.otp.trim()) ||
      '';
    if (otpCode) {
      const inferredMode = params.accountMode ?? classifyDerivAccountMode(accountId);
      const baseWs = inferredMode === 'real' ? DERIV_WS_REAL_BASE_URL : DERIV_WS_DEMO_BASE_URL;
      const finalUrl = `${baseWs}?otp=${encodeURIComponent(otpCode)}`;
      emitRuntimeLog({
        source: 'http',
        level: 'ok',
        message: `Código OTP emitido (${accountId} · ${inferredMode.toUpperCase()})`,
        detail: maskDerivOtpUrl(finalUrl),
        statusCode: res.status,
        durationMs,
        route: `POST /trading/v1/options/accounts/${accountId}/otp`,
      });
      return finalUrl;
    }

    throw new Error('La API OTP de Deriv no devolvió una URL WebSocket válida con ?otp=');
  } catch (err) {
    if (!(err instanceof Error && /HTTP \d+/.test(err.message))) {
      emitRuntimeLog({
        source: 'http',
        level: 'error',
        message: `Fallo OTP Deriv (${accountId})`,
        detail: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - startedAt,
        route: `POST /trading/v1/options/accounts/${accountId}/otp`,
      });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Managed Deriv WebSocket client for the official api.derivws.com platform:
 * - Public mode (`wss://api.derivws.com/trading/v1/options/ws/public?app_id=...`) without `authorize`.
 * - Authenticated Demo/Real mode via OTP (`POST /trading/v1/options/accounts/{accountId}/otp`)
 *   with live `balance`, `portfolio`, `proposal_open_contract`, `proposal`/`buy`, and `sell` support.
 * - Captures exact `data.error` messages in `onmessage`, keeps a 30s `{ ping: 1 }` heartbeat,
 *   and reconnects after 3s on unexpected `onclose`.
 */
export class DerivWsClient {
  private readonly defaultUrl: string | undefined;
  private readonly defaultAppId: string;
  private readonly defaultAuthMode: DerivAuthMode;
  private readonly getAuthConfig?: () => DerivAuthRuntimeConfig;
  private readonly getToken?: () => string | undefined;
  private readonly resilience: OrderFlowSoftFilterConfig['resilience'];
  private readonly heartbeatIntervalMs: number;
  private readonly reconnectDelayMs: number;
  private readonly requestTimeoutMs: number;
  private readonly autoReconnect: boolean;
  private readonly onStateChange?: (state: DerivWsClientStatus) => void;
  private readonly onTradingUpdate?: (snapshot: DerivTradingSnapshot) => void;
  private readonly onAccountsDiscovered?: (
    accounts: DerivDiscoveredAccount[],
    selected: DerivDiscoveredAccount | null,
  ) => void;
  private readonly WebSocketCtor: typeof WebSocket;
  private readonly fetchImpl?: typeof fetch;

  private ws: WebSocket | null = null;
  private connectPromise: Promise<void> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pendingRequests = new Map<number, PendingRequest>();
  private subscribedContractIds = new Set<number>();
  private openPositions = new Map<number, DerivOpenPosition>();
  private nextReqId = 1;

  private activeEndpoint: string;
  private activeAuthMode: DerivAuthMode;
  private activeAccountMode: DerivAccountMode = 'demo';
  private activeAccountId: string | null = null;
  private activeAppId: string;
  private manuallyClosed = false;
  private connected = false;
  private connecting = false;
  private reconnecting = false;
  private authorized = false;
  private balance: number | null = null;
  private currency = 'USD';
  private loginid: string | null = null;
  private lastTradingUpdateUtc: string | null = null;
  private reconnectAttempts = 0;
  private lastConnectedAtUtc: string | null = null;
  private lastErrorAtUtc: string | null = null;
  private lastError: string | null = null;
  private lastOtpWsUrl: string | null = null;
  private otpInvalidated = false;

  constructor(options: DerivWsClientOptions = {}) {
    this.defaultUrl = options.url;
    this.defaultAppId = sanitizeDerivAppId(options.appId ?? DERIV_DEFAULT_APP_ID);
    this.defaultAuthMode = options.authMode ?? 'public';
    this.getAuthConfig = options.getAuthConfig;
    this.getToken = options.getToken;
    this.resilience = sanitizeResilience(options.resilience);
    this.heartbeatIntervalMs = Math.max(5_000, options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS);
    this.reconnectDelayMs =
      typeof options.reconnectDelayMs === 'number' && Number.isFinite(options.reconnectDelayMs)
        ? Math.max(20, Math.min(30_000, options.reconnectDelayMs))
        : typeof options.resilience?.base_delay_ms === 'number'
          ? Math.max(20, Math.min(30_000, options.resilience.base_delay_ms))
          : DEFAULT_RECONNECT_DELAY_MS;
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? 5_000);
    this.autoReconnect = options.autoReconnect ?? true;
    this.onStateChange = options.onStateChange;
    this.onTradingUpdate = options.onTradingUpdate;
    this.onAccountsDiscovered = options.onAccountsDiscovered;
    this.WebSocketCtor = options.WebSocketImpl ?? WebSocket;
    this.fetchImpl = options.fetchImpl;

    const initialCfg = this.resolveAuthConfig();
    this.activeAppId = initialCfg.appId;
    this.activeAuthMode = initialCfg.mode;
    this.activeAccountMode = initialCfg.accountMode;
    this.activeAccountId = initialCfg.accountId || null;
    this.activeEndpoint = normalizeDerivPlatformWsUrl(this.defaultUrl, initialCfg.appId);
  }

  private resolveAuthConfig(): {
    mode: DerivAuthMode;
    accountMode: DerivAccountMode;
    token: string;
    accountId: string;
    appId: string;
    appIdError: string | null;
  } {
    const cfg = this.getAuthConfig?.();
    const token = normalizeDerivBearerToken(cfg?.token ?? this.getToken?.());
    const accountId = normalizeDerivAppId(cfg?.accountId);
    const accountMode: DerivAccountMode = cfg?.accountMode === 'real' ? 'real' : 'demo';
    const rawAppId = normalizeDerivAppId(cfg?.patAppId ?? this.defaultAppId);
    let appId = this.defaultAppId;
    let appIdError: string | null = null;
    const isOAuth = Boolean(token && isDerivOAuthToken(token));
    if (rawAppId) {
      if (isValidDerivAppId(rawAppId)) {
        appId = rawAppId;
      } else if (!isOAuth) {
        appIdError = `App ID de Deriv inválido ("${rawAppId}"). Debe ser alfanumérico (letras, números, _ o -).`;
      }
    }
    const mode: DerivAuthMode =
      token && accountId
        ? 'pat_otp'
        : token && cfg?.mode === 'pat_otp'
          ? 'pat_otp'
          : cfg?.mode === 'pat_otp'
            ? 'public'
            : (cfg?.mode ?? this.defaultAuthMode);
    return { mode, accountMode, token, accountId, appId, appIdError };
  }

  public getState(): DerivWsClientStatus {
    return {
      authMode: this.activeAuthMode,
      accountMode: this.activeAccountMode,
      activeAccountId: this.activeAccountId,
      appId: this.activeAppId,
      endpoint: this.activeEndpoint,
      connected: this.connected,
      connecting: this.connecting,
      reconnecting: this.reconnecting,
      authorized: this.authorized,
      balance: this.balance,
      currency: this.currency,
      loginid: this.loginid,
      reconnectAttempts: this.reconnectAttempts,
      lastConnectedAtUtc: this.lastConnectedAtUtc,
      lastErrorAtUtc: this.lastErrorAtUtc,
      lastError: this.lastError,
    };
  }

  public getTradingSnapshot(): DerivTradingSnapshot {
    return {
      accountMode: this.activeAccountMode,
      activeAccountId: this.activeAccountId,
      authorized: this.authorized,
      balance: this.balance,
      currency: this.currency,
      loginid: this.loginid,
      openPositions: this.getOpenPositions(),
      updatedAtUtc: this.lastTradingUpdateUtc,
    };
  }

  public getOpenPositions(): DerivOpenPosition[] {
    return Array.from(this.openPositions.values()).sort(
      (a, b) => (b.purchaseTime ?? 0) - (a.purchaseTime ?? 0),
    );
  }

  private emitState(): void {
    this.onStateChange?.(this.getState());
  }

  private emitTradingUpdate(): void {
    this.lastTradingUpdateUtc = new Date().toISOString();
    this.onTradingUpdate?.(this.getTradingSnapshot());
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private startHeartbeat(): void {
    this.clearHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === this.WebSocketCtor.OPEN) {
        try {
          this.ws.send(JSON.stringify({ ping: 1 }));
        } catch {
          // Close handler triggers automatic 3s reconnect
        }
      }
    }, this.heartbeatIntervalMs);
    maybeUnref(this.heartbeatTimer);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private rejectAllPending(reason: string): void {
    for (const [reqId, pending] of this.pendingRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      this.pendingRequests.delete(reqId);
    }
  }

  private allocateReqId(): number {
    const id = this.nextReqId;
    this.nextReqId = this.nextReqId >= 1_000_000_000 ? 1 : this.nextReqId + 1;
    return id;
  }

  private scheduleReconnect(): void {
    if (!this.autoReconnect || this.manuallyClosed || this.reconnectTimer) {
      return;
    }
    this.reconnectAttempts += 1;
    this.reconnecting = true;
    // Invalidate any previously used single-use OTP URL before scheduling reconnect
    this.otpInvalidated = true;
    this.lastOtpWsUrl = null;
    this.authorized = false;
    emitRuntimeLog({
      source: 'ws',
      level: 'warn',
      message:
        this.activeAuthMode === 'pat_otp'
          ? `Reconectando WebSocket Deriv (intento #${this.reconnectAttempts}) · se solicitará un nuevo token OTP`
          : `Reconectando WebSocket Deriv (intento #${this.reconnectAttempts})`,
      detail: `Reintento en ${this.reconnectDelayMs}ms`,
    });
    this.emitState();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.manuallyClosed) return;
      void this.connect().catch(() => {
        // onclose / error handler schedules the next 3s reconnect automatically
      });
    }, this.reconnectDelayMs);
    maybeUnref(this.reconnectTimer);
  }

  private sendRaw(socket: WebSocket, payload: Record<string, unknown>): void {
    if (socket.readyState === this.WebSocketCtor.OPEN) {
      try {
        socket.send(JSON.stringify(payload));
      } catch {
        // ignore transient send errors on closing socket
      }
    }
  }

  private applyBalanceMessage(data: Record<string, unknown>): void {
    const rawBal = data.balance;
    if (!rawBal || typeof rawBal !== 'object') return;
    const obj = rawBal as Record<string, unknown>;
    const bal = parseFiniteNum(obj.balance);
    if (bal !== null) {
      this.balance = bal;
    }
    if (typeof obj.currency === 'string' && obj.currency.trim()) {
      this.currency = obj.currency.trim().toUpperCase();
    }
    if (typeof obj.loginid === 'string' && obj.loginid.trim()) {
      this.loginid = obj.loginid.trim();
    }
    this.emitState();
    this.emitTradingUpdate();
  }

  private applyPortfolioMessage(socket: WebSocket, data: Record<string, unknown>): void {
    const rawPortfolio = data.portfolio;
    if (!rawPortfolio || typeof rawPortfolio !== 'object') return;
    const contracts = (rawPortfolio as { contracts?: unknown }).contracts;
    if (!Array.isArray(contracts)) return;

    const liveIds = new Set<number>();
    for (const row of contracts) {
      if (!row || typeof row !== 'object') continue;
      const c = row as Record<string, unknown>;
      const id = parseFiniteNum(c.contract_id);
      if (id === null) continue;
      liveIds.add(id);

      const existing = this.openPositions.get(id);
      const contractType = String(c.contract_type ?? existing?.contractType ?? '');
      const buyPrice = parseFiniteNum(c.buy_price) ?? existing?.buyPrice ?? 0;
      const payout = parseFiniteNum(c.payout);
      const pos: DerivOpenPosition = {
        contractId: id,
        // Official api.derivws.com renamed `symbol` -> `underlying_symbol` in portfolio responses
        symbol: String(c.underlying_symbol ?? c.symbol ?? existing?.symbol ?? ''),
        contractType,
        direction: classifyContractDirection(contractType),
        longcode: String(c.longcode ?? existing?.longcode ?? ''),
        buyPrice,
        bidPrice: existing?.bidPrice ?? (payout !== null && !existing ? buyPrice : buyPrice),
        profit: existing?.profit ?? 0,
        profitPct: existing?.profitPct ?? 0,
        currency: String(c.currency ?? existing?.currency ?? this.currency ?? 'USD'),
        entrySpot: existing?.entrySpot ?? null,
        currentSpot: existing?.currentSpot ?? null,
        multiplier: existing?.multiplier ?? null,
        stopLoss: existing?.stopLoss ?? null,
        takeProfit: existing?.takeProfit ?? null,
        purchaseTime: parseFiniteNum(c.purchase_time) ?? existing?.purchaseTime ?? null,
        isValidToSell: existing?.isValidToSell ?? true,
      };
      this.openPositions.set(id, pos);

      if (!this.subscribedContractIds.has(id)) {
        this.subscribedContractIds.add(id);
        this.sendRaw(socket, {
          proposal_open_contract: 1,
          contract_id: id,
          subscribe: 1,
        });
      }
    }

    const nowSec = Math.floor(Date.now() / 1000);
    for (const existingId of Array.from(this.openPositions.keys())) {
      if (!liveIds.has(existingId)) {
        const existingPos = this.openPositions.get(existingId);
        const ageSec = existingPos?.purchaseTime ? nowSec - existingPos.purchaseTime : 999;
        // Keep freshly opened optimistic positions for a few seconds until Deriv indexes them
        if (ageSec >= 0 && ageSec <= 5) {
          continue;
        }
        this.openPositions.delete(existingId);
        this.subscribedContractIds.delete(existingId);
      }
    }
    this.emitTradingUpdate();
  }

  private applyOpenContractMessage(socket: WebSocket, data: Record<string, unknown>): void {
    const rawPoc = data.proposal_open_contract;
    if (!rawPoc || typeof rawPoc !== 'object') return;
    const poc = rawPoc as Record<string, unknown>;
    const id = parseFiniteNum(poc.contract_id);
    if (id === null) return;

    const isSold = Number(poc.is_sold) === 1 || String(poc.status ?? '').toLowerCase() === 'sold';
    if (isSold) {
      this.openPositions.delete(id);
      this.subscribedContractIds.delete(id);
      this.emitTradingUpdate();
      this.sendRaw(socket, { balance: 1 });
      return;
    }

    const existing = this.openPositions.get(id);
    const contractType = String(poc.contract_type ?? existing?.contractType ?? '');
    const buyPrice = parseFiniteNum(poc.buy_price) ?? existing?.buyPrice ?? 0;
    const bidPrice = parseFiniteNum(poc.bid_price) ?? existing?.bidPrice ?? buyPrice;
    const profit = parseFiniteNum(poc.profit) ?? Number((bidPrice - buyPrice).toFixed(2));
    const profitPct =
      parseFiniteNum(poc.profit_percentage) ??
      (buyPrice > 0 ? Number(((profit / buyPrice) * 100).toFixed(2)) : 0);

    const limitOrder =
      poc.limit_order && typeof poc.limit_order === 'object'
        ? (poc.limit_order as Record<string, unknown>)
        : null;

    const pos: DerivOpenPosition = {
      contractId: id,
      symbol: String(poc.underlying_symbol ?? poc.underlying ?? poc.symbol ?? existing?.symbol ?? ''),
      contractType,
      direction: classifyContractDirection(contractType),
      longcode: String(poc.longcode ?? existing?.longcode ?? ''),
      buyPrice,
      bidPrice,
      profit,
      profitPct,
      currency: String(poc.currency ?? existing?.currency ?? this.currency ?? 'USD'),
      entrySpot: parseFiniteNum(poc.entry_spot ?? poc.entry_tick) ?? existing?.entrySpot ?? null,
      currentSpot: parseFiniteNum(poc.current_spot) ?? existing?.currentSpot ?? null,
      multiplier: parseFiniteNum(poc.multiplier) ?? existing?.multiplier ?? null,
      stopLoss: limitOrder ? extractLimitOrderVal(limitOrder.stop_loss) : (existing?.stopLoss ?? null),
      takeProfit: limitOrder ? extractLimitOrderVal(limitOrder.take_profit) : (existing?.takeProfit ?? null),
      purchaseTime: parseFiniteNum(poc.purchase_time) ?? existing?.purchaseTime ?? null,
      isValidToSell:
        poc.is_valid_to_sell === undefined ? (existing?.isValidToSell ?? true) : Number(poc.is_valid_to_sell) === 1,
    };

    this.openPositions.set(id, pos);
    this.emitTradingUpdate();
  }

  public connect(): Promise<void> {
    const cfg = this.resolveAuthConfig();
    const targetAccountId = cfg.accountId || null;
    const isOtpTarget = Boolean(cfg.token && cfg.mode === 'pat_otp');
    const accountMatches =
      targetAccountId === null
        ? !isOtpTarget || Boolean(this.activeAccountId)
        : this.activeAccountId === targetAccountId;
    if (
      this.connected &&
      this.ws &&
      this.ws.readyState === this.WebSocketCtor.OPEN &&
      this.activeAuthMode === cfg.mode &&
      this.activeAccountMode === cfg.accountMode &&
      accountMatches &&
      this.activeAppId === cfg.appId &&
      !cfg.appIdError
    ) {
      return Promise.resolve();
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.manuallyClosed = false;
    this.clearReconnectTimer();
    this.connecting = true;
    this.activeAuthMode = cfg.mode;
    this.activeAccountMode = cfg.accountMode;
    this.activeAccountId = targetAccountId;
    this.activeAppId = cfg.appId;

    if (cfg.appIdError) {
      this.connecting = false;
      this.connected = false;
      this.authorized = false;
      this.lastError = cfg.appIdError;
      this.lastErrorAtUtc = new Date().toISOString();
      this.emitState();
      return Promise.reject(new Error(cfg.appIdError));
    }

    const publicWsUrl = normalizeDerivPlatformWsUrl(this.defaultUrl, cfg.appId);
    const isAuthenticatedOtp = Boolean(cfg.token && cfg.mode === 'pat_otp');
    this.activeEndpoint = isAuthenticatedOtp
      ? `${DERIV_OTP_ENDPOINT_BASE}/${cfg.accountId || '{accountId}'}/otp (App-ID ${cfg.appId})`
      : publicWsUrl;
    this.emitState();

    this.connectPromise = (async () => {
      let targetWsUrl = publicWsUrl;

      if (isAuthenticatedOtp) {
        try {
          let resolvedAccountId = cfg.accountId.trim();
          if (!resolvedAccountId) {
            const discovered = await fetchDerivOptionsAccounts({
              token: cfg.token,
              patAppId: cfg.appId,
              fetchImpl: this.fetchImpl,
              timeoutMs: Math.max(this.requestTimeoutMs, 8_000),
            });
            const selected = selectAccountForMode(discovered, cfg.accountMode);
            this.onAccountsDiscovered?.(discovered, selected);
            if (!selected) {
              const availableSummary =
                discovered.length > 0
                  ? discovered.map((a) => `${a.accountId} (${a.accountType.toUpperCase()})`).join(', ')
                  : 'ninguna cuenta Options devuelta';
              throw new Error(
                `No se encontró una cuenta Deriv de tipo ${cfg.accountMode.toUpperCase()} para este token. Cuentas detectadas: ${availableSummary}.`,
              );
            }
            resolvedAccountId = selected.accountId;
            this.activeAccountId = resolvedAccountId;
            this.loginid = resolvedAccountId;
            if (selected.balance !== null) {
              this.balance = selected.balance;
            }
            if (selected.currency) {
              this.currency = selected.currency;
            }
            this.activeEndpoint = `${DERIV_OTP_ENDPOINT_BASE}/${resolvedAccountId}/otp (App-ID ${cfg.appId})`;
            this.emitState();
          }

          const isReconnectOtp = this.otpInvalidated || this.reconnectAttempts > 0;
          emitRuntimeLog({
            source: 'ws',
            level: 'info',
            message: isReconnectOtp
              ? `Solicitando nuevo token OTP antes de reconectar (${resolvedAccountId})`
              : `Solicitando token OTP para conectar (${resolvedAccountId})`,
            detail: `App-ID ${cfg.appId} · modo ${cfg.accountMode.toUpperCase()}`,
          });

          const freshOtpWsUrl = await requestDerivOtpWsUrl({
            accountId: resolvedAccountId,
            accountMode: cfg.accountMode,
            token: cfg.token,
            patAppId: cfg.appId,
            fetchImpl: this.fetchImpl,
            timeoutMs: Math.max(this.requestTimeoutMs, 8_000),
          });
          // Never reuse a consumed OTP URL on reconnect
          this.lastOtpWsUrl = freshOtpWsUrl;
          this.otpInvalidated = false;
          targetWsUrl = freshOtpWsUrl;
          this.activeEndpoint = maskDerivOtpUrl(targetWsUrl);
        } catch (err) {
          const errObj = err instanceof Error ? err : new Error(String(err));
          this.connecting = false;
          this.connected = false;
          this.authorized = false;
          this.balance = null;
          this.loginid = null;
          this.openPositions.clear();
          this.subscribedContractIds.clear();
          this.connectPromise = null;
          this.lastError = errObj.message;
          this.lastErrorAtUtc = new Date().toISOString();
          this.emitState();
          this.emitTradingUpdate();
          // Do not hammer Deriv every 3s when credentials are rejected with a permanent 401/403
          if (!isPermanentDerivAuthError(errObj.message)) {
            this.scheduleReconnect();
          }
          throw errObj;
        }
      } else {
        this.activeEndpoint = targetWsUrl;
        this.balance = null;
        this.loginid = null;
        this.openPositions.clear();
        this.subscribedContractIds.clear();
      }

      await new Promise<void>((resolve, reject) => {
        let handshakeSettled = false;
        let socket: WebSocket;

        const settleHandshake = (err: Error | null) => {
          if (handshakeSettled) return;
          handshakeSettled = true;
          clearTimeout(connectTimeout);
          this.connecting = false;
          this.connectPromise = null;
          if (err) {
            this.connected = false;
            this.authorized = false;
            this.lastError = err.message;
            this.lastErrorAtUtc = new Date().toISOString();
            this.emitState();
            this.emitTradingUpdate();
            reject(err);
          } else {
            this.connected = true;
            this.reconnecting = false;
            this.reconnectAttempts = 0;
            this.lastError = null;
            this.lastConnectedAtUtc = new Date().toISOString();
            this.startHeartbeat();
            this.emitState();
            this.emitTradingUpdate();
            resolve();
          }
        };

        const connectTimeout = setTimeout(() => {
          try {
            if (
              socket &&
              (socket.readyState === this.WebSocketCtor.OPEN ||
                socket.readyState === this.WebSocketCtor.CONNECTING)
            ) {
              socket.close();
            }
          } catch {
            // ignore close errors
          }
          settleHandshake(
            new Error(`Tiempo de espera agotado al conectar con ${maskDerivOtpUrl(targetWsUrl)}`),
          );
          this.scheduleReconnect();
        }, this.requestTimeoutMs);
        maybeUnref(connectTimeout);

        try {
          socket = new this.WebSocketCtor(targetWsUrl);
          this.ws = socket;
        } catch (err) {
          settleHandshake(
            err instanceof Error
              ? err
              : new Error(`No se pudo inicializar WebSocket (${maskDerivOtpUrl(targetWsUrl)})`),
          );
          this.scheduleReconnect();
          return;
        }

        socket.addEventListener('open', () => {
          if (this.ws !== socket) return;
          // Public mode never executes `authorize`; OTP mode is already authorized via ?otp=
          this.authorized = isAuthenticatedOtp;
          this.subscribedContractIds.clear();
          emitRuntimeLog({
            source: 'ws',
            level: 'ok',
            message: isAuthenticatedOtp
              ? `WebSocket Deriv abierto (${cfg.accountMode.toUpperCase()} OTP)`
              : 'WebSocket Deriv abierto (modo público)',
            detail: maskDerivOtpUrl(targetWsUrl),
          });
          if (isAuthenticatedOtp) {
            this.sendRaw(socket, { balance: 1, subscribe: 1 });
            this.sendRaw(socket, { portfolio: 1 });
          }
          settleHandshake(null);
        });

        socket.addEventListener('message', (event) => {
          if (this.ws !== socket) return;
          let data: Record<string, unknown>;
          try {
            data = JSON.parse(String(event.data)) as Record<string, unknown>;
          } catch {
            return;
          }

          const exactError = extractDerivErrorMessage(data.error);
          if (exactError) {
            this.lastError = exactError;
            this.lastErrorAtUtc = new Date().toISOString();
            emitRuntimeLog({
              source: 'ws',
              level: 'error',
              message: `Error Deriv WS: ${exactError}`,
              detail: typeof data.msg_type === 'string' ? `msg_type=${data.msg_type}` : undefined,
            });

            const reqId = typeof data.req_id === 'number' ? data.req_id : null;
            if (reqId !== null) {
              const pending = this.pendingRequests.get(reqId);
              if (pending) {
                clearTimeout(pending.timer);
                this.pendingRequests.delete(reqId);
                this.emitState();
                pending.reject(new Error(exactError));
                return;
              }
            }

            this.emitState();
            if (!handshakeSettled) {
              settleHandshake(new Error(exactError));
            }
            return;
          }

          if (data.msg_type === 'balance' || data.balance) {
            this.applyBalanceMessage(data);
          }
          if (data.msg_type === 'portfolio' || data.portfolio) {
            this.applyPortfolioMessage(socket, data);
          }
          if (data.msg_type === 'proposal_open_contract' || data.proposal_open_contract) {
            this.applyOpenContractMessage(socket, data);
          }

          const reqId = typeof data.req_id === 'number' ? data.req_id : null;
          if (reqId !== null) {
            const pending = this.pendingRequests.get(reqId);
            if (pending) {
              clearTimeout(pending.timer);
              this.pendingRequests.delete(reqId);
              pending.resolve(data);
            }
          }
        });

        socket.addEventListener('error', () => {
          if (this.ws !== socket) return;
          const errMsg = `Error de red en WebSocket (${maskDerivOtpUrl(targetWsUrl)})`;
          this.lastError = errMsg;
          this.lastErrorAtUtc = new Date().toISOString();
          emitRuntimeLog({
            source: 'ws',
            level: 'error',
            message: errMsg,
          });
          if (!handshakeSettled) {
            settleHandshake(new Error(errMsg));
          } else {
            this.emitState();
          }
        });

        socket.addEventListener('close', () => {
          if (this.ws !== socket) return;
          this.ws = null;
          this.connected = false;
          this.authorized = false;
          // Single-use OTP URL is spent as soon as the socket closes
          this.otpInvalidated = true;
          this.lastOtpWsUrl = null;
          this.clearHeartbeat();
          this.rejectAllPending('Conexión Deriv WebSocket cerrada');
          emitRuntimeLog({
            source: 'ws',
            level: this.manuallyClosed ? 'info' : 'warn',
            message: this.manuallyClosed
              ? 'WebSocket Deriv cerrado manualmente'
              : 'WebSocket Deriv cerrado inesperadamente (OTP invalidado para próxima reconexión)',
            detail: maskDerivOtpUrl(targetWsUrl),
          });
          if (!handshakeSettled) {
            settleHandshake(
              new Error(`Conexión cerrada antes de completar handshake (${maskDerivOtpUrl(targetWsUrl)})`),
            );
          } else {
            this.emitState();
            this.emitTradingUpdate();
          }
          if (!this.manuallyClosed) {
            this.scheduleReconnect();
          }
        });
      });
    })();

    return this.connectPromise;
  }

  public disconnect(): void {
    this.manuallyClosed = true;
    this.reconnecting = false;
    this.otpInvalidated = true;
    this.lastOtpWsUrl = null;
    this.clearReconnectTimer();
    this.clearHeartbeat();
    this.rejectAllPending('Cliente Deriv WebSocket desconectado');
    const socket = this.ws;
    this.ws = null;
    this.connected = false;
    this.connecting = false;
    this.authorized = false;
    this.connectPromise = null;
    this.subscribedContractIds.clear();
    if (socket) {
      try {
        if (
          socket.readyState === this.WebSocketCtor.OPEN ||
          socket.readyState === this.WebSocketCtor.CONNECTING
        ) {
          socket.close();
        }
      } catch {
        // ignore close errors
      }
    }
    this.emitState();
    this.emitTradingUpdate();
  }

  public async resetAndReconnect(): Promise<void> {
    this.disconnect();
    this.balance = null;
    this.loginid = null;
    this.openPositions.clear();
    this.manuallyClosed = false;
    this.reconnectAttempts = 0;
    await this.connect();
  }

  public async request(
    payload: Record<string, unknown>,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<Record<string, unknown>> {
    await this.connect();
    const socket = this.ws;
    if (!socket || socket.readyState !== this.WebSocketCtor.OPEN) {
      throw new Error(`WebSocket no disponible (${this.activeEndpoint})`);
    }
    const reqId = this.allocateReqId();
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(reqId);
        reject(new Error('Tiempo de espera agotado esperando respuesta de Deriv WS'));
      }, timeoutMs);
      maybeUnref(timer);

      this.pendingRequests.set(reqId, { resolve, reject, timer });
      try {
        socket.send(JSON.stringify({ ...payload, req_id: reqId }));
      } catch (err) {
        clearTimeout(timer);
        this.pendingRequests.delete(reqId);
        reject(err instanceof Error ? err : new Error('Fallo al enviar mensaje a Deriv WS'));
      }
    });
  }

  public async fetchBalance(): Promise<{ balance: number; currency: string; loginid: string | null }> {
    const msg = await this.request({ balance: 1 });
    this.applyBalanceMessage(msg);
    return {
      balance: this.balance ?? 0,
      currency: this.currency,
      loginid: this.loginid,
    };
  }

  public async fetchPortfolio(): Promise<DerivOpenPosition[]> {
    const msg = await this.request({ portfolio: 1 });
    if (this.ws) {
      this.applyPortfolioMessage(this.ws, msg);
    }
    return this.getOpenPositions();
  }

  public async placeMultiplierOrder(order: DerivOrderRequest): Promise<{
    contractId: number;
    buyPrice: number;
    longcode: string;
    balanceAfter: number | null;
  }> {
    await this.connect();
    if (!this.authorized) {
      throw new Error(
        'La cuenta Deriv no está autenticada vía OTP. Ingresá Account ID y API Token con permisos Read/Trade.',
      );
    }

    const proposalPayload = buildMultiplierProposalPayload({
      ...order,
      currency: order.currency || this.currency || 'USD',
    });
    const propRes = await this.request(proposalPayload, Math.max(this.requestTimeoutMs, 8_000));
    const proposal =
      propRes.proposal && typeof propRes.proposal === 'object'
        ? (propRes.proposal as Record<string, unknown>)
        : null;
    const proposalId = typeof proposal?.id === 'string' ? proposal.id : '';
    const askPrice = parseFiniteNum(proposal?.ask_price) ?? order.stakeUsd;

    if (!proposalId) {
      throw new Error('Deriv no devolvió un ID de propuesta válido para ejecutar la orden.');
    }

    const buyRes = await this.request(
      { buy: proposalId, price: askPrice },
      Math.max(this.requestTimeoutMs, 8_000),
    );
    const buy =
      buyRes.buy && typeof buyRes.buy === 'object'
        ? (buyRes.buy as Record<string, unknown>)
        : null;
    const contractId = parseFiniteNum(buy?.contract_id);
    if (contractId === null) {
      throw new Error('Deriv no confirmó contract_id tras ejecutar la orden.');
    }

    const buyPrice = parseFiniteNum(buy?.buy_price) ?? askPrice;
    const balanceAfter = parseFiniteNum(buy?.balance_after);
    if (balanceAfter !== null) {
      this.balance = balanceAfter;
      this.emitState();
    }

    const optimistic: DerivOpenPosition = {
      contractId,
      symbol: order.symbol,
      contractType: order.direction === 'short' ? 'MULTDOWN' : 'MULTUP',
      direction: order.direction,
      longcode: String(buy?.longcode ?? ''),
      buyPrice,
      bidPrice: buyPrice,
      profit: 0,
      profitPct: 0,
      currency: this.currency || 'USD',
      entrySpot: null,
      currentSpot: null,
      multiplier: order.multiplier,
      stopLoss: order.stopLossUsd,
      takeProfit: order.takeProfitUsd,
      purchaseTime: parseFiniteNum(buy?.purchase_time) ?? Math.floor(Date.now() / 1000),
      isValidToSell: true,
    };
    this.openPositions.set(contractId, optimistic);
    this.emitTradingUpdate();

    if (this.ws && !this.subscribedContractIds.has(contractId)) {
      this.subscribedContractIds.add(contractId);
      this.sendRaw(this.ws, {
        proposal_open_contract: 1,
        contract_id: contractId,
        subscribe: 1,
      });
      this.sendRaw(this.ws, { portfolio: 1 });
    }

    emitRuntimeLog({
      source: 'order',
      level: 'ok',
      message: `Orden ${order.direction === 'long' ? 'LONG (MULTUP)' : 'SHORT (MULTDOWN)'} ejecutada #${contractId}`,
      detail: `${order.symbol} · Stake $${buyPrice.toFixed(2)} · x${order.multiplier} · SL ${order.stopLossUsd !== null ? `$${order.stopLossUsd.toFixed(2)}` : '—'} · TP ${order.takeProfitUsd !== null ? `$${order.takeProfitUsd.toFixed(2)}` : '—'}`,
    });

    return {
      contractId,
      buyPrice,
      longcode: optimistic.longcode,
      balanceAfter,
    };
  }

  public async closePosition(contractId: number): Promise<{ soldFor: number; contractId: number }> {
    const res = await this.request(
      { sell: contractId, price: 0 },
      Math.max(this.requestTimeoutMs, 8_000),
    );
    const sell =
      res.sell && typeof res.sell === 'object'
        ? (res.sell as Record<string, unknown>)
        : null;
    const soldFor = parseFiniteNum(sell?.sold_for) ?? 0;
    const balanceAfter = parseFiniteNum(sell?.balance_after);
    if (balanceAfter !== null) {
      this.balance = balanceAfter;
      this.emitState();
    }
    this.openPositions.delete(contractId);
    this.subscribedContractIds.delete(contractId);
    this.emitTradingUpdate();
    if (this.ws) {
      this.sendRaw(this.ws, { balance: 1 });
    }
    emitRuntimeLog({
      source: 'order',
      level: 'info',
      message: `Posición #${contractId} cerrada a mercado`,
      detail: `Liquidado por $${soldFor.toFixed(2)} ${this.currency || 'USD'}`,
    });
    return { soldFor, contractId };
  }

  public async closeAllPositions(): Promise<{
    closed: number[];
    failed: Array<{ contractId: number; error: string }>;
  }> {
    const ids = Array.from(this.openPositions.keys());
    const closed: number[] = [];
    const failed: Array<{ contractId: number; error: string }> = [];
    const results = await Promise.allSettled(ids.map((id) => this.closePosition(id)));
    results.forEach((r, idx) => {
      const id = ids[idx];
      if (r.status === 'fulfilled') {
        closed.push(id);
      } else {
        failed.push({
          contractId: id,
          error: r.reason instanceof Error ? r.reason.message : String(r.reason),
        });
      }
    });
    if (this.ws) {
      this.sendRaw(this.ws, { portfolio: 1 });
      this.sendRaw(this.ws, { balance: 1 });
    }
    emitRuntimeLog({
      source: 'order',
      level: failed.length > 0 ? 'warn' : 'ok',
      message: `Cierre masivo completado (${closed.length} cerradas, ${failed.length} fallidas)`,
      detail: failed.length > 0 ? failed[0].error : undefined,
    });
    return { closed, failed };
  }

  public async fetchCandles(
    symbol: string,
    granularity: 60 | 180 | 300,
    count: number,
  ): Promise<{ candles: Candle[]; authorized: boolean }> {
    const msg = await executeWithExponentialBackoff(
      () =>
        this.request({
          ticks_history: symbol,
          adjust_start_time: 1,
          count,
          end: 'latest',
          granularity,
          style: 'candles',
        }),
      {
        resilience: {
          max_retries: Math.min(2, this.resilience.max_retries),
          base_delay_ms: Math.min(350, this.resilience.base_delay_ms),
          max_delay_ms: Math.min(1_200, this.resilience.max_delay_ms),
          jitter_ratio: this.resilience.jitter_ratio,
        },
      },
    );

    const raw = msg.candles as
      | Array<{
          epoch?: number;
          open?: number | string;
          high?: number | string;
          low?: number | string;
          close?: number | string;
        }>
      | undefined;
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new Error('Deriv no devolvió velas');
    }

    const parsed: Candle[] = [];
    for (const row of raw) {
      const time = Number(row.epoch);
      const open = Number(row.open);
      const high = Number(row.high);
      const low = Number(row.low);
      const close = Number(row.close);
      if (
        Number.isFinite(time) &&
        Number.isFinite(open) &&
        Number.isFinite(high) &&
        Number.isFinite(low) &&
        Number.isFinite(close) &&
        open > 0
      ) {
        const relRange = Math.max(0.0001, (high - low) / open);
        const relBody = Math.abs(close - open) / open;
        const activityProxy = Number(((relRange * 0.65 + relBody * 0.35) * 10000).toFixed(2));
        parsed.push({
          time,
          open,
          high,
          low,
          close,
          volume: activityProxy,
        });
      }
    }
    parsed.sort((a, b) => a.time - b.time);
    return { candles: parsed, authorized: this.authorized };
  }
}
