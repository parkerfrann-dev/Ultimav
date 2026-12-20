import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';
import {
  buildOrderFlowSignalSummary,
  computeOrderBookImbalance,
} from './src/lib/orderFlowEngine.ts';
import { buildMeridianSignalEmbed } from './src/lib/discordFormatter.ts';
import {
  computeCapitalRiskSummary,
  DEFAULT_CAPITAL_RISK_CONFIG,
  sanitizeCapitalRiskConfig,
} from './src/lib/capitalRiskEngine.ts';
import {
  DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG,
  evaluateOrderFlowConfirmation,
  executeWithExponentialBackoff,
  sanitizeOrderFlowSoftFilterConfig,
  validateOrderFlowContext,
} from './src/lib/orderFlowSoftFilter.ts';
import {
  DERIV_WS_PUBLIC_URL,
  DerivWsClient,
  normalizeDerivAppId,
  normalizeDerivBearerToken,
} from './src/lib/derivWsClient.ts';
import {
  DEFAULT_AI_TIMEOUTS_MS,
  isPlaceholderSecret,
  resolveSecondaryAiConfig,
  sanitizeAiProviderMode,
  type AiProviderMode,
} from './src/lib/aiFailover.ts';
import {
  generateWithProvider,
  getAiSystemConfig,
  resetAiSystemConfig,
  updateAiSystemConfig,
  type AIProviderType,
} from './src/lib/aiProviderRouter.ts';
import {
  clearRuntimeLogs,
  emitRuntimeLog,
  getRuntimeLogs,
} from './src/lib/runtimeLogBus.ts';
import { computeAutoTpSlUsd } from './src/lib/derivTrading.ts';
import type {
  AiUsageSnapshot,
  Candle,
  CapitalRiskConfig,
  DerivConnectionState,
  DiscordCommandsStatus,
  DiscordConsultExchange,
  EntryConfirmationRecord,
  OrderBookFeedMode,
  OrderFlowAccountRiskState,
  OrderFlowAuditRecord,
  OrderFlowEvaluationContext,
  OrderFlowFootprintBar,
  OrderFlowGammaContext,
  OrderFlowSignalSummary,
  OrderFlowSoftFilterConfig,
  OrderFlowTapeTrade,
  OrderFlowVwapContext,
} from './src/types/market';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = '0.0.0.0';
const IS_PROD = process.env.NODE_ENV === 'production';

// Keep process alive on stray network/WebSocket rejections instead of returning 502s.
process.on('unhandledRejection', (reason) => {
  console.error('[server] unhandledRejection:', reason instanceof Error ? reason.message : reason);
});
process.on('uncaughtException', (err) => {
  console.error('[server] uncaughtException:', err.message);
});

const ALLOWED_INTERVALS = new Set(['1m', '3m', '5m', '15m', '1h', '4h', '1d']);
const ALLOWED_BINANCE_SYMBOLS = new Set(['BTCUSDT', 'ETHUSDT']);
const ALLOWED_DERIV_SYMBOLS = new Set([
  'cryBTCUSD',
  'cryETHUSD',
  'R_100',
  'R_75',
  'R_50',
  '1HZ100V',
]);
const ALLOWED_DISCORD_HOSTS = new Set([
  'discord.com',
  'discordapp.com',
  'canary.discord.com',
  'ptb.discord.com',
]);

interface NormalizedCandle {
  time: number; // unix seconds UTC
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

interface MarketCacheEntry {
  symbol: string;
  interval: string;
  source: string;
  volumeIsProxy?: boolean;
  candles: NormalizedCandle[];
  fetchedAtMs: number;
}

const btcMarketCache = new Map<string, MarketCacheEntry>();
const dxyMarketCache = new Map<string, MarketCacheEntry>();
const derivMarketCache = new Map<string, MarketCacheEntry>();

const MARKET_CACHE_FRESH_MS = 10_000;
const MARKET_CACHE_STALE_MS = 5 * 60_000;

let cachedGeminiClient: { key: string; client: GoogleGenAI } | null = null;

// --- Gemini Context-Hash Cache (reduces repeated tokens & protects quota) ---
interface GeminiCacheEntry {
  expiresAtMs: number;
  payload: Record<string, unknown>;
}
const GEMINI_CACHE_MAX_ENTRIES = 100;
const GEMINI_ANALYSIS_TTL_MS = 90_000;
const GEMINI_WATCHER_TTL_MS = 90_000;
const GEMINI_BACKTEST_TTL_MS = 5 * 60_000;
const geminiResponseCache = new Map<string, GeminiCacheEntry>();

function hashGeminiContext(namespace: string, data: unknown): string {
  return crypto
    .createHash('sha256')
    .update(`${namespace}:${JSON.stringify(data)}`)
    .digest('hex');
}

function getGeminiCache(key: string): Record<string, unknown> | null {
  const entry = geminiResponseCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAtMs) {
    geminiResponseCache.delete(key);
    return null;
  }
  aiUsageTracker.cacheHitsToday += 1;
  return entry.payload;
}

// --- AI Usage & Secondary Cloud Failover State ---
const aiUsageTracker = {
  dateUtc: new Date().toISOString().slice(0, 10),
  requestsToday: 0,
  secondaryRequestsToday: 0,
  cacheHitsToday: 0,
  lastFailoverReason: null as string | null,
  lastFailoverAtUtc: null as string | null,
  quotaExhaustedUntilMs: 0,
  activeProvider: 'gemini-primary' as AiUsageSnapshot['activeProvider'],
  providerMode: 'auto' as AiProviderMode,
  inFlightRequests: 0,
  lastResponseAtUtc: null as string | null,
  lastLatencyMs: null as number | null,
  lastError: null as string | null,
  lastErrorAtUtc: null as string | null,
  consecutiveFailures: 0,
};

function recordAiStart(): number {
  aiUsageTracker.inFlightRequests += 1;
  return Date.now();
}

function recordAiEnd(): void {
  aiUsageTracker.inFlightRequests = Math.max(0, aiUsageTracker.inFlightRequests - 1);
}

function recordAiSuccess(provider: AiUsageSnapshot['activeProvider'], startedAtMs: number): void {
  aiUsageTracker.activeProvider = provider;
  aiUsageTracker.lastResponseAtUtc = new Date().toISOString();
  aiUsageTracker.lastLatencyMs = Math.max(1, Date.now() - startedAtMs);
  aiUsageTracker.lastError = null;
  aiUsageTracker.consecutiveFailures = 0;
}

function recordAiFailure(err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err ?? 'Error desconocido de IA');
  aiUsageTracker.lastError = msg.slice(0, 180);
  aiUsageTracker.lastErrorAtUtc = new Date().toISOString();
  aiUsageTracker.consecutiveFailures += 1;
}

function syncAiUsageDay(): void {
  const today = new Date().toISOString().slice(0, 10);
  if (aiUsageTracker.dateUtc !== today) {
    aiUsageTracker.dateUtc = today;
    aiUsageTracker.requestsToday = 0;
    aiUsageTracker.secondaryRequestsToday = 0;
    aiUsageTracker.cacheHitsToday = 0;
    aiUsageTracker.quotaExhaustedUntilMs = 0;
  }
}

function getDailyAiLimit(): number {
  const raw = Number(process.env.AI_DAILY_REQUEST_LIMIT);
  if (Number.isFinite(raw) && raw >= 10 && raw <= 50_000) return Math.round(raw);
  return 250;
}

function getSecondaryAiConfig() {
  return resolveSecondaryAiConfig(process.env);
}

function getAiUsageSnapshot(): AiUsageSnapshot {
  syncAiUsageDay();
  const limit = getDailyAiLimit();
  const primaryConfigured = Boolean(getConfiguredGeminiKey());
  const sec = getSecondaryAiConfig();
  const secondaryConfigured = sec.mode === 'external_cloud' ? true : primaryConfigured;
  const used = aiUsageTracker.requestsToday;
  const remainingPct = Math.max(0, Math.min(100, Math.round(((limit - used) / limit) * 1000) / 10));
  const nowMs = Date.now();
  const isExhausted = aiUsageTracker.quotaExhaustedUntilMs > nowMs || used >= limit;

  let quotaState: AiUsageSnapshot['quotaState'] = 'ok';
  if (isExhausted) quotaState = 'exhausted';
  else if (remainingPct <= 20) quotaState = 'low';

  return {
    primaryProvider: 'Gemini (gemini-helium)',
    primaryConfigured,
    secondaryProvider: sec.label,
    secondaryConfigured,
    secondaryProviderKind: sec.providerKind,
    providerMode: aiUsageTracker.providerMode,
    timeoutsMs: {
      analysis: DEFAULT_AI_TIMEOUTS_MS.analysis,
      watcher: DEFAULT_AI_TIMEOUTS_MS.watcher,
      audit: DEFAULT_AI_TIMEOUTS_MS.audit,
      secondary: DEFAULT_AI_TIMEOUTS_MS.secondary,
    },
    activeProvider: aiUsageTracker.activeProvider,
    requestsToday: used,
    requestsLimitDaily: limit,
    remainingPct,
    secondaryRequestsToday: aiUsageTracker.secondaryRequestsToday,
    cacheHitsToday: aiUsageTracker.cacheHitsToday,
    lastFailoverReason: aiUsageTracker.lastFailoverReason,
    lastFailoverAtUtc: aiUsageTracker.lastFailoverAtUtc,
    quotaExhaustedUntilUtc:
      aiUsageTracker.quotaExhaustedUntilMs > nowMs
        ? new Date(aiUsageTracker.quotaExhaustedUntilMs).toISOString()
        : null,
    quotaState,
    updatedAtUtc: new Date().toISOString(),
    inFlightRequests: aiUsageTracker.inFlightRequests,
    lastResponseAtUtc: aiUsageTracker.lastResponseAtUtc,
    lastLatencyMs: aiUsageTracker.lastLatencyMs,
    lastError: aiUsageTracker.lastError,
    lastErrorAtUtc: aiUsageTracker.lastErrorAtUtc,
    consecutiveFailures: aiUsageTracker.consecutiveFailures,
  };
}

function setGeminiCache(key: string, payload: Record<string, unknown>, ttlMs: number): void {
  if (geminiResponseCache.size >= GEMINI_CACHE_MAX_ENTRIES) {
    const oldestKey = geminiResponseCache.keys().next().value;
    if (oldestKey) geminiResponseCache.delete(oldestKey);
  }
  geminiResponseCache.set(key, { expiresAtMs: Date.now() + ttlMs, payload });
}

const RAW_HEAVY_KEYS = new Set([
  'candles',
  'rawCandles',
  'm5Candles',
  'execCandles',
  'btcCandles',
  'dxyCandles',
  'bids',
  'asks',
  'trades',
  'equityCurve',
]);

function stripRawHeavyFields(input: unknown, depth = 0): unknown {
  if (depth > 5 || input === null || typeof input !== 'object') return input;
  if (Array.isArray(input)) {
    return input.slice(0, 12).map((item) => stripRawHeavyFields(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (RAW_HEAVY_KEYS.has(k)) continue;
    out[k] = stripRawHeavyFields(v, depth + 1);
  }
  return out;
}

function isGeminiQuotaError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes('429') ||
    msg.includes('quota') ||
    msg.includes('resource_exhausted') ||
    msg.includes('rate limit')
  );
}

// --- Personal Access Control & Kill Switch ---
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12h in-memory session
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15m window
const LOGIN_MAX_FAILURES = 8;

interface SessionRecord {
  expiresAtMs: number;
}

interface PasscodeHashRecord {
  salt: string;
  hash: string;
}

const activeSessions = new Map<string, SessionRecord>();
const loginFailures = new Map<string, { count: number; resetAtMs: number }>();
let runtimePasscodeHash: PasscodeHashRecord | null = null;

function isServicePaused(): boolean {
  const raw = (process.env.SERVICE_PAUSED ?? '').trim().toLowerCase();
  return raw === 'true' || raw === '1' || raw === 'yes' || raw === 'on';
}

function getEnvPasscode(): string | null {
  const raw = (process.env.ACCESS_PASSCODE ?? '').trim();
  if (!raw || raw === 'MY_ACCESS_PASSCODE') return null;
  return raw;
}

function getAuthSource(): 'env' | 'runtime' | 'none' {
  if (getEnvPasscode()) return 'env';
  if (runtimePasscodeHash) return 'runtime';
  return 'none';
}

function safeEqualStrings(a: string, b: string): boolean {
  const da = crypto.createHash('sha256').update(a, 'utf8').digest();
  const db = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(da, db);
}

function hashPasscode(passcode: string): PasscodeHashRecord {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(passcode, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPasscodeHash(passcode: string, record: PasscodeHashRecord): boolean {
  const derived = crypto.scryptSync(passcode, record.salt, 64);
  const stored = Buffer.from(record.hash, 'hex');
  if (derived.length !== stored.length) return false;
  return crypto.timingSafeEqual(derived, stored);
}

function isPasscodeValid(candidate: string): boolean {
  const envPass = getEnvPasscode();
  if (envPass) {
    return safeEqualStrings(candidate, envPass);
  }
  if (runtimePasscodeHash) {
    return verifyPasscodeHash(candidate, runtimePasscodeHash);
  }
  return false;
}

function pruneExpiredSessions(nowMs: number): void {
  if (activeSessions.size > 200) {
    for (const [token, rec] of activeSessions.entries()) {
      if (rec.expiresAtMs <= nowMs) activeSessions.delete(token);
    }
  }
  if (loginFailures.size > 500) {
    for (const [ip, rec] of loginFailures.entries()) {
      if (rec.resetAtMs <= nowMs) loginFailures.delete(ip);
    }
  }
}

function issueSessionToken(): { token: string; expiresAt: string } {
  const nowMs = Date.now();
  pruneExpiredSessions(nowMs);
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAtMs = nowMs + SESSION_TTL_MS;
  activeSessions.set(token, { expiresAtMs });
  return { token, expiresAt: new Date(expiresAtMs).toISOString() };
}

function extractBearerToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice('Bearer '.length).trim();
  return token.length > 0 ? token : null;
}

function isSessionTokenValid(token: string): boolean {
  const rec = activeSessions.get(token);
  if (!rec) return false;
  if (rec.expiresAtMs <= Date.now()) {
    activeSessions.delete(token);
    return false;
  }
  return true;
}

function getClientKey(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function isRequestAuthenticated(req: Request): boolean {
  if (getAuthSource() === 'none') {
    return true;
  }
  const bearer = extractBearerToken(req);
  if (bearer && isSessionTokenValid(bearer)) {
    return true;
  }
  const envPass = getEnvPasscode();
  if (envPass) {
    const headerToken = req.headers['x-access-token'];
    if (typeof headerToken === 'string' && headerToken.trim().length > 0) {
      return safeEqualStrings(headerToken.trim(), envPass);
    }
  }
  return false;
}

function getConfiguredGeminiKey(): string | null {
  const key = (process.env.GEMINI_API_KEY ?? '').trim();
  if (isPlaceholderSecret(key)) return null;
  return key;
}

function getGeminiClient(): GoogleGenAI | null {
  const key = getConfiguredGeminiKey();
  if (!key) return null;
  if (!cachedGeminiClient || cachedGeminiClient.key !== key) {
    cachedGeminiClient = {
      key,
      client: new GoogleGenAI({
        apiKey: key,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      }),
    };
  }
  return cachedGeminiClient.client;
}

async function callSecondaryCloudAi(params: {
  systemInstruction: string;
  userPrompt: string;
  expectJson?: boolean;
  timeoutMs?: number;
}): Promise<{ text: string; model: string } | null> {
  const sec = getSecondaryAiConfig();
  const timeoutMs = params.timeoutMs ?? DEFAULT_AI_TIMEOUTS_MS.secondary;
  let externalError: Error | null = null;

  if (sec.mode === 'external_cloud' && sec.apiKey && sec.baseUrl) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const isClaude = sec.providerKind === 'anthropic_claude';
      const res = await fetch(sec.baseUrl, {
        method: 'POST',
        headers: isClaude
          ? {
              'Content-Type': 'application/json',
              'x-api-key': sec.apiKey,
              'anthropic-version': '2023-06-01',
            }
          : {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${sec.apiKey}`,
            },
        body: JSON.stringify(
          isClaude
            ? {
                model: sec.model,
                max_tokens: 1400,
                system: params.expectJson
                  ? `${params.systemInstruction}\nResponde únicamente con JSON válido sin markdown.`
                  : params.systemInstruction,
                messages: [{ role: 'user', content: params.userPrompt }],
              }
            : {
                model: sec.model,
                messages: [
                  { role: 'system', content: params.systemInstruction },
                  { role: 'user', content: params.userPrompt },
                ],
                ...(params.expectJson ? { response_format: { type: 'json_object' } } : {}),
              },
        ),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(
          `${isClaude ? 'Cloud Claude' : 'Secondary cloud'} HTTP ${res.status}`,
        );
      }
      let text = '';
      if (isClaude) {
        const data = (await res.json()) as {
          content?: Array<{ type?: string; text?: string }>;
        };
        text =
          data.content
            ?.filter((b) => b.type === 'text' && typeof b.text === 'string')
            .map((b) => b.text ?? '')
            .join('')
            .trim() ?? '';
      } else {
        const data = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        text = data.choices?.[0]?.message?.content?.trim() ?? '';
      }
      if (!text) {
        throw new Error(`${isClaude ? 'Cloud Claude' : 'Secondary cloud'} devolvió texto vacío`);
      }
      emitRuntimeLog({
        origin: 'server',
        source: 'system',
        level: 'ok',
        message: `Failover IA respondido por ${sec.label}`,
      });
      return { text, model: sec.model };
    } catch (err) {
      externalError = err instanceof Error ? err : new Error(String(err));
      emitRuntimeLog({
        origin: 'server',
        source: 'system',
        level: 'warn',
        message: `Fallo proveedor secundario ${sec.label}: ${externalError.message}`,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  const client = getGeminiClient();
  if (!client) {
    if (externalError) throw externalError;
    return null;
  }

  const interaction = await withTimeout(
    client.interactions.create({
      model: 'gemini-3.5-flash-lite',
      system_instruction: params.systemInstruction,
      input: params.userPrompt,
      store: false,
      ...(params.expectJson
        ? { response_format: { type: 'text', mime_type: 'application/json' } }
        : {}),
    }),
    timeoutMs,
    'Secondary Gemini Lite failover',
  );
  const text = extractInteractionText(interaction);
  if (!text) {
    if (externalError) throw externalError;
    return null;
  }
  emitRuntimeLog({
    origin: 'server',
    source: 'system',
    level: 'ok',
    message: 'Failover IA respondido por gemini-3.5-flash-lite',
  });
  return { text, model: 'gemini-3.5-flash-lite' };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`TIMEOUT: ${label} superó ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function stripJsonCodeFence(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('```')) {
    return trimmed
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '')
      .trim();
  }
  return trimmed;
}

/**
 * Safely extracts model text from an Interaction object.
 * Falls back to scanning interaction.steps if output_text is omitted.
 */
function extractInteractionText(interaction: unknown): string {
  if (!interaction || typeof interaction !== 'object') return '';
  const obj = interaction as {
    output_text?: unknown;
    steps?: Array<{
      type?: string;
      content?: Array<{ type?: string; text?: string }>;
      text?: string;
    }>;
  };
  if (typeof obj.output_text === 'string' && obj.output_text.trim().length > 0) {
    return obj.output_text.trim();
  }
  if (Array.isArray(obj.steps)) {
    const chunks: string[] = [];
    for (const step of obj.steps) {
      if (!step || step.type !== 'model_output') continue;
      if (typeof step.text === 'string' && step.text.trim()) {
        chunks.push(step.text.trim());
      } else if (Array.isArray(step.content)) {
        for (const block of step.content) {
          if (block && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            chunks.push(block.text.trim());
          }
        }
      }
    }
    if (chunks.length > 0) return chunks.join('\n').trim();
  }
  return '';
}

function logGeminiEvent(
  route: string,
  level: 'info' | 'warn' | 'error',
  details: Record<string, string | number | boolean | undefined>,
): void {
  const parts = Object.entries(details)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${String(v).slice(0, 140)}`);
  const line = `[gemini] route=${route} ${parts.join(' ')}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

function safeParseJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = stripJsonCodeFence(raw);
  try {
    const parsed = JSON.parse(cleaned) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const sliced = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
        if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) {
          return sliced as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function isRetryableGeminiError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (
    msg.includes('timeout') ||
    msg.includes('429') ||
    msg.includes('resource_exhausted') ||
    msg.includes('quota') ||
    msg.includes('403') ||
    msg.includes('401') ||
    msg.includes('400') ||
    msg.includes('api_key_invalid') ||
    msg.includes('permission')
  ) {
    return false;
  }
  return (
    msg.includes('503') ||
    msg.includes('500') ||
    msg.includes('504') ||
    msg.includes('unavailable') ||
    msg.includes('fetch failed') ||
    msg.includes('econnreset')
  );
}

function mapGeminiErrorResponse(err: unknown, contextLabel: string): { status: number; error: string } {
  const message = err instanceof Error ? err.message : 'Error al consultar Gemini';
  const lower = message.toLowerCase();
  if (lower.includes('timeout')) {
    return {
      status: 504,
      error: `Tiempo de espera agotado al consultar Gemini (${contextLabel}).`,
    };
  }
  if (lower.includes('429') || lower.includes('resource_exhausted') || lower.includes('quota')) {
    return {
      status: 429,
      error: 'Límite de cuota de Gemini API alcanzado (429). Revisá tu plan en Settings > Secrets.',
    };
  }
  if (lower.includes('403') || lower.includes('api_key_invalid') || lower.includes('permission')) {
    return {
      status: 403,
      error: 'GEMINI_API_KEY sin permisos o inválida (403). Revisala en Settings > Secrets.',
    };
  }
  if (lower.includes('404') || lower.includes('not_found')) {
    return {
      status: 503,
      error: `Modelo de Gemini no disponible (${contextLabel}): ${message.slice(0, 140)}`,
    };
  }
  return {
    status: 503,
    error: `Gemini temporalmente no disponible (${contextLabel}): ${message.slice(0, 160)}`,
  };
}

function buildServerFallbackAnalysisReport(
  mode: 'standard' | 'mtf',
  context: Record<string, unknown>,
  reason: string,
): string {
  const safeStr = (v: unknown, fb = 'N/D') =>
    v === null || v === undefined || v === '' ? fb : String(v);
  const safeNum = (v: unknown, dec = 2) =>
    typeof v === 'number' && Number.isFinite(v) ? v.toFixed(dec) : 'N/D';

  if (mode === 'mtf') {
    const kairos = (context.kairos as Record<string, unknown> | null) ?? {};
    const levels = (kairos.nivelesCicloDiario as Record<string, unknown> | null) ?? {};
    const m5 = (context.estructuraM5Principal as Record<string, unknown> | null) ?? {};
    const exec = (context.ejecucionM1Deriv as Record<string, unknown> | null) ?? {};
    const trigger = (kairos.gatilloAlCierre as Record<string, unknown> | null) ?? {};
    const sesion = (context.sesionUtc as Record<string, unknown> | null) ?? {};
    const zonas = Array.isArray(context.validacionZonas) ? context.validacionZonas : [];
    const confirmadas = zonas.filter(
      (z) => z && typeof z === 'object' && (z as { estado?: string }).estado === 'Confirmada',
    ).length;

    return [
      `> **Respaldo automático del motor interno** (Gemini no completó el análisis: ${reason}). Todos los niveles provienen de tus velas actuales.`,
      '',
      `## 1. Ciclo Diario y Sesión UTC`,
      `- Activo: **${safeStr(context.activo)}** · Motor: **${safeStr(context.motorEjecucion)}** · Sesión: **${safeStr(sesion.nombre)}** (${sesion.enKillzone ? 'En Killzone' : 'Fuera de Killzone'})`,
      `- Pauta de Asia: **${safeStr(kairos.pautaAsia)}** · Escenario: **${safeStr(kairos.escenario)}**`,
      `- Niveles: AH **${safeNum(levels.asiaHigh)}** · AL **${safeNum(levels.asiaLow)}** · AML **${safeNum(levels.asiaMidline)}** · D.O **${safeNum(levels.dailyOpen)}**`,
      '',
      `## 2. Estructura M5 / Ejecución y Filtros Anti-Trampa`,
      `- Sesgo M5: **${safeStr(m5.sesgo).toUpperCase()}** (RSI ${safeNum(m5.rsi14, 1)} · RVOL ${safeNum(m5.rvolActual, 2)}x)`,
      `- Sesgo Ejecución: **${safeStr(exec.sesgo).toUpperCase()}** (RSI ${safeNum(exec.rsi14, 1)} · RVOL ${safeNum(exec.rvolActual, 2)}x)`,
      `- Inducement dominante: **${safeStr(kairos.inducementDominante)}** · Bloqueo HTF: **${kairos.bloqueoHtf ? 'SÍ' : 'NO'}** · Timing pullback: **${kairos.timingPullbackOk ? 'OK' : 'NO'}**`,
      `- Zonas validadas: **${confirmadas}/${zonas.length}** en estado Confirmada.`,
      '',
      `## 3. Semáforo y Gatillo al Cierre`,
      `- Estado Kairos: **${safeStr(kairos.semaforoEstado)}**`,
      `- Gatillo: **${safeStr(trigger.kind, 'Ninguno')}** (${safeStr(trigger.direction, 'none')}) — ${trigger.confirmado ? 'Confirmado al cierre' : 'Esperando cierre'}`,
      `- Acción sugerida: ${safeStr(kairos.accionCorta, 'Esperar confirmación limpia al cierre de vela.')}`,
      '',
      `Análisis técnico informativo automático, no asesoría financiera.`,
    ].join('\n');
  }

  const smc = (context.estructuraSMC as Record<string, unknown> | null) ?? {};
  const dxy = (context.filtroMacroDXY as Record<string, unknown> | null) ?? {};
  const sesion = (context.sesionUtc as Record<string, unknown> | null) ?? {};
  const bt = (context.backtestFvg as Record<string, unknown> | null) ?? {};

  return [
    `> **Respaldo automático del motor interno** (Gemini no completó el análisis: ${reason}). Datos leídos directamente del snapshot actual.`,
    '',
    `## 1. Sesgo Macro y Sesión UTC`,
    `- Par: **${safeStr(context.par, 'BTCUSDT')}** (${safeStr(context.timeframe)}) · Precio: **$${safeNum(context.precioActual)}**`,
    `- Sesión UTC: **${safeStr(sesion.nombre)}** (${sesion.enKillzone ? 'En Killzone' : 'Fuera de Killzone'})`,
    `- Estructura SMC: **${safeStr(smc.sesgo).toUpperCase()}** · ATR(14): **${safeNum(context.atr14)}**`,
    '',
    `## 2. Filtro Macro DXY`,
    `- DXY: **${safeNum(dxy.precioDxy, 3)}** (${safeNum(dxy.cambioDxyPct, 2)}%) · Correlación: **${safeNum(dxy.correlacionPearson, 2)}**`,
    `- Estado: **${safeStr(dxy.estado)}** — ${safeStr(dxy.resumen, 'Sin resumen adicional.')}`,
    '',
    `## 3. Backtest FVG Actual`,
    `- Resultado: **${safeStr(bt.wins, '0')}W / ${safeStr(bt.losses, '0')}L / ${safeStr(bt.open, '0')}O** · WR **${safeNum(bt.winRatePct, 1)}%** · Neto **${safeNum(bt.netoR, 2)}R**`,
    '',
    `Análisis técnico informativo automático, no asesoría financiera.`,
  ].join('\n');
}

function buildServerFallbackBacktestAdvice(
  summary: Record<string, unknown>,
  reason: string,
) {
  const run = (summary.resumenCorridaActual as Record<string, unknown> | null) ?? {};
  const trace = (summary.parametrosActivos as Record<string, unknown> | null) ?? {};
  const ovf = (summary.reporteSobreajuste as Record<string, unknown> | null) ?? {};
  const mode = typeof trace.mode === 'string' ? trace.mode : 'CANDLE_CLOSE';
  const rr = typeof trace.rr === 'number' && [2, 5, 10].includes(trace.rr) ? trace.rr : 5;
  const totalClosed =
    (typeof run.wins === 'number' ? run.wins : 0) + (typeof run.losses === 'number' ? run.losses : 0);
  const wr = typeof run.winRatePct === 'number' ? run.winRatePct : 0;
  const exp = typeof run.expectancyR === 'number' ? run.expectancyR : 0;
  const dd = typeof run.maxDrawdownR === 'number' ? run.maxDrawdownR : 0;
  const dominant =
    typeof run.motivoPrincipalPerdidas === 'string' ? run.motivoPrincipalPerdidas : 'sin dato';

  return {
    diagnosis: `Resumen automático local (Gemini no respondió: ${reason}). Corrida ${mode} 1:${rr} con ${totalClosed} trades cerrados, WR ${wr.toFixed(1)}%, expectancy ${exp.toFixed(2)}R y drawdown máx. ${dd.toFixed(2)}R. Motivo principal de pérdidas: ${dominant}.`,
    keyFindings: [
      `Muestra actual: ${totalClosed} operaciones cerradas (${totalClosed < 30 ? 'muestra chica <30, cuidado con sobreajuste' : totalClosed < 50 ? 'muestra moderada <50' : 'muestra aceptable >=50'}).`,
      `Filtro de sesión activo: ${String(trace.sessionFilter ?? 'all')} · Solo tendencia: ${trace.trendOnly ? 'SÍ' : 'NO'}.`,
      ovf.isSimulatedData
        ? 'Atención: la serie proviene de datos simulados; validar en velas reales cerradas.'
        : 'Confirmar resultados en otro bloque de velas antes de ajustar parámetros definitivos.',
    ],
    mainRisk:
      totalClosed < 30
        ? 'Muestra insuficiente (<30 trades cerrados): no sacar conclusiones definitivas ni sobre-optimizar.'
        : 'Validar en velas cerradas reales fuera de muestra antes de operar o modificar alertas.',
    presets: [
      {
        id: 'fallback-conservador',
        title: 'Conservador (Killzone + HTF)',
        rationale: 'Reduce ruido fuera de horario líquido y prioriza bloqueos HTF.',
        expectedEffect: 'Menos operaciones pero mayor selectividad estructural.',
        riskNote: 'Validar que la muestra no quede demasiado chica.',
        params: {
          mode: 'CANDLE_CLOSE',
          rr: 2,
          entryMode: 'midpoint',
          trendOnly: true,
          sessionFilter: 'killzone',
          blockOnMayorInducement: true,
          requirePullbackTiming: true,
          requireVolOrRsi: true,
          ictFilters: { pd: true, cisd: false, ifvg: false, avoidMacro: true },
        },
      },
      {
        id: 'fallback-base',
        title: 'Equilibrado (Cierre de Vela 1:5)',
        rationale: 'Mantiene todas las sesiones activas con bloqueo HTF y entrada al 50%.',
        expectedEffect: 'Mejor relación entre tamaño de muestra y expectancy en R.',
        riskNote: 'Vigilar drawdown si aumenta la volatilidad lateral.',
        params: {
          mode: 'CANDLE_CLOSE',
          rr: 5,
          entryMode: 'midpoint',
          trendOnly: false,
          sessionFilter: 'all',
          blockOnMayorInducement: true,
          requirePullbackTiming: false,
          requireVolOrRsi: false,
          ictFilters: { pd: false, cisd: false, ifvg: false, avoidMacro: false },
        },
      },
    ],
    model: 'fallback-local',
    generatedAt: new Date().toISOString(),
    degraded: true,
    fallback: true,
    aiError: reason,
  };
}

function buildServerFallbackWatcherReview(
  payload: Record<string, unknown>,
  reason: string,
  timedOut = false,
) {
  const gatillo = (payload.gatillo as Record<string, unknown> | null) ?? {};
  const ind = (payload.inducement as Record<string, unknown> | null) ?? {};
  const rsi = (payload.rsi as Record<string, unknown> | null) ?? {};
  const vol = (payload.volumenRelativo as Record<string, unknown> | null) ?? {};
  const htfBlocked = Boolean(ind.bloqueoHtf);
  const verdict: 'Confirmar' | 'Observar' | 'Descartar' = htfBlocked ? 'Descartar' : 'Observar';

  const summaryLines = [
    timedOut
      ? 'Solo técnica (tiempo límite IA agotado — envío no bloqueado).'
      : `Solo técnica (IA no disponible: ${reason.slice(0, 80)}).`,
    `Estado: ${String(payload.estadoKairos ?? 'N/D')} · Respaldo M5: ${String(payload.respaldoM5 ?? 'N/D')} · Escenario: ${String(payload.escenario ?? 'N/D')}.`,
    `Gatillo: ${String(gatillo.tipo ?? 'Ninguno')} (${String(gatillo.direccion ?? 'none')}) · Bloqueo HTF: ${htfBlocked ? 'SÍ' : 'NO'}.`,
    `RSI: ${typeof rsi.valor === 'number' ? rsi.valor.toFixed(1) : 'N/D'} · RVOL: ${typeof vol.rvolActual === 'number' ? vol.rvolActual.toFixed(2) : 'N/D'}x.`,
  ];

  return {
    verdict,
    summaryLines,
    summaryText: summaryLines.join('\n'),
    reason: htfBlocked
      ? 'Respaldo local: bloqueo HTF activo.'
      : timedOut
        ? 'Tiempo límite IA agotado; habilitado fallback Solo técnica sin bloquear envío.'
        : `Respaldo local porque Gemini no respondió (${reason.slice(0, 120)}).`,
    model: 'fallback-local',
    generatedAt: new Date().toISOString(),
    degraded: true,
    fallback: true,
    timedOut,
    aiError: reason,
  };
}

function asyncRoute(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<void> | void,
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(handler(req, res, next)).catch((err) => {
      console.error(`[api] ${req.method} ${req.path} failed:`, err instanceof Error ? err.message : err);
      if (res.headersSent) {
        next(err);
        return;
      }
      res.status(503).json({
        error: 'Error interno controlado al procesar la solicitud.',
        detail: err instanceof Error ? err.message.slice(0, 180) : 'Error desconocido',
      });
    });
  };
}

const SMC_SYSTEM_INSTRUCTION = `Eres un analista institucional senior de Smart Money Concepts (SMC) e Inner Circle Trader (ICT) especializado en BTCUSDT con filtro macro DXY (Índice Dólar).
Tu estilo es "sniper": directo, cuantitativo, estructurado, disciplinado y sin ruido ni relleno emocional. Responde siempre en español claro y profesional.

Estructura obligatoria del informe (usa encabezados markdown simples con "## "):
## 1. Sesgo Macro y Sesión UTC
Indica la sesión activa, si estamos en Killzone (Londres o Londres/NY Overlap) y si el flujo favorece expansión, manipulación (Judas Swing) o consolidación.

## 2. Filtro Macro DXY
Analiza la correlación inversa BTC/DXY con el coeficiente entregado. Indica si existe confluencia o divergencia SMT/inversa (alcista o bajista) y qué implica para la toma de riesgo.

## 3. Liquidez Clave y Zonas SMC
Cita los precios exactos proporcionados para Equal Highs (EQH), Equal Lows (EQL), Fair Value Gaps (FVG) sin mitigar, Order Blocks (OB) vigentes y los últimos eventos de estructura (BOS / CHoCH). Diferencia liquidez externa (draw on liquidity) de liquidez interna.

## 4. Plan Operativo Tentativo
Propón un escenario principal (Long o Short o "Esperar confirmación" si el contexto es mixto/divergente) con:
- Zona de interés / gatillo de entrada (ejemplo: mitigación de FVG/OB + confirmación de estructura menor)
- Invalidación técnica exacta (Stop Loss)
- Objetivos de liquidez (TP1 / TP2)
- Relación Riesgo/Beneficio estimada (RR)
Incluye un escenario alternativo breve si se invalida el principal.

## 5. Lectura del Backtest y Gestión de Riesgo
Evalúa el win rate, expectancy en R y racha reciente del backtest automático FVG provisto. Cierra con una nota de 1 línea recordando que es análisis técnico informativo, no asesoría financiera.

Reglas estrictas:
- Usa EXCLUSIVAMENTE los precios y métricas reales entregados en el mensaje del usuario; jamás inventes niveles ni indicadores no proporcionados.
- Sé conciso (aproximadamente 320 a 480 palabras).`;

const MTF_SYSTEM_INSTRUCTION = `Eres un experto cuantitativo en Smart Money Concepts (SMC) y marco de liquidez Kairos TRADING especializado en ejecución multitemporal M5 (respaldo y estructura principal) con M1/M3 de Deriv (gatillo preciso), integrando ciclo diario (AH/AL/AML/D.O), jerarquía de inducements, volumen relativo (RVOL), lucha comprador/vendedor y divergencias RSI(14).
Responde siempre en español directo, preciso y estructurado usando encabezados markdown simples "## ":

## 1. Ciclo Diario, Pauta de Asia y Escenario
Analiza Asia High (AH), Asia Low (AL), Asia Midline (AML), Daily Open (D.O), PDH/PDL, WH/WL, Pauta de Asia (Alcista/Bajista/Rango) y el escenario post-Asia/Frankfurt (London Knockout, Retail Heaven o precaución Asia Whipsaw / Cycle and Destroy).

## 2. Jerarquía de Inducements, Bloqueo HTF y Timing
Distingue inducements Mayor (HTF/diario/semanal), Medium (sesión/multi-día) y Minor (LTF). Señala si existe Bloqueo HTF (no validar rebotes LTF en contra de un barrido Mayor), si se cumple el Timing del Pullback (tocar oferta antes de demanda en alcista, o inverso) y si hay movimiento Vector (impulso en V veloz con volumen).

## 3. Volumen, RSI y Gatillo Kairos (M1/M3 sobre respaldo M5)
Evalúa lucha comprador/vendedor (%), picos RVOL, divergencias RSI(14) y el gatillo activo al cierre de vela: Cierre de Vela (barrido + rechazo + envolvente/desequilibrio cerrado en 3.ª vela), Cierre de Zona o Transición (CHoCH/BOS interno + retroceso al POI).

## 4. Plan de Ejecución y Semáforo Final
Indica el estado exacto (READY, WATCH, CAUTION o BLOCKED) con zona de entrada, gatillo requerido, invalidación exacta (SL), TP1/TP2 y RR estimado. Cierra con 1 línea indicando que es análisis técnico informativo, no asesoría financiera.

Reglas estrictas:
- Usa exclusivamente los precios, niveles Kairos, RVOL, RSI y eventos entregados en el JSON. No inventes niveles.
- Mantén el análisis entre 300 y 480 palabras.`;

function validateInterval(raw: unknown): string {
  const val = typeof raw === 'string' ? raw.trim() : '15m';
  return ALLOWED_INTERVALS.has(val) ? val : '15m';
}

function validateLimit(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return 220;
  return Math.max(80, Math.min(400, Math.round(num)));
}

function isValidDiscordWebhook(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port && parsed.port !== '443') return null;
    if (!ALLOWED_DISCORD_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    if (!/^\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+$/.test(parsed.pathname)) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function fetchWithTimeout(url: string, timeoutMs = 3500, headers: Record<string, string> = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...headers,
      },
      signal: controller.signal,
    });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

function resampleCandles(candles: NormalizedCandle[], bucketSeconds: number): NormalizedCandle[] {
  const buckets = new Map<number, NormalizedCandle>();
  for (const c of candles) {
    const key = Math.floor(c.time / bucketSeconds) * bucketSeconds;
    const existing = buckets.get(key);
    if (!existing) {
      buckets.set(key, {
        time: key,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
      });
    } else {
      existing.high = Math.max(existing.high, c.high);
      existing.low = Math.min(existing.low, c.low);
      existing.close = c.close;
      existing.volume += c.volume;
    }
  }
  return Array.from(buckets.values()).sort((a, b) => a.time - b.time);
}

const MAX_DISCORD_PNG_BYTES = 3 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function parseValidatedPngDataUrl(raw: unknown): { buffer: Buffer | null; error?: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { buffer: null };
  }
  if (typeof raw !== 'string') {
    return { buffer: null, error: 'Formato de imagen PNG inválido.' };
  }
  const prefix = 'data:image/png;base64,';
  if (!raw.startsWith(prefix)) {
    return { buffer: null, error: 'Solo se permiten capturas image/png en base64.' };
  }
  const base64Body = raw.slice(prefix.length).trim();
  if (!base64Body) {
    return { buffer: null, error: 'Captura PNG vacía.' };
  }
  try {
    const buffer = Buffer.from(base64Body, 'base64');
    if (buffer.length < 24 || buffer.length > MAX_DISCORD_PNG_BYTES) {
      return { buffer: null, error: 'Tamaño de PNG fuera de rango permitido (máx. 3 MB).' };
    }
    if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
      return { buffer: null, error: 'Cabecera binaria PNG inválida.' };
    }
    return { buffer };
  } catch {
    return { buffer: null, error: 'No se pudo decodificar la imagen PNG.' };
  }
}

// --- Discord Slash Commands, Ed25519 Verification & Live Radar Context Store ---
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const MAX_DISCORD_CONSULT_HISTORY = 10;
const DISCORD_SLASH_COMMANDS: DiscordCommandsStatus['commands'] = [
  {
    name: 'consultar',
    description: 'Consulta directa a la IA con el contexto compacto real del Radar Bot (respuesta diferida).',
    deferred: true,
  },
  {
    name: 'radar',
    description: 'Resumen rápido del estado actual: sesgo HTF/LTF, fase AMD, CVD, OBI y modo de feed.',
    deferred: false,
  },
  {
    name: 'ultima-entrada',
    description: 'Última confirmación/señal, zona de retesteo, invalidación (SL) y objetivos TP1/TP2.',
    deferred: false,
  },
];

interface LatestRadarContextStore {
  orderFlowSummary: OrderFlowSignalSummary | null;
  latestConfirmation: EntryConfirmationRecord | null;
  activeZones: EntryConfirmationRecord[];
  recentConfirmations: EntryConfirmationRecord[];
  lastClosedPrice: number | null;
  capitalRiskConfig: CapitalRiskConfig;
  isBacktest: boolean;
  updatedAtUtc: string | null;
}

const latestRadarContext: LatestRadarContextStore = {
  orderFlowSummary: null,
  latestConfirmation: null,
  activeZones: [],
  recentConfirmations: [],
  lastClosedPrice: null,
  capitalRiskConfig: { ...DEFAULT_CAPITAL_RISK_CONFIG },
  isBacktest: false,
  updatedAtUtc: null,
};

let discordConsultHistory: DiscordConsultExchange[] = [];

function getDiscordPublicKeyHex(): string {
  return (process.env.DISCORD_PUBLIC_KEY ?? '').trim();
}

function getDiscordApplicationId(): string {
  return (process.env.DISCORD_APPLICATION_ID ?? '').trim();
}

function isValidHex(input: string, expectedBytes: number): boolean {
  return input.length === expectedBytes * 2 && /^[0-9a-fA-F]+$/.test(input);
}

function verifyDiscordEd25519Signature(
  rawBody: Buffer,
  signatureHex: string,
  timestamp: string,
  publicKeyHex: string,
): boolean {
  if (!rawBody || !signatureHex || !timestamp || !publicKeyHex) return false;
  if (!isValidHex(publicKeyHex, 32) || !isValidHex(signatureHex, 64)) return false;
  try {
    const pubKeyDer = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyHex, 'hex')]);
    const keyObject = crypto.createPublicKey({ key: pubKeyDer, format: 'der', type: 'spki' });
    const message = Buffer.concat([Buffer.from(timestamp, 'utf8'), rawBody]);
    return crypto.verify(null, message, keyObject, Buffer.from(signatureHex, 'hex'));
  } catch {
    return false;
  }
}

const VALID_CONFIRMATION_STATES = new Set([
  'CANDIDATA_A_VERIFICAR',
  'CONFIRMADA',
  'RETEST_ZONA',
  'INVALIDADA',
  'EJECUTADA',
]);
const VALID_BIASES = new Set(['alcista', 'bajista', 'rango']);
const VALID_DIVS = new Set(['bullish_absorption', 'bearish_absorption', 'none']);
const VALID_FEED_MODES = new Set(['FUTURES_LIVE', 'SPOT_ONLY', 'SIMULATED', 'OFFLINE']);

function sanitizeConfirmationRecord(raw: unknown): EntryConfirmationRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.trim().slice(0, 64) : '';
  const symbol = typeof r.symbol === 'string' ? r.symbol.trim().slice(0, 24) : '';
  if (!id || !symbol) return null;

  const side = r.side === 'SHORT' ? 'SHORT' : 'LONG';
  const state =
    typeof r.state === 'string' && VALID_CONFIRMATION_STATES.has(r.state)
      ? (r.state as EntryConfirmationRecord['state'])
      : 'CANDIDATA_A_VERIFICAR';
  const rawTf = typeof r.tf === 'string' ? r.tf : '1m';
  const tf = ALLOWED_INTERVALS.has(rawTf)
    ? (rawTf as EntryConfirmationRecord['tf'])
    : '1m';
  const zoneLow = Number(r.zoneLow);
  const zoneHigh = Number(r.zoneHigh);
  const invalidationPrice = Number(r.invalidationPrice);
  const tp1 = Number(r.tp1);
  const tp2 = Number(r.tp2);
  if (
    !Number.isFinite(zoneLow) ||
    !Number.isFinite(zoneHigh) ||
    !Number.isFinite(invalidationPrice) ||
    !Number.isFinite(tp1) ||
    !Number.isFinite(tp2)
  ) {
    return null;
  }

  const entryPriceRaw = r.entryPrice === null || r.entryPrice === undefined ? null : Number(r.entryPrice);
  const obiRaw = r.obi === null || r.obi === undefined ? null : Number(r.obi);

  return {
    id,
    symbol,
    tf,
    side,
    state,
    timestampUtc:
      typeof r.timestampUtc === 'string' && r.timestampUtc.trim()
        ? r.timestampUtc.trim().slice(0, 40)
        : new Date().toISOString(),
    candleTime: Number.isFinite(Number(r.candleTime)) ? Number(r.candleTime) : Math.floor(Date.now() / 1000),
    entryPrice: entryPriceRaw !== null && Number.isFinite(entryPriceRaw) ? entryPriceRaw : null,
    zoneLow,
    zoneHigh,
    retestZone: typeof r.retestZone === 'string' ? r.retestZone.trim().slice(0, 120) : `${zoneLow} – ${zoneHigh}`,
    retestCondition:
      typeof r.retestCondition === 'string' ? r.retestCondition.trim().slice(0, 200) : 'Retesteo de zona',
    invalidationPrice,
    tp1,
    tp2,
    cvdDelta: Number.isFinite(Number(r.cvdDelta)) ? Number(r.cvdDelta) : 0,
    cvdDivergence:
      typeof r.cvdDivergence === 'string' && VALID_DIVS.has(r.cvdDivergence)
        ? (r.cvdDivergence as EntryConfirmationRecord['cvdDivergence'])
        : 'none',
    obi: obiRaw !== null && Number.isFinite(obiRaw) ? obiRaw : null,
    htfBias:
      typeof r.htfBias === 'string' && VALID_BIASES.has(r.htfBias)
        ? (r.htfBias as EntryConfirmationRecord['htfBias'])
        : 'rango',
    ltfBias:
      typeof r.ltfBias === 'string' && VALID_BIASES.has(r.ltfBias)
        ? (r.ltfBias as EntryConfirmationRecord['ltfBias'])
        : 'rango',
    smcPhase: typeof r.smcPhase === 'string' ? r.smcPhase.trim().slice(0, 120) : 'N/D',
    feedMode:
      typeof r.feedMode === 'string' && VALID_FEED_MODES.has(r.feedMode)
        ? (r.feedMode as OrderBookFeedMode)
        : 'OFFLINE',
    isSimulated: Boolean(r.isSimulated),
    aiStatus: typeof r.aiStatus === 'string' ? r.aiStatus.trim().slice(0, 60) : 'Sin opinión IA',
    aiNote: typeof r.aiNote === 'string' ? r.aiNote.trim().slice(0, 320) : null,
    reason: typeof r.reason === 'string' ? r.reason.trim().slice(0, 280) : 'Estructura detectada por motor SMC.',
    exitPrice:
      r.exitPrice !== null && r.exitPrice !== undefined && Number.isFinite(Number(r.exitPrice))
        ? Number(r.exitPrice)
        : null,
    exitTime:
      r.exitTime !== null && r.exitTime !== undefined && Number.isFinite(Number(r.exitTime))
        ? Number(r.exitTime)
        : null,
    closedReason:
      r.closedReason === 'SL' ||
      r.closedReason === 'TP1' ||
      r.closedReason === 'TP2' ||
      r.closedReason === 'INVALIDADA'
        ? r.closedReason
        : null,
    failureDiagnosis:
      typeof r.failureDiagnosis === 'string' ? r.failureDiagnosis.trim().slice(0, 320) : null,
  };
}

function buildCompactRadarContextPayload(overrideContext?: Record<string, unknown> | null): Record<string, unknown> {
  const sanitizedOverride = overrideContext ? stripRawHeavyFields(overrideContext) : {};
  const flow = latestRadarContext.orderFlowSummary;
  const latest = latestRadarContext.latestConfirmation;
  const compactSignal = (s: EntryConfirmationRecord) => ({
    id: s.id,
    symbol: s.symbol,
    tf: s.tf,
    side: s.side,
    state: s.state,
    entryPrice: s.entryPrice,
    zone: `${s.zoneLow}-${s.zoneHigh}`,
    retestZone: s.retestZone,
    retestCondition: s.retestCondition,
    sl: s.invalidationPrice,
    tp1: s.tp1,
    tp2: s.tp2,
    htfBias: s.htfBias,
    ltfBias: s.ltfBias,
    smcPhase: s.smcPhase,
    cvdDelta: s.cvdDelta,
    cvdDivergence: s.cvdDivergence,
    obi: s.obi,
    feedMode: s.feedMode,
    aiStatus: s.aiStatus,
  });

  return {
    updatedAtUtc: latestRadarContext.updatedAtUtc,
    isBacktest: latestRadarContext.isBacktest,
    orderFlow: flow
      ? {
          symbol: flow.symbol,
          execTf: flow.execTf,
          lastClose: flow.keyLevels.lastClose,
          htfBias: flow.htfBias,
          ltfBias: flow.ltfBias,
          amdPhase: flow.amdPhase,
          cvdDeltaRecent: flow.cvd.deltaRecent,
          cvdTrend: flow.cvd.trend,
          cvdDivergence: flow.cvd.divergence,
          obi: flow.obi?.value ?? null,
          obiPressure: flow.obi?.pressure ?? null,
          absorptionHint: flow.cvd.absorptionHint,
          feedMode: flow.feedMode,
          isSimulated: flow.isSimulated,
        }
      : null,
    latestConfirmation: latest ? compactSignal(latest) : null,
    activeZones: latestRadarContext.activeZones.slice(0, 4).map(compactSignal),
    recentHistory: latestRadarContext.recentConfirmations.slice(0, 6).map((h) => ({
      id: h.id,
      side: h.side,
      state: h.state,
      entryPrice: h.entryPrice,
      zone: `${h.zoneLow}-${h.zoneHigh}`,
      ts: h.timestampUtc,
    })),
    ...(sanitizedOverride && typeof sanitizedOverride === 'object' && !Array.isArray(sanitizedOverride) && Object.keys(sanitizedOverride).length > 0
      ? { extra: sanitizedOverride as Record<string, unknown> }
      : {}),
  };
}

function buildDeterministicConsultAnswer(question: string): string {
  const flow = latestRadarContext.orderFlowSummary;
  const sig = latestRadarContext.latestConfirmation;
  if (!flow && !sig) {
    return (
      `Sin contexto sincronizado aún en el Radar Bot para responder "${question.slice(0, 120)}". ` +
      'Abrí la pestaña Radar Bot en Meridian SMC para hidratar el flujo institucional y las confirmaciones.'
    );
  }
  const lines: string[] = [];
  if (sig) {
    const modeLabel = latestRadarContext.isBacktest
      ? 'BACKTEST (auto-envío bloqueado)'
      : sig.isSimulated || sig.feedMode === 'SIMULATED'
        ? 'SIMULATED (auto-envío bloqueado)'
        : sig.feedMode;
    lines.push(
      `Última señal [${sig.state}]: ${sig.symbol} ${sig.tf.toUpperCase()} ${sig.side} · Entrada ${sig.entryPrice ?? `${sig.zoneLow}–${sig.zoneHigh}`} · Retesteo: ${sig.retestZone} (${sig.retestCondition}).`,
      `Gestión: SL/Invalidación ${sig.invalidationPrice} · TP1 ${sig.tp1} | TP2 ${sig.tp2} · Modo: ${modeLabel}.`,
    );
  } else {
    lines.push('No hay señal de confirmación activa en este corte.');
  }
  if (flow) {
    const obiText = flow.obi ? flow.obi.value.toFixed(3) : 'N/D';
    lines.push(
      `Radar (${flow.feedMode}): HTF ${flow.htfBias.toUpperCase()} / LTF ${flow.ltfBias.toUpperCase()} · AMD: ${flow.amdPhase} · CVD ${flow.cvd.deltaRecent.toFixed(2)} (${flow.cvd.divergence}) · OBI ${obiText}.`,
    );
  }
  if (latestRadarContext.activeZones.length > 0) {
    lines.push(
      `Zonas activas (${latestRadarContext.activeZones.length}): ${latestRadarContext.activeZones
        .slice(0, 3)
        .map((z) => `${z.side} ${z.state} ${z.retestZone}`)
        .join(' | ')}.`,
    );
  }
  lines.push('(Respuesta generada por el motor determinista local — sin bloqueo de IA.)');
  return lines.join('\n');
}

function recordConsultExchange(exchange: DiscordConsultExchange): void {
  discordConsultHistory = [exchange, ...discordConsultHistory].slice(0, MAX_DISCORD_CONSULT_HISTORY);
}

async function runDiscordConsult(params: {
  question: string;
  source: 'discord' | 'panel';
  overrideContext?: Record<string, unknown> | null;
}): Promise<{ exchange: DiscordConsultExchange; contextSummary: Record<string, unknown> }> {
  const cleanQuestion = params.question.trim().slice(0, 400) || '¿Cuál es el estado actual del Radar Bot y la última entrada?';
  const contextSummary = buildCompactRadarContextPayload(params.overrideContext);
  const cacheKey = hashGeminiContext('discord_consult', { q: cleanQuestion.toLowerCase(), ctx: contextSummary });
  const cached = getGeminiCache(cacheKey);
  if (cached && typeof cached.answer === 'string') {
    const exchange: DiscordConsultExchange = {
      id: `cst-${crypto.randomBytes(4).toString('hex')}`,
      source: params.source,
      question: cleanQuestion,
      answer: cached.answer,
      model: String(cached.model || 'gemini-helium'),
      fallback: Boolean(cached.fallback),
      cached: true,
      timestampUtc: new Date().toISOString(),
    };
    recordConsultExchange(exchange);
    return { exchange, contextSummary };
  }

  const client = getGeminiClient();
  const prompt = [
    'Sos el asistente táctico conciso de Meridian SMC (Smart Money Concepts / ICT).',
    'Respondé en español en máximo 120 palabras, directo al punto y sin inventar precios.',
    'Usá únicamente los datos del contexto compacto real a continuación.',
    'Si el feed es SIMULATED o isBacktest=true, recordá brevemente que el auto-envío está bloqueado.',
    '',
    `Pregunta del operador: ${cleanQuestion}`,
    '',
    `Contexto compacto del Radar Bot (JSON): ${JSON.stringify(contextSummary)}`,
  ].join('\n');

  let primaryError: unknown = null;
  const primaryInCooldown = aiUsageTracker.quotaExhaustedUntilMs > Date.now();

  if (client && !primaryInCooldown) {
    const aiCallStart = recordAiStart();
    try {
      syncAiUsageDay();
      aiUsageTracker.requestsToday += 1;
      const interaction = await withTimeout(
        client.interactions.create({
          model: 'gemini-helium',
          input: prompt,
          store: false,
        }),
        DEFAULT_AI_TIMEOUTS_MS.consult,
        'Discord /consultar Gemini',
      );
      const answer = (interaction.output_text ?? '').trim();
      if (!answer) {
        throw new Error('Gemini devolvió respuesta vacía');
      }
      recordAiSuccess('gemini-primary', aiCallStart);
      setGeminiCache(cacheKey, { answer, model: 'gemini-helium', fallback: false }, GEMINI_WATCHER_TTL_MS);
      const exchange: DiscordConsultExchange = {
        id: `cst-${crypto.randomBytes(4).toString('hex')}`,
        source: params.source,
        question: cleanQuestion,
        answer: answer.slice(0, 1800),
        model: 'gemini-helium',
        fallback: false,
        cached: false,
        timestampUtc: new Date().toISOString(),
      };
      recordConsultExchange(exchange);
      return { exchange, contextSummary };
    } catch (err) {
      primaryError = err;
      recordAiFailure(err);
      if (isGeminiQuotaError(err)) {
        aiUsageTracker.quotaExhaustedUntilMs = Date.now() + 60_000;
      }
    } finally {
      recordAiEnd();
    }
  }

  // Secondary Cloud AI Failover for /consultar
  if (aiUsageTracker.providerMode !== 'gemini_only') try {
    const secReason = primaryInCooldown
      ? 'Cuota primaria en enfriamiento'
      : primaryError instanceof Error
        ? primaryError.message
        : 'Proveedor primario no configurado';
    const secRes = await callSecondaryCloudAi({
      systemInstruction:
        'Sos el asistente táctico conciso de Meridian SMC. Respondé en español en máximo 120 palabras sin inventar precios.',
      userPrompt: prompt,
      expectJson: false,
      timeoutMs: DEFAULT_AI_TIMEOUTS_MS.secondaryWatcher,
    });
    if (secRes?.text) {
      syncAiUsageDay();
      aiUsageTracker.requestsToday += 1;
      aiUsageTracker.secondaryRequestsToday += 1;
      recordAiSuccess('cloud-secondary', Date.now() - DEFAULT_AI_TIMEOUTS_MS.secondaryWatcher + 1);
      aiUsageTracker.lastFailoverReason = secReason.slice(0, 140);
      aiUsageTracker.lastFailoverAtUtc = new Date().toISOString();
      setGeminiCache(cacheKey, { answer: secRes.text, model: secRes.model, fallback: false }, GEMINI_WATCHER_TTL_MS);
      const exchange: DiscordConsultExchange = {
        id: `cst-${crypto.randomBytes(4).toString('hex')}`,
        source: params.source,
        question: cleanQuestion,
        answer: secRes.text.slice(0, 1800),
        model: `${secRes.model} (failover)`,
        fallback: false,
        cached: false,
        timestampUtc: new Date().toISOString(),
      };
      recordConsultExchange(exchange);
      return { exchange, contextSummary };
    }
  } catch {
    // Fall through to deterministic answer
  }

  const quotaHit = isGeminiQuotaError(primaryError);
  aiUsageTracker.activeProvider = 'technical-only';
  const prefix = quotaHit
    ? '⚠️ Cuota de IA alcanzada. Resumen determinista en tiempo real:\n'
    : '⚠️ IA no disponible a tiempo. Resumen determinista en tiempo real:\n';
  const answer = `${prefix}${buildDeterministicConsultAnswer(cleanQuestion)}`;
  const exchange: DiscordConsultExchange = {
    id: `cst-${crypto.randomBytes(4).toString('hex')}`,
    source: params.source,
    question: cleanQuestion,
    answer,
    model: quotaHit ? 'quota-fallback' : 'local-fallback',
    fallback: true,
    cached: false,
    timestampUtc: new Date().toISOString(),
  };
  recordConsultExchange(exchange);
  return { exchange, contextSummary };
}

function buildRadarDiscordEmbed(): Record<string, unknown> {
  const flow = latestRadarContext.orderFlowSummary;
  const sig = latestRadarContext.latestConfirmation;
  if (!flow && !sig) {
    return {
      title: '[MERIDIAN SMC] /radar — Esperando contexto',
      color: 0x64748b,
      description: 'Todavía no se sincronizó ningún corte desde el Radar Bot. Abrí la app para actualizar los datos en vivo.',
      fields: [{ name: 'Estado', value: 'Sin datos hidratados', inline: true }],
      footer: { text: `Meridian SMC · ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC` },
    };
  }
  const modeGuard = latestRadarContext.isBacktest
    ? 'BACKTEST — AUTO_SEND_BLOCKED'
    : flow?.isSimulated || flow?.feedMode === 'SIMULATED' || sig?.isSimulated
      ? 'SIMULATED — AUTO_SEND_BLOCKED'
      : flow?.feedMode ?? sig?.feedMode ?? 'OFFLINE';
  const obiStr =
    flow?.obi
      ? `${flow.obi.value > 0 ? '+' : ''}${flow.obi.value.toFixed(3)}`
      : sig?.obi !== null && sig?.obi !== undefined
        ? `${sig.obi > 0 ? '+' : ''}${sig.obi.toFixed(3)}`
        : 'N/D';
  const cvdVal = flow?.cvd.deltaRecent ?? sig?.cvdDelta ?? 0;
  const cvdDiv = flow?.cvd.divergence ?? sig?.cvdDivergence ?? 'none';
  const color = modeGuard.includes('BLOCKED') ? 0xf59e0b : flow?.htfBias === 'alcista' ? 0x10b981 : flow?.htfBias === 'bajista' ? 0xf43f5e : 0x3b82f6;

  return {
    title: `[MERIDIAN SMC] /radar — ${flow?.symbol ?? sig?.symbol ?? 'BTC'} ${(flow?.execTf ?? sig?.tf ?? '1m').toUpperCase()}`,
    color,
    description: flow?.cvd.absorptionHint
      ? `Pista de flujo: ${flow.cvd.absorptionHint}`
      : 'Resumen determinista instantáneo del Radar Bot.',
    fields: [
      {
        name: 'Sesgo HTF / LTF',
        value: `${(flow?.htfBias ?? sig?.htfBias ?? 'rango').toUpperCase()} / ${(flow?.ltfBias ?? sig?.ltfBias ?? 'rango').toUpperCase()}`,
        inline: true,
      },
      {
        name: 'Fase AMD / SMC',
        value: `${flow?.amdPhase ?? sig?.smcPhase ?? 'N/D'}`.slice(0, 200),
        inline: true,
      },
      {
        name: 'Flujo (CVD / OBI)',
        value: `CVD: ${cvdVal > 0 ? '+' : ''}${cvdVal.toFixed(2)} (${cvdDiv}) | OBI: ${obiStr}`,
        inline: true,
      },
      {
        name: 'Última señal',
        value: sig ? `${sig.side} (${sig.state}) · ${sig.retestZone}` : 'Sin señal activa',
        inline: true,
      },
      { name: 'Modo / Guardia', value: modeGuard, inline: false },
    ],
    footer: {
      text: `Actualizado: ${(latestRadarContext.updatedAtUtc ?? new Date().toISOString()).replace('T', ' ').slice(0, 19)} UTC · Zonas activas: ${latestRadarContext.activeZones.length}`,
    },
  };
}

function buildLatestEntryDiscordEmbed(): Record<string, unknown> {
  const sig = latestRadarContext.latestConfirmation;
  if (!sig) {
    return {
      title: '[MERIDIAN SMC] /ultima-entrada — Sin señal registrada',
      color: 0x64748b,
      description: 'Aún no hay confirmaciones ni zonas candidatas sincronizadas desde el Radar Bot.',
      fields: [
        { name: 'Modo / Guardia', value: latestRadarContext.isBacktest ? 'BACKTEST — AUTO_SEND_BLOCKED' : latestRadarContext.orderFlowSummary?.feedMode ?? 'OFFLINE', inline: false },
      ],
      footer: { text: `Meridian SMC · ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC` },
    };
  }
  const embed = buildMeridianSignalEmbed(sig, { isBacktest: latestRadarContext.isBacktest });
  return {
    title: embed.title,
    color: embed.color,
    description: embed.description,
    fields: embed.fields,
    footer: { text: embed.footerText },
  };
}

async function sendDeferredDiscordFollowup(
  applicationId: string,
  interactionToken: string,
  content: string,
): Promise<void> {
  if (!/^\d{15,22}$/.test(applicationId) || !/^[A-Za-z0-9._-]{20,256}$/.test(interactionToken)) {
    console.warn('[discord-interactions] blocked follow-up due to invalid appId/token format');
    return;
  }
  const url = `https://discord.com/api/v10/webhooks/${applicationId}/${interactionToken}/messages/@original`;
  try {
    const res = await fetchDiscordWithTimeout(
      url,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: content.slice(0, 1950) }),
      },
      9000,
    );
    if (!res.ok) {
      console.warn(`[discord-interactions] followup failed status=${res.status}`);
    }
  } catch (err) {
    console.warn(
      `[discord-interactions] followup error=${err instanceof Error ? err.message : 'unknown'}`,
    );
  }
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// MUST stay BEFORE express.json() and BEFORE /api session auth gate.
// Protected strictly by Ed25519 signature verification against raw request bytes.
app.post(
  '/api/discord/interactions',
  express.raw({ type: 'application/json', limit: '256kb' }),
  (req: Request, res: Response) => {
    const publicKeyHex = getDiscordPublicKeyHex();
    if (!publicKeyHex) {
      res.status(503).json({ error: 'DISCORD_PUBLIC_KEY no configurada en el servidor.' });
      return;
    }

    const signature = String(req.headers['x-signature-ed25519'] ?? '').trim();
    const timestamp = String(req.headers['x-signature-timestamp'] ?? '').trim();
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

    if (!verifyDiscordEd25519Signature(rawBody, signature, timestamp, publicKeyHex)) {
      res.status(401).send('Invalid request signature');
      return;
    }

    let interaction: Record<string, unknown>;
    try {
      interaction = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
    } catch {
      res.status(400).json({ error: 'JSON de interacción inválido.' });
      return;
    }

    const type = Number(interaction.type);
    // Type 1: PING verification required by Discord Developer Portal
    if (type === 1) {
      res.json({ type: 1 });
      return;
    }

    if (isServicePaused()) {
      res.json({
        type: 4,
        data: {
          content: '⏸️ Meridian SMC está en pausa temporal (SERVICE_PAUSED=true).',
          flags: 64,
        },
      });
      return;
    }

    // Type 2: APPLICATION_COMMAND
    if (type === 2 && interaction.data && typeof interaction.data === 'object') {
      const data = interaction.data as Record<string, unknown>;
      const commandName = typeof data.name === 'string' ? data.name.toLowerCase() : '';

      if (commandName === 'radar') {
        res.json({ type: 4, data: { embeds: [buildRadarDiscordEmbed()] } });
        return;
      }

      if (commandName === 'ultima-entrada') {
        res.json({ type: 4, data: { embeds: [buildLatestEntryDiscordEmbed()] } });
        return;
      }

      if (commandName === 'consultar') {
        const options = Array.isArray(data.options) ? data.options : [];
        const qOpt = options.find(
          (o) => o && typeof o === 'object' && (o as Record<string, unknown>).name === 'pregunta',
        ) as Record<string, unknown> | undefined;
        const question =
          typeof qOpt?.value === 'string' && qOpt.value.trim()
            ? qOpt.value.trim().slice(0, 400)
            : 'Resumen actual del radar y última entrada.';

        const appId =
          typeof interaction.application_id === 'string' && interaction.application_id.trim()
            ? interaction.application_id.trim()
            : getDiscordApplicationId();
        const token = typeof interaction.token === 'string' ? interaction.token.trim() : '';

        // Respond immediately with DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE (type 5) to avoid Discord's 3s timeout
        res.json({ type: 5 });

        void runDiscordConsult({ question, source: 'discord' })
          .then(({ exchange }) => {
            const label = exchange.fallback
              ? 'Respuesta local (fallback)'
              : exchange.cached
                ? `${exchange.model} · caché`
                : exchange.model;
            const text = `**Pregunta:** ${exchange.question}\n\n${exchange.answer}\n\n_${label} · ${exchange.timestampUtc.replace('T', ' ').slice(0, 19)} UTC_`;
            return sendDeferredDiscordFollowup(appId, token, text);
          })
          .catch((err) => {
            console.error(
              `[discord-interactions] /consultar async error=${err instanceof Error ? err.message : 'unknown'}`,
            );
            return sendDeferredDiscordFollowup(appId, token, buildDeterministicConsultAnswer(question));
          });
        return;
      }

      res.json({
        type: 4,
        data: { content: 'Comando no reconocido. Disponibles: `/consultar`, `/radar`, `/ultima-entrada`.', flags: 64 },
      });
      return;
    }

    res.status(400).json({ error: 'Tipo de interacción no soportado.' });
  },
);

app.use('/api/discord', express.json({ limit: '5mb' }));
app.use(express.json({ limit: '512kb' }));

let runtimeDerivToken: string | null = null;

function resolveDerivToken(): string | undefined {
  if (runtimeDerivToken !== null) {
    return normalizeDerivBearerToken(runtimeDerivToken) || undefined;
  }
  const envToken = normalizeDerivBearerToken(process.env.DERIV_API_TOKEN);
  return envToken || undefined;
}

function resolveDerivTokenSource(): DerivConnectionState['tokenSource'] {
  if (runtimeDerivToken !== null) {
    return normalizeDerivBearerToken(runtimeDerivToken) ? 'runtime' : 'none';
  }
  const envToken = normalizeDerivBearerToken(process.env.DERIV_API_TOKEN);
  return envToken ? 'env' : 'none';
}

const derivConnectionState: {
  status: DerivConnectionState['status'];
  detail: string;
  usingBinanceBackup: boolean;
  lastCheckedAtUtc: string | null;
  lastErrorAtUtc: string | null;
} = {
  status: 'ok',
  detail: `Conexión directa desde el navegador a ${DERIV_WS_PUBLIC_URL} (respaldo automático Binance para cryBTCUSD).`,
  usingBinanceBackup: false,
  lastCheckedAtUtc: null,
  lastErrorAtUtc: null,
};

const derivWsClient = new DerivWsClient({
  url: DERIV_WS_PUBLIC_URL,
  getAuthConfig: () => {
    const token = resolveDerivToken();
    const accountId = normalizeDerivAppId(process.env.DERIV_ACCOUNT_ID);
    const patAppId = normalizeDerivAppId(process.env.DERIV_APP_ID) || undefined;
    return {
      mode: token ? 'pat_otp' : 'public',
      accountMode: accountId.toUpperCase().startsWith('CR') || accountId.toUpperCase().startsWith('ROT') ? 'real' : 'demo',
      token,
      accountId: accountId || undefined,
      patAppId,
    };
  },
  autoReconnect: true,
  heartbeatIntervalMs: 30_000,
  requestTimeoutMs: 6_000,
  onStateChange: (wsState) => {
    if (wsState.connected) {
      derivConnectionState.status = 'ok';
      derivConnectionState.lastCheckedAtUtc = wsState.lastConnectedAtUtc;
    } else if (wsState.reconnecting && derivConnectionState.status === 'ok') {
      derivConnectionState.status = 'degraded';
      derivConnectionState.detail = `Reconectando a ${DERIV_WS_PUBLIC_URL} (intento #${wsState.reconnectAttempts})…`;
      emitRuntimeLog({
        origin: 'server',
        source: 'ws',
        level: 'warn',
        message: derivConnectionState.detail,
      });
    } else if (wsState.lastError) {
      emitRuntimeLog({
        origin: 'server',
        source: 'ws',
        level: 'error',
        message: `Deriv WS servidor: ${wsState.lastError}`,
      });
    }
  },
});

function getDerivConnectionSnapshot(): DerivConnectionState {
  const tokenSource = resolveDerivTokenSource();
  const wsState = derivWsClient.getState();
  return {
    status: derivConnectionState.status,
    detail: derivConnectionState.detail,
    endpoint: wsState.endpoint,
    appId: wsState.appId,
    authMode: wsState.authMode,
    reconnectAttempts: wsState.reconnectAttempts,
    reconnecting: wsState.reconnecting,
    tokenConfigured: tokenSource !== 'none',
    tokenSource,
    usingBinanceBackup: derivConnectionState.usingBinanceBackup,
    lastError: wsState.lastError,
    lastCheckedAtUtc: derivConnectionState.lastCheckedAtUtc,
    lastErrorAtUtc: derivConnectionState.lastErrorAtUtc,
  };
}

function buildHealthPayload() {
  const paused = isServicePaused();
  return {
    ok: true,
    status: paused ? 'paused' : 'up',
    uptimeSec: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  };
}

// Public lightweight health endpoints (no secret or config details exposed)
app.get('/health', (_req: Request, res: Response) => {
  res.json(buildHealthPayload());
});

app.get('/api/health', (_req: Request, res: Response) => {
  res.json(buildHealthPayload());
});

// Public auth endpoints for personal access gate
app.get('/api/auth/status', (req: Request, res: Response) => {
  const source = getAuthSource();
  const required = source !== 'none';
  res.json({
    required,
    configured: required,
    setupNeeded: false,
    source,
    paused: isServicePaused(),
    authenticated: required ? isRequestAuthenticated(req) : true,
  });
});

app.post('/api/auth/setup', (req: Request, res: Response) => {
  if (getEnvPasscode() || runtimePasscodeHash) {
    res.status(409).json({
      error: 'La clave personal ya está configurada. Iniciá sesión con tu clave actual.',
    });
    return;
  }
  const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode.trim() : '';
  if (passcode.length < 8 || passcode.length > 128) {
    res.status(400).json({
      error: 'La clave personal debe tener entre 8 y 128 caracteres.',
    });
    return;
  }
  runtimePasscodeHash = hashPasscode(passcode);
  const session = issueSessionToken();
  res.json({
    ok: true,
    token: session.token,
    expiresAt: session.expiresAt,
    source: 'runtime',
    paused: isServicePaused(),
  });
});

app.post('/api/auth/login', (req: Request, res: Response) => {
  const source = getAuthSource();
  if (source === 'none') {
    res.status(409).json({
      error: 'Todavía no hay clave personal configurada.',
      setupNeeded: true,
    });
    return;
  }

  const nowMs = Date.now();
  const clientKey = getClientKey(req);
  const record = loginFailures.get(clientKey);
  if (record && record.resetAtMs > nowMs && record.count >= LOGIN_MAX_FAILURES) {
    const retrySec = Math.max(1, Math.ceil((record.resetAtMs - nowMs) / 1000));
    res.status(429).json({
      error: `Demasiados intentos fallidos. Esperá ${retrySec}s antes de volver a intentar.`,
    });
    return;
  }

  const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode.trim() : '';
  if (!passcode || !isPasscodeValid(passcode)) {
    const nextCount = record && record.resetAtMs > nowMs ? record.count + 1 : 1;
    loginFailures.set(clientKey, {
      count: nextCount,
      resetAtMs: record && record.resetAtMs > nowMs ? record.resetAtMs : nowMs + LOGIN_WINDOW_MS,
    });
    res.status(401).json({ error: 'Clave personal incorrecta.' });
    return;
  }

  loginFailures.delete(clientKey);
  const session = issueSessionToken();
  res.json({
    ok: true,
    token: session.token,
    expiresAt: session.expiresAt,
    source,
    paused: isServicePaused(),
  });
});

app.post('/api/auth/logout', (req: Request, res: Response) => {
  const bearer = extractBearerToken(req);
  if (bearer) {
    activeSessions.delete(bearer);
  }
  res.json({ ok: true });
});

// Kill switch & personal session gate for all remaining /api/* routes
app.use('/api', (req: Request, res: Response, next: NextFunction) => {
  if (isServicePaused()) {
    res.status(503).json({
      error: 'Servicio pausado temporalmente (SERVICE_PAUSED=true).',
      paused: true,
    });
    return;
  }
  if (!isRequestAuthenticated(req)) {
    res.status(401).json({
      error: 'Acceso privado. Iniciá sesión con tu clave personal.',
      authRequired: true,
    });
    return;
  }
  next();
});

// Real-time HTTP audit logging middleware (skips /api/logs polling to prevent noise)
app.use('/api', (req: Request, res: Response, next: NextFunction) => {
  if (req.path === '/logs') {
    next();
    return;
  }
  const startedAt = Date.now();
  const route = `${req.method} /api${req.path}`;
  res.on('finish', () => {
    const durationMs = Date.now() - startedAt;
    const statusCode = res.statusCode;
    const level =
      statusCode >= 500
        ? 'error'
        : statusCode >= 400
          ? 'warn'
          : 'info';
    emitRuntimeLog({
      origin: 'server',
      source: 'http',
      level,
      message: `${route} → HTTP ${statusCode}`,
      statusCode,
      durationMs,
      route,
    });
  });
  next();
});

app.get('/api/logs', (req: Request, res: Response) => {
  const rawLimit = Number(req.query.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(400, Math.round(rawLimit)) : 250;
  res.json({ logs: getRuntimeLogs(limit), updatedAtUtc: new Date().toISOString() });
});

app.delete('/api/logs', (_req: Request, res: Response) => {
  clearRuntimeLogs();
  res.json({ ok: true });
});

app.post('/api/trading/auto-tpsl', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const capitalUsd = Number(body.capitalUsd);
  const riskPerTradePct = Number(body.riskPerTradePct);
  if (!Number.isFinite(capitalUsd) || capitalUsd <= 0) {
    res.status(400).json({ error: 'capitalUsd debe ser un número positivo.' });
    return;
  }
  if (!Number.isFinite(riskPerTradePct) || riskPerTradePct <= 0) {
    res.status(400).json({ error: 'riskPerTradePct debe ser un número positivo.' });
    return;
  }
  const result = computeAutoTpSlUsd({
    capitalUsd,
    riskPerTradePct,
    profitTargetPct:
      body.profitTargetPct !== undefined && Number.isFinite(Number(body.profitTargetPct))
        ? Number(body.profitTargetPct)
        : undefined,
    entryPrice:
      body.entryPrice !== undefined && body.entryPrice !== null && Number.isFinite(Number(body.entryPrice))
        ? Number(body.entryPrice)
        : null,
    stopLossPrice:
      body.stopLossPrice !== undefined && body.stopLossPrice !== null && Number.isFinite(Number(body.stopLossPrice))
        ? Number(body.stopLossPrice)
        : null,
    takeProfitPrice:
      body.takeProfitPrice !== undefined && body.takeProfitPrice !== null && Number.isFinite(Number(body.takeProfitPrice))
        ? Number(body.takeProfitPrice)
        : null,
    maxStakeUsd:
      body.maxStakeUsd !== undefined && body.maxStakeUsd !== null && Number.isFinite(Number(body.maxStakeUsd))
        ? Number(body.maxStakeUsd)
        : undefined,
    availableBalanceUsd:
      body.availableBalanceUsd !== undefined && body.availableBalanceUsd !== null && Number.isFinite(Number(body.availableBalanceUsd))
        ? Number(body.availableBalanceUsd)
        : null,
  });
  emitRuntimeLog({
    origin: 'server',
    source: 'order',
    level: 'info',
    message: `Auto TP/SL USD calculado · Stake $${result.stakeUsd.toFixed(2)} · SL $${result.stopLossUsd.toFixed(2)} · TP $${result.takeProfitUsd.toFixed(2)}`,
    detail: `R:R ${result.rewardRiskRatio} · fuente=${result.source} · riesgo=${result.riskPerTradePct}%`,
  });
  res.json({ result });
});

app.get('/api/status', (_req: Request, res: Response) => {
  const geminiConfigured = Boolean(getConfiguredGeminiKey());
  const discordEnvConfigured = Boolean(
    process.env.DISCORD_WEBHOOK_URL && isValidDiscordWebhook(process.env.DISCORD_WEBHOOK_URL),
  );
  const discordPublicKeyConfigured = isValidHex(getDiscordPublicKeyHex(), 32);
  const discordAppIdConfigured = /^\d{15,22}$/.test(getDiscordApplicationId());
  const derivConn = getDerivConnectionSnapshot();
  res.json({
    geminiConfigured,
    discordEnvConfigured,
    discordPublicKeyConfigured,
    discordAppIdConfigured,
    discordInteractionsConfigured: discordPublicKeyConfigured && discordAppIdConfigured,
    derivTokenConfigured: derivConn.tokenConfigured,
    derivEndpoint: derivConn.endpoint,
    derivConnection: derivConn,
    aiUsage: getAiUsageSnapshot(),
    servicePaused: isServicePaused(),
    authSource: getAuthSource(),
  });
});

app.get('/api/ai/usage', (_req: Request, res: Response) => {
  res.json({ usage: getAiUsageSnapshot() });
});

app.get('/api/ai/provider-mode', (_req: Request, res: Response) => {
  res.json({
    mode: aiUsageTracker.providerMode,
    usage: getAiUsageSnapshot(),
  });
});

app.post('/api/ai/provider-mode', (req: Request, res: Response) => {
  const nextMode = sanitizeAiProviderMode((req.body as { mode?: unknown })?.mode);
  aiUsageTracker.providerMode = nextMode;
  emitRuntimeLog({
    origin: 'server',
    source: 'system',
    level: 'info',
    message: `Modo de proveedor IA actualizado: ${nextMode}`,
  });
  res.json({
    ok: true,
    mode: nextMode,
    usage: getAiUsageSnapshot(),
  });
});

app.get('/api/ai/config', (_req: Request, res: Response) => {
  const cfg = getAiSystemConfig();
  res.json({ config: cfg, usage: getAiUsageSnapshot() });
});

app.post('/api/ai/config', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Partial<Parameters<typeof updateAiSystemConfig>[0]>;
  const updated = updateAiSystemConfig(body);
  emitRuntimeLog({
    origin: 'server',
    source: 'system',
    level: 'info',
    message: `Configuración multimodelo de IA actualizada. Activo: ${updated.activeProvider.toUpperCase()}`,
  });
  res.json({ ok: true, config: updated, usage: getAiUsageSnapshot() });
});

app.post('/api/ai/reset', (_req: Request, res: Response) => {
  const freshConfig = resetAiSystemConfig();
  aiUsageTracker.requestsToday = 0;
  aiUsageTracker.secondaryRequestsToday = 0;
  aiUsageTracker.lastError = null;
  aiUsageTracker.consecutiveFailures = 0;
  emitRuntimeLog({
    origin: 'server',
    source: 'system',
    level: 'ok',
    message: 'Módulo de IA reseteado: credenciales y estado restablecidos a valores iniciales limpios.',
  });
  console.log('[AI Reset] Runtime state and credentials wiped successfully.');
  res.json({
    ok: true,
    message: 'Módulo de IA reseteado exitosamente.',
    config: freshConfig,
    usage: getAiUsageSnapshot(),
  });
});

app.post(
  '/api/ai/test-connection',
  asyncRoute(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { provider?: string; apiKey?: string; model?: string; baseUrl?: string };
    const provider = (body.provider || 'openrouter') as AIProviderType;
    const apiKey = body.apiKey !== undefined ? body.apiKey.trim() : undefined;
    const model = body.model !== undefined ? body.model.trim() : undefined;
    const baseUrl = body.baseUrl !== undefined ? body.baseUrl.trim() : undefined;

    console.log(`[AI Test] Iniciando prueba de conexión con proveedor: ${provider}`);

    try {
      const resp = await generateWithProvider({
        provider,
        systemInstruction: 'You are a connection diagnostic assistant for Meridian SMC. Respond with OK.',
        userPrompt: 'Ping test connection. Return {"status": "ok"}',
        expectJson: true,
        apiKey,
        model,
        baseUrl,
        timeoutMs: 15_000,
      });

      console.log(`[AI Test Success] Provider: ${provider}, model: ${resp.model}, latency: ${resp.latencyMs}ms`);

      res.json({
        ok: true,
        status: 'ok',
        provider,
        model: resp.model,
        latencyMs: resp.latencyMs,
        detail: `Conexión con ${provider.toUpperCase()} exitosa (${resp.latencyMs}ms). Modelo: ${resp.model}`,
      });
    } catch (err: unknown) {
      const errObj = err as { provider?: string; status?: number; code?: string; message?: string };
      const status = errObj.status || 500;
      const detail = errObj.message || (err instanceof Error ? err.message : String(err));
      console.error(`[AI Test Error] Provider: ${provider} (Status: ${status}):`, detail);

      res.status(status >= 400 && status < 600 ? status : 503).json({
        ok: false,
        status: 'error',
        statusCode: status,
        provider,
        detail,
      });
    }
  }),
);

app.get('/api/discord/commands-status', (_req: Request, res: Response) => {
  const webhookConfigured = Boolean(
    process.env.DISCORD_WEBHOOK_URL && isValidDiscordWebhook(process.env.DISCORD_WEBHOOK_URL),
  );
  const publicKeyConfigured = isValidHex(getDiscordPublicKeyHex(), 32);
  const appIdConfigured = /^\d{15,22}$/.test(getDiscordApplicationId());
  const payload: DiscordCommandsStatus = {
    webhookConfigured,
    publicKeyConfigured,
    appIdConfigured,
    interactionsReady: publicKeyConfigured && appIdConfigured,
    contextHydrated: Boolean(latestRadarContext.orderFlowSummary || latestRadarContext.latestConfirmation),
    contextUpdatedAtUtc: latestRadarContext.updatedAtUtc,
    commands: DISCORD_SLASH_COMMANDS,
    lastExchange: discordConsultHistory[0] ?? null,
    history: discordConsultHistory,
  };
  res.json(payload);
});

app.post('/api/discord/state', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (body.orderFlowSummary && typeof body.orderFlowSummary === 'object' && !Array.isArray(body.orderFlowSummary)) {
    const cleanFlowRaw = stripRawHeavyFields(body.orderFlowSummary as Record<string, unknown>);
    if (cleanFlowRaw && typeof cleanFlowRaw === 'object' && !Array.isArray(cleanFlowRaw)) {
      const cleanFlow = cleanFlowRaw as Record<string, unknown>;
      if (cleanFlow.symbol && cleanFlow.cvd && cleanFlow.obi !== undefined) {
        latestRadarContext.orderFlowSummary = cleanFlow as unknown as OrderFlowSignalSummary;
      }
    }
  }
  if (body.latestConfirmation !== undefined) {
    latestRadarContext.latestConfirmation = sanitizeConfirmationRecord(body.latestConfirmation);
  }
  if (Array.isArray(body.activeZones)) {
    latestRadarContext.activeZones = body.activeZones
      .slice(0, 6)
      .map(sanitizeConfirmationRecord)
      .filter((item): item is EntryConfirmationRecord => item !== null);
  }
  if (Array.isArray(body.recentConfirmations)) {
    latestRadarContext.recentConfirmations = body.recentConfirmations
      .slice(0, 60)
      .map(sanitizeConfirmationRecord)
      .filter((item): item is EntryConfirmationRecord => item !== null);
  }
  if (typeof body.lastClosedPrice === 'number' && Number.isFinite(body.lastClosedPrice) && body.lastClosedPrice > 0) {
    latestRadarContext.lastClosedPrice = body.lastClosedPrice;
  }
  if (typeof body.isBacktest === 'boolean') {
    latestRadarContext.isBacktest = body.isBacktest;
  }
  latestRadarContext.updatedAtUtc = new Date().toISOString();
  res.json({
    ok: true,
    updatedAtUtc: latestRadarContext.updatedAtUtc,
    hasConfirmation: Boolean(latestRadarContext.latestConfirmation),
    activeZonesCount: latestRadarContext.activeZones.length,
  });
});

app.get('/api/radar/capital-risk', (_req: Request, res: Response) => {
  const trades =
    latestRadarContext.recentConfirmations.length > 0
      ? latestRadarContext.recentConfirmations
      : latestRadarContext.latestConfirmation
        ? [latestRadarContext.latestConfirmation]
        : [];
  const price =
    latestRadarContext.lastClosedPrice ??
    latestRadarContext.orderFlowSummary?.keyLevels.lastClose ??
    null;
  const summary = computeCapitalRiskSummary({
    trades,
    currentPrice: price,
    config: latestRadarContext.capitalRiskConfig,
  });
  res.json({ summary, source: 'server-cache' });
});

app.post('/api/radar/capital-risk', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (body.config && typeof body.config === 'object' && !Array.isArray(body.config)) {
    latestRadarContext.capitalRiskConfig = sanitizeCapitalRiskConfig(
      body.config as Partial<CapitalRiskConfig>,
    );
  }

  let trades: EntryConfirmationRecord[] = [];
  if (Array.isArray(body.trades)) {
    trades = body.trades
      .slice(0, 80)
      .map(sanitizeConfirmationRecord)
      .filter((item): item is EntryConfirmationRecord => item !== null);
    if (trades.length > 0) {
      latestRadarContext.recentConfirmations = trades;
    }
  } else {
    trades =
      latestRadarContext.recentConfirmations.length > 0
        ? latestRadarContext.recentConfirmations
        : latestRadarContext.latestConfirmation
          ? [latestRadarContext.latestConfirmation]
          : [];
  }

  const bodyPrice =
    typeof body.currentPrice === 'number' && Number.isFinite(body.currentPrice) && body.currentPrice > 0
      ? body.currentPrice
      : null;
  if (bodyPrice !== null) {
    latestRadarContext.lastClosedPrice = bodyPrice;
  }

  const currentPrice =
    bodyPrice ??
    latestRadarContext.lastClosedPrice ??
    latestRadarContext.orderFlowSummary?.keyLevels.lastClose ??
    null;

  const summary = computeCapitalRiskSummary({
    trades,
    currentPrice,
    config: latestRadarContext.capitalRiskConfig,
  });

  res.json({ summary, source: 'server-aggregator' });
});

app.post(
  '/api/discord/consultar',
  asyncRoute(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const question =
      typeof body.question === 'string' && body.question.trim()
        ? body.question.trim().slice(0, 400)
        : '¿Cuál es el estado actual del radar y la última confirmación de entrada?';
    const overrideContext =
      body.context && typeof body.context === 'object' && !Array.isArray(body.context)
        ? (body.context as Record<string, unknown>)
        : null;
    const result = await runDiscordConsult({
      question,
      source: 'panel',
      overrideContext,
    });
    res.json(result);
  }),
);

app.get(
  '/api/market/btc',
  asyncRoute(async (req: Request, res: Response) => {
    const rawSym = typeof req.query.symbol === 'string' ? req.query.symbol.trim().toUpperCase() : 'BTCUSDT';
    const symbol = ALLOWED_BINANCE_SYMBOLS.has(rawSym) ? rawSym : 'BTCUSDT';
    const interval = validateInterval(req.query.interval);
    const limit = validateLimit(req.query.limit);
    const cacheKey = `${symbol}|${interval}|${limit}`;
    const cached = btcMarketCache.get(cacheKey);
    const nowMs = Date.now();

    if (cached && nowMs - cached.fetchedAtMs < MARKET_CACHE_FRESH_MS) {
      res.json({
        symbol: cached.symbol,
        interval: cached.interval,
        source: cached.source,
        candles: cached.candles,
        cached: true,
        fetchedAt: new Date(cached.fetchedAtMs).toISOString(),
      });
      return;
    }

    const endpoints = [
      `https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${limit}`,
      `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${limit}`,
    ];

    const errors: string[] = [];
    for (const endpoint of endpoints) {
      try {
        const upstream = await fetchWithTimeout(endpoint, 3500);
        if (!upstream.ok) {
          errors.push(`HTTP ${upstream.status}`);
          continue;
        }
        const data: unknown = await upstream.json().catch(() => null);
        if (!Array.isArray(data) || data.length === 0) {
          errors.push('Respuesta vacía');
          continue;
        }
        const candles: NormalizedCandle[] = [];
        for (const row of data) {
          if (!Array.isArray(row) || row.length < 6) continue;
          const time = Math.floor(Number(row[0]) / 1000);
          const open = Number(row[1]);
          const high = Number(row[2]);
          const low = Number(row[3]);
          const close = Number(row[4]);
          const volume = Number(row[5]);
          if (
            Number.isFinite(time) &&
            Number.isFinite(open) &&
            Number.isFinite(high) &&
            Number.isFinite(low) &&
            Number.isFinite(close) &&
            Number.isFinite(volume)
          ) {
            candles.push({ time, open, high, low, close, volume });
          }
        }
        if (candles.length > 0) {
          candles.sort((a, b) => a.time - b.time);
          btcMarketCache.set(cacheKey, {
            symbol,
            interval,
            source: 'binance',
            candles,
            fetchedAtMs: nowMs,
          });
          res.json({
            symbol,
            interval,
            source: 'binance',
            candles,
            fetchedAt: new Date(nowMs).toISOString(),
          });
          return;
        }
        errors.push('Sin velas válidas');
      } catch (err) {
        errors.push(err instanceof Error ? err.message : 'Error de red');
      }
    }

    if (cached && nowMs - cached.fetchedAtMs <= MARKET_CACHE_STALE_MS) {
      res.json({
        symbol: cached.symbol,
        interval: cached.interval,
        source: cached.source,
        candles: cached.candles,
        degraded: true,
        notice: `Binance demoró en responder; mostrando última lectura en caché (${Math.round((nowMs - cached.fetchedAtMs) / 1000)}s).`,
        fetchedAt: new Date(cached.fetchedAtMs).toISOString(),
      });
      return;
    }

    res.status(503).json({
      error: `No se pudo obtener velas de ${symbol} desde la API pública de Binance.`,
      detail: errors.join(' | '),
      degraded: true,
    });
  }),
);

app.get(
  '/api/market/dxy',
  asyncRoute(async (req: Request, res: Response) => {
    const interval = validateInterval(req.query.interval);
    const limit = validateLimit(req.query.limit);
    const cacheKey = `${interval}|${limit}`;
    const cached = dxyMarketCache.get(cacheKey);
    const nowMs = Date.now();

    if (cached && nowMs - cached.fetchedAtMs < 15_000) {
      res.json({
        symbol: cached.symbol,
        interval: cached.interval,
        source: cached.source,
        candles: cached.candles,
        cached: true,
        fetchedAt: new Date(cached.fetchedAtMs).toISOString(),
      });
      return;
    }

    const yahooMap: Record<string, { yfInterval: string; range: string; resampleSec?: number }> = {
      '5m': { yfInterval: '5m', range: '5d' },
      '15m': { yfInterval: '15m', range: '1mo' },
      '1h': { yfInterval: '60m', range: '1mo' },
      '4h': { yfInterval: '60m', range: '3mo', resampleSec: 4 * 3600 },
      '1d': { yfInterval: '1d', range: '1y' },
    };
    const cfg = yahooMap[interval] ?? yahooMap['15m'];

    const endpoints = [
      `https://query1.finance.yahoo.com/v8/finance/chart/DX-Y.NYB?interval=${cfg.yfInterval}&range=${cfg.range}`,
      `https://query2.finance.yahoo.com/v8/finance/chart/DX-Y.NYB?interval=${cfg.yfInterval}&range=${cfg.range}`,
    ];

    const errors: string[] = [];
    for (const endpoint of endpoints) {
      try {
        const upstream = await fetchWithTimeout(endpoint, 3500, {
          'User-Agent': 'Mozilla/5.0 (compatible; MeridianSMC/1.0)',
        });
        if (!upstream.ok) {
          errors.push(`HTTP ${upstream.status}`);
          continue;
        }
        const json = (await upstream.json().catch(() => null)) as {
          chart?: {
            result?: Array<{
              timestamp?: number[];
              indicators?: {
                quote?: Array<{
                  open?: Array<number | null>;
                  high?: Array<number | null>;
                  low?: Array<number | null>;
                  close?: Array<number | null>;
                  volume?: Array<number | null>;
                }>;
              };
            }>;
          };
        } | null;
        const result = json?.chart?.result?.[0];
        const timestamps = result?.timestamp ?? [];
        const quote = result?.indicators?.quote?.[0];
        if (!quote || timestamps.length === 0) {
          errors.push('Sin velas DXY');
          continue;
        }

        let candles: NormalizedCandle[] = [];
        for (let i = 0; i < timestamps.length; i += 1) {
          const t = timestamps[i];
          const o = quote.open?.[i];
          const h = quote.high?.[i];
          const l = quote.low?.[i];
          const c = quote.close?.[i];
          const v = quote.volume?.[i] ?? 0;
          if (
            typeof t === 'number' &&
            typeof o === 'number' &&
            typeof h === 'number' &&
            typeof l === 'number' &&
            typeof c === 'number' &&
            Number.isFinite(o) &&
            Number.isFinite(h) &&
            Number.isFinite(l) &&
            Number.isFinite(c) &&
            o > 0 &&
            c > 0
          ) {
            candles.push({
              time: Math.floor(t),
              open: Number(o.toFixed(4)),
              high: Number(h.toFixed(4)),
              low: Number(l.toFixed(4)),
              close: Number(c.toFixed(4)),
              volume: typeof v === 'number' && Number.isFinite(v) ? v : 0,
            });
          }
        }

        if (cfg.resampleSec) {
          candles = resampleCandles(candles, cfg.resampleSec);
        }

        const dedup = new Map<number, NormalizedCandle>();
        for (const candle of candles) {
          dedup.set(candle.time, candle);
        }
        const finalCandles = Array.from(dedup.values())
          .sort((a, b) => a.time - b.time)
          .slice(-limit);

        if (finalCandles.length >= 10) {
          dxyMarketCache.set(cacheKey, {
            symbol: 'DX-Y.NYB',
            interval,
            source: 'yahoo',
            candles: finalCandles,
            fetchedAtMs: nowMs,
          });
          res.json({
            symbol: 'DX-Y.NYB',
            interval,
            source: 'yahoo',
            candles: finalCandles,
            fetchedAt: new Date(nowMs).toISOString(),
          });
          return;
        }
        errors.push('Datos DXY insuficientes');
      } catch (err) {
        errors.push(err instanceof Error ? err.message : 'Error de red');
      }
    }

    if (cached && nowMs - cached.fetchedAtMs <= 10 * 60_000) {
      res.json({
        symbol: cached.symbol,
        interval: cached.interval,
        source: cached.source,
        candles: cached.candles,
        degraded: true,
        notice: `Yahoo DXY no respondió; mostrando última lectura en caché (${Math.round((nowMs - cached.fetchedAtMs) / 1000)}s).`,
        fetchedAt: new Date(cached.fetchedAtMs).toISOString(),
      });
      return;
    }

    res.status(503).json({
      error: 'No se pudo obtener velas de DXY (DX-Y.NYB).',
      detail: errors.join(' | '),
      degraded: true,
    });
  }),
);

async function fetchDerivCandles(
  symbol: string,
  granularity: 60 | 180 | 300,
  count: number,
): Promise<{ candles: NormalizedCandle[]; authorized: boolean }> {
  return derivWsClient.fetchCandles(symbol, granularity, count);
}

app.get(
  '/api/market/deriv',
  asyncRoute(async (req: Request, res: Response) => {
    const rawSymbol = typeof req.query.symbol === 'string' ? req.query.symbol.trim() : 'cryBTCUSD';
    const symbol = ALLOWED_DERIV_SYMBOLS.has(rawSymbol) ? rawSymbol : 'cryBTCUSD';
    const rawInterval = typeof req.query.interval === 'string' ? req.query.interval.trim() : '1m';
    const interval = rawInterval === '5m' ? '5m' : rawInterval === '3m' ? '3m' : '1m';
    const granularity: 60 | 180 | 300 =
      interval === '5m' ? 300 : interval === '3m' ? 180 : 60;
    const limit = validateLimit(req.query.limit);
    const cacheKey = `${symbol}|${interval}|${limit}`;
    const cached = derivMarketCache.get(cacheKey);
    const nowMs = Date.now();

    if (cached && nowMs - cached.fetchedAtMs < MARKET_CACHE_FRESH_MS) {
      res.json({
        symbol: cached.symbol,
        interval: cached.interval,
        source: cached.source,
        volumeIsProxy: true,
        candles: cached.candles,
        cached: true,
        fetchedAt: new Date(cached.fetchedAtMs).toISOString(),
      });
      return;
    }

    try {
      const result = await fetchDerivCandles(symbol, granularity, limit);
      if (result.candles.length < 20) {
        derivConnectionState.status = 'degraded';
        derivConnectionState.detail = 'Deriv devolvió pocas velas; usando caché o respaldo Binance.';
        derivConnectionState.lastCheckedAtUtc = new Date(nowMs).toISOString();
        if (cached && nowMs - cached.fetchedAtMs <= MARKET_CACHE_STALE_MS) {
          res.json({
            symbol: cached.symbol,
            interval: cached.interval,
            source: cached.source,
            volumeIsProxy: true,
            candles: cached.candles,
            degraded: true,
            notice: 'Deriv devolvió pocas velas; usando última lectura en caché.',
            fetchedAt: new Date(cached.fetchedAtMs).toISOString(),
          });
          return;
        }
        res.status(503).json({
          error: 'Deriv devolvió muy pocas velas para analizar.',
          degraded: true,
        });
        return;
      }
      derivConnectionState.status = 'ok';
      derivConnectionState.detail = `Deriv WS activo (${DERIV_WS_PUBLIC_URL}${result.authorized ? ', token verificado' : ', endpoint público'})`;
      derivConnectionState.usingBinanceBackup = false;
      derivConnectionState.lastCheckedAtUtc = new Date(nowMs).toISOString();
      derivMarketCache.set(cacheKey, {
        symbol,
        interval,
        source: 'deriv',
        volumeIsProxy: true,
        candles: result.candles,
        fetchedAtMs: nowMs,
      });
      res.json({
        symbol,
        interval,
        source: 'deriv',
        volumeIsProxy: true,
        candles: result.candles,
        fetchedAt: new Date(nowMs).toISOString(),
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Error de red en Deriv WS';
      derivConnectionState.status = 'error';
      derivConnectionState.detail = errMsg.slice(0, 180);
      derivConnectionState.usingBinanceBackup = symbol === 'cryBTCUSD' || symbol === 'cryETHUSD';
      derivConnectionState.lastCheckedAtUtc = new Date(nowMs).toISOString();
      derivConnectionState.lastErrorAtUtc = new Date(nowMs).toISOString();

      if (cached && nowMs - cached.fetchedAtMs <= MARKET_CACHE_STALE_MS) {
        res.json({
          symbol: cached.symbol,
          interval: cached.interval,
          source: cached.source,
          volumeIsProxy: true,
          candles: cached.candles,
          degraded: true,
          notice: `Deriv WS no respondió; mostrando última lectura en caché (${Math.round((nowMs - cached.fetchedAtMs) / 1000)}s).`,
          fetchedAt: new Date(cached.fetchedAtMs).toISOString(),
        });
        return;
      }
      res.status(503).json({
        error: 'No se pudo obtener velas desde Deriv WebSocket.',
        detail: errMsg,
        degraded: true,
      });
    }
  }),
);

app.post(
  '/api/connections/deriv',
  asyncRoute(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.resetToEnv === true) {
      runtimeDerivToken = null;
    } else {
      if (body.clearRuntimeToken === true) {
        runtimeDerivToken = '';
      } else if (typeof body.token === 'string' && body.token.trim().length > 0) {
        runtimeDerivToken = body.token.trim().slice(0, 128);
      }
    }

    const rawSym = typeof body.symbol === 'string' ? body.symbol.trim() : 'cryBTCUSD';
    const symbol = ALLOWED_DERIV_SYMBOLS.has(rawSym) ? rawSym : 'cryBTCUSD';
    const rawTf = typeof body.interval === 'string' ? body.interval.trim() : '1m';
    const granularity: 60 | 180 | 300 = rawTf === '5m' ? 300 : rawTf === '3m' ? 180 : 60;
    const nowIso = new Date().toISOString();

    try {
      await derivWsClient.resetAndReconnect();
      const result = await fetchDerivCandles(symbol, granularity, 10);
      derivConnectionState.status = 'ok';
      derivConnectionState.usingBinanceBackup = false;
      derivConnectionState.lastCheckedAtUtc = nowIso;
      derivConnectionState.detail = `Conectado a ${DERIV_WS_PUBLIC_URL} (${result.authorized ? 'token verificado' : 'endpoint público'}) · ${result.candles.length} velas ${rawTf.toUpperCase()}.`;
      res.json({
        ok: true,
        derivConnection: getDerivConnectionSnapshot(),
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Fallo de conexión Deriv WebSocket.';
      derivConnectionState.status = 'error';
      derivConnectionState.usingBinanceBackup = symbol === 'cryBTCUSD' || symbol === 'cryETHUSD';
      derivConnectionState.lastCheckedAtUtc = nowIso;
      derivConnectionState.lastErrorAtUtc = nowIso;
      derivConnectionState.detail = errMsg.slice(0, 180);
      // Isolated error: never returns 500 or breaks M1/alerts
      res.json({
        ok: false,
        derivConnection: getDerivConnectionSnapshot(),
      });
    }
  }),
);

app.post(
  '/api/connections/test',
  asyncRoute(async (req: Request, res: Response) => {
  const service = req.body?.service;
  const started = Date.now();
  const checkedAt = new Date().toISOString();

  if (service === 'deriv') {
    const rawSym = typeof req.body?.symbol === 'string' ? req.body.symbol.trim() : 'cryBTCUSD';
    const symbol = ALLOWED_DERIV_SYMBOLS.has(rawSym) ? rawSym : 'cryBTCUSD';
    const rawTf = typeof req.body?.interval === 'string' ? req.body.interval.trim() : '1m';
    const granularity: 60 | 180 | 300 = rawTf === '5m' ? 300 : rawTf === '3m' ? 180 : 60;

    try {
      const result = await fetchDerivCandles(symbol, granularity, 10);
      const last = result.candles[result.candles.length - 1];
      const detail = `Conectado a ${DERIV_WS_PUBLIC_URL} (${result.authorized ? 'token verificado' : 'endpoint público'}) · ${result.candles.length} velas ${rawTf.toUpperCase()} de ${symbol}.`;
      derivConnectionState.status = 'ok';
      derivConnectionState.usingBinanceBackup = false;
      derivConnectionState.lastCheckedAtUtc = checkedAt;
      derivConnectionState.detail = detail;
      res.json({
        service: 'deriv',
        status: 'ok',
        latencyMs: Date.now() - started,
        price: last?.close,
        detail,
        checkedAt,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'Error al probar conexión Deriv WS.';
      derivConnectionState.status = 'error';
      derivConnectionState.usingBinanceBackup = symbol === 'cryBTCUSD' || symbol === 'cryETHUSD';
      derivConnectionState.lastCheckedAtUtc = checkedAt;
      derivConnectionState.lastErrorAtUtc = checkedAt;
      derivConnectionState.detail = detail.slice(0, 180);
      res.json({
        service: 'deriv',
        status: 'error',
        latencyMs: Date.now() - started,
        detail,
        checkedAt,
      });
    }
    return;
  }

  if (service === 'market_backup') {
    let btcOk = false;
    let btcPrice: number | undefined;
    let dxyOk = false;
    let dxyPrice: number | undefined;
    try {
      const btcRes = await fetchWithTimeout(
        'https://data-api.binance.vision/api/v3/ticker/price?symbol=BTCUSDT',
        3500,
      );
      if (btcRes.ok) {
        const j = (await btcRes.json().catch(() => ({}))) as { price?: string };
        const p = Number(j.price);
        if (Number.isFinite(p) && p > 0) {
          btcOk = true;
          btcPrice = p;
        }
      }
    } catch {
      // handled below
    }
    try {
      const dxyRes = await fetchWithTimeout(
        'https://query1.finance.yahoo.com/v8/finance/chart/DX-Y.NYB?interval=15m&range=1d',
        3500,
        { 'User-Agent': 'Mozilla/5.0 (compatible; MeridianSMC/1.0)' },
      );
      if (dxyRes.ok) {
        const j = (await dxyRes.json().catch(() => ({}))) as {
          chart?: { result?: Array<{ meta?: { regularMarketPrice?: number } }> };
        };
        const p = Number(j.chart?.result?.[0]?.meta?.regularMarketPrice);
        if (Number.isFinite(p) && p > 0) {
          dxyOk = true;
          dxyPrice = p;
        }
      }
    } catch {
      // handled below
    }

    const status = btcOk ? 'ok' : 'simulated';
    const detail = [
      btcOk ? `Binance BTCUSDT OK ($${btcPrice?.toFixed(2)})` : 'Binance no accesible (usará simulado)',
      dxyOk ? `Yahoo DXY OK (${dxyPrice?.toFixed(3)})` : 'Yahoo DXY no accesible (serie simulada)',
    ].join(' · ');

    res.json({
      service: 'market_backup',
      status,
      latencyMs: Date.now() - started,
      price: btcPrice,
      detail,
      checkedAt,
    });
    return;
  }

  if (service === 'ai') {
    const currentCfg = getAiSystemConfig();
    const activeProv = currentCfg.activeProvider;
    const aiPingStart = recordAiStart();
    try {
      const resp = await generateWithProvider({
        provider: activeProv,
        systemInstruction: 'You are a connection diagnostic assistant for Meridian SMC.',
        userPrompt: 'Ping test. Reply with OK.',
        timeoutMs: 15_000,
      });
      const latencyMs = Date.now() - started;
      recordAiSuccess(activeProv === 'gemini' ? 'gemini-primary' : 'cloud-secondary', aiPingStart);
      res.json({
        service: 'ai',
        status: 'ok',
        latencyMs,
        detail: `Proveedor ${activeProv.toUpperCase()} operativo (${resp.model}).`,
        checkedAt,
      });
    } catch (err: unknown) {
      recordAiFailure(err);
      const errObj = err as { provider?: string; status?: number; message?: string };
      res.json({
        service: 'ai',
        status: 'error',
        latencyMs: Date.now() - started,
        detail: errObj.message || (err instanceof Error ? err.message : 'Error al consultar proveedor de IA.'),
        checkedAt,
      });
    } finally {
      recordAiEnd();
    }
    return;
  }

  res.status(400).json({
    service: 'deriv',
    status: 'error',
    detail: 'Servicio de prueba no reconocido.',
    checkedAt,
  });
  }),
);

app.post(
  '/api/analysis',
  asyncRoute(async (req: Request, res: Response) => {
    const context = req.body?.context;
    if (!context || typeof context !== 'object' || Array.isArray(context)) {
      res.status(400).json({ error: 'Falta el contexto de mercado para analizar.' });
      return;
    }

    const mode: 'standard' | 'mtf' = req.body?.mode === 'mtf' ? 'mtf' : 'standard';
    const compactContext = stripRawHeavyFields(context) as Record<string, unknown>;
    const customNoteRaw =
      typeof req.body?.note === 'string' && req.body.note.trim().length > 0
        ? req.body.note.trim().slice(0, 400)
        : '';

    const cacheKey = hashGeminiContext('analysis', { mode, compactContext, customNoteRaw });
    const cachedHit = getGeminiCache(cacheKey);
    if (cachedHit) {
      logGeminiEvent('/api/analysis', 'info', { mode, cached: true });
      res.json({ ...cachedHit, cached: true });
      return;
    }

    const client = getGeminiClient();
    const serializedContext = JSON.stringify(compactContext, null, 2).slice(0, 8000);
    const customNote = customNoteRaw ? `\nNota adicional del trader: ${customNoteRaw}` : '';

    const systemInstruction = mode === 'mtf' ? MTF_SYSTEM_INSTRUCTION : SMC_SYSTEM_INSTRUCTION;
    const userPrompt =
      mode === 'mtf'
        ? `Evalúa este resumen compacto multitemporal M5/M1 y flujo institucional (OBI/CVD/SMC/ICT):${customNote}\n\n\`\`\`json\n${serializedContext}\n\`\`\``
        : `Analiza este resumen compacto institucional de BTCUSDT y DXY (generado en UTC) bajo metodología SMC/ICT sniper:${customNote}\n\n\`\`\`json\n${serializedContext}\n\`\`\``;

    const startedAt = Date.now();
    try {
      const config = getAiSystemConfig();
      const activeProv = config.activeProvider;
      const slot = config.providers[activeProv] || config.providers.gemini;

      const resp = await generateWithProvider({
        provider: activeProv,
        systemInstruction,
        userPrompt,
        expectJson: false,
        model: slot.model,
        timeoutMs: DEFAULT_AI_TIMEOUTS_MS.analysis,
      });

      syncAiUsageDay();
      aiUsageTracker.requestsToday += 1;
      if (resp.provider !== 'gemini') {
        aiUsageTracker.secondaryRequestsToday += 1;
      }
      recordAiSuccess(resp.provider === 'gemini' ? 'gemini-primary' : 'cloud-secondary', startedAt);

      const responsePayload = {
        report: resp.text,
        model: resp.model,
        provider: resp.provider,
        generatedAt: new Date().toISOString(),
        degraded: false,
        fallback: Boolean(resp.fallbackUsed),
        cached: false,
      };
      setGeminiCache(cacheKey, responsePayload, GEMINI_ANALYSIS_TTL_MS);
      res.json(responsePayload);
      return;
    } catch (err: unknown) {
      recordAiFailure(err);
      const errObj = err as { provider?: string; status?: number; message?: string };
      const config = getAiSystemConfig();

      if (!config.autoFallback) {
        res.status(errObj.status || 503).json({
          error: `Error en proveedor ${errObj.provider?.toUpperCase() || config.activeProvider.toUpperCase()}: ${errObj.message || 'Desconocido'}`,
          provider: errObj.provider || config.activeProvider,
          status: errObj.status || 503,
          fallbackUsed: false,
        });
        return;
      }

      const reason = errObj.message || 'Error de IA';
      const responsePayload = {
        report: buildServerFallbackAnalysisReport(mode, compactContext, reason),
        model: 'fallback-local',
        provider: errObj.provider || config.activeProvider,
        generatedAt: new Date().toISOString(),
        degraded: true,
        fallback: true,
        cached: false,
        aiError: reason,
      };
      res.json(responsePayload);
      return;
    }
  }),
);

const BACKTEST_AI_SYSTEM_INSTRUCTION = `Eres un auditor cuantitativo institucional especializado en backtests SMC/ICT y Kairos TRADING.
Recibes únicamente resúmenes estadísticos, trazabilidad de parámetros, comparativa simultánea por gatillo y etiquetas secundarias de contexto ICT (nunca ticks crudos ni secretos).
Tu objetivo es:
1. Diagnosticar brevemente (máx. 3–4 oraciones) por qué la corrida actual gana o pierde (Win Rate, Expectancy R, Profit Factor, Max DD, bloqueos y motivo principal de pérdidas: SL temprano, falta de timing, bloqueo HTF, whipsaw o SL estructural).
2. Señalar explícitamente si la muestra es chica (<30 o <50 trades cerrados), si depende de un solo régimen de sesión o si proviene de datos simulados.
3. Proponer hasta 3 presets candidatos combinando parámetros permitidos (CANDLE_CLOSE | ZONE_CLOSE | TRANSITION | FVG_LEGACY, RR 2 | 5 | 10, entryMode midpoint | edge, sessionFilter all | killzone | post_asia, booleans Kairos e ictFilters opcionales: pd, cisd, ifvg, avoidMacro para pruebas A/B). Ignorar SMT si no hay par correlacionado activo.
4. Recordar que NO ejecutas órdenes ni modificas alertas de Discord; tus sugerencias solo actualizan controles del backtest y requieren validación en velas cerradas.
Responde únicamente en español claro, directo y sin relleno.`;

app.post(
  '/api/backtest/ai',
  asyncRoute(async (req: Request, res: Response) => {
    const summary = req.body?.summary;
    if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
      res.status(400).json({ error: 'Falta el resumen estadístico del backtest.' });
      return;
    }

    const compactSummary = stripRawHeavyFields(summary) as Record<string, unknown>;
    const goalRaw =
      typeof req.body?.goal === 'string' && req.body.goal.trim().length > 0
        ? req.body.goal.trim().slice(0, 280)
        : '';

    const cacheKey = hashGeminiContext('backtest-ai', { compactSummary, goalRaw });
    const cachedHit = getGeminiCache(cacheKey);
    if (cachedHit) {
      logGeminiEvent('/api/backtest/ai', 'info', { cached: true });
      res.json({ ...cachedHit, cached: true });
      return;
    }

    const client = getGeminiClient();
    if (!client) {
      const reason = 'GEMINI_API_KEY no configurada en el servidor.';
      logGeminiEvent('/api/backtest/ai', 'warn', { fallback: true, reason });
      res.json({ ...buildServerFallbackBacktestAdvice(compactSummary, reason), cached: false });
      return;
    }

    const serialized = JSON.stringify(compactSummary, null, 2).slice(0, 8000);
    const goal = goalRaw ? `\nObjetivo del trader: ${goalRaw}` : '';

    const userPrompt = `Audita este resumen estadístico compacto de backtest Kairos y devuelve el diagnóstico más hasta 3 presets candidatos diferenciados para probar:${goal}\n\n\`\`\`json\n${serialized}\n\`\`\``;

    let lastError: unknown;
    const startedAt = Date.now();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const interaction = await withTimeout(
          client.interactions.create({
            model: 'gemini-helium',
            system_instruction: BACKTEST_AI_SYSTEM_INSTRUCTION,
            input: userPrompt,
            store: false,
            generation_config: {
              thinking_level: attempt === 0 ? 'low' : 'minimal',
            },
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: {
                type: 'object',
                properties: {
                  diagnosis: { type: 'string' },
                  keyFindings: { type: 'array', items: { type: 'string' } },
                  mainRisk: { type: 'string' },
                  presets: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        id: { type: 'string' },
                        title: { type: 'string' },
                        rationale: { type: 'string' },
                        expectedEffect: { type: 'string' },
                        riskNote: { type: 'string' },
                        params: {
                          type: 'object',
                          properties: {
                            mode: {
                              type: 'string',
                              enum: ['CANDLE_CLOSE', 'ZONE_CLOSE', 'TRANSITION', 'FVG_LEGACY'],
                            },
                            rr: { type: 'number', enum: [2, 5, 10] },
                            entryMode: { type: 'string', enum: ['midpoint', 'edge'] },
                            trendOnly: { type: 'boolean' },
                            sessionFilter: { type: 'string', enum: ['all', 'killzone', 'post_asia'] },
                            blockOnMayorInducement: { type: 'boolean' },
                            requirePullbackTiming: { type: 'boolean' },
                            requireVolOrRsi: { type: 'boolean' },
                            ictFilters: {
                              type: 'object',
                              properties: {
                                pd: { type: 'boolean' },
                                cisd: { type: 'boolean' },
                                ifvg: { type: 'boolean' },
                                avoidMacro: { type: 'boolean' },
                              },
                              required: ['pd', 'cisd', 'ifvg', 'avoidMacro'],
                            },
                          },
                          required: [
                            'mode',
                            'rr',
                            'entryMode',
                            'trendOnly',
                            'sessionFilter',
                            'blockOnMayorInducement',
                            'requirePullbackTiming',
                            'requireVolOrRsi',
                            'ictFilters',
                          ],
                        },
                      },
                      required: ['id', 'title', 'rationale', 'expectedEffect', 'riskNote', 'params'],
                    },
                  },
                },
                required: ['diagnosis', 'keyFindings', 'mainRisk', 'presets'],
              },
            },
          }),
          25000,
          'Gemini auditoría backtest',
        );

        const raw = extractInteractionText(interaction);
        if (!raw) {
          lastError = new Error('El modelo devolvió diagnóstico vacío');
          logGeminiEvent('/api/backtest/ai', 'warn', {
            attempt,
            durationMs: Date.now() - startedAt,
            empty: true,
          });
          if (attempt === 0) continue;
          break;
        }

        const parsed = safeParseJsonObject(raw) as {
          diagnosis?: string;
          keyFindings?: string[];
          mainRisk?: string;
          presets?: Array<{
            id?: string;
            title?: string;
            rationale?: string;
            expectedEffect?: string;
            riskNote?: string;
            params?: Record<string, unknown>;
          }>;
        } | null;

        if (!parsed) {
          lastError = new Error('JSON truncado o inválido en respuesta de Gemini');
          logGeminiEvent('/api/backtest/ai', 'warn', {
            attempt,
            durationMs: Date.now() - startedAt,
            invalidJson: true,
            chars: raw.length,
          });
          if (attempt === 0) continue;
          break;
        }

        const validModes = new Set(['CANDLE_CLOSE', 'ZONE_CLOSE', 'TRANSITION', 'FVG_LEGACY']);
        const validRrs = new Set([2, 5, 10]);
        const validEntries = new Set(['midpoint', 'edge']);
        const validSessions = new Set(['all', 'killzone', 'post_asia']);

        const sanitizedPresets = (Array.isArray(parsed.presets) ? parsed.presets : [])
          .slice(0, 3)
          .map((p, idx) => {
            const rp = p.params ?? {};
            const modeVal = typeof rp.mode === 'string' && validModes.has(rp.mode) ? rp.mode : 'CANDLE_CLOSE';
            const rrVal = typeof rp.rr === 'number' && validRrs.has(rp.rr) ? rp.rr : 5;
            const entryVal = typeof rp.entryMode === 'string' && validEntries.has(rp.entryMode) ? rp.entryMode : 'midpoint';
            const sessionVal =
              typeof rp.sessionFilter === 'string' && validSessions.has(rp.sessionFilter)
                ? rp.sessionFilter
                : 'all';
            const rawIct =
              rp.ictFilters && typeof rp.ictFilters === 'object'
                ? (rp.ictFilters as Record<string, unknown>)
                : {};
            return {
              id: typeof p.id === 'string' && p.id.trim() ? p.id.trim() : `preset-${idx + 1}`,
              title: typeof p.title === 'string' && p.title.trim() ? p.title.trim() : `Preset ${idx + 1}`,
              rationale: typeof p.rationale === 'string' ? p.rationale : '',
              expectedEffect: typeof p.expectedEffect === 'string' ? p.expectedEffect : '',
              riskNote: typeof p.riskNote === 'string' ? p.riskNote : '',
              params: {
                mode: modeVal,
                rr: rrVal,
                entryMode: entryVal,
                trendOnly: Boolean(rp.trendOnly),
                sessionFilter: sessionVal,
                blockOnMayorInducement: Boolean(rp.blockOnMayorInducement),
                requirePullbackTiming: Boolean(rp.requirePullbackTiming),
                requireVolOrRsi: Boolean(rp.requireVolOrRsi),
                ictFilters: {
                  pd: Boolean(rawIct.pd),
                  cisd: Boolean(rawIct.cisd),
                  ifvg: Boolean(rawIct.ifvg),
                  avoidMacro: Boolean(rawIct.avoidMacro),
                },
              },
            };
          });

        const responsePayload = {
          diagnosis: typeof parsed.diagnosis === 'string' ? parsed.diagnosis : '',
          keyFindings: Array.isArray(parsed.keyFindings) ? parsed.keyFindings.slice(0, 6) : [],
          mainRisk: typeof parsed.mainRisk === 'string' ? parsed.mainRisk : '',
          presets: sanitizedPresets,
          model: 'gemini-helium',
          generatedAt: new Date().toISOString(),
          degraded: false,
          fallback: false,
          cached: false,
        };
        setGeminiCache(cacheKey, responsePayload, GEMINI_BACKTEST_TTL_MS);

        logGeminiEvent('/api/backtest/ai', 'info', {
          attempt,
          durationMs: Date.now() - startedAt,
          presets: sanitizedPresets.length,
        });
        res.json(responsePayload);
        return;
      } catch (err) {
        lastError = err;
        const msg = err instanceof Error ? err.message : String(err);
        const quotaHit = isGeminiQuotaError(err);
        logGeminiEvent('/api/backtest/ai', 'warn', {
          attempt,
          durationMs: Date.now() - startedAt,
          quotaHit,
          err: msg,
        });
        if (!quotaHit && attempt === 0 && (isRetryableGeminiError(err) || msg.toLowerCase().includes('timeout'))) {
          await new Promise((r) => setTimeout(r, 450));
          continue;
        }
        break;
      }
    }

    const mapped = mapGeminiErrorResponse(lastError, 'auditoría backtest');
    logGeminiEvent('/api/backtest/ai', 'info', { fallback: true, status: mapped.status, reason: mapped.error });
    res.json({ ...buildServerFallbackBacktestAdvice(compactSummary, mapped.error), cached: false });
  }),
);

const QUANT_AUDIT_AI_SYSTEM_INSTRUCTION = `Eres un auditor cuantitativo algorítmico especializado en SMC/ICT (BOS, barridos de liquidez, FVG sin mitigar), EMA 15/50, RSI 14 y ATR.
Reglas:
- NO emitas señales en vivo ni modifiques órdenes abiertas.
- Evalúa exclusivamente el resumen estadístico compacto (BTCUSD / Deriv M1, M3 y M5, UTC y GMT-3).
- Distingue claramente entre BLOQUEAR (fallo transversal o spread anómalo), INVERTIR (fallo específico de sub-contexto mientras otro contexto rinde positivo) y HOLD (muestra < 20 ops o riesgo de sobreajuste).
- Exige >= 20 operaciones y Profit Factor >= 1.35 en OOS antes de promover cualquier regla.
Responde en español claro, directo y técnico.`;

function buildFallbackQuantAuditSynthesis(
  compactSummary: Record<string, unknown>,
  reason: string,
) {
  const closedCount = Number(compactSummary.auditedClosedCount ?? 0);
  const wr = Number(compactSummary.overallWinRatePct ?? 0);
  const pf = compactSummary.overallProfitFactor ?? 'N/D';
  const proposals = Array.isArray(compactSummary.proposals)
    ? (compactSummary.proposals as Array<Record<string, unknown>>)
    : [];
  const topProposal = proposals[0];
  const topPattern = typeof topProposal?.patternSignature === 'string' ? topProposal.patternSignature : 'Sin patrón dominante';
  const topHypothesis = typeof topProposal?.candidateHypothesis === 'string' ? topProposal.candidateHypothesis : 'HOLD';

  return {
    executiveSummary: `Auditoría técnica local (${closedCount} ops cerradas, WR ${wr}%, PF ${pf}). Patrón prioritario: ${topPattern} (hipótesis ${topHypothesis}).`,
    contextInsights: [
      'Revisar la matriz comparativa UTC / GMT-3 (Argentina) para aislar en qué sesión o régimen ATR/EMA/RSI se concentran los Stop Loss.',
      'Conservar el libro histórico completo sin descartar fallos ni éxitos previos antes de re-evaluar.',
    ],
    overfittingCaution:
      closedCount < 20
        ? `Muestra actual (${closedCount} ops) por debajo del mínimo de 20 operaciones; mantener reglas en HOLD.`
        : 'Validar fuera de muestra (OOS) que el sub-contexto mantenga estabilidad entre ventanas temporales distintas.',
    promotionVerdict: 'Exigir mínimo 20 operaciones y Profit Factor >= 1.35 en OOS antes de pasar de HOLD a BLOCK o INVERT_DIRECTION.',
    model: 'audit-local-fallback',
    providerUsed: 'technical-only' as const,
    failoverUsed: false,
    fallback: true,
    cached: false,
    aiError: reason,
    generatedAt: new Date().toISOString(),
  };
}

app.post(
  '/api/audit/ai',
  asyncRoute(async (req: Request, res: Response) => {
    const summary = req.body?.summary;
    if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
      res.status(400).json({ error: 'Falta el resumen de auditoría cuantitativa.' });
      return;
    }

    const compactSummary = stripRawHeavyFields(summary) as Record<string, unknown>;
    const cacheKey = hashGeminiContext('quant-audit-ai', compactSummary);
    const cachedHit = getGeminiCache(cacheKey);
    if (cachedHit) {
      res.json({ ...cachedHit, cached: true });
      return;
    }

    syncAiUsageDay();
    const primaryInCooldown = aiUsageTracker.quotaExhaustedUntilMs > Date.now();
    const client = getGeminiClient();
    const serialized = JSON.stringify(compactSummary, null, 2).slice(0, 7500);
    const userPrompt = `Audita este resumen cuantitativo compacto (solo lectura, sin señales en vivo) y entrega una síntesis ejecutiva en JSON:\n\n\`\`\`json\n${serialized}\n\`\`\``;

    let failoverReason: string | null = null;
    if (client && !primaryInCooldown) {
      const auditCallStart = recordAiStart();
      try {
        aiUsageTracker.requestsToday += 1;
        const interaction = await withTimeout(
          client.interactions.create({
            model: 'gemini-helium',
            system_instruction: QUANT_AUDIT_AI_SYSTEM_INSTRUCTION,
            input: userPrompt,
            store: false,
            generation_config: { thinking_level: 'minimal' },
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: {
                type: 'object',
                properties: {
                  executiveSummary: { type: 'string' },
                  contextInsights: { type: 'array', items: { type: 'string' } },
                  overfittingCaution: { type: 'string' },
                  promotionVerdict: { type: 'string' },
                },
                required: ['executiveSummary', 'contextInsights', 'overfittingCaution', 'promotionVerdict'],
              },
            },
          }),
          DEFAULT_AI_TIMEOUTS_MS.audit,
          'Gemini auditoría cuantitativa',
        );
        const raw = extractInteractionText(interaction);
        const parsed = raw ? (safeParseJsonObject(raw) as Record<string, unknown> | null) : null;
        if (parsed && typeof parsed.executiveSummary === 'string') {
          recordAiSuccess('gemini-primary', auditCallStart);
          const out = {
            executiveSummary: parsed.executiveSummary,
            contextInsights: Array.isArray(parsed.contextInsights)
              ? parsed.contextInsights.filter((x): x is string => typeof x === 'string').slice(0, 4)
              : [],
            overfittingCaution: typeof parsed.overfittingCaution === 'string' ? parsed.overfittingCaution : '',
            promotionVerdict: typeof parsed.promotionVerdict === 'string' ? parsed.promotionVerdict : '',
            model: 'gemini-helium',
            providerUsed: 'gemini-primary' as const,
            failoverUsed: false,
            fallback: false,
            cached: false,
            generatedAt: new Date().toISOString(),
          };
          setGeminiCache(cacheKey, out, GEMINI_BACKTEST_TTL_MS);
          res.json(out);
          return;
        }
        failoverReason = 'Respuesta JSON vacía o incompleta del proveedor principal.';
      } catch (err) {
        recordAiFailure(err);
        failoverReason = err instanceof Error ? err.message : String(err);
        if (isGeminiQuotaError(err)) {
          aiUsageTracker.quotaExhaustedUntilMs = Date.now() + 60_000;
        }
      } finally {
        recordAiEnd();
      }
    } else if (primaryInCooldown) {
      failoverReason = 'Cuota primaria en enfriamiento temporal.';
    } else {
      failoverReason = 'GEMINI_API_KEY no configurada en el servidor.';
    }

    if (aiUsageTracker.providerMode !== 'gemini_only') try {
      const sec = await callSecondaryCloudAi({
        systemInstruction: QUANT_AUDIT_AI_SYSTEM_INSTRUCTION,
        userPrompt: `${userPrompt}\nDevuelve JSON válido con las claves: executiveSummary, contextInsights (array), overfittingCaution, promotionVerdict.`,
        expectJson: true,
        timeoutMs: DEFAULT_AI_TIMEOUTS_MS.secondary,
      });
      if (sec?.text) {
        const parsed = safeParseJsonObject(sec.text) as Record<string, unknown> | null;
        if (parsed && typeof parsed.executiveSummary === 'string') {
          aiUsageTracker.requestsToday += 1;
          aiUsageTracker.secondaryRequestsToday += 1;
          aiUsageTracker.activeProvider = 'cloud-secondary';
          aiUsageTracker.lastFailoverReason = (failoverReason ?? 'Failover secundario').slice(0, 140);
          aiUsageTracker.lastFailoverAtUtc = new Date().toISOString();
          const out = {
            executiveSummary: parsed.executiveSummary,
            contextInsights: Array.isArray(parsed.contextInsights)
              ? parsed.contextInsights.filter((x): x is string => typeof x === 'string').slice(0, 4)
              : [],
            overfittingCaution: typeof parsed.overfittingCaution === 'string' ? parsed.overfittingCaution : '',
            promotionVerdict: typeof parsed.promotionVerdict === 'string' ? parsed.promotionVerdict : '',
            model: sec.model,
            providerUsed: 'cloud-secondary' as const,
            failoverUsed: true,
            fallback: false,
            cached: false,
            generatedAt: new Date().toISOString(),
          };
          setGeminiCache(cacheKey, out, GEMINI_BACKTEST_TTL_MS);
          res.json(out);
          return;
        }
      }
    } catch (secErr) {
      failoverReason = secErr instanceof Error ? secErr.message : String(secErr);
    }

    aiUsageTracker.activeProvider = 'technical-only';
    res.json(buildFallbackQuantAuditSynthesis(compactSummary, failoverReason ?? 'IA no disponible'));
  }),
);

// ---- BTC Order Book (Futures USDⓈ-M default / Spot optional) with TTL cache & wall persistence ----
type OrderBookMarketKey = 'futures' | 'spot';

interface RawDepthEntry {
  price: number;
  qty: number;
}

interface TrackedTrade {
  id: number;
  timeMs: number;
  price: number;
  qty: number;
  isSellAggressor: boolean; // Binance aggTrades `m === true` -> buyer is maker -> seller aggressed
}

interface WallTrackRecord {
  id: string;
  side: 'bid' | 'ask';
  bucketPrice: number;
  notional: number;
  peakNotional: number;
  ratioToMedian: number;
  seenCount: number;
  firstSeenMs: number;
  lastSeenMs: number;
  lastMidPrice: number;
  status: 'nueva' | 'persistente' | 'retirada' | 'tocada';
  vanishedAtMs: number | null;
}

interface OrderBookCacheState {
  bids: RawDepthEntry[];
  asks: RawDepthEntry[];
  bestBid: number;
  bestAsk: number;
  midPrice: number;
  fetchedAtMs: number;
  tradesOk: boolean;
  lastError: string | null;
  lastTriggerSource: 'manual' | 'movement';
  lastTriggerReason: string | null;
  trades: TrackedTrade[];
  tradeIds: Set<number>;
  walls: Map<string, WallTrackRecord>;
}

const OB_WALL_BUCKET = 50; // fixed $50 bucket for stable wall tracking across UI grouping toggles
const OB_MAX_TRADE_AGE_MS = 5 * 60 * 1000 + 5_000;
const OB_MAX_TRADES = 15_000;
const OB_STALE_MAX_MS = 60_000;

const orderBookStateByMarket: Record<OrderBookMarketKey, OrderBookCacheState> = {
  futures: {
    bids: [],
    asks: [],
    bestBid: 0,
    bestAsk: 0,
    midPrice: 0,
    fetchedAtMs: 0,
    tradesOk: false,
    lastError: null,
    lastTriggerSource: 'manual',
    lastTriggerReason: null,
    trades: [],
    tradeIds: new Set(),
    walls: new Map(),
  },
  spot: {
    bids: [],
    asks: [],
    bestBid: 0,
    bestAsk: 0,
    midPrice: 0,
    fetchedAtMs: 0,
    tradesOk: false,
    lastError: null,
    lastTriggerSource: 'manual',
    lastTriggerReason: null,
    trades: [],
    tradeIds: new Set(),
    walls: new Map(),
  },
};

function parseDepthSide(rows: unknown): RawDepthEntry[] {
  if (!Array.isArray(rows)) return [];
  const out: RawDepthEntry[] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 2) continue;
    const price = Number(row[0]);
    const qty = Number(row[1]);
    if (Number.isFinite(price) && Number.isFinite(qty) && price > 0 && qty > 0) {
      out.push({ price, qty });
    }
  }
  return out;
}

function groupOrderBookSide(
  entries: RawDepthEntry[],
  groupSize: number,
  side: 'bid' | 'ask',
  wallBucketSet: Set<string>,
  maxLevels = 18,
) {
  const buckets = new Map<number, { qty: number; notional: number; isWall: boolean }>();
  for (const item of entries) {
    const bucketPrice =
      side === 'bid'
        ? Math.floor(item.price / groupSize) * groupSize
        : Math.ceil(item.price / groupSize) * groupSize;
    const notional = item.price * item.qty;
    const wallKey = `${side}|${
      side === 'bid'
        ? Math.floor(item.price / OB_WALL_BUCKET) * OB_WALL_BUCKET
        : Math.ceil(item.price / OB_WALL_BUCKET) * OB_WALL_BUCKET
    }`;
    const prev = buckets.get(bucketPrice);
    if (!prev) {
      buckets.set(bucketPrice, {
        qty: item.qty,
        notional,
        isWall: wallBucketSet.has(wallKey),
      });
    } else {
      prev.qty += item.qty;
      prev.notional += notional;
      if (wallBucketSet.has(wallKey)) prev.isWall = true;
    }
  }

  const sorted = Array.from(buckets.entries())
    .sort((a, b) => (side === 'bid' ? b[0] - a[0] : a[0] - b[0]))
    .slice(0, maxLevels);

  let cumQty = 0;
  let cumNotional = 0;
  const rows = sorted.map(([price, data]) => {
    cumQty += data.qty;
    cumNotional += data.notional;
    return {
      price,
      qty: Number(data.qty.toFixed(4)),
      notional: Math.round(data.notional),
      cumulativeQty: Number(cumQty.toFixed(4)),
      cumulativeNotional: Math.round(cumNotional),
      depthPct: 0,
      isWall: data.isWall,
    };
  });

  const maxCum = cumNotional > 0 ? cumNotional : 1;
  for (const row of rows) {
    row.depthPct = Number(((row.cumulativeNotional / maxCum) * 100).toFixed(1));
  }
  return rows;
}

function computeImbalanceForRange(
  bids: RawDepthEntry[],
  asks: RawDepthEntry[],
  midPrice: number,
  rangePct: number,
) {
  const lowBound = midPrice * (1 - rangePct / 100);
  const highBound = midPrice * (1 + rangePct / 100);
  let bidQty = 0;
  let bidNotional = 0;
  for (const b of bids) {
    if (b.price >= lowBound) {
      bidQty += b.qty;
      bidNotional += b.price * b.qty;
    }
  }
  let askQty = 0;
  let askNotional = 0;
  for (const a of asks) {
    if (a.price <= highBound) {
      askQty += a.qty;
      askNotional += a.price * a.qty;
    }
  }
  const total = bidNotional + askNotional;
  const imbalancePct = total > 0 ? ((bidNotional - askNotional) / total) * 100 : 0;
  return {
    rangePct,
    bidQty: Number(bidQty.toFixed(3)),
    askQty: Number(askQty.toFixed(3)),
    bidNotional: Math.round(bidNotional),
    askNotional: Math.round(askNotional),
    imbalancePct: Number(imbalancePct.toFixed(1)),
  };
}

function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function updateOrderBookWalls(
  state: OrderBookCacheState,
  market: OrderBookMarketKey,
  nowMs: number,
): void {
  const mid = state.midPrice;
  if (mid <= 0) return;
  const maxDistPct = 2.5;
  const minFloorNotional = market === 'futures' ? 1_500_000 : 600_000;

  const bucketSide = (entries: RawDepthEntry[], side: 'bid' | 'ask') => {
    const map = new Map<number, number>();
    for (const item of entries) {
      const distPct = Math.abs(item.price - mid) / mid * 100;
      if (distPct > maxDistPct) continue;
      const bp =
        side === 'bid'
          ? Math.floor(item.price / OB_WALL_BUCKET) * OB_WALL_BUCKET
          : Math.ceil(item.price / OB_WALL_BUCKET) * OB_WALL_BUCKET;
      map.set(bp, (map.get(bp) ?? 0) + item.price * item.qty);
    }
    return map;
  };

  const bidBuckets = bucketSide(state.bids, 'bid');
  const askBuckets = bucketSide(state.asks, 'ask');
  const allNotionals = [...bidBuckets.values(), ...askBuckets.values()];
  const median = computeMedian(allNotionals);
  const threshold = Math.max(minFloorNotional, median * 3.2);

  const seenNow = new Set<string>();

  const ingestSide = (map: Map<number, number>, side: 'bid' | 'ask') => {
    const candidates = Array.from(map.entries())
      .filter(([, notional]) => notional >= threshold)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6);

    for (const [bucketPrice, notional] of candidates) {
      const key = `${side}|${bucketPrice}`;
      seenNow.add(key);
      const ratio = median > 0 ? notional / median : 1;
      const existing = state.walls.get(key);
      if (!existing || existing.vanishedAtMs !== null) {
        state.walls.set(key, {
          id: `${key}-${nowMs}`,
          side,
          bucketPrice,
          notional,
          peakNotional: notional,
          ratioToMedian: ratio,
          seenCount: 1,
          firstSeenMs: nowMs,
          lastSeenMs: nowMs,
          lastMidPrice: mid,
          status: 'nueva',
          vanishedAtMs: null,
        });
      } else {
        existing.notional = notional;
        existing.peakNotional = Math.max(existing.peakNotional, notional);
        existing.ratioToMedian = ratio;
        existing.seenCount += 1;
        existing.lastSeenMs = nowMs;
        existing.lastMidPrice = mid;
        const ageSec = (nowMs - existing.firstSeenMs) / 1000;
        existing.status = existing.seenCount >= 2 || ageSec >= 4 ? 'persistente' : 'nueva';
      }
    }
  };

  ingestSide(bidBuckets, 'bid');
  ingestSide(askBuckets, 'ask');

  // Mark disappeared walls (distinguish touched vs vanished/pulled before touch)
  for (const [key, rec] of state.walls.entries()) {
    if (seenNow.has(key)) continue;
    if (rec.vanishedAtMs === null) {
      const touched =
        rec.side === 'bid'
          ? state.bestBid <= rec.bucketPrice + OB_WALL_BUCKET * 0.5
          : state.bestAsk >= rec.bucketPrice - OB_WALL_BUCKET * 0.5;
      rec.status = touched ? 'tocada' : 'retirada';
      rec.vanishedAtMs = nowMs;
    }
    const maxKeepMs = rec.status === 'retirada' ? 90_000 : 60_000;
    if (nowMs - rec.vanishedAtMs > maxKeepMs) {
      state.walls.delete(key);
    }
  }
}

function appendAggTrades(state: OrderBookCacheState, rows: unknown, nowMs: number): boolean {
  if (!Array.isArray(rows)) return false;
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const id = Number(item.a);
    const timeMs = Number(item.T);
    const price = Number(item.p);
    const qty = Number(item.q);
    const isSellAggressor = Boolean(item.m);
    if (
      !Number.isFinite(id) ||
      !Number.isFinite(timeMs) ||
      !Number.isFinite(price) ||
      !Number.isFinite(qty) ||
      qty <= 0
    ) {
      continue;
    }
    if (nowMs - timeMs > OB_MAX_TRADE_AGE_MS) continue;
    if (state.tradeIds.has(id)) continue;
    state.tradeIds.add(id);
    state.trades.push({ id, timeMs, price, qty, isSellAggressor });
  }

  // Prune older than 5m + cap size
  const cutoff = nowMs - OB_MAX_TRADE_AGE_MS;
  state.trades = state.trades
    .filter((t) => t.timeMs >= cutoff)
    .sort((a, b) => a.timeMs - b.timeMs);
  if (state.trades.length > OB_MAX_TRADES) {
    const drop = state.trades.length - OB_MAX_TRADES;
    state.trades.splice(0, drop);
  }
  state.tradeIds = new Set(state.trades.map((t) => t.id));
  return true;
}

function computeDeltaWindow(
  trades: TrackedTrade[],
  windowSec: number,
  nowMs: number,
  tradesOk: boolean,
) {
  const cutoff = nowMs - windowSec * 1000;
  let buyQty = 0;
  let sellQty = 0;
  let buyNotional = 0;
  let sellNotional = 0;
  let count = 0;
  let earliestMs = nowMs;

  for (const t of trades) {
    if (t.timeMs < cutoff) continue;
    count += 1;
    if (t.timeMs < earliestMs) earliestMs = t.timeMs;
    const notional = t.price * t.qty;
    if (t.isSellAggressor) {
      sellQty += t.qty;
      sellNotional += notional;
    } else {
      buyQty += t.qty;
      buyNotional += notional;
    }
  }

  const totalNotional = buyNotional + sellNotional;
  const buyPct = totalNotional > 0 ? (buyNotional / totalNotional) * 100 : 50;
  const sellPct = totalNotional > 0 ? 100 - buyPct : 50;
  const coverageSec = count > 0 ? Math.min(windowSec, Math.round((nowMs - earliestMs) / 1000)) : 0;

  return {
    windowSec,
    buyQty: Number(buyQty.toFixed(3)),
    sellQty: Number(sellQty.toFixed(3)),
    netQty: Number((buyQty - sellQty).toFixed(3)),
    buyNotional: Math.round(buyNotional),
    sellNotional: Math.round(sellNotional),
    netNotional: Math.round(buyNotional - sellNotional),
    buyPct: Number(buyPct.toFixed(1)),
    sellPct: Number(sellPct.toFixed(1)),
    tradeCount: count,
    coverageSec,
    available: tradesOk && count > 0,
  };
}

async function fetchBinanceOrderBookUpstream(market: OrderBookMarketKey) {
  const endpoints =
    market === 'futures'
      ? [
          {
            depth: 'https://fapi.binance.com/fapi/v1/depth?symbol=BTCUSDT&limit=500',
            trades: 'https://fapi.binance.com/fapi/v1/aggTrades?symbol=BTCUSDT&limit=500',
          },
        ]
      : [
          {
            depth: 'https://data-api.binance.vision/api/v3/depth?symbol=BTCUSDT&limit=500',
            trades: 'https://data-api.binance.vision/api/v3/aggTrades?symbol=BTCUSDT&limit=500',
          },
          {
            depth: 'https://api.binance.com/api/v3/depth?symbol=BTCUSDT&limit=500',
            trades: 'https://api.binance.com/api/v3/aggTrades?symbol=BTCUSDT&limit=500',
          },
        ];

  let lastErr = 'No se pudo conectar al feed del libro BTC.';
  for (const ep of endpoints) {
    try {
      const [depthRes, tradesRes] = await Promise.allSettled([
        fetchWithTimeout(ep.depth, 3500),
        fetchWithTimeout(ep.trades, 3500),
      ]);

      if (depthRes.status !== 'fulfilled' || !depthRes.value.ok) {
        const status = depthRes.status === 'fulfilled' ? `HTTP ${depthRes.value.status}` : 'timeout';
        lastErr = `Error de profundidad en ${market === 'futures' ? 'Futuros USDⓈ-M' : 'Spot'} (${status}).`;
        continue;
      }

      const depthJson = (await depthRes.value.json().catch(() => null)) as { bids?: unknown; asks?: unknown } | null;
      const bids = parseDepthSide(depthJson?.bids).sort((a, b) => b.price - a.price);
      const asks = parseDepthSide(depthJson?.asks).sort((a, b) => a.price - b.price);
      if (bids.length < 5 || asks.length < 5) {
        lastErr = 'Libro de órdenes incompleto recibido desde Binance.';
        continue;
      }

      let tradesJson: unknown = null;
      if (tradesRes.status === 'fulfilled' && tradesRes.value.ok) {
        tradesJson = await tradesRes.value.json().catch(() => null);
      }

      return { ok: true as const, bids, asks, tradesJson };
    } catch (err) {
      lastErr = err instanceof Error ? err.message : 'Fallo de red al consultar Binance.';
    }
  }
  return { ok: false as const, error: lastErr };
}

app.get(
  '/api/orderbook/btc',
  asyncRoute(async (req: Request, res: Response) => {
    const market: OrderBookMarketKey = req.query.market === 'spot' ? 'spot' : 'futures';
    const rawGroup = Number(req.query.group);
  const group: 10 | 50 | 100 | 250 =
    rawGroup === 10 || rawGroup === 50 || rawGroup === 100 || rawGroup === 250 ? rawGroup : 50;
  const rawCache = Number(req.query.cacheMs);
  const cacheMs = Number.isFinite(rawCache)
    ? Math.max(2000, Math.min(5000, Math.round(rawCache)))
    : 3000;

  const state = orderBookStateByMarket[market];
  const nowMs = Date.now();
  const marketLabel = market === 'futures' ? 'Futuros USDⓈ-M (BTCUSDT perp)' : 'Spot (BTCUSDT)';
  const reqSource: 'manual' | 'movement' = req.query.source === 'movement' ? 'movement' : 'manual';
  const reqReason =
    typeof req.query.reason === 'string' && req.query.reason.trim()
      ? req.query.reason.trim().slice(0, 120)
      : null;

  let cached = false;
  let status: 'live' | 'degraded' | 'offline' = 'live';
  let notice: string | undefined;

  const hasSnapshot = state.bids.length >= 5 && state.asks.length >= 5 && state.midPrice > 0;
  if (hasSnapshot && nowMs - state.fetchedAtMs < cacheMs) {
    cached = true;
    status = state.tradesOk ? 'live' : 'degraded';
    if (reqSource === 'movement') {
      state.lastTriggerSource = 'movement';
      state.lastTriggerReason = reqReason ?? state.lastTriggerReason;
    }
    if (!state.tradesOk) {
      notice = 'Profundidad en caché; feed de trades recientes no disponible.';
    }
  } else {
    const upstream = await executeWithExponentialBackoff(
      async () => {
        const resUpstream = await fetchBinanceOrderBookUpstream(market);
        if (!resUpstream.ok) {
          throw new Error(resUpstream.error);
        }
        return resUpstream;
      },
      {
        resilience: {
          max_retries: 1,
          base_delay_ms: 220,
          max_delay_ms: 700,
          jitter_ratio: 0.2,
        },
      },
    ).catch((err) => ({
      ok: false as const,
      error: err instanceof Error ? err.message : 'Fallo de red al consultar Binance.',
    }));
    if (upstream.ok) {
      state.bids = upstream.bids;
      state.asks = upstream.asks;
      state.bestBid = upstream.bids[0].price;
      state.bestAsk = upstream.asks[0].price;
      state.midPrice = (state.bestBid + state.bestAsk) / 2;
      state.fetchedAtMs = nowMs;
      state.lastError = null;
      state.lastTriggerSource = reqSource;
      state.lastTriggerReason = reqReason;
      state.tradesOk = appendAggTrades(state, upstream.tradesJson, nowMs);
      updateOrderBookWalls(state, market, nowMs);
      if (!state.tradesOk) {
        status = 'degraded';
        notice = 'Profundidad en vivo; aggTrades no respondió para calcular delta.';
      }
    } else if (hasSnapshot && nowMs - state.fetchedAtMs <= OB_STALE_MAX_MS) {
      cached = true;
      status = 'degraded';
      state.lastError = upstream.error;
      notice = `Degradado: mostrando última lectura real (${Math.round((nowMs - state.fetchedAtMs) / 1000)}s). ${upstream.error}`;
    } else {
      state.lastError = upstream.error;
      res.status(503).json({
        symbol: 'BTCUSDT',
        market,
        marketLabel,
        status: 'offline',
        feedMode: 'OFFLINE' satisfies OrderBookFeedMode,
        error: `${upstream.error} (Sin datos simulados.)`,
        fetchedAt: new Date(nowMs).toISOString(),
      });
      return;
    }
  }

  const wallBucketSet = new Set<string>();
  const activeWalls: Array<Record<string, unknown> & { side: 'bid' | 'ask'; price: number; notional: number; status: 'nueva' | 'persistente' | 'retirada' | 'tocada'; distancePct: number }> = [];
  const vanishedWalls: Array<Record<string, unknown>> = [];

  for (const rec of state.walls.values()) {
    const distancePct = Number((((rec.bucketPrice - state.midPrice) / state.midPrice) * 100).toFixed(2));
    const formatted = {
      id: rec.id,
      side: rec.side,
      price: rec.bucketPrice,
      distancePct,
      notional: Math.round(rec.notional),
      peakNotional: Math.round(rec.peakNotional),
      ratioToMedian: Number(rec.ratioToMedian.toFixed(1)),
      seenCount: rec.seenCount,
      ageSec: Math.max(0, Math.round((rec.lastSeenMs - rec.firstSeenMs) / 1000)),
      status: rec.status,
      firstSeenAt: new Date(rec.firstSeenMs).toISOString(),
      lastSeenAt: new Date(rec.lastSeenMs).toISOString(),
    };
    if (rec.vanishedAtMs === null) {
      wallBucketSet.add(`${rec.side}|${rec.bucketPrice}`);
      activeWalls.push(formatted);
    } else {
      vanishedWalls.push(formatted);
    }
  }

  activeWalls.sort((a, b) => Math.abs(a.distancePct) - Math.abs(b.distancePct));
  vanishedWalls.sort((a, b) => String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)));

  const nearestAbove = activeWalls.find((w) => w.side === 'ask') ?? null;
  const nearestBelow = activeWalls.find((w) => w.side === 'bid') ?? null;

  const bids = groupOrderBookSide(state.bids, group, 'bid', wallBucketSet, 18);
  const asks = groupOrderBookSide(state.asks, group, 'ask', wallBucketSet, 18);
  const spreadUsd = Number((state.bestAsk - state.bestBid).toFixed(2));
  const spreadBps = state.midPrice > 0 ? Number(((spreadUsd / state.midPrice) * 10_000).toFixed(2)) : 0;

  const pct05 = computeImbalanceForRange(state.bids, state.asks, state.midPrice, 0.5);
  const pct10 = computeImbalanceForRange(state.bids, state.asks, state.midPrice, 1.0);
  const obi = computeOrderBookImbalance(state.bids, state.asks, 30);
  const feedMode: OrderBookFeedMode = market === 'futures' ? 'FUTURES_LIVE' : 'SPOT_ONLY';
  const delta1m = computeDeltaWindow(state.trades, 60, nowMs, state.tradesOk);
  const delta5m = computeDeltaWindow(state.trades, 300, nowMs, state.tradesOk);

  const updatedAt = new Date(state.fetchedAtMs).toISOString();
  const summary = {
    market,
    marketLabel,
    status,
    feedMode,
    midPrice: Number(state.midPrice.toFixed(2)),
    spreadUsd,
    spreadBps,
    imbalance05Pct: pct05.imbalancePct,
    imbalance10Pct: pct10.imbalancePct,
    obiTop30: obi.value,
    obiPressure: obi.pressure,
    nearestWallAbove: nearestAbove
      ? {
          price: nearestAbove.price,
          notionalM: Number((nearestAbove.notional / 1_000_000).toFixed(2)),
          status: nearestAbove.status,
        }
      : null,
    nearestWallBelow: nearestBelow
      ? {
          price: nearestBelow.price,
          notionalM: Number((nearestBelow.notional / 1_000_000).toFixed(2)),
          status: nearestBelow.status,
        }
      : null,
    delta1mNetNotionalK: delta1m.available ? Number((delta1m.netNotional / 1000).toFixed(1)) : null,
    delta5mNetNotionalK: delta5m.available ? Number((delta5m.netNotional / 1000).toFixed(1)) : null,
    delta1mBuyPct: delta1m.available ? delta1m.buyPct : null,
    delta5mBuyPct: delta5m.available ? delta5m.buyPct : null,
    updatedAt,
  };

  res.json({
    symbol: 'BTCUSDT',
    market,
    marketLabel,
    status,
    feedMode,
    notice,
    group,
    cacheMs,
    cached,
    triggerSource: state.lastTriggerSource,
    triggerReason: state.lastTriggerReason,
    fetchedAt: updatedAt,
    ageMs: Math.max(0, nowMs - state.fetchedAtMs),
    bestBid: state.bestBid,
    bestAsk: state.bestAsk,
    midPrice: Number(state.midPrice.toFixed(2)),
    spreadUsd,
    spreadBps,
    bids,
    asks,
    obi,
    imbalance: { pct05, pct10 },
    walls: {
      active: activeWalls.slice(0, 10),
      vanished: vanishedWalls.slice(0, 8),
      nearestAbove,
      nearestBelow,
    },
    delta: {
      m1: delta1m,
      m5: delta5m,
    },
    summary,
  });
  }),
);

// ---- Order Flow Soft Filter Config & Non-blocking Audit Log ----
const MAX_ORDERFLOW_AUDIT_LOG = 150;
let orderFlowSoftFilterConfig: OrderFlowSoftFilterConfig = (() => {
  try {
    const cfgPath = path.resolve(__dirname, 'orderflow.config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Partial<OrderFlowSoftFilterConfig>;
      return sanitizeOrderFlowSoftFilterConfig(parsed);
    }
  } catch {
    // Fallback to safe defaults if config JSON cannot be read
  }
  return sanitizeOrderFlowSoftFilterConfig(DEFAULT_ORDERFLOW_SOFT_FILTER_CONFIG);
})();

const orderFlowAuditLog: OrderFlowAuditRecord[] = [];

function recordOrderFlowAudit(entry: OrderFlowAuditRecord): void {
  const prev = orderFlowAuditLog[0];
  if (
    prev &&
    prev.signal_id === entry.signal_id &&
    prev.orderflow_score === entry.orderflow_score &&
    prev.decision === entry.decision &&
    prev.fallback_used === entry.fallback_used
  ) {
    return;
  }
  const existingIdx = orderFlowAuditLog.findIndex((item) => item.signal_id === entry.signal_id);
  if (existingIdx >= 0) {
    orderFlowAuditLog.splice(existingIdx, 1);
  }
  orderFlowAuditLog.unshift(entry);
  if (orderFlowAuditLog.length > MAX_ORDERFLOW_AUDIT_LOG) {
    orderFlowAuditLog.length = MAX_ORDERFLOW_AUDIT_LOG;
  }
}

app.get('/api/orderflow/config', (_req: Request, res: Response) => {
  res.json({ config: orderFlowSoftFilterConfig });
});

app.post('/api/orderflow/config', (req: Request, res: Response) => {
  const raw = (req.body as { config?: Partial<OrderFlowSoftFilterConfig> } | undefined)?.config ??
    (req.body as Partial<OrderFlowSoftFilterConfig> | undefined);
  orderFlowSoftFilterConfig = sanitizeOrderFlowSoftFilterConfig(raw);
  res.json({ config: orderFlowSoftFilterConfig });
});

app.get('/api/orderflow/audit', (_req: Request, res: Response) => {
  const history = orderFlowAuditLog.slice(0, 60);
  const fallbackCount = orderFlowAuditLog.filter((item) => item.fallback_used).length;
  const skipCount = orderFlowAuditLog.filter((item) => item.decision === 'skip').length;
  res.json({
    latest: history[0] ?? null,
    history,
    total: orderFlowAuditLog.length,
    fallbackCount,
    skipCount,
  });
});

app.post('/api/orderflow/evaluate', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as {
    context?: OrderFlowEvaluationContext;
    config?: Partial<OrderFlowSoftFilterConfig>;
  };
  const rawCtx = body.context ?? (req.body as unknown as OrderFlowEvaluationContext);
  const validated = validateOrderFlowContext(rawCtx);
  if (!validated.valid && validated.context.candles.length === 0 && !validated.context.smc_valid) {
    res.status(400).json({
      error: 'Contexto de evaluación Order Flow inválido o incompleto.',
      warnings: validated.warnings,
    });
    return;
  }
  const activeCfg = body.config
    ? sanitizeOrderFlowSoftFilterConfig(body.config)
    : orderFlowSoftFilterConfig;
  const evaluation = evaluateOrderFlowConfirmation(validated.context, activeCfg);
  recordOrderFlowAudit(evaluation.audit);
  res.json({
    evaluation,
    warnings: validated.warnings,
  });
});

// ---- Deterministic Institutional Order Flow Summary (CVD + OBI + SMC/ICT + Soft Filter) ----
app.post(
  '/api/orderflow/summary',
  asyncRoute(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawExecCandles = Array.isArray(body.execCandles) ? (body.execCandles as Candle[]) : [];
    if (rawExecCandles.length < 10) {
      res.status(400).json({ error: 'Se requieren al menos 10 velas para calcular el flujo institucional.' });
      return;
    }

    const safeExecCandles = rawExecCandles.slice(-260);
    const rawM5Candles = Array.isArray(body.m5Candles) ? (body.m5Candles as Candle[]).slice(-260) : [];
    const symbol = typeof body.symbol === 'string' && body.symbol.trim() ? body.symbol.trim().slice(0, 24) : 'cryBTCUSD';
    const rawTf = typeof body.execTf === 'string' ? body.execTf : '1m';
    const execTf = ALLOWED_INTERVALS.has(rawTf)
      ? (rawTf as '1m' | '3m' | '5m' | '15m' | '1h' | '4h' | '1d')
      : '1m';
    const isSimulated = Boolean(body.isSimulated);
    const market: OrderBookMarketKey = body.market === 'spot' ? 'spot' : 'futures';
    const depth = Number.isFinite(Number(body.depth)) ? Number(body.depth) : 30;

    // Reuse cached real order book on the server if available, unless client explicitly marks simulated
    const bookState = orderBookStateByMarket[market];
    const hasFreshBook =
      bookState.bids.length >= 5 &&
      bookState.asks.length >= 5 &&
      Date.now() - bookState.fetchedAtMs <= OB_STALE_MAX_MS;

    const obiOverride =
      hasFreshBook && !isSimulated
        ? computeOrderBookImbalance(bookState.bids, bookState.asks, depth)
        : null;

    const feedMode: OrderBookFeedMode = isSimulated
      ? 'SIMULATED'
      : hasFreshBook
        ? market === 'futures'
          ? 'FUTURES_LIVE'
          : 'SPOT_ONLY'
        : 'OFFLINE';

    const kairosSummary =
      body.kairos && typeof body.kairos === 'object' && !Array.isArray(body.kairos)
        ? (body.kairos as Parameters<typeof buildOrderFlowSignalSummary>[0]['kairos'])
        : null;

    const footprintBars = Array.isArray(body.footprintBars)
      ? (body.footprintBars as OrderFlowFootprintBar[]).slice(-60)
      : undefined;
    const tapeTrades = Array.isArray(body.tapeTrades)
      ? (body.tapeTrades as OrderFlowTapeTrade[]).slice(-200)
      : undefined;
    const vwapContext =
      body.vwapContext && typeof body.vwapContext === 'object'
        ? (body.vwapContext as OrderFlowVwapContext)
        : null;
    const gammaContext =
      body.gammaContext && typeof body.gammaContext === 'object'
        ? (body.gammaContext as OrderFlowGammaContext)
        : null;
    const accountRisk =
      body.accountRisk && typeof body.accountRisk === 'object'
        ? (body.accountRisk as OrderFlowAccountRiskState)
        : null;
    const softFilterConfig =
      body.softFilterConfig && typeof body.softFilterConfig === 'object'
        ? sanitizeOrderFlowSoftFilterConfig(body.softFilterConfig as Partial<OrderFlowSoftFilterConfig>)
        : orderFlowSoftFilterConfig;

    const summary = buildOrderFlowSignalSummary({
      symbol,
      execTf,
      execCandles: safeExecCandles,
      m5Candles: rawM5Candles.length >= 10 ? rawM5Candles : undefined,
      kairos: kairosSummary,
      bids: hasFreshBook && !isSimulated ? bookState.bids.slice(0, 40) : undefined,
      asks: hasFreshBook && !isSimulated ? bookState.asks.slice(0, 40) : undefined,
      obiOverride,
      obiDepth: depth,
      feedMode,
      isSimulated,
      footprintBars,
      tapeTrades,
      vwapContext,
      gammaContext,
      accountRisk,
      softFilterConfig,
    });

    if (summary.softFilter?.audit) {
      recordOrderFlowAudit(summary.softFilter.audit);
    }

    latestRadarContext.orderFlowSummary = summary;
    latestRadarContext.updatedAtUtc = new Date().toISOString();

    res.json({ summary });
  }),
);

// ---- Watcher Radar Telemetry (in-memory audit log, no secrets/raw ticks) ----
const MAX_WATCHER_TELEMETRY = 25;
let watcherTelemetryHistory: Array<Record<string, unknown>> = [];

app.get('/api/watcher/telemetry', (_req: Request, res: Response) => {
  res.json({
    latest: watcherTelemetryHistory[0] ?? null,
    history: watcherTelemetryHistory,
  });
});

app.post('/api/watcher/telemetry', (req: Request, res: Response) => {
  const entry = req.body?.entry;
  if (!entry || typeof entry !== 'object') {
    res.status(400).json({ error: 'Entrada de telemetría inválida.' });
    return;
  }
  const e = entry as Record<string, unknown>;
  const filtersRaw =
    e.filters && typeof e.filters === 'object' ? (e.filters as Record<string, unknown>) : {};
  const sanitized = {
    id: typeof e.id === 'string' && e.id.trim() ? e.id.trim().slice(0, 64) : String(Date.now()),
    timestampUtc: typeof e.timestampUtc === 'string' ? e.timestampUtc.slice(0, 20) : '',
    pair: typeof e.pair === 'string' ? e.pair.slice(0, 24) : 'cryBTCUSD',
    execTf: e.execTf === '3m' ? '3m' : '1m',
    dataOrigin: e.dataOrigin === 'simulado' ? 'simulado' : 'real',
    sourceLabel: typeof e.sourceLabel === 'string' ? e.sourceLabel.slice(0, 40) : '',
    closedCandleTimeUtc:
      typeof e.closedCandleTimeUtc === 'string' ? e.closedCandleTimeUtc.slice(0, 32) : null,
    closedPrice:
      typeof e.closedPrice === 'number' && Number.isFinite(e.closedPrice)
        ? Number(e.closedPrice.toFixed(2))
        : null,
    alertState: typeof e.alertState === 'string' ? e.alertState.slice(0, 16) : 'WATCH',
    filters: {
      session: typeof filtersRaw.session === 'string' ? filtersRaw.session.slice(0, 40) : '',
      sessionOk: Boolean(filtersRaw.sessionOk),
      htfBlocked: Boolean(filtersRaw.htfBlocked),
      htfReason:
        typeof filtersRaw.htfReason === 'string' ? filtersRaw.htfReason.slice(0, 140) : null,
      inducement:
        typeof filtersRaw.inducement === 'string' ? filtersRaw.inducement.slice(0, 60) : 'Ninguno',
      triggerKind:
        typeof filtersRaw.triggerKind === 'string' ? filtersRaw.triggerKind.slice(0, 40) : 'Ninguno',
      triggerDirection:
        typeof filtersRaw.triggerDirection === 'string'
          ? filtersRaw.triggerDirection.slice(0, 16)
          : 'none',
      triggerConfirmed: Boolean(filtersRaw.triggerConfirmed),
    },
    outcome: typeof e.outcome === 'string' ? e.outcome.slice(0, 24) : 'espera',
    reason: typeof e.reason === 'string' ? e.reason.slice(0, 260) : '',
    aiVerdict: typeof e.aiVerdict === 'string' ? e.aiVerdict.slice(0, 24) : null,
    aiSummaryShort:
      typeof e.aiSummaryShort === 'string' ? e.aiSummaryShort.slice(0, 320) : null,
    orderBookTriggered: Boolean(e.orderBookTriggered),
    orderBookStatus:
      e.orderBookStatus === 'ok' || e.orderBookStatus === 'error' ? e.orderBookStatus : 'omitido',
  };

  watcherTelemetryHistory = [sanitized, ...watcherTelemetryHistory].slice(0, MAX_WATCHER_TELEMETRY);
  res.json({ ok: true, latest: sanitized, count: watcherTelemetryHistory.length });
});

const WATCHER_AI_SYSTEM_INSTRUCTION = `Eres el filtro ejecutivo de IA del vigía automático de Meridian SMC (operativa exclusiva en BTC).
Recibes únicamente un JSON compacto con el estado Kairos, niveles AH/AL/AML/D.O, inducement, gatillo confirmado (Cierre de Vela / Cierre de Zona / Transición), RSI, volumen relativo, etiquetas secundarias de ictContext.ts y, cuando está disponible, el resumen opcional libroOrdenesBtc (fuente Futuros/Spot, spread, imbalance ±0.5%/±1%, muralla más cercana arriba/abajo y delta 1m/5m), sin ticks crudos ni secretos.
Tu tarea es auditar la coherencia de la señal antes de publicarla en Discord y responder estrictamente en JSON válido en español:
- "verdict": exactamente uno de "Confirmar", "Observar" o "Descartar".
  - "Confirmar": confluencia limpia entre respaldo M5, ausencia de bloqueo HTF, gatillo confirmado, volumen/RSI coherentes y sin señales fuertes de trampa.
  - "Observar": señal técnicamente válida pero con reservas (ej. ventana macro de precaución, volumen justo, contra-rango Premium/Discount o falta de confirmación extra).
  - "Descartar": contradicción clara (ej. whipsaw severo, bloqueo HTF implícito, sobreextensión extrema con divergencia en contra o contexto de baja calidad).
- "summaryLines": entre 3 y 5 líneas cortas, accionables y directas (máx. 120 caracteres por línea) listas para enviar a Discord.
- "reason": 1 oración concisa justificando el dictamen.`;

app.post(
  '/api/watcher/ai',
  asyncRoute(async (req: Request, res: Response) => {
    const payload = req.body?.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      res.status(400).json({ error: 'Falta el payload compacto de la señal BTC.' });
      return;
    }

    const compactPayload = stripRawHeavyFields(payload) as Record<string, unknown>;
    const cacheKey = hashGeminiContext('watcher-ai', compactPayload);
    const cachedHit = getGeminiCache(cacheKey);
    if (cachedHit) {
      logGeminiEvent('/api/watcher/ai', 'info', { cached: true });
      res.json({ ...cachedHit, cached: true, aiUsage: getAiUsageSnapshot() });
      return;
    }

    const serialized = JSON.stringify(compactPayload).slice(0, 2600);
    const userPrompt = `Evalúa esta señal compacta de BTC (sesgo HTF/LTF, fase AMD, CVD, OBI, niveles clave) y devuelve dictamen (Confirmar / Observar / Descartar), resumen ejecutivo en 3-5 líneas y motivo breve:\n\n\`\`\`json\n${serialized}\n\`\`\``;

    const parseWatcherPayload = (
      raw: string,
      modelUsed: string,
      providerUsed: 'gemini-primary' | 'cloud-secondary',
      failoverUsed: boolean,
    ) => {
      const parsed = safeParseJsonObject(raw) as {
        verdict?: string;
        summaryLines?: unknown[];
        reason?: string;
      } | null;
      if (!parsed) return null;

      const validVerdicts = new Set(['Confirmar', 'Observar', 'Descartar']);
      const verdict =
        typeof parsed.verdict === 'string' && validVerdicts.has(parsed.verdict)
          ? parsed.verdict
          : 'Observar';

      const summaryLines = (Array.isArray(parsed.summaryLines) ? parsed.summaryLines : [])
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((line) => line.trim().slice(0, 160))
        .slice(0, 5);

      const reason =
        typeof parsed.reason === 'string' && parsed.reason.trim()
          ? parsed.reason.trim().slice(0, 260)
          : `Dictamen ${verdict} generado por IA.`;

      return {
        verdict,
        summaryLines,
        summaryText: summaryLines.join('\n'),
        reason,
        model: modelUsed,
        generatedAt: new Date().toISOString(),
        degraded: false,
        fallback: false,
        cached: false,
        providerUsed,
        failoverUsed,
      };
    };

    const config = getAiSystemConfig();
    const activeProv = config.activeProvider;
    const slot = config.providers[activeProv];

    let lastError: unknown;
    let lastTimedOut = false;
    const startedAt = Date.now();

    if (activeProv !== 'gemini') {
      const provCallStart = recordAiStart();
      try {
        syncAiUsageDay();
        aiUsageTracker.requestsToday += 1;
        aiUsageTracker.secondaryRequestsToday += 1;
        const resp = await generateWithProvider({
          provider: activeProv,
          systemInstruction:
            WATCHER_AI_SYSTEM_INSTRUCTION +
            '\nResponde estrictamente con JSON válido: {"verdict": "Confirmar"|"Observar"|"Descartar", "summaryLines": ["linea 1", ...], "reason": "motivo"}',
          userPrompt,
          expectJson: true,
          model: slot?.model,
          timeoutMs: DEFAULT_AI_TIMEOUTS_MS.watcher,
        });

        const responsePayload = parseWatcherPayload(resp.text, resp.model, 'cloud-secondary', Boolean(resp.fallbackUsed));
        if (responsePayload) {
          recordAiSuccess('cloud-secondary', startedAt);
          setGeminiCache(cacheKey, responsePayload, GEMINI_WATCHER_TTL_MS);
          logGeminiEvent('/api/watcher/ai', 'info', {
            provider: activeProv,
            durationMs: Date.now() - startedAt,
            verdict: responsePayload.verdict,
          });
          res.json({ ...responsePayload, aiUsage: getAiUsageSnapshot() });
          return;
        }
      } catch (err: unknown) {
        lastError = err;
        recordAiFailure(err);
        const errMsg = err instanceof Error ? err.message : (err as { message?: string })?.message || String(err);
        emitRuntimeLog({
          origin: 'server',
          source: 'system',
          level: 'warn',
          message: `${activeProv.toUpperCase()} vigía falló: ${errMsg.slice(0, 140)}`,
        });
      } finally {
        void provCallStart;
        recordAiEnd();
      }
    }

    const client = getGeminiClient();
    const primaryInCooldown = aiUsageTracker.quotaExhaustedUntilMs > Date.now();
    if (primaryInCooldown && !lastError) {
      lastError = new Error('429 Cuota primaria en enfriamiento');
    }

    if (client && !primaryInCooldown) {
      const watcherCallStart = recordAiStart();
      try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          syncAiUsageDay();
          aiUsageTracker.requestsToday += 1;
          const interaction = await withTimeout(
            client.interactions.create({
              model: 'gemini-helium',
              system_instruction: WATCHER_AI_SYSTEM_INSTRUCTION,
              input: userPrompt,
              store: false,
              generation_config: {
                thinking_level: 'minimal',
              },
              response_format: {
                type: 'text',
                mime_type: 'application/json',
                schema: {
                  type: 'object',
                  properties: {
                    verdict: {
                      type: 'string',
                      enum: ['Confirmar', 'Observar', 'Descartar'],
                    },
                    summaryLines: {
                      type: 'array',
                      items: { type: 'string' },
                    },
                    reason: { type: 'string' },
                  },
                  required: ['verdict', 'summaryLines', 'reason'],
                },
              },
            }),
            attempt === 0 ? DEFAULT_AI_TIMEOUTS_MS.watcher : DEFAULT_AI_TIMEOUTS_MS.watcherRetry,
            'Gemini vigía BTC',
          );

          const raw = extractInteractionText(interaction);
          if (!raw) {
            lastError = new Error('El modelo devolvió dictamen vacío');
            if (attempt === 0) continue;
            break;
          }

          const responsePayload = parseWatcherPayload(raw, 'gemini-helium', 'gemini-primary', false);
          if (!responsePayload) {
            lastError = new Error('JSON truncado o inválido en dictamen del vigía');
            if (attempt === 0) continue;
            break;
          }

          recordAiSuccess('gemini-primary', startedAt);
          setGeminiCache(cacheKey, responsePayload, GEMINI_WATCHER_TTL_MS);
          logGeminiEvent('/api/watcher/ai', 'info', {
            attempt,
            durationMs: Date.now() - startedAt,
            verdict: responsePayload.verdict,
          });
          res.json({ ...responsePayload, aiUsage: getAiUsageSnapshot() });
          return;
        } catch (err) {
          lastError = err;
          recordAiFailure(err);
          const msg = err instanceof Error ? err.message : String(err);
          const quotaHit = isGeminiQuotaError(err);
          const timedOut = msg.toLowerCase().includes('timeout') || msg.toLowerCase().includes('tiempo');
          if (timedOut) lastTimedOut = true;
          if (quotaHit) aiUsageTracker.quotaExhaustedUntilMs = Date.now() + 60_000;
          emitRuntimeLog({
            origin: 'server',
            source: 'system',
            level: 'warn',
            message: `Gemini vigía intento #${attempt + 1} falló: ${msg.slice(0, 140)}`,
          });
          logGeminiEvent('/api/watcher/ai', 'info', {
            attempt,
            durationMs: Date.now() - startedAt,
            quotaHit,
            timedOut,
            retrying: !quotaHit && attempt === 0 && (isRetryableGeminiError(err) || timedOut),
          });
          if (!quotaHit && attempt === 0 && (isRetryableGeminiError(err) || timedOut)) {
            await new Promise((r) => setTimeout(r, 300));
            continue;
          }
          break;
        }
      }
      } finally {
        void watcherCallStart;
        recordAiEnd();
      }
    } else if (!client) {
      lastError = new Error('GEMINI_API_KEY no configurada en el servidor.');
    }

    // Automatic Secondary Cloud AI Failover (cascades to Cloud Claude / OpenAI-compatible / gemini-3.5-flash-lite)
    if (aiUsageTracker.providerMode !== 'gemini_only') try {
      const failoverReason =
        lastError instanceof Error ? lastError.message : 'Proveedor primario no disponible';
      const secRes = await callSecondaryCloudAi({
        systemInstruction: WATCHER_AI_SYSTEM_INSTRUCTION,
        userPrompt,
        expectJson: true,
        timeoutMs: DEFAULT_AI_TIMEOUTS_MS.secondaryWatcher,
      });
      if (secRes?.text) {
        const parsedSec = parseWatcherPayload(secRes.text, secRes.model, 'cloud-secondary', true);
        if (parsedSec) {
          syncAiUsageDay();
          aiUsageTracker.requestsToday += 1;
          aiUsageTracker.secondaryRequestsToday += 1;
          recordAiSuccess('cloud-secondary', startedAt);
          aiUsageTracker.lastFailoverReason = failoverReason.slice(0, 140);
          aiUsageTracker.lastFailoverAtUtc = new Date().toISOString();
          setGeminiCache(cacheKey, parsedSec, GEMINI_WATCHER_TTL_MS);
          logGeminiEvent('/api/watcher/ai', 'info', {
            failover: true,
            model: secRes.model,
            durationMs: Date.now() - startedAt,
          });
          res.json({ ...parsedSec, aiUsage: getAiUsageSnapshot() });
          return;
        }
      }
    } catch (secErr) {
      const secMsg = secErr instanceof Error ? secErr.message : String(secErr);
      aiUsageTracker.lastFailoverReason = secMsg.slice(0, 140);
      aiUsageTracker.lastFailoverAtUtc = new Date().toISOString();
      logGeminiEvent('/api/watcher/ai', 'info', {
        failoverHandled: 'technical-fallback',
        detail: secMsg,
      });
    }

    aiUsageTracker.activeProvider = 'technical-only';
    const mapped = mapGeminiErrorResponse(lastError, 'vigía BTC');
    logGeminiEvent('/api/watcher/ai', 'info', {
      fallback: true,
      timedOut: lastTimedOut,
      status: mapped.status,
      reason: mapped.error,
    });
    res.json({
      ...buildServerFallbackWatcherReview(compactPayload, mapped.error, lastTimedOut),
      cached: false,
      providerUsed: 'technical-only',
      failoverUsed: false,
      aiUsage: getAiUsageSnapshot(),
    });
  }),
);

async function fetchDiscordWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 9000,
): Promise<globalThis.Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

app.post(
  '/api/discord',
  asyncRoute(async (req: Request, res: Response) => {
    const targetRaw = (process.env.DISCORD_WEBHOOK_URL ?? '').trim();

    if (!targetRaw) {
      console.warn('[discord] skip: DISCORD_WEBHOOK_URL missing');
      res.status(503).json({
        error:
          'DISCORD_WEBHOOK_URL no está configurada en las variables de entorno del servidor.',
      });
      return;
    }

    const validUrl = isValidDiscordWebhook(targetRaw);
    if (!validUrl) {
      console.warn('[discord] invalid webhook host/path configuration');
      res.status(400).json({
        error:
          'Webhook inválido en el servidor. Solo se permiten URLs HTTPS oficiales de Discord (https://discord.com/api/webhooks/...).',
      });
      return;
    }

    const isAuto = req.body?.auto === true;
    const isSimulated = req.body?.isSimulated === true;
    const isBacktest = req.body?.isBacktest === true;
    if (isAuto && (isSimulated || isBacktest)) {
      res.status(400).json({
        error: isBacktest
          ? 'Envío automático deshabilitado en modo backtest.'
          : 'Envío automático deshabilitado en modo datos simulados. Verificá la conexión en vivo.',
      });
      return;
    }

    const title =
      typeof req.body?.title === 'string' && req.body.title.trim()
        ? req.body.title.trim().slice(0, 240)
        : 'Meridian SMC — Alerta Kairos';
    const report = typeof req.body?.report === 'string' ? req.body.report.trim() : '';
    const summary = typeof req.body?.summary === 'string' ? req.body.summary.trim() : '';
    const sourceLabel =
      typeof req.body?.sourceLabel === 'string' && req.body.sourceLabel.trim()
        ? req.body.sourceLabel.trim().slice(0, 60)
        : '';
    const customFooter =
      typeof req.body?.footerText === 'string' && req.body.footerText.trim()
        ? req.body.footerText.trim().slice(0, 200)
        : '';

    if (!report && !summary) {
      res.status(400).json({ error: 'No hay contenido de informe para enviar.' });
      return;
    }

    const footerText =
      customFooter ||
      (sourceLabel
        ? `Meridian SMC · Feed: ${sourceLabel} · Análisis técnico informativo, no asesoría financiera.`
        : 'Meridian SMC · Análisis técnico informativo, no asesoría financiera.');

    // Sanitize fields strictly to satisfy Discord API (empty values cause HTTP 400).
    let usedChars = title.length + footerText.length;
    const maxTotalEmbedChars = 5600; // Safe margin below Discord's 6000-char embed limit
    const rawFields = Array.isArray(req.body?.fields) ? req.body.fields.slice(0, 12) : [];
    const fields: Array<{ name: string; value: string; inline: boolean }> = [];
    for (const f of rawFields) {
      if (!f || typeof f !== 'object') continue;
      const name = typeof (f as { name?: unknown }).name === 'string' ? (f as { name: string }).name.trim().slice(0, 120) : '';
      const value = typeof (f as { value?: unknown }).value === 'string' ? (f as { value: string }).value.trim().slice(0, 500) : '';
      if (!name || !value) continue;
      if (usedChars + name.length + value.length > maxTotalEmbedChars - 600) break;
      fields.push({ name, value, inline: Boolean((f as { inline?: unknown }).inline) });
      usedChars += name.length + value.length;
    }

    const remainingForDesc = Math.max(200, Math.min(3900, maxTotalEmbedChars - usedChars));
    const combinedDesc = report && summary ? `${summary}\n\n${report}` : report || summary;
    const description =
      combinedDesc.length > remainingForDesc
        ? `${combinedDesc.slice(0, Math.max(0, remainingForDesc - 3)).trimEnd()}…`
        : combinedDesc;

    const rawColor = req.body?.color;
    const color =
      typeof rawColor === 'number' && Number.isFinite(rawColor) && rawColor >= 0 && rawColor <= 0xffffff
        ? Math.floor(rawColor)
        : 0x3b82f6;

    const baseEmbed: Record<string, unknown> = {
      title,
      description,
      color,
      fields,
      footer: { text: footerText },
      timestamp: new Date().toISOString(),
    };

    // Validate optional PNG attachment (only attached for non-simulated feeds)
    let pngBuffer: Buffer | null = null;
    let attachmentError: string | undefined;
    if (req.body?.chartPng) {
      if (isSimulated) {
        attachmentError = 'Adjunto PNG omitido en modo datos simulados.';
      } else {
        const parsedPng = parseValidatedPngDataUrl(req.body.chartPng);
        if (parsedPng.buffer) {
          pngBuffer = parsedPng.buffer;
        } else if (parsedPng.error) {
          attachmentError = parsedPng.error;
          console.warn('[discord] PNG attachment rejected:', parsedPng.error);
        }
      }
    }

    const sendJsonEmbed = async () =>
      fetchDiscordWithTimeout(
        validUrl.toString(),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: 'Meridian SMC',
            embeds: [baseEmbed],
          }),
        },
        9000,
      );

    const startedAt = Date.now();
    try {
      let imageAttached = false;
      let discordRes: globalThis.Response | null = null;

      if (pngBuffer) {
        try {
          const form = new FormData();
          const embedWithImage = {
            ...baseEmbed,
            image: { url: 'attachment://chart.png' },
          };
          form.append(
            'payload_json',
            JSON.stringify({
              username: 'Meridian SMC',
              embeds: [embedWithImage],
            }),
          );
          const blob = new Blob([new Uint8Array(pngBuffer)], { type: 'image/png' });
          form.append('files[0]', blob, 'chart.png');

          const uploadRes = await fetchDiscordWithTimeout(
            validUrl.toString(),
            { method: 'POST', body: form },
            10000,
          );
          if (uploadRes.ok) {
            imageAttached = true;
            discordRes = uploadRes;
          } else {
            attachmentError = `Discord rechazó el adjunto PNG (HTTP ${uploadRes.status}); se envió solo texto.`;
            console.warn(
              `[discord] multipart failed status=${uploadRes.status} bytes=${pngBuffer.length}, retrying text-only`,
            );
            discordRes = await sendJsonEmbed();
          }
        } catch (mpErr) {
          const msg = mpErr instanceof Error ? mpErr.message : 'Error de red en adjunto PNG';
          attachmentError = `No se pudo adjuntar PNG (${msg.slice(0, 80)}); se envió solo texto.`;
          console.warn(`[discord] multipart threw err=${msg.slice(0, 120)}, retrying text-only`);
          discordRes = await sendJsonEmbed();
        }
      } else {
        discordRes = await sendJsonEmbed();
      }

      // Single controlled retry on Discord rate limit (HTTP 429) if wait <= 3s
      if (discordRes && discordRes.status === 429) {
        const retryBody = (await discordRes.json().catch(() => ({}))) as { retry_after?: number };
        const waitMs = Math.min(3000, Math.max(500, Math.ceil((Number(retryBody.retry_after) || 1) * 1000)));
        console.warn(`[discord] rate-limited (429), retrying in ${waitMs}ms`);
        await new Promise((r) => setTimeout(r, waitMs));
        discordRes = await sendJsonEmbed();
        imageAttached = false;
      }

      if (!discordRes || !discordRes.ok) {
        const status = discordRes?.status ?? 503;
        const bodySnippet = discordRes
          ? (await discordRes.text().catch(() => '')).slice(0, 160)
          : '';
        console.error(`[discord] send failed status=${status} durationMs=${Date.now() - startedAt} body=${bodySnippet}`);
        res.status(status === 400 ? 400 : 503).json({
          error: `Discord rechazó el envío (HTTP ${status}). Verificá que el webhook esté activo y válido.`,
        });
        return;
      }

      console.log(
        `[discord] sent ok imageAttached=${imageAttached} descLen=${description.length} fields=${fields.length} durationMs=${Date.now() - startedAt}`,
      );
      res.json({
        ok: true,
        sentAt: new Date().toISOString(),
        imageAttached,
        ...(attachmentError ? { attachmentError } : {}),
      });
    } catch (err) {
      const isAbort = err instanceof Error && err.name === 'AbortError';
      console.error(
        `[discord] transport error isAbort=${isAbort} durationMs=${Date.now() - startedAt} err=${err instanceof Error ? err.message : 'unknown'}`,
      );
      res.status(isAbort ? 504 : 503).json({
        error: isAbort
          ? 'Tiempo de espera agotado al conectar con Discord.'
          : `No se pudo conectar con Discord: ${err instanceof Error ? err.message : 'Error de red'}`,
      });
    }
  }),
);

// Controlled JSON 404 for unknown /api/* routes (never fall through to SPA HTML)
app.use('/api', (req: Request, res: Response) => {
  res.status(404).json({
    error: `Ruta API no encontrada: ${req.method} ${req.originalUrl}`,
  });
});

// Controlled JSON error handler for malformed JSON bodies, payload size errors, etc.
app.use((err: Error & { status?: number; type?: string }, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  if (err.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'Cuerpo JSON inválido en la solicitud.' });
    return;
  }
  if (err.type === 'entity.too.large') {
    res.status(413).json({ error: 'El payload supera el tamaño máximo permitido.' });
    return;
  }
  console.error(`[server] error on ${req.method} ${req.originalUrl}:`, err.message);
  res.status(err.status && err.status >= 400 && err.status < 600 ? err.status : 500).json({
    error: 'Error controlado del servidor.',
    detail: err.message.slice(0, 180),
  });
});

async function startServer() {
  const distDir = path.resolve(__dirname, 'dist');
  const hasDist = fs.existsSync(path.join(distDir, 'index.html'));

  if (IS_PROD || hasDist) {
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req: Request, res: Response) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    } else {
      app.get('*', (_req: Request, res: Response) => {
        res.send('<!DOCTYPE html><html><head><title>Meridian SMC</title></head><body><div id="root"><h1>Meridian SMC Engine Starting...</h1></div></body></html>');
      });
    }
  } else {
    const { createServer } = await import('vite');
    const vite = await createServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const server = app.listen(PORT, HOST, () => {
    console.log(
      `Meridian SMC running on http://${HOST}:${PORT} (auth=${getAuthSource()}, paused=${isServicePaused()})`,
    );
  });
  server.on('error', (err) => {
    console.error('[server] HTTP listen error:', err.message);
  });

  const shutdown = (signal: string) => {
    console.log(`[server] ${signal} received, closing gracefully...`);
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
