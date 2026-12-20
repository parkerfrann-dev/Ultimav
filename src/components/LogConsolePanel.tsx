import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Copy,
  Pause,
  Play,
  RefreshCw,
  Search,
  Terminal,
  Trash2,
} from 'lucide-react';
import {
  clearRuntimeLogs,
  subscribeRuntimeLogs,
  type RuntimeLogEntry,
  type RuntimeLogLevel,
  type RuntimeLogOrigin,
  type RuntimeLogSource,
} from '../lib/runtimeLogBus';
import { authFetch } from '../lib/auth';

type OriginFilter = 'all' | RuntimeLogOrigin;
type SourceFilter = 'all' | RuntimeLogSource;
type LevelFilter = 'all' | RuntimeLogLevel;

function levelBadgeClass(level: RuntimeLogLevel): string {
  switch (level) {
    case 'error':
      return 'border-rose-500/45 bg-rose-500/15 text-rose-300';
    case 'warn':
      return 'border-amber-500/45 bg-amber-500/15 text-amber-200';
    case 'ok':
      return 'border-emerald-500/45 bg-emerald-500/15 text-emerald-300';
    default:
      return 'border-slate-700 bg-slate-800/80 text-slate-300';
  }
}

function sourceBadgeClass(source: RuntimeLogSource): string {
  switch (source) {
    case 'ws':
      return 'text-cyan-300';
    case 'http':
      return 'text-blue-300';
    case 'order':
      return 'text-emerald-300';
    case 'alert':
      return 'text-amber-300';
    default:
      return 'text-slate-400';
  }
}

function formatUtcTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(11, 23);
  return d.toISOString().slice(11, 23);
}

export function LogConsolePanel() {
  const [browserLogs, setBrowserLogs] = useState<RuntimeLogEntry[]>([]);
  const [serverLogs, setServerLogs] = useState<RuntimeLogEntry[]>([]);
  const [originFilter, setOriginFilter] = useState<OriginFilter>('all');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [levelFilter, setLevelFilter] = useState<LevelFilter>('all');
  const [query, setQuery] = useState('');
  const [paused, setPaused] = useState(false);
  const [copied, setCopied] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const listEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return subscribeRuntimeLogs((snapshot) => {
      if (!paused) {
        setBrowserLogs(snapshot);
      }
    });
  }, [paused]);

  const fetchServerLogs = useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await authFetch('/api/logs?limit=250');
      if (!res.ok) {
        setServerError(`HTTP ${res.status} al consultar /api/logs`);
        return;
      }
      const data = (await res.json()) as { logs?: RuntimeLogEntry[] };
      if (Array.isArray(data.logs)) {
        setServerLogs(data.logs);
        setServerError(null);
      }
    } catch (err) {
      setServerError(
        err instanceof Error ? err.message : 'No se pudieron consultar logs del servidor.',
      );
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void fetchServerLogs();
    if (paused) return;
    const timer = setInterval(() => {
      void fetchServerLogs();
    }, 2500);
    return () => clearInterval(timer);
  }, [fetchServerLogs, paused]);

  const mergedLogs = useMemo(() => {
    const byId = new Map<string, RuntimeLogEntry>();
    for (const row of browserLogs) byId.set(row.id, row);
    for (const row of serverLogs) byId.set(row.id, row);
    return Array.from(byId.values()).sort((a, b) =>
      a.timestampUtc.localeCompare(b.timestampUtc),
    );
  }, [browserLogs, serverLogs]);

  const filteredLogs = useMemo(() => {
    const q = query.trim().toLowerCase();
    return mergedLogs.filter((entry) => {
      if (originFilter !== 'all' && entry.origin !== originFilter) return false;
      if (sourceFilter !== 'all' && entry.source !== sourceFilter) return false;
      if (levelFilter !== 'all' && entry.level !== levelFilter) return false;
      if (q) {
        const hay = `${entry.message} ${entry.detail ?? ''} ${entry.route ?? ''} ${entry.statusCode ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [mergedLogs, originFilter, sourceFilter, levelFilter, query]);

  const stats = useMemo(() => {
    let errors = 0;
    let warns = 0;
    let ws = 0;
    let http = 0;
    for (const entry of mergedLogs) {
      if (entry.level === 'error') errors += 1;
      if (entry.level === 'warn') warns += 1;
      if (entry.source === 'ws') ws += 1;
      if (entry.source === 'http') http += 1;
    }
    return { total: mergedLogs.length, errors, warns, ws, http };
  }, [mergedLogs]);

  useEffect(() => {
    if (!paused) {
      listEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [filteredLogs.length, paused]);

  const handleClear = async () => {
    clearRuntimeLogs();
    setBrowserLogs([]);
    setServerLogs([]);
    try {
      await authFetch('/api/logs', { method: 'DELETE' });
    } catch {
      // Ignore network error clearing server ring buffer
    }
  };

  const handleCopy = async () => {
    const text = filteredLogs
      .map(
        (e) =>
          `[${e.timestampUtc}] [${e.origin.toUpperCase()}] [${e.source.toUpperCase()}] [${e.level.toUpperCase()}]${e.statusCode ? ` [${e.statusCode}]` : ''} ${e.message}${e.detail ? ` | ${e.detail}` : ''}`,
      )
      .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API unavailable
    }
  };

  return (
    <div className="space-y-4">
      <div className="pb-4 border-b border-slate-800/80 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-[var(--font-display)] text-xl font-semibold text-slate-100 flex items-center gap-2">
            <Terminal className="w-5 h-5 text-cyan-400" />
            Consola de monitoreo en tiempo real
          </h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Auditoría en vivo de consultas HTTP, conexiones WebSocket Deriv, órdenes con TP/SL automático y errores (tokens y códigos OTP enmascarados automáticamente).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs font-mono tabular-nums">
          <span className="rounded border border-slate-700 bg-[#0E1118] px-2.5 py-1 text-slate-200">
            Total: {stats.total}
          </span>
          <span className="rounded border border-cyan-500/35 bg-cyan-500/10 px-2.5 py-1 text-cyan-200">
            WS: {stats.ws}
          </span>
          <span className="rounded border border-blue-500/35 bg-blue-500/10 px-2.5 py-1 text-blue-200">
            HTTP: {stats.http}
          </span>
          <span className="rounded border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 text-amber-200">
            Avisos: {stats.warns}
          </span>
          <span
            className={`rounded border px-2.5 py-1 ${
              stats.errors > 0
                ? 'border-rose-500/50 bg-rose-500/20 text-rose-200 font-semibold'
                : 'border-slate-700 bg-[#0E1118] text-slate-400'
            }`}
          >
            Errores: {stats.errors}
          </span>
        </div>
      </div>

      {/* Toolbar */}
      <div className="rounded-xl border border-slate-800/80 bg-[#0E1118] p-3 flex flex-wrap items-center justify-between gap-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={originFilter}
            onChange={(e) => setOriginFilter(e.target.value as OriginFilter)}
            aria-label="Filtrar por origen"
            className="rounded-md border border-slate-700 bg-[#07080D] px-2.5 py-1.5 text-slate-200 focus:outline-none focus:border-blue-500"
          >
            <option value="all">Origen: Todo</option>
            <option value="browser">Navegador</option>
            <option value="server">Servidor</option>
          </select>

          <select
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value as SourceFilter)}
            aria-label="Filtrar por canal"
            className="rounded-md border border-slate-700 bg-[#07080D] px-2.5 py-1.5 text-slate-200 focus:outline-none focus:border-blue-500"
          >
            <option value="all">Canal: Todo</option>
            <option value="ws">WebSocket</option>
            <option value="http">HTTP / API</option>
            <option value="order">Órdenes / TP-SL</option>
            <option value="alert">Alertas / Triggers</option>
            <option value="system">Sistema</option>
          </select>

          <select
            value={levelFilter}
            onChange={(e) => setLevelFilter(e.target.value as LevelFilter)}
            aria-label="Filtrar por severidad"
            className="rounded-md border border-slate-700 bg-[#07080D] px-2.5 py-1.5 text-slate-200 focus:outline-none focus:border-blue-500"
          >
            <option value="all">Nivel: Todo</option>
            <option value="error">Solo errores</option>
            <option value="warn">Solo avisos</option>
            <option value="ok">Solo OK</option>
            <option value="info">Solo info</option>
          </select>

          <label className="relative flex items-center">
            <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Buscar ruta, 401, error, BTC…"
              className="w-52 sm:w-64 rounded-md border border-slate-700 bg-[#07080D] pl-8 pr-2.5 py-1.5 text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setPaused((p) => !p)}
            className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 font-medium cursor-pointer ${
              paused
                ? 'border-amber-500/50 bg-amber-500/15 text-amber-200'
                : 'border-emerald-500/45 bg-emerald-500/15 text-emerald-200'
            }`}
          >
            {paused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
            {paused ? 'Reanudar' : 'En vivo'}
          </button>

          <button
            type="button"
            onClick={() => void fetchServerLogs()}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-[#151924] hover:bg-slate-800 px-2.5 py-1.5 text-slate-200 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            Actualizar
          </button>

          <button
            type="button"
            onClick={() => void handleCopy()}
            disabled={filteredLogs.length === 0}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-[#151924] hover:bg-slate-800 px-2.5 py-1.5 text-slate-200 cursor-pointer disabled:opacity-45"
          >
            <Copy className="w-3.5 h-3.5" />
            {copied ? 'Copiado' : 'Copiar'}
          </button>

          <button
            type="button"
            onClick={() => void handleClear()}
            className="inline-flex items-center gap-1.5 rounded-md border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 px-2.5 py-1.5 text-rose-200 cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
            Limpiar
          </button>
        </div>
      </div>

      {serverError && (
        <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-200">
          {serverError}
        </div>
      )}

      {/* Live stream list */}
      <div className="rounded-xl border border-slate-800/90 bg-[#0F1115] overflow-hidden">
        <div className="px-3.5 py-2 border-b border-slate-800/80 bg-[#07080D] flex items-center justify-between text-[11px] font-mono text-slate-400">
          <span>Mostrando {filteredLogs.length} evento(s) · orden cronológico (UTC)</span>
          <span className={paused ? 'text-amber-300' : 'text-emerald-400'}>
            {paused ? 'Pausado' : 'Streaming activo (2.5s server + instant browser)'}
          </span>
        </div>

        <div className="max-h-[60vh] overflow-y-auto divide-y divide-slate-800/50 font-mono text-[11px]">
          {filteredLogs.length === 0 ? (
            <div className="px-4 py-12 text-center text-slate-500">
              Todavía no hay registros que coincidan con el filtro actual. Probá conectar Deriv o navegar en el panel.
            </div>
          ) : (
            filteredLogs.map((entry) => (
              <div
                key={entry.id}
                className={`px-3.5 py-2 flex flex-col gap-0.5 hover:bg-slate-800/30 ${
                  entry.level === 'error' ? 'bg-rose-950/15' : ''
                }`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-slate-500 tabular-nums shrink-0">
                    {formatUtcTime(entry.timestampUtc)}
                  </span>
                  <span className="rounded border border-slate-700/80 bg-[#1A1D24] px-1.5 py-0 text-[9px] uppercase tracking-wider text-slate-300">
                    {entry.origin === 'browser' ? 'WEB' : 'SRV'}
                  </span>
                  <span className={`uppercase text-[10px] font-semibold ${sourceBadgeClass(entry.source)}`}>
                    {entry.source}
                  </span>
                  <span className={`rounded border px-1.5 py-0 text-[9px] uppercase font-semibold ${levelBadgeClass(entry.level)}`}>
                    {entry.level}
                  </span>
                  {entry.statusCode !== undefined && (
                    <span
                      className={`rounded px-1.5 py-0 text-[10px] font-bold tabular-nums ${
                        entry.statusCode >= 400
                          ? 'bg-rose-500/20 text-rose-300'
                          : 'bg-emerald-500/15 text-emerald-300'
                      }`}
                    >
                      HTTP {entry.statusCode}
                    </span>
                  )}
                  {entry.durationMs !== undefined && (
                    <span className="text-[10px] text-slate-500 tabular-nums">
                      {entry.durationMs}ms
                    </span>
                  )}
                  {entry.route && (
                    <span className="text-[10px] text-cyan-200/80">{entry.route}</span>
                  )}
                </div>
                <p className="text-slate-100 break-words leading-snug">{entry.message}</p>
                {entry.detail && (
                  <p className="text-[10px] text-slate-400 break-words leading-snug">
                    {entry.detail}
                  </p>
                )}
              </div>
            ))
          )}
          <div ref={listEndRef} />
        </div>
      </div>
    </div>
  );
}
