export type RuntimeLogOrigin = 'browser' | 'server';
export type RuntimeLogSource = 'ws' | 'http' | 'order' | 'alert' | 'system';
export type RuntimeLogLevel = 'info' | 'warn' | 'error' | 'ok';

export interface RuntimeLogEntry {
  id: string;
  timestampUtc: string;
  origin: RuntimeLogOrigin;
  source: RuntimeLogSource;
  level: RuntimeLogLevel;
  message: string;
  detail?: string;
  statusCode?: number;
  durationMs?: number;
  route?: string;
}

const MAX_LOG_ENTRIES = 400;
const entries: RuntimeLogEntry[] = [];
const listeners = new Set<(snapshot: RuntimeLogEntry[]) => void>();
let seqCounter = 1;

/**
 * Strips bearer tokens, PATs, OAuth tokens, and OTP query secrets from log text
 * so credentials are never rendered in the monitoring console or returned by /api/logs.
 */
export function redactSensitiveLogText(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(pat_[A-Za-z0-9_\-]{4,})\b/g, 'pat_[REDACTED]')
    .replace(/\b(ory_at_[A-Za-z0-9_\-.]{4,})\b/g, 'ory_at_[REDACTED]')
    .replace(/([?&]|\b)(otp=)[^&\s]+/gi, '$1$2[REDACTED]');
}

function detectOrigin(): RuntimeLogOrigin {
  return typeof window === 'undefined' ? 'server' : 'browser';
}

function notifyListeners(): void {
  if (listeners.size === 0) return;
  const snapshot = entries.slice();
  for (const listener of listeners) {
    try {
      listener(snapshot);
    } catch {
      // Ignore individual subscriber errors
    }
  }
}

export function emitRuntimeLog(input: {
  source: RuntimeLogSource;
  level: RuntimeLogLevel;
  message: string;
  detail?: string;
  statusCode?: number;
  durationMs?: number;
  route?: string;
  origin?: RuntimeLogOrigin;
}): RuntimeLogEntry {
  const entry: RuntimeLogEntry = {
    id: `${input.origin ?? detectOrigin()}-${Date.now()}-${seqCounter++}`,
    timestampUtc: new Date().toISOString(),
    origin: input.origin ?? detectOrigin(),
    source: input.source,
    level: input.level,
    message: redactSensitiveLogText(input.message).slice(0, 600),
    ...(input.detail
      ? { detail: redactSensitiveLogText(input.detail).slice(0, 1200) }
      : {}),
    ...(typeof input.statusCode === 'number' ? { statusCode: input.statusCode } : {}),
    ...(typeof input.durationMs === 'number' ? { durationMs: Math.round(input.durationMs) } : {}),
    ...(input.route ? { route: redactSensitiveLogText(input.route).slice(0, 240) } : {}),
  };

  entries.push(entry);
  if (entries.length > MAX_LOG_ENTRIES) {
    entries.splice(0, entries.length - MAX_LOG_ENTRIES);
  }
  notifyListeners();
  return entry;
}

export function getRuntimeLogs(limit = MAX_LOG_ENTRIES): RuntimeLogEntry[] {
  const safeLimit = Math.max(1, Math.min(MAX_LOG_ENTRIES, Math.round(limit)));
  return entries.slice(-safeLimit);
}

export function clearRuntimeLogs(): void {
  entries.length = 0;
  notifyListeners();
}

export function subscribeRuntimeLogs(
  listener: (snapshot: RuntimeLogEntry[]) => void,
): () => void {
  listeners.add(listener);
  listener(entries.slice());
  return () => {
    listeners.delete(listener);
  };
}
