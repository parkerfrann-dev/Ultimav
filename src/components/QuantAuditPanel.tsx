import { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Database,
  FileSpreadsheet,
  FlaskConical,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Upload,
} from 'lucide-react';
import type {
  AuditedTradeRecord,
  AuditRuleProposal,
  EntryConfirmationRecord,
  QuantAuditAiSynthesis,
  QuantAuditReport,
} from '../types/market';
import {
  buildSampleAuditDatasetCsv,
  OOS_MIN_PROFIT_FACTOR,
  OOS_MIN_TRADES,
} from '../lib/quantAuditEngine';

interface QuantAuditPanelProps {
  ledger: AuditedTradeRecord[];
  report: QuantAuditReport;
  timeframeFilter: 'all' | '1m' | '3m' | '5m';
  outcomeFilter: 'all' | 'loss' | 'win';
  onChangeTimeframeFilter: (tf: 'all' | '1m' | '3m' | '5m') => void;
  onChangeOutcomeFilter: (out: 'all' | 'loss' | 'win') => void;
  radarConfirmationsCount: number;
  radarConfirmations: EntryConfirmationRecord[];
  onSyncFromRadar: () => number;
  onImportRawTrades: (rawText: string) => {
    importedCount: number;
    errors: string[];
    formatDetected: string;
  };
  onValidateRuleBacktestOos: (
    proposal: AuditRuleProposal,
    mode: 'BLOCK' | 'INVERT_DIRECTION',
  ) => void;
  onValidateRuleLedgerOos: (
    proposal: AuditRuleProposal,
    mode: 'BLOCK' | 'INVERT_DIRECTION',
  ) => void;
  onApplyRuleInBacktest: (
    proposal: AuditRuleProposal,
    mode: 'BLOCK' | 'INVERT_DIRECTION',
  ) => void;
  activeBacktestDatasetLabel: string;
  aiMasterEnabled: boolean;
  aiSynthesis: QuantAuditAiSynthesis | null;
  aiLoading: boolean;
  aiError: string | null;
  onRequestAiSynthesis: () => void;
}

export function QuantAuditPanel({
  ledger,
  report,
  timeframeFilter,
  outcomeFilter,
  onChangeTimeframeFilter,
  onChangeOutcomeFilter,
  radarConfirmationsCount,
  onSyncFromRadar,
  onImportRawTrades,
  onValidateRuleBacktestOos,
  onValidateRuleLedgerOos,
  onApplyRuleInBacktest,
  activeBacktestDatasetLabel,
  aiMasterEnabled,
  aiSynthesis,
  aiLoading,
  aiError,
  onRequestAiSynthesis,
}: QuantAuditPanelProps) {
  const [selectedPattern, setSelectedPattern] = useState<string>('ALL');
  const [showImporter, setShowImporter] = useState<boolean>(ledger.length === 0);
  const [rawInput, setRawInput] = useState<string>('');
  const [importFeedback, setImportFeedback] = useState<{
    type: 'ok' | 'error';
    text: string;
    details?: string[];
  } | null>(null);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [copiedReport, setCopiedReport] = useState<boolean>(false);
  const [copiedRuleId, setCopiedRuleId] = useState<string | null>(null);
  const [ruleModes, setRuleModes] = useState<Record<string, 'BLOCK' | 'INVERT_DIRECTION'>>({});
  const [showLedgerTable, setShowLedgerTable] = useState<boolean>(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const visibleContextRows = useMemo(() => {
    if (selectedPattern === 'ALL') return report.contextComparisons;
    return report.contextComparisons.filter((c) => c.patternSignature === selectedPattern);
  }, [report.contextComparisons, selectedPattern]);

  const workedContexts = useMemo(
    () => visibleContextRows.filter((c) => c.status === 'worked'),
    [visibleContextRows],
  );
  const failedContexts = useMemo(
    () => visibleContextRows.filter((c) => c.status === 'failed'),
    [visibleContextRows],
  );

  const visibleProposals = useMemo(() => {
    if (selectedPattern === 'ALL') return report.proposals;
    return report.proposals.filter((p) => p.patternSignature === selectedPattern);
  }, [report.proposals, selectedPattern]);

  const visibleLedgerRows = useMemo(() => {
    return ledger
      .filter((r) => {
        if (timeframeFilter !== 'all' && r.timeframe.toLowerCase() !== timeframeFilter) return false;
        if (outcomeFilter !== 'all' && r.outcome !== outcomeFilter) return false;
        if (selectedPattern !== 'ALL' && r.patternSignature !== selectedPattern) return false;
        return true;
      })
      .slice(0, 80);
  }, [ledger, timeframeFilter, outcomeFilter, selectedPattern]);

  const handleSyncClick = () => {
    const count = onSyncFromRadar();
    setSyncMessage(
      count > 0
        ? `Sincronizadas ${count} operaciones desde el Radar Bot (historial previo conservado).`
        : 'Sin operaciones nuevas en el Radar para agregar al libro histórico.',
    );
  };

  const handleImportSubmit = () => {
    const res = onImportRawTrades(rawInput);
    if (res.importedCount > 0) {
      setImportFeedback({
        type: 'ok',
        text: `Importadas ${res.importedCount} operaciones (${res.formatDetected.toUpperCase()}) al libro acumulativo. Se conservan todos los registros previos.`,
        details: res.errors.length > 0 ? res.errors : undefined,
      });
      setRawInput('');
      setShowImporter(false);
    } else {
      setImportFeedback({
        type: 'error',
        text: res.errors[0] ?? 'No se pudieron importar operaciones válidas.',
        details: res.errors.slice(1),
      });
    }
  };

  const handleFileUpload = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 512 * 1024) {
      setImportFeedback({
        type: 'error',
        text: 'El archivo supera el límite de 512 KB.',
      });
      return;
    }
    const text = await file.text();
    setRawInput(text);
    setShowImporter(true);
  };

  const handleCopyFullReport = async () => {
    try {
      await navigator.clipboard.writeText(report.strictTextReport);
      setCopiedReport(true);
      setTimeout(() => setCopiedReport(false), 1800);
    } catch {
      setCopiedReport(false);
    }
  };

  const handleCopyRuleJson = async (proposal: AuditRuleProposal) => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(proposal.rule, null, 2));
      setCopiedRuleId(proposal.id);
      setTimeout(() => setCopiedRuleId(null), 1600);
    } catch {
      setCopiedRuleId(null);
    }
  };

  const resolveProposalMode = (proposal: AuditRuleProposal): 'BLOCK' | 'INVERT_DIRECTION' => {
    if (ruleModes[proposal.id]) return ruleModes[proposal.id];
    if (proposal.candidateHypothesis === 'INVERT_DIRECTION') return 'INVERT_DIRECTION';
    return 'BLOCK';
  };

  return (
    <div className="space-y-5">
      {/* Header & Strict Read-Only Scope Boundary */}
      <section className="rounded-xl border border-slate-800/90 bg-[#0E1118] p-4 flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1.5 max-w-3xl">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="font-[var(--font-display)] text-lg font-semibold text-slate-100">
              Auditor Cuantitativo y Filtro Adaptativo · {report.scopeLabel}
            </h1>
            <span className="font-mono text-[11px] px-2 py-0.5 rounded border border-slate-700 bg-[#07080D] text-slate-300">
              Solo lectura histórica
            </span>
          </div>
          <p className="text-xs text-slate-400 leading-relaxed">
            Audita lotes históricos (BOS, barridos de liquidez, FVG no mitigados, EMA 15/50, RSI 14 y ATR) con doble reloj{' '}
            <strong className="text-slate-200">UTC / GMT-3 (Argentina)</strong>.{' '}
            <strong className="text-amber-300">No emite señales en vivo ni modifica órdenes abiertas</strong> y conserva siempre el historial completo sin borrar fallos ni éxitos previos.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleCopyFullReport()}
            disabled={report.patterns.length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-700 bg-[#07080D] hover:bg-slate-800 disabled:opacity-50 text-slate-200 whitespace-nowrap cursor-pointer"
          >
            {copiedReport ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
            {copiedReport ? 'Informe copiado' : 'Copiar informe (4 secciones)'}
          </button>

          <button
            type="button"
            onClick={onRequestAiSynthesis}
            disabled={aiLoading || report.auditedClosedCount === 0 || !aiMasterEnabled}
            title={
              !aiMasterEnabled
                ? 'Interruptor maestro IA en modo Solo técnica'
                : 'Generar síntesis narrativa opcional sobre el resumen estadístico'
            }
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg btn-neon-primary disabled:opacity-50 whitespace-nowrap cursor-pointer"
          >
            <Sparkles className={`w-3.5 h-3.5 ${aiLoading ? 'animate-pulse' : ''}`} />
            {aiLoading ? 'Auditando con IA…' : aiMasterEnabled ? 'Síntesis IA opcional' : 'IA en Solo técnica'}
          </button>
        </div>
      </section>

      {/* Ingestion Bar + Filters */}
      <section className="rounded-xl border border-slate-800/90 bg-[#0E1118] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleSyncClick}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-cyan-500/40 bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-200 whitespace-nowrap cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Sincronizar Radar ({radarConfirmationsCount})
            </button>

            <button
              type="button"
              onClick={() => setShowImporter((v) => !v)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border whitespace-nowrap cursor-pointer ${
                showImporter
                  ? 'border-blue-500/50 bg-blue-500/15 text-blue-200'
                  : 'border-slate-700 bg-[#07080D] hover:bg-slate-800 text-slate-200'
              }`}
            >
              <Upload className="w-3.5 h-3.5" />
              Importar JSON / CSV
            </button>

            <input
              ref={fileInputRef}
              type="file"
              accept=".json,.csv,.txt"
              className="hidden"
              onChange={(e) => void handleFileUpload(e.target.files?.[0])}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg border border-slate-800 bg-[#07080D] hover:text-white text-slate-300 whitespace-nowrap cursor-pointer"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" />
              Subir archivo
            </button>
          </div>

          {/* Filters */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-0.5 p-0.5 rounded-lg bg-[#07080D] border border-slate-800">
              {(['all', '1m', '3m', '5m'] as const).map((tf) => (
                <button
                  key={tf}
                  type="button"
                  onClick={() => onChangeTimeframeFilter(tf)}
                  className={`px-2 py-1 text-[11px] font-mono rounded transition-colors cursor-pointer ${
                    timeframeFilter === tf ? 'bg-slate-700 text-slate-100' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {tf === 'all' ? 'M1/M3/M5' : tf.toUpperCase()}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-0.5 p-0.5 rounded-lg bg-[#07080D] border border-slate-800">
              {(
                [
                  ['all', 'Todas'],
                  ['loss', 'Solo SL'],
                  ['win', 'Solo TP'],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => onChangeOutcomeFilter(k)}
                  className={`px-2 py-1 text-[11px] rounded transition-colors cursor-pointer ${
                    outcomeFilter === k ? 'bg-slate-700 text-slate-100' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>

            <span className="font-mono text-[11px] tabular-nums text-slate-400 flex items-center gap-1 pl-1">
              <Database className="w-3.5 h-3.5 text-slate-500" />
              Libro acumulativo: <strong className="text-slate-200">{report.totalRecordsInLedger}</strong> ops
            </span>
          </div>
        </div>

        {syncMessage && (
          <p className="text-xs text-cyan-300 font-mono">{syncMessage}</p>
        )}

        {importFeedback && (
          <div
            className={`rounded-lg border px-3 py-2 text-xs ${
              importFeedback.type === 'ok'
                ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
                : 'border-rose-500/35 bg-rose-500/10 text-rose-200'
            }`}
          >
            <p>{importFeedback.text}</p>
            {importFeedback.details && importFeedback.details.length > 0 && (
              <ul className="mt-1 list-disc list-inside text-[11px] opacity-90">
                {importFeedback.details.map((d, i) => (
                  <li key={i}>{d}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        {showImporter && (
          <div className="pt-3 border-t border-slate-800/80 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-slate-300 font-medium">
                Pegar lote JSON o CSV (timestamp, symbol, timeframe, direction, outcome, ema15, ema50, rsi14, atr_regime, bos, liquidity_sweep, fvg_unmitigated)
              </span>
              <button
                type="button"
                onClick={() => setRawInput(buildSampleAuditDatasetCsv())}
                className="text-[11px] font-mono text-cyan-300 hover:underline cursor-pointer"
              >
                Cargar plantilla de ejemplo BTCUSD (28 ops CSV)
              </button>
            </div>
            <textarea
              value={rawInput}
              onChange={(e) => setRawInput(e.target.value)}
              rows={5}
              placeholder='Pegá acá un arreglo JSON [{"timestamp":"2026-12-10T03:15:00Z","symbol":"cryBTCUSD","timeframe":"1m","direction":"long","outcome":"loss","bos":true,"liquidity_sweep":true,"fvg_unmitigated":true,"ema15":94100,"ema50":94250,"rsi14":64,"atr_regime":"baja"}] o filas CSV con encabezados...'
              className="w-full rounded-lg border border-slate-800 bg-[#07080D] p-3 font-mono text-[11px] text-slate-200 placeholder:text-slate-600 focus:outline-none focus:border-blue-500"
            />
            <div className="flex items-center justify-between gap-3">
              <span className="text-[11px] text-slate-500">
                Si faltan EMA 15/50, RSI 14 o ATR en el archivo, se enriquecen automáticamente con las velas M1/M3/M5 cargadas.
              </span>
              <button
                type="button"
                onClick={handleImportSubmit}
                className="px-3.5 py-1.5 text-xs font-medium rounded-lg btn-neon-primary whitespace-nowrap cursor-pointer"
              >
                Importar al libro histórico
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Optional AI Synthesis Output */}
      {(aiSynthesis || aiError) && (
        <section className="rounded-xl border border-blue-500/35 bg-[#0E1118] p-4 space-y-2.5">
          {aiError ? (
            <p className="text-xs text-rose-300">{aiError}</p>
          ) : (
            aiSynthesis && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-blue-300">
                    Síntesis Narrativa IA ({aiSynthesis.model}
                    {aiSynthesis.failoverUsed ? ' · failover cloud secundario' : ''}
                    {aiSynthesis.fallback ? ' · fallback técnico' : ''})
                  </span>
                  <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                    {aiSynthesis.generatedAt.replace('T', ' ').slice(0, 19)} UTC
                  </span>
                </div>
                <p className="text-xs text-slate-200 leading-relaxed">{aiSynthesis.executiveSummary}</p>
                {aiSynthesis.contextInsights.length > 0 && (
                  <ul className="space-y-1 text-xs text-slate-300 list-disc list-inside">
                    {aiSynthesis.contextInsights.map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                )}
                <p className="text-[11px] text-amber-300">
                  Sobreajuste & promoción: {aiSynthesis.overfittingCaution} · {aiSynthesis.promotionVerdict}
                </p>
              </>
            )
          )}
        </section>
      )}

      {/* Empty State */}
      {report.totalRecordsInLedger === 0 ? (
        <section className="rounded-xl border border-slate-800/90 bg-[#0E1118] p-8 text-center space-y-3">
          <p className="text-sm font-medium text-slate-200">
            No hay operaciones en el libro histórico de auditoría todavía.
          </p>
          <p className="text-xs text-slate-400 max-w-xl mx-auto">
            Sincronizá las señales cerradas/confirmadas del Radar Bot o importá un historial JSON/CSV de BTCUSD (M1, M3, M5) para detectar patrones fallidos por régimen y generar reglas candidatas del Filtro Adaptativo.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
            <button
              type="button"
              onClick={handleSyncClick}
              className="px-3.5 py-2 text-xs font-medium rounded-lg btn-neon-primary cursor-pointer"
            >
              Sincronizar desde Radar Bot
            </button>
            <button
              type="button"
              onClick={() => {
                setRawInput(buildSampleAuditDatasetCsv());
                setShowImporter(true);
              }}
              className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-700 bg-[#07080D] hover:text-white text-slate-200 cursor-pointer"
            >
              Probar con lote ejemplo BTCUSD
            </button>
          </div>
        </section>
      ) : (
        <>
          {/* Summary KPI Strip */}
          <section className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            <div className="rounded-xl border border-slate-800/90 bg-[#0E1118] p-3">
              <div className="text-[11px] text-slate-400">Ops cerradas</div>
              <div className="font-mono text-lg font-semibold text-slate-100 tabular-nums">
                {report.auditedClosedCount}
              </div>
              <div className="font-mono text-[10px] text-slate-500 tabular-nums">
                +{report.openCount} abiertas
              </div>
            </div>
            <div className="rounded-xl border border-slate-800/90 bg-[#0E1118] p-3">
              <div className="text-[11px] text-slate-400">Ganadoras (TP)</div>
              <div className="font-mono text-lg font-semibold text-emerald-400 tabular-nums">
                {report.winsCount}
              </div>
            </div>
            <div className="rounded-xl border border-slate-800/90 bg-[#0E1118] p-3">
              <div className="text-[11px] text-slate-400">Cerradas en SL</div>
              <div className="font-mono text-lg font-semibold text-rose-400 tabular-nums">
                {report.lossesSlCount}
              </div>
            </div>
            <div className="rounded-xl border border-slate-800/90 bg-[#0E1118] p-3">
              <div className="text-[11px] text-slate-400">Win Rate</div>
              <div className="font-mono text-lg font-semibold text-slate-100 tabular-nums">
                {report.overallWinRatePct.toFixed(1)}%
              </div>
            </div>
            <div className="rounded-xl border border-slate-800/90 bg-[#0E1118] p-3">
              <div className="text-[11px] text-slate-400">Profit Factor</div>
              <div
                className={`font-mono text-lg font-semibold tabular-nums ${
                  (report.overallProfitFactor ?? 0) >= OOS_MIN_PROFIT_FACTOR
                    ? 'text-emerald-400'
                    : (report.overallProfitFactor ?? 0) >= 1
                      ? 'text-amber-300'
                      : 'text-rose-400'
                }`}
              >
                {report.overallProfitFactor !== null ? report.overallProfitFactor.toFixed(2) : 'N/D'}
              </div>
            </div>
            <div className="rounded-xl border border-slate-800/90 bg-[#0E1118] p-3">
              <div className="text-[11px] text-slate-400">Resultado Neto</div>
              <div
                className={`font-mono text-lg font-semibold tabular-nums ${
                  report.overallNetR >= 0 ? 'text-emerald-400' : 'text-rose-400'
                }`}
              >
                {report.overallNetR >= 0 ? '+' : ''}
                {report.overallNetR.toFixed(2)}R
              </div>
            </div>
          </section>

          {/* SECTION 1: Resumen de patrones repetidos */}
          <section className="rounded-xl border border-slate-800/90 bg-[#0E1118] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
                1. Resumen de patrones repetidos (conteo, win rate y horarios UTC / GMT-3)
              </h2>
              {selectedPattern !== 'ALL' && (
                <button
                  type="button"
                  onClick={() => setSelectedPattern('ALL')}
                  className="text-[11px] font-mono text-cyan-300 hover:underline cursor-pointer"
                >
                  Mostrar todos los patrones
                </button>
              )}
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-800 text-[11px] text-slate-400">
                    <th className="py-2 pr-3 font-medium">Firma de patrón</th>
                    <th className="py-2 px-2 font-medium text-right">Ops (TP/SL)</th>
                    <th className="py-2 px-2 font-medium text-right">Win Rate</th>
                    <th className="py-2 px-2 font-medium text-right">PF</th>
                    <th className="py-2 px-2 font-medium text-right">Net R</th>
                    <th className="py-2 px-3 font-medium">Horarios pico UTC</th>
                    <th className="py-2 pl-3 font-medium">Horarios pico GMT-3 (Argentina)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {report.patterns.map((p) => {
                    const isSelected = selectedPattern === p.patternSignature;
                    return (
                      <tr
                        key={p.patternSignature}
                        onClick={() =>
                          setSelectedPattern((prev) =>
                            prev === p.patternSignature ? 'ALL' : p.patternSignature,
                          )
                        }
                        className={`cursor-pointer transition-colors ${
                          isSelected ? 'bg-blue-500/10' : 'hover:bg-slate-800/40'
                        }`}
                      >
                        <td className="py-2.5 pr-3 font-mono text-slate-100">
                          <div>{p.patternSignature}</div>
                          {p.spreadAbnormalCount > 0 && (
                            <span className="text-[10px] text-rose-300">
                              Spread anómalo en {p.spreadAbnormalCount} ops
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-200 whitespace-nowrap">
                          {p.total} ({p.wins}/{p.lossesSl})
                        </td>
                        <td
                          className={`py-2.5 px-2 text-right font-mono tabular-nums ${
                            p.winRatePct >= 50
                              ? 'text-emerald-400'
                              : p.winRatePct < 40
                                ? 'text-rose-400'
                                : 'text-amber-300'
                          }`}
                        >
                          {p.winRatePct.toFixed(1)}%
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-200">
                          {p.profitFactor !== null ? p.profitFactor.toFixed(2) : 'N/D'}
                        </td>
                        <td
                          className={`py-2.5 px-2 text-right font-mono tabular-nums ${
                            p.netR >= 0 ? 'text-emerald-400' : 'text-rose-400'
                          }`}
                        >
                          {p.netR >= 0 ? '+' : ''}
                          {p.netR.toFixed(1)}R
                        </td>
                        <td className="py-2.5 px-3 font-mono text-[11px] text-slate-300 tabular-nums">
                          {p.topHoursUtc
                            .slice(0, 2)
                            .map((h) => `${h.label} (${h.total}, ${h.winRatePct}%)`)
                            .join(' · ') || '—'}
                        </td>
                        <td className="py-2.5 pl-3 font-mono text-[11px] text-slate-300 tabular-nums">
                          {p.topHoursGmt3
                            .slice(0, 2)
                            .map((h) => `${h.label} (${h.total}, ${h.winRatePct}%)`)
                            .join(' · ') || '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {/* SECTION 2: Comparativa de contextos */}
          <section className="rounded-xl border border-slate-800/90 bg-[#0E1118] p-4 space-y-3">
            <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
              2. Comparativa de contextos (dónde funcionó vs. dónde falló el mismo combo)
            </h2>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
              {/* Worked */}
              <div className="rounded-lg border border-emerald-500/25 bg-[#07080D] p-3 space-y-2">
                <div className="text-xs font-semibold text-emerald-400">
                  Sub-contextos donde FUNCIONÓ (PF ≥ 1.25 y WR ≥ 45%)
                </div>
                {workedContexts.length === 0 ? (
                  <p className="text-xs text-slate-500">
                    Ningún sub-contexto alcanzó aún PF ≥ 1.25 con mínimo 3 operaciones cerradas.
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {workedContexts.slice(0, 8).map((c, idx) => (
                      <div
                        key={`${c.patternSignature}-${c.dimension}-${c.bucketValue}-${idx}`}
                        className="flex items-center justify-between gap-2 text-xs border-b border-slate-800/70 pb-1.5 last:border-0 last:pb-0"
                      >
                        <div className="min-w-0">
                          <div className="text-slate-200 truncate">
                            {c.dimensionLabel}: <strong className="font-mono">{c.bucketValue}</strong>
                            {c.bucketGmt3Hint && (
                              <span className="text-slate-400 font-mono"> ({c.bucketGmt3Hint})</span>
                            )}
                          </div>
                          <div className="text-[10px] font-mono text-slate-500 truncate">
                            {c.patternSignature}
                          </div>
                        </div>
                        <div className="font-mono text-[11px] tabular-nums text-emerald-300 whitespace-nowrap">
                          {c.wins}W/{c.losses}L · WR {c.winRatePct}% · PF {c.profitFactor ?? 'N/D'}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Failed */}
              <div className="rounded-lg border border-rose-500/25 bg-[#07080D] p-3 space-y-2">
                <div className="text-xs font-semibold text-rose-400">
                  Sub-contextos donde FALLÓ (PF &lt; 1.0 o WR ≤ 35%)
                </div>
                {failedContexts.length === 0 ? (
                  <p className="text-xs text-slate-500">
                    Ningún sub-contexto superó el umbral de fallo sistemático con ≥ 3 operaciones cerradas.
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {failedContexts.slice(0, 8).map((c, idx) => (
                      <div
                        key={`${c.patternSignature}-${c.dimension}-${c.bucketValue}-${idx}`}
                        className="flex items-center justify-between gap-2 text-xs border-b border-slate-800/70 pb-1.5 last:border-0 last:pb-0"
                      >
                        <div className="min-w-0">
                          <div className="text-slate-200 truncate">
                            {c.dimensionLabel}: <strong className="font-mono">{c.bucketValue}</strong>
                            {c.bucketGmt3Hint && (
                              <span className="text-slate-400 font-mono"> ({c.bucketGmt3Hint})</span>
                            )}
                          </div>
                          <div className="text-[10px] font-mono text-slate-500 truncate">
                            {c.patternSignature}
                          </div>
                        </div>
                        <div className="font-mono text-[11px] tabular-nums text-rose-300 whitespace-nowrap">
                          {c.wins}W/{c.losses}L · WR {c.winRatePct}% · PF {c.profitFactor ?? 'N/D'}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* SECTION 3: Propuesta de regla por patrón (JSON listo para backtest + validación OOS) */}
          <section className="rounded-xl border border-slate-800/90 bg-[#0E1118] p-4 space-y-3">
            <h2 className="font-[var(--font-display)] text-sm font-semibold text-slate-100">
              3. Propuesta de regla por patrón (JSON listo para validar en backtest)
            </h2>

            {visibleProposals.length === 0 ? (
              <p className="text-xs text-slate-400">
                Se requieren al menos 2 operaciones cerradas o 1 cierre en SL para generar una regla candidata.
              </p>
            ) : (
              <div className="space-y-4">
                {visibleProposals.map((prop) => {
                  const chosenMode = resolveProposalMode(prop);
                  const actionColor =
                    prop.rule.action === 'BLOCK'
                      ? 'text-rose-300 border-rose-500/40 bg-rose-500/10'
                      : prop.rule.action === 'INVERT_DIRECTION'
                        ? 'text-cyan-300 border-cyan-500/40 bg-cyan-500/10'
                        : 'text-amber-300 border-amber-500/40 bg-amber-500/10';

                  return (
                    <div
                      key={prop.id}
                      className="rounded-lg border border-slate-800 bg-[#07080D] p-3.5 space-y-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className="font-mono font-semibold text-slate-100">
                            {prop.patternSignature}
                          </span>
                          <span className={`font-mono text-[11px] px-2 py-0.5 rounded border ${actionColor}`}>
                            Regla activa: {prop.rule.action}
                          </span>
                          <span className="font-mono text-[11px] text-slate-400">
                            Hipótesis diagnóstica: <strong className="text-slate-200">{prop.candidateHypothesis}</strong>
                          </span>
                        </div>

                        <button
                          type="button"
                          onClick={() => void handleCopyRuleJson(prop)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] rounded border border-slate-700 bg-[#0E1118] text-slate-300 hover:text-white cursor-pointer"
                        >
                          {copiedRuleId === prop.id ? (
                            <Check className="w-3 h-3 text-emerald-400" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                          {copiedRuleId === prop.id ? 'JSON copiado' : 'Copiar JSON'}
                        </button>
                      </div>

                      {(prop.bestPositiveContext || prop.worstFailureContext) && (
                        <div className="text-[11px] text-slate-400 flex flex-wrap gap-x-4 gap-y-1">
                          {prop.bestPositiveContext && (
                            <span>
                              <strong className="text-emerald-400">Contexto positivo:</strong> {prop.bestPositiveContext}
                            </span>
                          )}
                          {prop.worstFailureContext && (
                            <span>
                              <strong className="text-rose-400">Contexto de fallo:</strong> {prop.worstFailureContext}
                            </span>
                          )}
                        </div>
                      )}

                      <pre className="rounded-lg border border-slate-800/90 bg-[#0F1014] p-3 font-mono text-[11px] text-slate-200 overflow-x-auto leading-relaxed">
                        {JSON.stringify(prop.rule, null, 2)}
                      </pre>

                      {/* OOS Validation Controls */}
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-800/70">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[11px] text-slate-400">Probar hipótesis como:</span>
                          <div className="flex items-center gap-0.5 p-0.5 rounded-md bg-[#0E1118] border border-slate-800">
                            {(['BLOCK', 'INVERT_DIRECTION'] as const).map((m) => (
                              <button
                                key={m}
                                type="button"
                                onClick={() => setRuleModes((prev) => ({ ...prev, [prop.id]: m }))}
                                className={`px-2 py-0.5 text-[10px] font-mono rounded cursor-pointer ${
                                  chosenMode === m
                                    ? 'bg-slate-700 text-slate-100 font-semibold'
                                    : 'text-slate-400 hover:text-slate-200'
                                }`}
                              >
                                {m}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => onValidateRuleLedgerOos(prop, chosenMode)}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium rounded border border-slate-700 bg-[#0E1118] hover:bg-slate-800 text-slate-200 cursor-pointer"
                          >
                            <ShieldCheck className="w-3.5 h-3.5 text-cyan-400" />
                            Validar OOS en Libro Histórico
                          </button>

                          <button
                            type="button"
                            onClick={() => onValidateRuleBacktestOos(prop, chosenMode)}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium rounded border border-cyan-500/40 bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-200 cursor-pointer"
                          >
                            <FlaskConical className="w-3.5 h-3.5" />
                            Validar OOS en Backtest ({activeBacktestDatasetLabel})
                          </button>

                          <button
                            type="button"
                            onClick={() => onApplyRuleInBacktest(prop, chosenMode)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded btn-neon-primary cursor-pointer"
                          >
                            Abrir en Backtest
                          </button>
                        </div>
                      </div>

                      {prop.oosValidation && (
                        <div
                          className={`rounded-lg border px-3 py-2 text-xs font-mono tabular-nums ${
                            prop.oosValidation.passedThreshold
                              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                              : 'border-amber-500/35 bg-amber-500/10 text-amber-200'
                          }`}
                        >
                          <div className="font-semibold">{prop.oosValidation.summary}</div>
                          <div className="text-[11px] opacity-90 mt-0.5">
                            Base OOS: {prop.oosValidation.baselineOosTrades} ops · PF {prop.oosValidation.baselineOosProfitFactor ?? 'N/D'} · {prop.oosValidation.baselineOosNetR}R → Filtro ({prop.oosValidation.appliedMode}): {prop.oosValidation.oosTrades} ops · WR {prop.oosValidation.oosWinRate}% · PF {prop.oosValidation.oosProfitFactor ?? 'N/D'} · {prop.oosValidation.oosNetR}R
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* SECTION 4: Riesgos de overfitting y métrica mínima exigida */}
          <section className="rounded-xl border border-amber-500/30 bg-[#0E1118] p-4 space-y-2.5">
            <div className="flex items-center gap-2 text-amber-300">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <h2 className="font-[var(--font-display)] text-sm font-semibold">
                4. Riesgos de overfitting y métrica mínima exigida antes de promoción a producción
              </h2>
            </div>

            <div className="rounded-lg border border-slate-800 bg-[#07080D] px-3 py-2 text-xs text-slate-200">
              <strong>Puerta obligatoria de promoción:</strong> ninguna regla pasa de <code className="font-mono text-amber-300">HOLD</code> a{' '}
              <code className="font-mono text-rose-300">BLOCK</code> o <code className="font-mono text-cyan-300">INVERT_DIRECTION</code> sin superar{' '}
              <strong className="font-mono text-emerald-300">≥ {OOS_MIN_TRADES} operaciones y Profit Factor ≥ {OOS_MIN_PROFIT_FACTOR}</strong> en evaluación Out-of-Sample (OOS).
            </div>

            <ul className="space-y-1 text-xs text-slate-300 list-disc list-inside">
              {report.globalOverfittingWarnings.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
              {visibleProposals.map((p) =>
                p.overfittingRisks.map((risk, rIdx) => (
                  <li key={`${p.id}-r-${rIdx}`}>
                    <strong className="font-mono text-slate-200">[{p.patternSignature}]</strong> {risk}
                  </li>
                )),
              )}
            </ul>
          </section>

          {/* Normalized Ledger Table (UTC + GMT-3 Argentina) */}
          <section className="rounded-xl border border-slate-800/90 bg-[#0E1118] p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-200">
                Registro histórico normalizado UTC / GMT-3 ({visibleLedgerRows.length} visibles de {ledger.length} guardadas)
              </span>
              <button
                type="button"
                onClick={() => setShowLedgerTable((v) => !v)}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] rounded border border-slate-700 bg-[#07080D] text-slate-300 hover:text-white cursor-pointer"
              >
                {showLedgerTable ? 'Ocultar detalle' : 'Ver operaciones auditadas'}
                {showLedgerTable ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
              </button>
            </div>

            {showLedgerTable && (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-[11px]">
                  <thead>
                    <tr className="border-b border-slate-800 text-slate-400">
                      <th className="py-1.5 pr-2">Hora UTC</th>
                      <th className="py-1.5 px-2">Hora GMT-3 (Arg)</th>
                      <th className="py-1.5 px-2">Activo / TF</th>
                      <th className="py-1.5 px-2">Patrón</th>
                      <th className="py-1.5 px-2">ATR / EMA / RSI</th>
                      <th className="py-1.5 pl-2 text-right">Resultado</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60 font-mono tabular-nums">
                    {visibleLedgerRows.map((row) => (
                      <tr key={row.id} className="hover:bg-slate-800/35">
                        <td className="py-1.5 pr-2 text-slate-300 whitespace-nowrap">{row.timestampUtc}</td>
                        <td className="py-1.5 px-2 text-cyan-200 whitespace-nowrap">{row.timestampGmt3}</td>
                        <td className="py-1.5 px-2 text-slate-200 whitespace-nowrap">
                          {row.symbol} · {row.timeframe.toUpperCase()} · {row.direction.toUpperCase()}
                        </td>
                        <td className="py-1.5 px-2 text-slate-300">{row.patternSignature}</td>
                        <td className="py-1.5 px-2 text-slate-400">
                          ATR {row.atrRegime} · EMA {row.emaAlignment} · RSI {row.rsi14 ?? row.rsiBand}
                        </td>
                        <td
                          className={`py-1.5 pl-2 text-right whitespace-nowrap ${
                            row.outcome === 'win'
                              ? 'text-emerald-400'
                              : row.outcome === 'loss'
                                ? 'text-rose-400'
                                : 'text-amber-300'
                          }`}
                        >
                          {row.outcome === 'win' ? 'TP' : row.outcome === 'loss' ? 'SL' : 'ABIERTA'} ({row.rMultiple >= 0 ? '+' : ''}
                          {row.rMultiple}R)
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
